/**
 * Pulls artifact links (email drafts today) out of a message's markdown, so the prose renders
 * whole and each artifact renders as its own block after it. Removing a link leaves no stray
 * punctuation: a dangling colon, empty parentheses, a line of only punctuation, or a list item
 * whose label was only there to introduce the link are cleaned up with it.
 */

export interface ExtractedArtifacts<A> {
  /** The message text with the artifact links taken out. */
  readonly text: string;
  /** Each artifact once, in the order it first appears. */
  readonly artifacts: ReadonlyArray<A>;
}

export interface ArtifactMatcher<A> {
  /** The artifact a link points at, or null for an ordinary link. */
  readonly match: (href: string) => A | null;
  /** Identity used to show an artifact once however often it's linked. */
  readonly key: (artifact: A) => string;
}

// A label that only says "open the link", which carries nothing once the link becomes a card.
const GENERIC_LABEL =
  /^(?:here|link|this|it|draft|the draft|email draft|(?:open|view|see|review)(?: (?:it|this|draft|the draft|email|the email))?(?: (?:in|on) (?:gmail|outlook))?)$/iu;

// Fenced code passes through untouched.
const FENCE = /^(\s*)(```|~~~)/u;
// One pattern for every link form, with inline code consumed first so links inside it are kept.
const LINK_OR_CODE =
  /(`+)[^`]*?\1|\[([^\]\n]*)\]\(\s*<?(https?:\/\/[^)\s>]+)>?\s*\)|<(https?:\/\/[^>\s]+)>|(https?:\/\/[^\s<>()]+[^\s<>().,;:!?'"*_])/gu;

const isUrlLike = (label: string) => /^(?:https?:\/\/|www\.)/iu.test(label.trim());

/** Tidies a line that lost a link. Returns null when nothing worth keeping is left. */
function tidyLine(line: string): string | null {
  const next = line
    .replace(/\(\s*\)/gu, "")
    .replace(/\[\s*\]/gu, "")
    .replace(/[ \t]{2,}/gu, " ")
    .replace(/[ \t]+([.,;:!?])/gu, "$1")
    // "sent: ." or "sent:" at the end: the colon introduced the link.
    .replace(/\s*[:–—-]+\s*([.!?]?)\s*$/u, (_, end: string) => end || ".")
    .replace(/([.,;:!?])[.,;:]+(\s*)$/u, "$1$2")
    .replace(/\s+$/u, "");

  const content = next
    .replace(/^\s*(?:[-*+]|\d+[.)])\s*/u, "")
    .replace(/[*_`]/gu, "")
    .trim();
  // Nothing, punctuation, or only a short label like "Draft." that introduced the link.
  if (!/[\p{L}\p{N}]/u.test(content)) return null;
  // A short label that only introduced the link: "**Draft:**", or "- Draft." in a list.
  const short = content.split(/\s+/u).length <= 3;
  if (short && /:$/u.test(content)) return null;
  const listItem = /^\s*(?:[-*+]|\d+[.)])\s/u.test(next);
  if (short && listItem && /^[^.!?]{1,40}\.$/u.test(content)) return null;
  return next;
}

export function extractMessageArtifacts<A>(
  markdown: string,
  matcher: ArtifactMatcher<A>,
): ExtractedArtifacts<A> {
  const artifacts: A[] = [];
  const seen = new Set<string>();
  const take = (href: string): boolean => {
    const artifact = matcher.match(href);
    if (artifact === null) return false;
    const key = matcher.key(artifact);
    if (!seen.has(key)) {
      seen.add(key);
      artifacts.push(artifact);
    }
    return true;
  };

  const out: string[] = [];
  let fence: string | null = null;
  for (const line of markdown.split("\n")) {
    const opening = FENCE.exec(line);
    if (fence !== null) {
      out.push(line);
      if (opening?.[2] === fence) fence = null;
      continue;
    }
    if (opening) {
      fence = opening[2] ?? null;
      out.push(line);
      continue;
    }
    let removed = false;
    const next = line.replace(
      LINK_OR_CODE,
      (
        whole,
        code: string | undefined,
        label: string | undefined,
        linkHref,
        angleHref,
        bareHref,
      ) => {
        if (code !== undefined) return whole;
        const href = (linkHref ?? angleHref ?? bareHref) as string;
        if (!take(href)) return whole;
        if (label !== undefined) {
          const words = label.trim();
          if (words !== "" && !isUrlLike(words) && !GENERIC_LABEL.test(words)) return words;
        }
        removed = true;
        return "";
      },
    );
    if (!removed) {
      out.push(next);
      continue;
    }
    const tidied = tidyLine(next);
    if (tidied !== null) out.push(tidied);
  }

  const text =
    artifacts.length === 0
      ? markdown
      : out
          .join("\n")
          .replace(/\n{3,}/gu, "\n\n")
          .trim();
  return { text, artifacts };
}
