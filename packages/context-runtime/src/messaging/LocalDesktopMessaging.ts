// oxlint-disable effecttsgo/node-builtin-import, t3code/no-global-process-runtime -- portable Node runtime package with zero server dependency.
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { isNetworkPath, isSameOrInsideProjectPath, isUncPath } from "@t3tools/shared/path";
import { videoMimeType } from "@t3tools/shared/video";
import * as DateTime from "effect/DateTime";
import * as Schema from "effect/Schema";

export const DESKTOP_CHANNEL = "desktop" as const;
export const DESKTOP_REF_PREFIX = "desktop:";
export const CONTEXT_MESSAGE_DESKTOP_PREFIX = "context-message:desktop:";
export const MAX_DESKTOP_ATTACHMENTS = 5;
export const MAX_DESKTOP_ATTACHMENT_BYTES = 25 * 1024 * 1024;
export const MAX_DESKTOP_MESSAGE_CHARS = 100_000;

export class DesktopMessagingError extends Schema.TaggedError<DesktopMessagingError>()(
  "DesktopMessagingError",
  {
    code: Schema.Literals(["invalid_input", "forbidden_path", "unsupported_channel"]),
    message: Schema.String,
  },
) {}

export interface DesktopAttachmentDelivery {
  readonly path: string;
  readonly name: string;
  readonly sizeBytes: number;
  readonly mimeType: string;
  readonly deliveredAs: "local_file";
}

export interface DesktopSendMessageInput {
  readonly text: string;
  readonly replyToRef?: string | undefined;
  readonly attach_local_paths?: ReadonlyArray<string> | undefined;
}

export interface DesktopSendMessageResult {
  readonly delivered: true;
  readonly ref: string;
  readonly channel: typeof DESKTOP_CHANNEL;
  readonly deliveredAt: string;
  readonly replyToRef?: string | undefined;
  readonly attachments?: ReadonlyArray<DesktopAttachmentDelivery> | undefined;
}

export interface DesktopReactInput {
  readonly targetRef: string;
  readonly emoji: string;
}

export interface DesktopReactResult {
  readonly ok: true;
  readonly targetRef: string;
  readonly emoji: string;
  readonly channel: typeof DESKTOP_CHANNEL;
}

export interface LocalDesktopMessagingOptions {
  readonly workspacesRoot: string;
  readonly extraAllowedRoots?: ReadonlyArray<string> | undefined;
  readonly nowMs?: (() => number) | undefined;
  readonly onMessageDelivered?:
    | ((event: {
        readonly ref: string;
        readonly text: string;
        readonly replyToRef?: string | undefined;
        readonly deliveredAt: string;
        readonly attachments?: ReadonlyArray<DesktopAttachmentDelivery> | undefined;
      }) => void | Promise<void>)
    | undefined;
}

const MIME_BY_EXTENSION: Readonly<Record<string, string>> = {
  ".csv": "text/csv",
  ".doc": "application/msword",
  ".docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  ".gif": "image/gif",
  ".htm": "text/html",
  ".html": "text/html",
  ".jpeg": "image/jpeg",
  ".jpg": "image/jpeg",
  ".json": "application/json",
  ".md": "text/markdown",
  ".pdf": "application/pdf",
  ".png": "image/png",
  ".ppt": "application/vnd.ms-powerpoint",
  ".pptx": "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  ".svg": "image/svg+xml",
  ".txt": "text/plain",
  ".webp": "image/webp",
  ".xls": "application/vnd.ms-excel",
  ".xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  ".zip": "application/zip",
};

export function isDesktopMessageRef(ref: string | undefined): boolean {
  if (ref === undefined) return true;
  const trimmed = ref.trim();
  if (trimmed.length === 0) return true;
  return (
    trimmed.startsWith(DESKTOP_REF_PREFIX) || trimmed.startsWith(CONTEXT_MESSAGE_DESKTOP_PREFIX)
  );
}

function isDeviceOrNetworkPath(value: string): boolean {
  return (
    isUncPath(value) ||
    isNetworkPath(value) ||
    /^\\\\[?.]\\/.test(value) ||
    /^\/\/[?.]\//.test(value)
  );
}

function isPathInsideRoot(candidate: string, root: string): boolean {
  if (isDeviceOrNetworkPath(candidate) || isDeviceOrNetworkPath(root)) return false;
  return isSameOrInsideProjectPath(root, candidate);
}

async function resolveAllowedRoots(options: LocalDesktopMessagingOptions): Promise<string[]> {
  const rawRoots = [
    options.workspacesRoot,
    NodeOS.tmpdir(),
    ...(NodeOS.platform() === "win32" ? [] : ["/tmp"]),
    ...(options.extraAllowedRoots ?? []),
  ];
  const resolved: string[] = [];
  for (const root of rawRoots) {
    const abs = NodePath.resolve(root);
    try {
      resolved.push(await NodeFSP.realpath(abs));
    } catch {
      resolved.push(abs);
    }
  }
  return [...new Set(resolved)];
}

async function validateAttachmentPath(
  rawPath: string,
  allowedRoots: ReadonlyArray<string>,
): Promise<DesktopAttachmentDelivery> {
  const trimmed = rawPath.trim();
  if (!trimmed || !NodePath.isAbsolute(trimmed) || isDeviceOrNetworkPath(trimmed)) {
    throw new DesktopMessagingError({
      code: isDeviceOrNetworkPath(trimmed) ? "forbidden_path" : "invalid_input",
      message: isDeviceOrNetworkPath(trimmed)
        ? `Network or device attachment paths are not allowed: ${rawPath}`
        : `Attachment path must be an absolute local path: ${rawPath}`,
    });
  }
  let canonical: string;
  try {
    canonical = await NodeFSP.realpath(trimmed);
  } catch {
    throw new DesktopMessagingError({
      code: "invalid_input",
      message: `Attachment file not found: ${rawPath}`,
    });
  }
  if (!allowedRoots.some((root) => isPathInsideRoot(canonical, root))) {
    throw new DesktopMessagingError({
      code: "forbidden_path",
      message: `Attachment path is outside allowed workspace and temp directories: ${rawPath}`,
    });
  }
  const info = await NodeFSP.lstat(canonical);
  if (!info.isFile()) {
    throw new DesktopMessagingError({
      code: "invalid_input",
      message: `Attachment path must be a regular file: ${rawPath}`,
    });
  }
  if (info.size > MAX_DESKTOP_ATTACHMENT_BYTES) {
    throw new DesktopMessagingError({
      code: "invalid_input",
      message: `Attachment exceeds 25 MiB limit (${info.size} bytes): ${NodePath.basename(canonical)}`,
    });
  }
  const name = NodePath.basename(canonical);
  const ext = NodePath.extname(canonical).toLowerCase();
  return {
    path: canonical,
    name,
    sizeBytes: info.size,
    mimeType:
      MIME_BY_EXTENSION[ext] ?? videoMimeType({ name, mimeType: "" }) ?? "application/octet-stream",
    deliveredAs: "local_file",
  };
}

/**
 * In-process desktop messaging handler for standalone local Context Mode.
 * Validates local attachments, mints a stable `desktop:<uuid>` ref, and invokes
 * the optional notification callback when delivered.
 */
export class LocalDesktopMessaging {
  readonly #options: LocalDesktopMessagingOptions;

  constructor(options: LocalDesktopMessagingOptions) {
    this.#options = options;
  }

  async sendMessage(input: DesktopSendMessageInput): Promise<DesktopSendMessageResult> {
    const text = input.text.trim();
    if (text.length === 0) {
      throw new DesktopMessagingError({
        code: "invalid_input",
        message: "Message text must not be empty.",
      });
    }
    if (text.length > MAX_DESKTOP_MESSAGE_CHARS) {
      throw new DesktopMessagingError({
        code: "invalid_input",
        message: `Message text exceeds ${MAX_DESKTOP_MESSAGE_CHARS} characters.`,
      });
    }
    const replyToRef = input.replyToRef?.trim() || undefined;
    if (replyToRef !== undefined && !isDesktopMessageRef(replyToRef)) {
      throw new DesktopMessagingError({
        code: "unsupported_channel",
        message: `Cannot send to external message ref "${replyToRef}" without an external channel bridge configured.`,
      });
    }

    const rawPaths = input.attach_local_paths ?? [];
    if (rawPaths.length > MAX_DESKTOP_ATTACHMENTS) {
      throw new DesktopMessagingError({
        code: "invalid_input",
        message: `At most ${MAX_DESKTOP_ATTACHMENTS} attachments are allowed per message.`,
      });
    }

    let attachments: DesktopAttachmentDelivery[] | undefined;
    if (rawPaths.length > 0) {
      const allowedRoots = await resolveAllowedRoots(this.#options);
      attachments = [];
      for (const filePath of rawPaths) {
        attachments.push(await validateAttachmentPath(filePath, allowedRoots));
      }
    }

    const ref = `${DESKTOP_REF_PREFIX}${NodeCrypto.randomUUID()}`;
    const deliveredAt = DateTime.formatIso(
      this.#options.nowMs !== undefined
        ? DateTime.makeUnsafe(this.#options.nowMs())
        : DateTime.nowUnsafe(),
    );

    if (this.#options.onMessageDelivered !== undefined) {
      await Promise.resolve(
        this.#options.onMessageDelivered({
          ref,
          text,
          ...(replyToRef === undefined ? {} : { replyToRef }),
          deliveredAt,
          ...(attachments === undefined ? {} : { attachments }),
        }),
      ).catch(() => {});
    }

    return {
      delivered: true,
      ref,
      channel: DESKTOP_CHANNEL,
      deliveredAt,
      ...(replyToRef === undefined ? {} : { replyToRef }),
      ...(attachments === undefined ? {} : { attachments }),
    };
  }

  async react(input: DesktopReactInput): Promise<DesktopReactResult> {
    const targetRef = input.targetRef.trim();
    const emoji = input.emoji.trim();
    if (targetRef.length === 0) {
      throw new DesktopMessagingError({
        code: "invalid_input",
        message: "targetRef must not be empty.",
      });
    }
    if (!isDesktopMessageRef(targetRef)) {
      throw new DesktopMessagingError({
        code: "unsupported_channel",
        message: `Cannot react to external message ref "${targetRef}" without an external channel bridge configured.`,
      });
    }
    if (emoji.length === 0 || emoji.length > 32) {
      throw new DesktopMessagingError({
        code: "invalid_input",
        message: "emoji must be a non-empty reaction.",
      });
    }
    return {
      ok: true,
      targetRef,
      emoji,
      channel: DESKTOP_CHANNEL,
    };
  }
}
