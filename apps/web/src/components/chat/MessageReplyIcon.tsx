import { ReplyIcon } from "lucide-react";

// The reply arrow fills less of its box than the copy icon's squares, so at the same size it
// looks smaller. Drawn at 16px it is as wide as copy's 12px glyph; the stroke is scaled down
// to match copy's line at the default icon stroke (1.75 at 12px).
const REPLY_ICON_STROKE = (1.75 * 12) / 16;

/** The reply arrow beside a message's copy button, at the copy icon's size and line weight. */
export function MessageReplyIcon() {
  return <ReplyIcon className="size-4" strokeWidth={REPLY_ICON_STROKE} />;
}
