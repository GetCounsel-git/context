import {
  assistantCitationsToPlainText,
  collectAssistantCitations,
  splitsSurrogatePair,
} from "@t3tools/shared/assistantCitations";
import { GITHUB_ALERT_MARKER } from "@t3tools/shared/markdownGithubAlerts";
import { scriptNumber } from "@t3tools/shared/scriptNumber";
import { parseThreadLinkHref } from "@t3tools/shared/threadLinks";
import {
  isAttachmentOnlyBootstrapPrompt,
  replaceComposerContextReferences,
} from "@t3tools/shared/composerContextReferences";
import { composerModelMentionsToPlainText } from "@t3tools/client-runtime/composer-model-mentions";
import type { Nodes } from "hast";

import { renderCodexDirectivesForCopy } from "~/markdown/markdownText";
import { isEscapedAlertQuote, isMarkdownHardBreak, markdownTree } from "~/markdown/wordsHast";

import { withoutReplyReference } from "./replyContext.logic";
import { timelineRowHistoryEndOrdinal, type MessagesTimelineRow } from "./MessagesTimeline.logic";

export type KnowsModel = (instanceId: string, model: string) => boolean;

interface ModelChips {
  /** Read on the first mention, so a text without one never asks for the catalog. */
  readonly catalog: () => KnowsModel;
  knowsModel?: KnowsModel;
  /** The last block of a cut text. Text past the cut can still lengthen its last word, or make it a heading, code or a link. */
  readonly unfinished: Nodes | undefined;
  /** A `[` came earlier in this block of a cut text. A definition past the cut can make what follows it a link's label. */
  bracketed?: boolean;
}

// The elements whose text ChatMarkdown turns into chips, outside code and links.
const CHIP_PARENTS = new Set(["p", "li", "th", "td"]);

export interface TimelineMinimapItem {
  readonly id: string;
  readonly rowIndex: number;
  /**
   * Last timeline row index owned by this mark (`-1` when unloaded).
   * For a joined Context user+reply pair this is the reply row; for standalone marks it equals
   * `rowIndex`; for non-threaded timelines it runs through the last row before the next prompt.
   */
  readonly endRowIndex?: number;
  /**
   * Message id to flash after jumping to this mark (a joined reply id, or an unloaded thread's
   * reply id). Absent when the mark should flash `id` itself.
   */
  readonly flashMessageId?: string;
  /**
   * Context message-thread root whose status (`unread`, running job, `news`) this mark carries,
   * or `null` when a detached reply mark further down carries that thread's status instead.
   * Absent on non-threaded timelines (where `id` is the turn's message id).
   */
  readonly threadRootId?: string | null;
  readonly userText: string | null;
  readonly assistantText: string | null;
  /** True when the assistant started this thread itself, without a user message. */
  readonly fromAssistant?: true;
}

interface TimelineMinimapThreadRoot {
  readonly rootId: string;
  readonly unloadedRoot?: boolean;
  readonly unloadedOrdinal?: number;
  readonly unloadedExcerpt?: string;
  readonly firstReplyId?: string | null;
  readonly replies?: ReadonlySet<string>;
  readonly workers: ReadonlySet<string>;
  readonly latestReply?: { readonly text: string };
}

interface TimelineMinimapThreadRoots {
  readonly roots: ReadonlyMap<string, TimelineMinimapThreadRoot>;
  readonly isUnread: (rootId: string) => boolean;
  readonly mainReplyRoot: (messageId: string) => string | null;
  readonly joined?: ReadonlySet<string>;
  /** Set when the chat shows every message of a thread, so each has a mark. */
  readonly inline?: boolean;
  readonly statusRoot?: (messageId: string) => string | null;
  readonly origin?: (messageId: string) => { readonly excerpt: string } | null;
}

export function deriveTimelineMinimapItems(
  rows: ReadonlyArray<MessagesTimelineRow>,
  threads?: TimelineMinimapThreadRoots | null,
): TimelineMinimapItem[] {
  if (!threads) {
    const items: TimelineMinimapItem[] = [];
    for (let index = 0; index < rows.length; index += 1) {
      const row = rows[index];
      if (row?.kind !== "message" || row.message.role !== "user") {
        continue;
      }
      items.push({
        id: row.id,
        rowIndex: index,
        userText: isAttachmentOnlyBootstrapPrompt(row.message.text) ? "" : row.message.text,
        assistantText: resolveFinalAssistantTextForTurn(rows, index),
      });
    }
    return items.map((item, index) => ({
      ...item,
      endRowIndex: (items[index + 1]?.rowIndex ?? rows.length) - 1,
    }));
  }

  const loadedRowIndexById = new Map<string, number>();
  const loadedUserTextById = new Map<string, string>();
  const loadedMainReplyByRoot = new Map<
    string,
    {
      readonly id: string;
      readonly rowIndex: number;
      readonly text: string | null;
      readonly joined: boolean;
    }
  >();
  for (let index = 0; index < rows.length; index += 1) {
    const row = rows[index];
    if (row?.kind !== "message") continue;
    loadedRowIndexById.set(row.id, index);
    if (row.message.role === "user") {
      loadedUserTextById.set(
        row.id,
        isAttachmentOnlyBootstrapPrompt(row.message.text)
          ? ""
          : withoutReplyReference(row.message, row.message.text),
      );
      continue;
    }
    if (row.message.role === "assistant") {
      const rootId = threads.mainReplyRoot(row.message.id);
      if (rootId !== null) {
        loadedMainReplyByRoot.set(rootId, {
          id: row.id,
          rowIndex: index,
          text: /\S/.test(row.message.text) ? row.message.text : null,
          joined: rootId !== row.id && threads.joined?.has(row.id) === true,
        });
      }
    }
  }

  // Emit loaded marks in strict row order so highlight ranges stay contiguous and clicks always
  // scroll in the direction of the clicked mark.
  const loadedEntries: Array<{
    readonly ordinal: number | undefined;
    readonly item: TimelineMinimapItem;
  }> = [];
  for (let index = 0; index < rows.length; index += 1) {
    const row = rows[index];
    if (row?.kind !== "message") continue;
    const ordinal = timelineRowHistoryEndOrdinal(row);
    if (threads.inline) {
      if (row.message.role === "system") continue;
      const fromUser = row.message.role === "user";
      const text = /\S/.test(row.message.text) ? row.message.text : null;
      const threadRootId = threads.statusRoot?.(row.id) ?? null;
      const above = loadedEntries.at(-1);
      if (!fromUser && above && threads.joined?.has(row.id)) {
        // An answer right under its message shares that message's mark.
        loadedEntries[loadedEntries.length - 1] = {
          ordinal: above.ordinal ?? ordinal,
          item: {
            ...above.item,
            endRowIndex: index,
            flashMessageId: row.id,
            threadRootId,
            assistantText: text,
          },
        };
        continue;
      }
      const quoted = fromUser ? null : threads.origin?.(row.id)?.excerpt || null;
      loadedEntries.push({
        ordinal,
        item: {
          id: row.id,
          rowIndex: index,
          endRowIndex: index,
          threadRootId,
          userText: fromUser ? (loadedUserTextById.get(row.id) ?? "") : quoted,
          assistantText: fromUser ? null : text,
          ...(fromUser || quoted !== null ? {} : { fromAssistant: true as const }),
        },
      });
      continue;
    }
    if (row.message.role === "user") {
      const reply = loadedMainReplyByRoot.get(row.id);
      const userText = loadedUserTextById.get(row.id) ?? "";
      if (reply && !reply.joined) {
        // The answer sits further down as its own mark, which carries the thread's live status.
        loadedEntries.push({
          ordinal,
          item: {
            id: row.id,
            rowIndex: index,
            endRowIndex: index,
            threadRootId: null,
            userText,
            assistantText: null,
          },
        });
      } else {
        loadedEntries.push({
          ordinal:
            ordinal ??
            (reply?.joined && rows[reply.rowIndex]
              ? timelineRowHistoryEndOrdinal(rows[reply.rowIndex]!)
              : undefined),
          item: {
            id: row.id,
            rowIndex: index,
            endRowIndex: reply?.joined ? reply.rowIndex : index,
            ...(reply?.joined ? { flashMessageId: reply.id } : {}),
            threadRootId: row.id,
            userText,
            assistantText: reply?.text ?? null,
          },
        });
      }
      continue;
    }
    if (row.message.role === "assistant") {
      const rootId = threads.mainReplyRoot(row.message.id);
      if (rootId === null) continue;
      if (rootId === row.id) {
        loadedEntries.push({
          ordinal,
          item: {
            id: row.id,
            rowIndex: index,
            endRowIndex: index,
            threadRootId: row.id,
            userText: null,
            assistantText: /\S/.test(row.message.text) ? row.message.text : null,
            fromAssistant: true,
          },
        });
        continue;
      }
      // Joined replies share the mark of the user message sitting directly above them.
      if (threads.joined?.has(row.id) === true && loadedRowIndexById.has(rootId)) {
        continue;
      }
      loadedEntries.push({
        ordinal,
        item: {
          id: row.id,
          rowIndex: index,
          endRowIndex: index,
          threadRootId: rootId,
          userText:
            loadedUserTextById.get(rootId) ?? threads.roots.get(rootId)?.unloadedExcerpt ?? null,
          assistantText: /\S/.test(row.message.text) ? row.message.text : null,
        },
      });
    }
  }

  const loadedRootIds = new Set(loadedEntries.map((entry) => entry.item.threadRootId));
  // Only roots with no loaded mark to carry their status remain unloaded; place them by history
  // ordinal so unloaded marks in internal gaps stay in chronological order relative to
  // disjoint loaded pages.
  const unloadedEntries = [...threads.roots.values()]
    .filter(
      (root) =>
        root.unloadedRoot === true &&
        !loadedRootIds.has(root.rootId) &&
        (threads.isUnread(root.rootId) || root.workers.size > 0),
    )
    .toSorted(
      (a, b) =>
        (a.unloadedOrdinal ?? Number.NEGATIVE_INFINITY) -
        (b.unloadedOrdinal ?? Number.NEGATIVE_INFINITY),
    )
    .map((root) => {
      // Server-indexed assistant roots record themselves as their own first reply.
      const fromAssistant = root.unloadedOrdinal !== undefined && root.firstReplyId === root.rootId;
      const replyId = root.firstReplyId ?? (root.replies ? [...root.replies][0] : undefined);
      const flash = replyId && replyId !== root.rootId ? { flashMessageId: replyId } : {};
      const item: TimelineMinimapItem = fromAssistant
        ? {
            id: root.rootId,
            rowIndex: -1,
            endRowIndex: -1,
            ...flash,
            threadRootId: root.rootId,
            userText: null,
            assistantText: root.unloadedExcerpt ?? root.latestReply?.text ?? null,
            fromAssistant: true,
          }
        : {
            id: root.rootId,
            rowIndex: -1,
            endRowIndex: -1,
            ...flash,
            threadRootId: root.rootId,
            userText: root.unloadedExcerpt ?? null,
            assistantText: root.latestReply?.text ?? null,
          };
      return { ordinal: root.unloadedOrdinal, item };
    });

  if (unloadedEntries.length === 0) {
    return loadedEntries.map((entry) => entry.item);
  }
  const merged: TimelineMinimapItem[] = [];
  let unloadedCursor = 0;
  for (const entry of loadedEntries) {
    while (
      unloadedCursor < unloadedEntries.length &&
      (unloadedEntries[unloadedCursor]!.ordinal === undefined ||
        (entry.ordinal !== undefined && unloadedEntries[unloadedCursor]!.ordinal! < entry.ordinal))
    ) {
      merged.push(unloadedEntries[unloadedCursor]!.item);
      unloadedCursor += 1;
    }
    merged.push(entry.item);
  }
  while (unloadedCursor < unloadedEntries.length) {
    merged.push(unloadedEntries[unloadedCursor]!.item);
    unloadedCursor += 1;
  }
  return merged;
}

function resolveFinalAssistantTextForTurn(
  rows: ReadonlyArray<MessagesTimelineRow>,
  userRowIndex: number,
) {
  let finalAssistantText: string | null = null;
  for (let index = userRowIndex + 1; index < rows.length; index += 1) {
    const row = rows[index];
    if (row?.kind !== "message") {
      continue;
    }
    if (row.message.role === "user") {
      break;
    }
    if (row.message.role === "assistant" && /\S/.test(row.message.text)) {
      finalAssistantText = row.message.text;
    }
  }
  return finalAssistantText;
}

// Elements whose children run together; every other element is separated by a space.
// A tight list item holds its text bare, without the paragraph a loose one wraps it in.
const INLINE_PARENTS = new Set([
  "p",
  "li",
  "h1",
  "h2",
  "h3",
  "h4",
  "h5",
  "h6",
  "td",
  "th",
  "em",
  "strong",
  "del",
  "a",
  "code",
  "span",
  "sup",
  "sub",
  // Inline raw HTML the chat keeps.
  "b",
  "i",
  "s",
  "strike",
  "ins",
  "kbd",
  "q",
  "samp",
  "tt",
  "var",
  // Raw HTML blocks that hold one run of text, like a paragraph.
  "summary",
  "dt",
  "dd",
  // Inline raw HTML the chat unwraps to its text.
  "u",
  "mark",
  "small",
  "big",
  "abbr",
  "cite",
  "dfn",
  "font",
  "time",
]);

// Blocks stay apart even inside an element whose inline children run together, like paragraphs in a dd.
const BLOCK_CHILDREN = new Set([
  "p",
  "div",
  "pre",
  "blockquote",
  "ul",
  "ol",
  "dl",
  "table",
  "details",
  "h1",
  "h2",
  "h3",
  "h4",
  "h5",
  "h6",
]);

function isInlineImage(node: Nodes | undefined): boolean {
  if (node?.type !== "element") return false;
  if (node.tagName === "img") return true;
  if (node.tagName !== "a") return false;
  const children = node.children.filter(
    (child) => child.type !== "text" || child.value.trim() !== "",
  );
  const child = children[0];
  return children.length === 1 && child?.type === "element" && child.tagName === "img";
}

// Labels of neighbouring badge images get a space; an empty image neither adds nor breaks one.
function inlineChildrenText(
  children: ReadonlyArray<Nodes>,
  chips: ModelChips | undefined,
  chipped: boolean,
): string {
  let text = "";
  let afterLabeledImage = false;
  for (const child of children) {
    const value = markdownNodeText(child, chips, chipped);
    if (child.type === "element" && BLOCK_CHILDREN.has(child.tagName)) {
      text += ` ${value} `;
      afterLabeledImage = false;
      continue;
    }
    const image = isInlineImage(child);
    if (image && value === "") continue;
    text += image && afterLabeledImage ? ` ${value}` : value;
    afterLabeledImage = image;
  }
  return text;
}

// `chipped` text is where the message shows a known model as a chip; it reads as the model's slug.
function markdownNodeText(node: Nodes, chips?: ModelChips, chipped = false): string {
  if (node.type === "text") {
    if (!chips || !chipped) return node.value;
    const { value } = node;
    const cut = chips.unfinished !== undefined;
    const bracketed = chips.bracketed;
    if (cut) chips.bracketed ||= value.includes("[");
    return composerModelMentionsToPlainText(value, (_source, { instanceId, model, start }) =>
      !bracketed &&
      !(cut && value.lastIndexOf("[", start) !== -1) &&
      (chips.knowsModel ??= chips.catalog())(instanceId, model)
        ? model
        : undefined,
    );
  }
  if (node.type === "element" && node.tagName === "br") return " ";
  if (node.type === "element" && node.tagName === "img") return String(node.properties.alt ?? "");
  if (node.type === "element" && node.tagName === "input" && node.properties.type === "checkbox") {
    return node.properties.checked ? "[x]" : "[ ]";
  }
  if (node.type !== "element" && node.type !== "root") return "";
  // Footnote markers and the footnote list are not part of the message's prose.
  if (
    node.type === "element" &&
    (node.properties.dataFootnotes !== undefined || node.properties.dataFootnoteRef !== undefined)
  )
    return "";
  if (node.type === "element" && node.tagName === "blockquote") {
    // A GitHub alert's marker shows as the callout's label, as wordsHast reads it, not as text.
    const paragraph = node.children.find((child) => child.type === "element");
    const first = paragraph?.type === "element" && paragraph.tagName === "p" ? paragraph : null;
    const opening = first?.children[0];
    const alert = opening?.type === "text" ? GITHUB_ALERT_MARKER.exec(opening.value) : null;
    if (
      opening?.type === "text" &&
      alert &&
      !isEscapedAlertQuote(node) &&
      (alert[0].endsWith("\n") ||
        first?.children.length === 1 ||
        isMarkdownHardBreak(first?.children[1]))
    ) {
      opening.value = opening.value.slice(alert[0].length);
    }
  }
  const inside = node === chips?.unfinished ? undefined : chips;
  const chipsText =
    node.type === "element" &&
    (CHIP_PARENTS.has(node.tagName) ||
      (chipped && node.tagName !== "code" && node.tagName !== "a"));
  if (inside && node.type === "element" && CHIP_PARENTS.has(node.tagName)) inside.bracketed = false;
  const text =
    node.type === "element" && INLINE_PARENTS.has(node.tagName)
      ? inlineChildrenText(node.children, inside, chipsText)
      : node.children.map((child) => markdownNodeText(child, inside, chipsText)).join(" ");
  // Like copied text: 10<sup>6</sup> is not 106.
  if (node.type === "element" && node.children.every((child) => child.type === "text")) {
    const scripted = scriptNumber(node.tagName, text);
    if (scripted !== null) return scripted;
  }
  // A thread autolink's only text is its URL.
  return node.type === "element" && node.tagName === "a" && parseThreadLinkHref(text) !== null
    ? "a thread"
    : text;
}

/** Markdown as one line of the text it renders, without markup or link targets. */
export function markdownPlainText(
  markdown: string,
  options?: { escapeHtml?: boolean; singleTilde?: boolean },
): string {
  return markdownNodeText(markdownTree(renderCodexDirectivesForCopy(markdown), options))
    .replace(/\s+/g, " ")
    .trim();
}

// The tooltip shows a few lines; bound parsing work for long messages and streaming responses.
export function markdownMinimapPreview(
  markdown: string | null,
  catalog: (() => KnowsModel) | undefined,
  options?: { escapeHtml?: boolean; singleTilde?: boolean },
) {
  if (markdown === null) return null;
  const end = splitsSurrogatePair(markdown, 1_500) ? 1_499 : 1_500;
  const tree = markdownTree(renderCodexDirectivesForCopy(markdown.slice(0, end)), options);
  const unfinished =
    markdown.length > end
      ? tree.children.findLast(
          (child) => child.type === "element" && child.properties.dataFootnotes === undefined,
        )
      : undefined;
  const compact = markdownNodeText(tree, catalog && { catalog, unfinished })
    .replace(/\s+/g, " ")
    .trim();
  return compact.length > 0 ? compact : null;
}

// Quote and chip text is literal, so Markdown sees each as a character the message lacks.
function userMessagePreview(text: string, catalog: (() => KnowsModel) | undefined) {
  const hidden = new Map<string, string>();
  let code = 0xe000;
  const hide = (literal: string) => {
    while (text.includes(String.fromCharCode(code))) code += 1;
    hidden.set(String.fromCharCode(code), literal.replace(/\s+/g, " ").trim());
    return String.fromCharCode(code++);
  };
  let markdown = replaceComposerContextReferences(text, (reference) => hide(reference.label));
  for (const { source } of collectAssistantCitations(markdown))
    markdown = markdown.replace(source, () => hide(assistantCitationsToPlainText(source)));
  const preview = markdownMinimapPreview(markdown, catalog, {
    escapeHtml: true,
    singleTilde: false,
  });
  const line = preview?.replace(/[\uE000-\uF8FF]/g, (token) => hidden.get(token) ?? token);
  return line ? line.slice(0, splitsSurrogatePair(line, 1_500) ? 1_499 : 1_500) : null;
}

/** `catalog` gives the models a message shows as chips; a mention of any other stays as written. */
export function resolveTimelineMinimapPreview(
  item: TimelineMinimapItem | null,
  catalog?: () => KnowsModel,
): TimelineMinimapItem | null {
  return item === null
    ? null
    : {
        ...item,
        userText: item.userText === null ? null : userMessagePreview(item.userText, catalog),
        assistantText: markdownMinimapPreview(item.assistantText, catalog),
      };
}
