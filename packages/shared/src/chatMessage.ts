/**
 * Pure helpers for Context's held Slack and Teams messages: finding a proposal in a thread's tool
 * calls, and the words its card shows, after the Counsel iOS outbox (OutboxMessageView.swift).
 */

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const parseMaybeJson = (value: unknown): unknown => {
  if (typeof value !== "string") return value;
  try {
    return JSON.parse(value);
  } catch {
    return value;
  }
};

/** Finds the proposal's `id` in a tool result, through MCP content parts and JSON text. */
const findId = (value: unknown, depth: number): string | null => {
  if (depth > 5) return null;
  const parsed = parseMaybeJson(value);
  if (Array.isArray(parsed)) {
    for (const item of parsed) {
      const found = findId(item, depth + 1);
      if (found !== null) return found;
    }
    return null;
  }
  if (!isRecord(parsed)) return null;
  if (typeof parsed.id === "string" && parsed.id !== "" && typeof parsed.status === "string") {
    return parsed.id;
  }
  if (typeof parsed.id === "string" && parsed.id !== "" && parsed.kind === "chat-message") {
    return parsed.id;
  }
  for (const key of ["structuredContent", "content", "text", "result", "output"]) {
    if (key in parsed) {
      const found = findId(parsed[key], depth + 1);
      if (found !== null) return found;
    }
  }
  return null;
};

/** The held message a finished `chat_message_propose` call made, or null. */
export function chatMessageFromToolCall(call: {
  readonly toolName: string | null | undefined;
  readonly output: unknown;
}): { readonly id: string } | null {
  if (!call.toolName || !/chat_message_propose$/u.test(call.toolName)) return null;
  const id = findId(call.output, 0);
  return id === null ? null : { id };
}

export type ChatPlatform = "slack" | "teams";
export type ChatKind = "channel" | "dm" | "group_dm" | "thread_reply";

export interface ChatTargetLike {
  readonly platform: ChatPlatform;
  readonly kind: ChatKind;
  readonly destination: {
    readonly name: string;
    readonly isPrivate: boolean;
  };
  readonly fields: { readonly broadcast: boolean };
}

export const chatPlatformName = (platform: ChatPlatform) =>
  platform === "slack" ? "Slack" : "Microsoft Teams";

/**
 * The name the user knows it by, as iOS shows it: `#acme-deal` for a Slack channel (never
 * "channel #acme-deal"), the person or group for a DM, the channel's own name on Teams.
 */
export function chatTargetName(target: ChatTargetLike): string {
  const raw = target.destination.name.trim();
  const name = raw.replace(/^(private )?channel\s+/iu, "");
  if (name === "") return chatPlatformName(target.platform);
  const isChannel = target.kind === "channel" || target.kind === "thread_reply";
  if (target.platform === "slack" && isChannel && !name.startsWith("#")) return `#${name}`;
  return name;
}

/** What kind of message it is, under the name, as iOS words it. */
export function chatTargetDetail(target: ChatTargetLike): string {
  if (target.kind === "thread_reply") {
    // Teams channel replies can't also go to the channel; only Slack's can.
    return target.platform === "slack" && target.fields.broadcast
      ? "Reply in thread and channel"
      : "Reply in a thread";
  }
  if (target.kind === "dm") return "Direct message";
  if (target.kind === "group_dm") return "Group message";
  return target.destination.isPrivate ? "Private channel" : "New message";
}

/** Whether the card offers "Also post to the channel": a Slack thread reply only. */
export const chatOffersBroadcast = (target: Pick<ChatTargetLike, "platform" | "kind">) =>
  target.platform === "slack" && target.kind === "thread_reply";

/**
 * Who outside the firm will read it: a shared channel, or any DM/group member or @mention marked
 * external. Empty when everyone is known to be inside.
 */
export function chatOutsideReaders(message: {
  readonly destination: {
    readonly isExternal: boolean;
    readonly name: string;
    readonly people: ReadonlyArray<{ readonly name: string; readonly external: boolean }>;
  };
  readonly mentions: ReadonlyArray<{ readonly name: string; readonly external: boolean }>;
}): string[] {
  const names = [
    ...(message.destination.isExternal ? [message.destination.name] : []),
    ...message.destination.people.filter((p) => p.external).map((p) => p.name),
    ...message.mentions.filter((p) => p.external).map((p) => p.name),
  ];
  return [...new Set(names)];
}

/** Slack's `<@U123>` mentions, shown as `@Name` when the name is known. */
export function chatDisplayText(
  text: string,
  mentions: ReadonlyArray<{ readonly id: string; readonly name: string }>,
): string {
  return text.replace(/<@([A-Z0-9]+)(?:\|[^>]*)?>/gu, (whole, id: string) => {
    const person = mentions.find((m) => m.id === id);
    return person === undefined ? whole : `@${person.name}`;
  });
}

const escapeRegExp = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");

/**
 * The reverse of `chatDisplayText` for Slack: `@Name` for a known mention goes back to `<@ID>`,
 * longest names first so "@Ann Lee" isn't caught as "@Ann". Teams text is left as written.
 */
export function chatStoredText(
  platform: ChatPlatform,
  text: string,
  mentions: ReadonlyArray<{ readonly id: string; readonly name: string }>,
): string {
  if (platform !== "slack") return text;
  let out = text;
  const named = mentions.filter((m) => m.name.trim() !== "" && /^[A-Z0-9]+$/u.test(m.id));
  for (const person of [...named].sort((a, b) => b.name.length - a.name.length)) {
    out = out.replace(
      new RegExp(`(^|[^\\w<])@${escapeRegExp(person.name)}(?![\\w])`, "gu"),
      (_whole, before: string) => `${before}<@${person.id}>`,
    );
  }
  return out;
}

/**
 * Where `@Name` stands in the text as shown, in order: the runs the card highlights. Matched as
 * `chatStoredText` does, so a highlight is a real mention and one typed over stops being one.
 */
export function chatMentionRanges(
  text: string,
  mentions: ReadonlyArray<{ readonly name: string }>,
): Array<{ readonly start: number; readonly end: number }> {
  const names = mentions.map((m) => m.name).filter((name) => name.trim() !== "");
  if (names.length === 0) return [];
  const any = names
    .sort((a, b) => b.length - a.length)
    .map(escapeRegExp)
    .join("|");
  return [...text.matchAll(new RegExp(`(?<![\\w<])@(?:${any})(?![\\w])`, "gu"))].map((match) => ({
    start: match.index,
    end: match.index + match[0].length,
  }));
}

const MAX_MENTION_QUERY = 30;

/**
 * The `@…` being typed just before the caret, or null: the `@` must start a word, and what follows
 * it must be one word and not a mention already.
 */
export function chatPendingMention(
  text: string,
  caret: number,
  ranges: ReadonlyArray<{ readonly start: number; readonly end: number }>,
): { readonly start: number; readonly query: string } | null {
  const query = /(?:^|[\s(["])@([^\s@]*)$/u.exec(text.slice(0, caret))?.[1];
  if (query === undefined || query.length > MAX_MENTION_QUERY) return null;
  const start = caret - query.length - 1;
  return ranges.some((range) => start >= range.start && start < range.end)
    ? null
    : { start, query };
}

/**
 * The people a message can mention, each under a name of their own: the card turns names back into
 * ids, so a second Sam Lee is "Sam Lee (2)". Those in `named` keep the names they were given.
 */
export function chatMentionNames<Person extends { readonly id: string; readonly name: string }>(
  named: ReadonlyArray<Person>,
  others: ReadonlyArray<Person>,
): ReadonlyArray<Person> {
  const all = [...named];
  for (const person of others) {
    if (all.some(({ id }) => id === person.id)) continue;
    let name = person.name;
    for (let n = 2; all.some((other) => other.name === name); n += 1) {
      name = `${person.name} (${n})`;
    }
    all.push(name === person.name ? person : { ...person, name });
  }
  return all;
}
