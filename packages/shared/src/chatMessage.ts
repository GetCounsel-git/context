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

/** Someone (`@`) or a channel (`#`) a message names, under the name it is shown by. */
export interface ChatTag {
  readonly id: string;
  readonly name: string;
  /** `@` when unset. */
  readonly sign?: ChatTagSign;
}
export type ChatTagSign = "@" | "#";

const signOf = (tag: Pick<ChatTag, "sign">): ChatTagSign => tag.sign ?? "@";

/** Slack's `<@U123>` and `<#C123>`, shown as `@Name` and `#channel` when the name is known. */
export function chatDisplayText(text: string, tags: ReadonlyArray<ChatTag>): string {
  return text.replace(
    /<([@#])([A-Z0-9]+)(?:\|[^>]*)?>/gu,
    (whole, sign: ChatTagSign, id: string) => {
      const tag = tags.find((other) => signOf(other) === sign && other.id === id);
      return tag === undefined ? whole : `${sign}${tag.name}`;
    },
  );
}

const escapeRegExp = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");

/** A tag as shown, standing on its own: `#deal` is not the start of `#deal-team`. */
const tagPattern = (tag: Pick<ChatTag, "name" | "sign">) =>
  `(?<![\\w<])${signOf(tag)}${escapeRegExp(tag.name)}${signOf(tag) === "#" ? "(?![\\p{L}\\p{N}_-])" : "(?![\\w])"}`;

/** Longest names first, so "@Ann Lee" isn't caught as "@Ann". */
const byLength = <Tag extends Pick<ChatTag, "name">>(tags: ReadonlyArray<Tag>) =>
  tags.filter((tag) => tag.name.trim() !== "").sort((a, b) => b.name.length - a.name.length);

/**
 * The reverse of `chatDisplayText` for Slack: a known `@Name` or `#channel` goes back to `<@ID>` or
 * `<#ID>`. Teams text is left as written.
 */
export function chatStoredText(
  platform: ChatPlatform,
  text: string,
  tags: ReadonlyArray<ChatTag>,
): string {
  if (platform !== "slack") return text;
  let out = text;
  for (const tag of byLength(tags)) {
    if (!/^[A-Z0-9]+$/u.test(tag.id)) continue;
    out = out.replace(new RegExp(tagPattern(tag), "gu"), () => `<${signOf(tag)}${tag.id}>`);
  }
  return out;
}

/**
 * Where `@Name` and `#channel` stand in the text as shown, in order: the runs the card highlights.
 * Matched as `chatStoredText` does, so a highlight is a real tag and one typed over stops being one.
 */
export function chatTagRanges(
  text: string,
  tags: ReadonlyArray<Pick<ChatTag, "name" | "sign">>,
): Array<{ readonly start: number; readonly end: number }> {
  const any = byLength(tags).map(tagPattern).join("|");
  if (any === "") return [];
  return [...text.matchAll(new RegExp(any, "gu"))].map((match) => ({
    start: match.index,
    end: match.index + match[0].length,
  }));
}

const MAX_TAG_QUERY = 30;

/**
 * The `@…` or `#…` being typed just before the caret, or null: the sign must start a word, and what
 * follows it must be one word and not a tag already.
 */
export function chatPendingTag(
  text: string,
  caret: number,
  ranges: ReadonlyArray<{ readonly start: number; readonly end: number }>,
): { readonly start: number; readonly sign: ChatTagSign; readonly query: string } | null {
  const [, sign, query] = /(?:^|[\s(["])([@#])([^\s@#]*)$/u.exec(text.slice(0, caret)) ?? [];
  if (query === undefined || query.length > MAX_TAG_QUERY) return null;
  const start = caret - query.length - 1;
  return ranges.some((range) => start >= range.start && start < range.end)
    ? null
    : { start, sign: sign === "#" ? "#" : "@", query };
}

/**
 * The tags a message can hold, each under a name of its own: the card turns names back into ids, so
 * a second Sam Lee is "Sam Lee (2)". Those in `named` keep the names they were given.
 */
export function chatTagNames(
  named: ReadonlyArray<ChatTag>,
  others: ReadonlyArray<ChatTag>,
): ReadonlyArray<ChatTag> {
  const all = [...named];
  for (const tag of others) {
    const alike = all.filter((other) => signOf(other) === signOf(tag));
    if (alike.some(({ id }) => id === tag.id)) continue;
    let name = tag.name;
    for (let n = 2; alike.some((other) => other.name === name); n += 1) {
      name = `${tag.name} (${n})`;
    }
    all.push(name === tag.name ? tag : { ...tag, name });
  }
  return all;
}
