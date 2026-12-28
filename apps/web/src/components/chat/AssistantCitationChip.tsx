import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  ASSISTANT_CITATION_CONTEXT_LENGTH,
  type AssistantCitation,
} from "@t3tools/contracts/assistantCitations";
import type { ResponseContextRecord } from "@t3tools/contracts/composerContext";
import {
  assistantCitationLabel,
  serializeAssistantCitation,
} from "@t3tools/shared/assistantCitations";
import { Link, useNavigate } from "@tanstack/react-router";
import { useGT } from "gt-react";
import { PencilIcon, QuoteIcon } from "lucide-react";
import {
  useEffect,
  useEffectEvent,
  useRef,
  useState,
  type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent,
} from "react";
import {
  findAssistantCitationSourceAnchor,
  type AssistantCitationSourceAnchor,
} from "~/lib/assistantTextSelection";
import {
  assistantCitationRoute,
  openAssistantCitation,
  useSideChatParentId,
} from "../../lib/assistantCitationNavigation";
import { useOwnerWindow } from "../../lib/ownerWindow";
import { cn } from "~/lib/utils";
import { Popover, PopoverPopup, PopoverTrigger } from "../ui/popover";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import {
  AssistantCitationCommentEditor,
  type AssistantCitationCommentEditorHandle,
  type AssistantCitationSpeechTarget,
} from "./AssistantCitationCommentEditor";
import { resolveAssistantCitationCommentDismissal } from "./assistantCitationCommentDismissal";
import { observeAssistantCitationCommentSource } from "./AssistantCitationSource";
import { composerFloatingLayerProps } from "./composerEventScope";
import { textDirection } from "~/textDirection";

function useCitationSourceLinkProps(citation: AssistantCitation) {
  const navigate = useNavigate();
  const parentThreadId = useSideChatParentId(
    scopeThreadRef(citation.environmentId, citation.threadId),
  );
  return {
    ...assistantCitationRoute(citation, parentThreadId),
    onClick: (event: ReactMouseEvent<HTMLAnchorElement>) => {
      if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) {
        return;
      }
      event.preventDefault();
      openAssistantCitation(navigate, citation, parentThreadId);
    },
  };
}

// Send is optional and both labels are translated. Measure Save before placing it under the click.
function saveOffset(popup: HTMLElement | null) {
  const save = popup?.querySelector("[data-citation-save]");
  if (!popup || !save) return null;
  const button = save.getBoundingClientRect();
  const bounds = popup.getBoundingClientRect();
  return {
    x: bounds.right - button.left - button.width / 2,
    y: bounds.bottom - button.top - button.height / 2,
  };
}

/** Where the comment popup attaches; its in-view check must use the same rect. */
function resolveCommentAnchorRect({ source, range, clickedAt }: AssistantCitationSourceAnchor) {
  const bounds = source.getBoundingClientRect();
  if (clickedAt) {
    return new DOMRect(bounds.left + clickedAt.x, bounds.top + clickedAt.y, 0, 0);
  }
  const rects = range.getClientRects();
  const rect = rects.item(rects.length - 1) ?? range.getBoundingClientRect();
  // Code blocks and tables scroll sideways inside the message, so the cited
  // text can end in their hidden overflow. Base UI only shifts the popup while
  // it still touches the anchor, so clamp the anchor to the message's width.
  const left = Math.min(Math.max(rect.left, bounds.left), bounds.right);
  const right = Math.max(Math.min(rect.right, bounds.right), left);
  return new DOMRect(left, rect.top, right - left, rect.height);
}

const flat = (text: string) => text.replace(/\s+/g, " ");

/** The text stored on either side of a quote, without the word its length limit cut through. */
function quoteContext({ prefix, suffix, start }: AssistantCitation) {
  return {
    before: start > prefix.length ? `…${flat(prefix).replace(/^\S+ /, "")}` : flat(prefix),
    // A cut that would split an emoji leaves the suffix one short.
    after:
      suffix.length >= ASSISTANT_CITATION_CONTEXT_LENGTH - 1
        ? `${flat(suffix).replace(/ \S*$/, "")}…`
        : flat(suffix),
  };
}

/** Tinted from the text around it, so it reads the same in the input and in either bubble. */
export const citationPillClassName =
  "inline-flex h-5 min-w-0 max-w-44 items-center gap-1 rounded-full bg-current/8 ps-1.75 pe-2.25 align-baseline text-xs font-medium text-inherit no-underline in-data-user-message-bubble:bg-current/17";

export function CitationPillContent({ children }: { children: string }) {
  return (
    <>
      <QuoteIcon aria-hidden="true" className="size-2.5 shrink-0 opacity-70" strokeWidth={2.6} />
      <span
        className="min-w-0 truncate"
        data-slot="context-chip-label"
        dir={textDirection(children)}
      >
        {children}
      </span>
    </>
  );
}

/** Lights up the quoted passage while its pill is pointed at, when its message is on screen. */
function useCitedPassageHighlight(citation: AssistantCitation) {
  const stopRef = useRef<(() => void) | null>(null);
  const stop = () => {
    stopRef.current?.();
    stopRef.current = null;
  };
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- a pill can unmount under the pointer, which sends no pointerleave
  useEffect(() => () => stopRef.current?.(), []);
  return {
    onPointerEnter: (event: ReactPointerEvent<HTMLElement>) => {
      if (event.pointerType === "touch") return;
      stop();
      const anchor = findAssistantCitationSourceAnchor(event.currentTarget.ownerDocument, citation);
      if (!anchor) return;
      stopRef.current = observeAssistantCitationCommentSource({
        anchor,
        citation,
        onUnavailable: stop,
      });
    },
    onPointerLeave: stop,
    // The jump paints its own highlight on the passage.
    onPointerDown: stop,
  };
}

/** A quote as one pill. Pointing at it previews the passage; clicking it goes to the source. */
function CitationPill({
  citation,
  copyMarkdown,
  text = flat(citation.text),
  label,
  className,
}: {
  citation: AssistantCitation;
  copyMarkdown: string;
  text?: string;
  label: string;
  className?: string;
}) {
  const linkProps = useCitationSourceLinkProps(citation);
  const highlight = useCitedPassageHighlight(citation);
  const { before, after } = quoteContext(citation);
  return (
    <SharedTooltipTrigger
      side="bottom"
      variant="bubble"
      label={
        <span
          className="line-clamp-12 text-xs leading-snug text-muted-foreground"
          dir={textDirection(citation.text)}
        >
          {before}
          <span className="text-foreground">{flat(citation.text)}</span>
          {after}
        </span>
      }
      render={
        <Link
          {...linkProps}
          {...highlight}
          data-markdown-copy={copyMarkdown}
          // The response is findable in its own message; here it is mostly cut off.
          data-thread-find-ignore
          aria-label={label}
          className={cn(
            citationPillClassName,
            "transition-colors hover:bg-current/13 focus-visible:outline-2 focus-visible:outline-current in-data-user-message-bubble:hover:bg-current/28",
            className,
          )}
        />
      }
    >
      <CitationPillContent>{text}</CitationPillContent>
    </SharedTooltipTrigger>
  );
}

/** A passage quoted from a response, then the user's comment on it as text. */
export function AssistantCitationEmbed({
  citation,
  trailing,
}: {
  citation: AssistantCitation;
  /** Whether it ends its block. Otherwise the text after it starts a line, apart from the comment. */
  trailing: boolean;
}) {
  const gt = useGT();
  const { comment, ...quoted } = citation;
  return (
    // One copy boundary for the pill and its comment, so a copied quote carries the comment once.
    <span data-markdown-copy={serializeAssistantCitation(citation)}>
      <CitationPill
        citation={citation}
        copyMarkdown={serializeAssistantCitation(quoted)}
        label={gt`Go to quoted response: ${{ label: assistantCitationLabel(quoted) }}`}
      />
      {comment ? (
        <>
          {" "}
          <span className="whitespace-pre-wrap" dir={textDirection(comment)}>
            {comment}
          </span>
          {trailing ? null : <br />}
        </>
      ) : null}
    </span>
  );
}

/** The response a message replies to: its subagents, when it had any, or how it starts. */
export function ResponseReplyPill({
  record,
  copyMarkdown,
}: {
  record: ResponseContextRecord;
  copyMarkdown: string;
}) {
  const gt = useGT();
  const title = record.subagents?.map((subagent) => subagent.title).join(", ");
  return (
    <CitationPill
      citation={record.citation}
      copyMarkdown={copyMarkdown}
      label={gt`Go to the response this replies to: ${{ label: record.label }}`}
      {...(title ? { text: title } : {})}
    />
  );
}

/** The quote pill in the composer, with its comment and the comment's editor. */
export function AssistantCitationChip({
  citation,
  commentEditor,
}: {
  citation: AssistantCitation;
  commentEditor?: {
    open: boolean;
    sourceAnchor?: AssistantCitationSourceAnchor | undefined;
    speechTarget?: AssistantCitationSpeechTarget | undefined;
    onOpenChange: (open: boolean) => void;
    onCancel?: () => void;
    onSave: (comment: string) => boolean;
    onSaveAndSend?: (comment: string) => boolean;
    onDraftChange?: (comment: string) => void;
    onRestoreFocus?: () => void;
  };
}) {
  const gt = useGT();
  const view = useOwnerWindow();
  const commentInputRef = useRef<HTMLTextAreaElement>(null);
  const commentPopupRef = useRef<HTMLDivElement>(null);
  const draftCommentRef = useRef<string | null>(null);
  const editorRef = useRef<AssistantCitationCommentEditorHandle>(null);
  const [voiceSetupOpen, setVoiceSetupOpen] = useState(false);
  const [unavailableSourceAnchor, setUnavailableSourceAnchor] =
    useState<AssistantCitationSourceAnchor | null>(null);
  const commentOpen = commentEditor?.open ?? false;
  const sourceAnchor = commentEditor?.sourceAnchor;
  const activeSourceAnchor = sourceAnchor === unavailableSourceAnchor ? undefined : sourceAnchor;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- drops the uncommitted comment draft held in a ref once the parent closes the comment editor
  useEffect(() => {
    if (!commentOpen) draftCommentRef.current = null;
  }, [commentOpen]);
  const settleDraft = (reason: string): boolean => {
    const dismissal = resolveAssistantCitationCommentDismissal({
      reason,
      draft: draftCommentRef.current,
      savedComment: citation.comment,
    });
    if (dismissal.kind === "commit") return commentEditor?.onSave(dismissal.comment) ?? true;
    return dismissal.kind !== "keep-open";
  };
  // Closing unmounts the editor, which would discard its dictation, so it stays open until that lands.
  const settleDraftOnClose = (reason: string): boolean => {
    if (reason === "escape-key") {
      if (editorRef.current?.confirmDiscard()) return false;
      editorRef.current?.cancelDictation();
      return settleDraft(reason);
    }
    const finishing = editorRef.current?.finish((comment) => {
      draftCommentRef.current = comment;
      if (settleDraft(reason)) commentEditor?.onOpenChange(false);
    });
    return !finishing && settleDraft(reason);
  };
  // The timeline virtualizes rows, so a vanished source is routine; the user may still be typing.
  const onSourceUnavailable = useEffectEvent(() => {
    if (sourceAnchor) setUnavailableSourceAnchor(sourceAnchor);
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- observes the cited DOM source while the comment editor is open and reacts when it disappears
  useEffect(() => {
    if (!commentOpen || sourceAnchor === unavailableSourceAnchor) return;
    const anchor = sourceAnchor ?? findAssistantCitationSourceAnchor(view.document, citation);
    if (!anchor) return;
    const stopObserving = observeAssistantCitationCommentSource({
      anchor,
      citation,
      onUnavailable: onSourceUnavailable,
    });
    if (!sourceAnchor) return stopObserving;
    // Base UI hides the popup once its anchor scrolls out of view, leaving focus in an unseen editor.
    const { viewport } = sourceAnchor;
    const checkInView = () => {
      const rect = resolveCommentAnchorRect(sourceAnchor);
      const bounds = viewport.getBoundingClientRect();
      if (rect.bottom <= bounds.top || rect.top >= bounds.bottom) onSourceUnavailable();
    };
    checkInView();
    viewport.addEventListener("scroll", checkInView, { capture: true, passive: true });
    return () => {
      viewport.removeEventListener("scroll", checkInView, { capture: true });
      stopObserving();
    };
  }, [citation, commentOpen, sourceAnchor, unavailableSourceAnchor, view]);
  const popupAnchor = activeSourceAnchor
    ? {
        // Cite can sit in the margin outside the clipped text column. Use the column itself
        // so only its ancestors clip the click point and timeline scrolls still move the popup.
        contextElement: activeSourceAnchor.clickedAt
          ? (activeSourceAnchor.source.closest("[data-timeline-root]") ?? activeSourceAnchor.source)
          : activeSourceAnchor.source,
        getBoundingClientRect: () => resolveCommentAnchorRect(activeSourceAnchor),
      }
    : undefined;
  const { comment, ...quoted } = citation;
  const label = assistantCitationLabel(quoted);
  return (
    <span
      contentEditable={false}
      data-slot="context-chip"
      data-assistant-citation-chip="true"
      data-markdown-copy={serializeAssistantCitation(citation)}
      className="group/citation relative inline-flex min-w-0 max-w-full items-baseline gap-1"
    >
      <CitationPill
        citation={citation}
        copyMarkdown={serializeAssistantCitation(citation)}
        label={gt`View cited assistant text: ${{ label }}`}
        className={cn(
          "shrink-0",
          commentEditor &&
            !comment &&
            "*:data-[slot=context-chip-label]:mask-r-to-90% group-focus-within/citation:*:data-[slot=context-chip-label]:mask-r-from-65% group-hover/citation:*:data-[slot=context-chip-label]:mask-r-from-65% pointer-coarse:*:data-[slot=context-chip-label]:mask-r-from-65%",
        )}
      />
      {commentEditor ? (
        <Popover
          open={commentEditor.open && !voiceSetupOpen}
          onOpenChange={(open, eventDetails) => {
            if (!open && !settleDraftOnClose(eventDetails.reason)) {
              eventDetails.cancel();
              return;
            }
            commentEditor.onOpenChange(open);
          }}
        >
          <PopoverTrigger
            aria-label={citation.comment ? gt`Edit citation comment` : gt`Add comment to citation`}
            aria-description={comment}
            data-citation-comment-trigger="true"
            // The comment reads as it will once sent. Without one, a pencil fades in over the pill's
            // end, so the pill never changes size.
            render={
              <button
                type="button"
                className={cn(
                  "cursor-pointer focus-visible:outline-2 focus-visible:outline-current",
                  comment
                    ? "min-w-0 truncate rounded-sm text-start hover:opacity-75"
                    : "absolute inset-y-0 right-0 flex w-6 items-center justify-center rounded-full opacity-0 transition-opacity group-hover/citation:opacity-100 focus-visible:opacity-100 data-popup-open:opacity-100 pointer-coarse:opacity-100",
                )}
              />
            }
          >
            {comment ? flat(comment) : <PencilIcon aria-hidden="true" className="size-3" />}
          </PopoverTrigger>
          {commentEditor.open ? (
            <PopoverPopup
              // The editor stays mounted while its voice setup dialog replaces the popover.
              keepMounted
              {...composerFloatingLayerProps}
              side={activeSourceAnchor && !activeSourceAnchor.clickedAt ? "bottom" : "top"}
              align="end"
              alignOffset={
                activeSourceAnchor?.clickedAt
                  ? () => -(saveOffset(commentPopupRef.current)?.x ?? 0)
                  : undefined
              }
              sideOffset={
                activeSourceAnchor?.clickedAt
                  ? ({ side, positioner }) => {
                      const offset = saveOffset(commentPopupRef.current);
                      if (!offset || side !== "top") return 4;
                      // If the popup would shift sideways, keep the entire row clear of the pointer.
                      const right = resolveCommentAnchorRect(activeSourceAnchor).right + offset.x;
                      return right > view.innerWidth - 8 || right - positioner.width < 8
                        ? 4
                        : -offset.y;
                    }
                  : undefined
              }
              anchor={popupAnchor}
              initialFocus={() => {
                const input = commentInputRef.current;
                if (input) {
                  input.focus({ preventScroll: true });
                  input.setSelectionRange(input.value.length, input.value.length);
                  // Moving the caret doesn't scroll a long comment to it.
                  input.scrollTop = input.scrollHeight;
                }
                return false;
              }}
              finalFocus={
                commentEditor.onRestoreFocus
                  ? () => {
                      const activeElement = document.activeElement;
                      if (
                        activeElement === document.body ||
                        (activeElement !== null && commentPopupRef.current?.contains(activeElement))
                      ) {
                        commentEditor.onRestoreFocus?.();
                      }
                      return false;
                    }
                  : undefined
              }
              ref={commentPopupRef}
              aria-label={gt`Edit citation comment`}
              width="md"
              padding="compact"
              variant="bubble"
              onPointerDown={(event) => event.stopPropagation()}
            >
              <AssistantCitationCommentEditor
                key={serializeAssistantCitation(citation)}
                citation={citation}
                inputRef={commentInputRef}
                editorRef={editorRef}
                speechTarget={commentEditor.speechTarget}
                onVoiceSetupOpenChange={setVoiceSetupOpen}
                onDraftChange={(comment) => {
                  draftCommentRef.current = comment;
                  commentEditor.onDraftChange?.(comment);
                }}
                onSubmit={(comment) => {
                  if (!commentEditor.onSave(comment)) return false;
                  commentEditor.onOpenChange(false);
                  return true;
                }}
                {...(commentEditor.onSaveAndSend
                  ? {
                      onSubmitAndSend: (comment: string) => {
                        if (!commentEditor.onSaveAndSend?.(comment)) return false;
                        commentEditor.onOpenChange(false);
                        return true;
                      },
                    }
                  : {})}
                onCancel={() => {
                  if (commentEditor.onCancel) {
                    commentEditor.onCancel();
                  } else {
                    commentEditor.onOpenChange(false);
                  }
                }}
              />
            </PopoverPopup>
          ) : null}
        </Popover>
      ) : comment ? (
        <span className="min-w-0 truncate" dir={textDirection(comment)}>
          {flat(comment)}
        </span>
      ) : null}
    </span>
  );
}
