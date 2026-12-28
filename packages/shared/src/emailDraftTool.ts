/** Reads email draft tool calls (Gmail, Outlook) the same way for the server and the chat card. */
export interface DraftToolFields {
  readonly to: ReadonlyArray<string>;
  readonly cc: ReadonlyArray<string>;
  readonly bcc: ReadonlyArray<string>;
  readonly subject: string;
  readonly body: string;
}

/** Which mail connector a finished tool call belongs to, when it created a draft. */
export const createdDraftProvider = (toolName: string | null): "gmail" | "outlook" | null => {
  if (toolName === null) return null;
  if (/gmail/iu.test(toolName) && /create_draft$/iu.test(toolName)) return "gmail";
  return /outlook/iu.test(toolName) && /(draft_email|create_\w*draft)$/iu.test(toolName)
    ? "outlook"
    : null;
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const addressesOf = (value: unknown): string[] => {
  if (!Array.isArray(value)) return [];
  return value.flatMap((entry): string[] => {
    if (typeof entry === "string") return entry.trim() === "" ? [] : [entry.trim()];
    if (!isRecord(entry)) return [];
    const nested = entry.emailAddress;
    const address = entry.email ?? entry.address ?? (isRecord(nested) ? nested.address : undefined);
    return typeof address === "string" && address.trim() !== "" ? [address.trim()] : [];
  });
};

/** Reads the arguments the model gave a draft tool; tolerant of each connector's names. */
export const parseDraftSnapshot = (input: unknown): DraftToolFields | null => {
  if (!isRecord(input)) return null;
  const text = (key: string) => (typeof input[key] === "string" ? input[key] : "");
  const snapshot = {
    to: addressesOf(input.to),
    cc: addressesOf(input.cc),
    bcc: addressesOf(input.bcc),
    subject: text("subject"),
    body: text("body") || text("text_content") || text("htmlBody") || text("comment"),
  };
  const empty =
    snapshot.to.length + snapshot.cc.length + snapshot.bcc.length === 0 &&
    snapshot.subject === "" &&
    snapshot.body === "";
  return empty ? null : snapshot;
};

/** An attachment a draft tool was given: its name, type, and contents or a file reference. */
export interface DraftToolAttachment {
  readonly filename: string;
  readonly mimeType: string;
  /** Base64 contents, or a `sha256:<hex>:<absolute path>` file reference. */
  readonly content: string;
}

/** The attachments a draft tool call was given, in order; files with no contents are skipped. */
export const parseDraftAttachments = (input: unknown): DraftToolAttachment[] => {
  if (!isRecord(input) || !Array.isArray(input.attachments)) return [];
  return input.attachments.flatMap((entry, index): DraftToolAttachment[] => {
    if (!isRecord(entry) || typeof entry.content !== "string" || entry.content === "") return [];
    const reference = parseFileReference(entry.content);
    const named = typeof entry.filename === "string" ? entry.filename.trim() : "";
    const fromPath = reference?.path.split("/").at(-1) ?? "";
    return [
      {
        filename: named || fromPath || `attachment-${index + 1}`,
        mimeType:
          typeof entry.mimeType === "string" && entry.mimeType !== ""
            ? entry.mimeType
            : "application/octet-stream",
        content: entry.content,
      },
    ];
  });
};

/** A `sha256:<64 hex>:<absolute path>` file reference, or null for inline contents. */
export const parseFileReference = (
  content: string,
): { readonly sha256: string; readonly path: string } | null => {
  const found = /^sha256:([0-9a-f]{64}):(\/.+)$/u.exec(content);
  return found?.[1] === undefined || found[2] === undefined
    ? null
    : { sha256: found[1], path: found[2] };
};

const collectIds = (value: unknown, depth: number, ids: string[]): void => {
  if (depth > 6) return;
  if (typeof value === "string") {
    const json = /"id"\s*:\s*"([^"]+)"/u.exec(value)?.[1];
    const line = /(?:^|\n)\s*id:\s*([A-Za-z0-9+/=_-]+)/u.exec(value)?.[1];
    if (json !== undefined) ids.push(json);
    else if (line !== undefined) ids.push(line);
  } else if (Array.isArray(value)) {
    for (const item of value) collectIds(item, depth + 1, ids);
  } else if (isRecord(value)) {
    if (typeof value.id === "string" && value.id !== "") ids.push(value.id);
    for (const item of Object.values(value)) collectIds(item, depth + 1, ids);
  }
};

/** The id of the draft a create-draft tool call made, or null when its result names none. */
export const draftIdFromOutput = (output: unknown): string | null => {
  const ids: string[] = [];
  collectIds(output, 0, ids);
  return ids[0] ?? null;
};

/**
 * The draft a finished tool call made or registered: a Gmail or Outlook create-draft call (id
 * read from its output), or Context's own `email_draft_register` (provider and id in its input).
 */
export const draftFromToolCall = (call: {
  readonly toolName: string | null;
  readonly input: unknown;
  readonly output: unknown;
}): {
  readonly provider: "gmail" | "outlook";
  readonly draftId: string;
  readonly fields: DraftToolFields | null;
} | null => {
  const provider = createdDraftProvider(call.toolName);
  if (provider !== null) {
    const draftId = draftIdFromOutput(call.output);
    return draftId === null ? null : { provider, draftId, fields: parseDraftSnapshot(call.input) };
  }
  if (call.toolName === null || !/email_draft_register$/u.test(call.toolName)) return null;
  if (!isRecord(call.input)) return null;
  const { provider: registered, draftId } = call.input;
  if ((registered !== "gmail" && registered !== "outlook") || typeof draftId !== "string") {
    return null;
  }
  return draftId.trim() === "" ? null : { provider: registered, draftId, fields: null };
};

const GMAIL_HOSTS = new Set(["mail.google.com"]);
const OUTLOOK_HOSTS = new Set(["outlook.office365.com", "outlook.office.com", "outlook.live.com"]);

/**
 * The draft a mail link opens, for the links a connector returns: Gmail's compose `viewUrl` and
 * Outlook's `webLink`. Outlook writes the id in standard base64 where its tools use the URL-safe form.
 */
export const emailDraftFromLink = (
  href: string,
): { readonly provider: "gmail" | "outlook"; readonly draftId: string } | null => {
  let url: URL;
  let query: string;
  try {
    url = new URL(href);
    query = decodeURIComponent(url.hash + url.search);
  } catch {
    return null;
  }
  if (url.protocol !== "https:") return null;
  if (GMAIL_HOSTS.has(url.hostname)) {
    const found = /[#&?]compose=[^&]*?msg-a:([A-Za-z0-9_-]+)/u.exec(query);
    return found?.[1] === undefined ? null : { provider: "gmail", draftId: found[1] };
  }
  if (OUTLOOK_HOSTS.has(url.hostname)) {
    const item = url.searchParams.get("ItemID");
    return item === null || item === ""
      ? null
      : { provider: "outlook", draftId: item.replaceAll("/", "-").replaceAll("+", "_") };
  }
  return null;
};

/**
 * The signature Context ends an email draft with, as the Counsel iOS app does with its mobile
 * signature: the default line (its name linked), the user's own text, or none at all.
 */
export const DEFAULT_EMAIL_SIGNATURE = "Sent via Context Systems";
export const EMAIL_SIGNATURE_LINK_LABEL = "Context Systems";
export const EMAIL_SIGNATURE_LINK_URL = "https://contextsystems.com";

/** The signature to use from the settings, or null when the user chose none. */
export const resolveEmailSignature = (settings: {
  readonly emailSignatureEnabled: boolean;
  readonly emailSignature: string;
}): string | null => {
  if (!settings.emailSignatureEnabled) return null;
  const text = settings.emailSignature.trim();
  return text === "" ? DEFAULT_EMAIL_SIGNATURE : text;
};

const normalizeLines = (text: string) =>
  text
    .replaceAll("\r\n", "\n")
    .split("\n")
    .map((line) => line.trimEnd())
    .join("\n")
    .trim();

/**
 * Splits a draft body into the message and the signature at its end. The signature is found when
 * the body closes with `signature`, or with the default line (drafts made before a custom one).
 */
export const splitEmailSignature = (
  body: string,
  signature: string | null,
): { readonly message: string; readonly signature: string | null } => {
  const normalized = body.replaceAll("\r\n", "\n").replace(/\s+$/u, "");
  const candidates = [signature, DEFAULT_EMAIL_SIGNATURE].filter(
    (value): value is string => value !== null && value.trim() !== "",
  );
  for (const candidate of candidates) {
    const wanted = normalizeLines(candidate);
    const lines = normalized.split("\n").map((line) => line.trimEnd());
    const count = wanted.split("\n").length;
    if (lines.length < count) continue;
    if (lines.slice(-count).join("\n").trim() !== wanted) continue;
    const message = lines.slice(0, -count).join("\n").replace(/\s+$/u, "");
    return { message, signature: wanted };
  }
  return { message: body, signature: null };
};

// How the signature looks in the sent email: small and grey, its "Context Systems" in the
// iOS app's link blue, as the draft card shows it.
const SIGNATURE_STYLE = "font-size:12px;color:#8a8a8a";
const SIGNATURE_LINK_STYLE = "color:#3b82f6";

const escapeHtml = (text: string) =>
  text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");

const linesToHtml = (text: string) => escapeHtml(text).split("\n").join("<br>");

/** The signature as one small grey paragraph, its "Context Systems" linked. */
export const emailSignatureHtml = (signature: string): string => {
  const html = linesToHtml(normalizeLines(signature));
  const label = escapeHtml(EMAIL_SIGNATURE_LINK_LABEL);
  const linked = html.replace(
    label,
    `<a href="${EMAIL_SIGNATURE_LINK_URL}" style="${SIGNATURE_LINK_STYLE}">${label}</a>`,
  );
  return `<p style="${SIGNATURE_STYLE}">${linked}</p>`;
};

/**
 * The plain-text body as the email's HTML: escaped, a paragraph per blank-line block and a
 * line break per newline, with a closing signature (the default, or `signature`) drawn small,
 * grey and linked. Plain text can't carry the link, so a draft needs this HTML alongside it.
 */
export const emailBodyHtml = (body: string, signature: string | null): string => {
  const split = splitEmailSignature(body, signature);
  const paragraphs = split.message
    .replaceAll("\r\n", "\n")
    .split(/\n[ \t]*\n/u)
    .filter((block) => block.trim() !== "")
    .map((block) => `<p>${linesToHtml(block.replace(/^\n+|\n+$/gu, ""))}</p>`);
  if (split.signature !== null) paragraphs.push(emailSignatureHtml(split.signature));
  return paragraphs.join("");
};
