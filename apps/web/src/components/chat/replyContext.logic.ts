import { removeInlineContextReference } from "@t3tools/client-runtime/composer-editor/inline-context-references";
import type { ChatMessage } from "../../types";

/** A reply's own words: `text` without the reference to the message it answers, which leads it. */
export function withoutReplyReference(message: Pick<ChatMessage, "context">, text: string): string {
  const reply = message.context?.records.find((record) => record.kind === "response");
  return reply ? removeInlineContextReference(text, reply.contextId).prompt.trimStart() : text;
}

/**
 * What a reply in the main chat names as the message it answers: a one-line excerpt of that
 * message, read as plain text whatever markup it was sent with.
 */
export function replyExcerpt(text: string, max = 80): string {
  const plain = text
    // The orchestrator's wrapper around a desktop message, and attached context blocks.
    .replace(/<\/?inbound_message\b[^>]*>/gi, " ")
    .replace(/<(t3_context|context)\b[^>]*>[\s\S]*?<\/\1>/gi, " ")
    // A context chip or link keeps only its label.
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/^\s{0,3}(#{1,6}|>|[-*+]|\d+[.)])\s+/gm, "")
    .replace(/[*_`~]+/g, "")
    .replace(/\s+/g, " ")
    .trim();
  const chars = Array.from(plain);
  if (chars.length <= max) return plain;
  return (
    chars
      .slice(0, max - 1)
      .join("")
      .trimEnd() + "…"
  );
}
