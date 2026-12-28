/**
 * Desktop only: Context's own copy of each file attached to an email draft it tracks. Gmail drops
 * a draft's attachments on any edit and the connector can't hand them back, so saving a draft
 * with attachments makes it again from these copies.
 */
import type { EmailDraftAttachment } from "@t3tools/contracts/emailDraft";
import { parseFileReference, type DraftToolAttachment } from "@t3tools/shared/emailDraftTool";
import * as Effect from "effect/Effect";
import type * as FileSystem from "effect/FileSystem";
import type * as Path from "effect/Path";

/** Where a draft's copies live: one folder per draft, under the server's cache. */
export const draftAttachmentsDir = (
  path: Path.Path,
  cacheDir: string,
  provider: string,
  draftId: string,
) => path.join(cacheDir, "email-draft-attachments", provider, encodeURIComponent(draftId));

/** The parent of every draft's folder: the only place a headless save may read files from. */
export const attachmentsRoot = (path: Path.Path, cacheDir: string) =>
  path.join(cacheDir, "email-draft-attachments");

/** A file name safe to write: no folders, no control characters, never empty. */
export const safeFileName = (name: string, index: number) => {
  const cleaned = name
    .replaceAll(/[/\\:\u0000-\u001f]/gu, "_")
    .replace(/^\.+/u, "")
    .trim();
  return `${index}-${cleaned === "" ? "attachment" : cleaned}`;
};

const decodeBase64 = (content: string): Uint8Array | null => {
  try {
    const binary = atob(content.replaceAll(/\s/gu, ""));
    return Uint8Array.from(binary, (char) => char.charCodeAt(0));
  } catch {
    return null;
  }
};

/**
 * Copies each attachment a draft was made with into its folder: inline contents are decoded, a
 * file reference is copied from its path. A file that can't be copied is listed as not cached,
 * so the card knows saving it here would drop it.
 */
export const cacheDraftAttachments = Effect.fn("ContextEmailDraftAttachments.cache")(function* (
  fileSystem: FileSystem.FileSystem,
  path: Path.Path,
  dir: string,
  attachments: ReadonlyArray<DraftToolAttachment>,
) {
  if (attachments.length === 0) return [];
  yield* fileSystem.makeDirectory(dir, { recursive: true });
  return yield* Effect.forEach(attachments, (attachment, index) =>
    Effect.gen(function* () {
      const reference = parseFileReference(attachment.content);
      const bytes =
        reference === null
          ? decodeBase64(attachment.content)
          : yield* fileSystem
              .readFile(reference.path)
              .pipe(Effect.orElseSucceed((): Uint8Array | null => null));
      const missing: EmailDraftAttachment = {
        filename: attachment.filename,
        mimeType: attachment.mimeType,
        size: 0,
        cached: false,
      };
      if (bytes === null) return missing;
      const written = yield* fileSystem
        .writeFile(path.join(dir, safeFileName(attachment.filename, index)), bytes)
        .pipe(
          Effect.as(true),
          Effect.orElseSucceed(() => false),
        );
      return written ? { ...missing, size: bytes.byteLength, cached: true } : missing;
    }),
  );
});

export interface CachedAttachmentFile {
  readonly filename: string;
  readonly mimeType: string;
  /** A `sha256:<hex>:<path>` reference to the copy, for a draft tool's `content`. */
  readonly reference: string;
}

const sha256Hex = (bytes: Uint8Array) =>
  Effect.promise(() => crypto.subtle.digest("SHA-256", bytes)).pipe(
    Effect.map((digest) =>
      Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join(""),
    ),
  );

/** The copies of a draft's attachments as file references, or null if any copy is missing. */
export const cachedAttachmentFiles = Effect.fn("ContextEmailDraftAttachments.files")(function* (
  fileSystem: FileSystem.FileSystem,
  path: Path.Path,
  dir: string,
  attachments: ReadonlyArray<EmailDraftAttachment>,
) {
  const files: CachedAttachmentFile[] = [];
  for (const [index, attachment] of attachments.entries()) {
    if (!attachment.cached) return null;
    const file = path.join(dir, safeFileName(attachment.filename, index));
    const bytes = yield* fileSystem
      .readFile(file)
      .pipe(Effect.orElseSucceed((): Uint8Array | null => null));
    if (bytes === null) return null;
    files.push({
      filename: attachment.filename,
      mimeType: attachment.mimeType,
      reference: `sha256:${yield* sha256Hex(bytes)}:${file}`,
    });
  }
  return files;
});
