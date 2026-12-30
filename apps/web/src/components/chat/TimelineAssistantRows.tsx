import { isElectron } from "~/env";
import { APP_BASE_NAME } from "~/branding";
import { htmlRenderCitation } from "@t3tools/client-runtime/html-render-citation";
import {
  MessageFileCards,
  MessageMedia,
  ReactionBadge,
  useMessageImages,
} from "./TimelineUserMessageRow";
import { threadLinkOrigins } from "./MarkdownThreadLink";
import { ReadAloudButton, toastReadAloudError } from "./ReadAloudButton";
import { readAloudButtonAction } from "@t3tools/client-runtime/read-aloud";
import { readAloudController } from "../../speech/readAloud";
import { useClientSettings } from "../../hooks/useSettings";
import {
  copyFromMessageMenu,
  type MessageMenuAction,
  openMessageContextMenu,
} from "./messageContextMenu";
import {
  clearReadAloudHover,
  hoverReadAloudWord,
  jumpReadAloudOnClick,
  readAloudHighlightRoot,
} from "../../speech/readAloudHighlight";
import { shouldPreserveAssistantLineBreaks } from "@t3tools/shared/assistantInsights";
import { MessageId, TurnItemId } from "@t3tools/contracts/baseSchemas";
import { canForkProjectedAssistantItem } from "@t3tools/client-runtime/state/thread-workflows";
import {
  agentDelegateWorktrees,
  agentGitDirectories,
  agentWorkingDirectories,
} from "@t3tools/client-runtime/workspace-basename-lookup";
import { T, useGT, useMessages } from "gt-react";
import { use, useState } from "react";
import { type ChatMessage, isFileAttachment, isVideoAttachment } from "../../types";
import ChatMarkdown from "../ChatMarkdown";
import { GitForkIcon, LayoutGridIcon } from "lucide-react";
import type { AssistantCitationSourceAnchor } from "~/lib/assistantTextSelection";
import { MessageThreads } from "./messageThreads";
import { replyToMessage } from "./replyToMessage";
import { MessageThreadLink, unreadMenuAction, useMessageThreadStatus } from "./MessageThreadStatus";
import { ReplyLeadLine } from "./ReplyLeadLine";
import { CloudApprovalCard, CloudDraftCard } from "./ContextCloudCards";
import { MessageConnectOffers } from "./ContextConnectChat";
import { extractChatArtifacts, MessageArtifactList } from "./MessageArtifacts";
import { draftsNotShownElsewhere } from "./mainChatDrafts.logic";
import { Button } from "../ui/button";
import { ProposedPlanCard } from "./ProposedPlanCard";
import { ThreadFindTimelineContext } from "./ThreadFindProvider";
import { HtmlRenderFrame } from "./HtmlRenderFrame";
import { McpAppFrame } from "./McpAppFrame";
import { useAssistantMessageText } from "../../state/entities";
import { MessageCopyButton } from "./MessageCopyButton";
import { MessageReplyIcon } from "./MessageReplyIcon";
import { AssistantCitationSource } from "./AssistantCitationSource";
import { resolveAssistantMessageCopyState } from "./MessagesTimeline.logic";
import { cn } from "~/lib/utils";
import { formatChatTimestampTooltip, formatDayAwareTimestamp } from "../../timestampFormat";
import { readEnvironmentThreadsWithFamily, readThreadTurnItems } from "../../state/entities";
import { useV2ItemSupport } from "../../state/v2ItemSupport";
import { TimelineRowCtx, TimelineRowActivityCtx, type TimelineRow } from "./timelineRowContext";
import {
  AGENT_BUBBLE,
  BubbleSideActions,
  MESSAGE_HEADING_LEVEL,
  MessageAuthorHeading,
} from "./TimelineRowParts";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";

/** What the agent sent with a message, above its words as the user's own attachments are. */
function AssistantAttachments({ message }: { readonly message: ChatMessage }) {
  const images = useMessageImages(message);
  const files = (message.attachments ?? []).filter(isFileAttachment);
  return (
    <div className="mb-3 flex flex-col items-start gap-1">
      <MessageMedia images={images} videos={files.filter(isVideoAttachment)} standalone />
      <MessageFileCards files={files.filter((file) => !isVideoAttachment(file))} />
    </div>
  );
}

export function AssistantTimelineRow({ row }: { row: Extract<TimelineRow, { kind: "message" }> }) {
  const ctx = use(TimelineRowCtx);
  const gt = useGT();
  // The timeline holds a streaming message's row while only its text grows.
  const liveText = useAssistantMessageText(
    row.message.streaming ? ctx.threadRef : null,
    row.projectedItem?.item.id,
  );
  const text = liveText ?? row.message.text;
  // Artifacts (email drafts) render as their own blocks after the prose, never mid-sentence.
  const { text: prose, artifacts } = row.message.cloud
    ? // A cloud draft isn't in a mailbox this Mac reaches.
      { text, artifacts: [] }
    : extractChatArtifacts(text);
  const threads = use(MessageThreads);
  const thread = useMessageThreadStatus(row.message.id);
  // The main chat already shows a worker's drafts as their own items.
  const shownArtifacts = threads
    ? draftsNotShownElsewhere(artifacts, threads.shownDraftKeys)
    : artifacts;
  const readAloudId = `${ctx.routeThreadKey}:${row.message.id}`;
  const readAloudSettings = useClientSettings((settings) => settings.readAloud);
  // The menu repeats the buttons beside the message, Reply first.
  const menuActions = (ownerDocument: Document): MessageMenuAction[] => {
    const { threadRef, onReplyToResponse } = ctx;
    const message = row.message;
    // A cloud message has no turn item here, so it stands for itself.
    const itemId =
      row.projectedItem?.sourceItemId ?? (message.cloud ? TurnItemId.make(message.id) : undefined);
    const done = !message.streaming && message.text.trim() !== "";
    const actions: MessageMenuAction[] = [];
    if (done && threadRef && onReplyToResponse && itemId)
      actions.push({
        id: "reply",
        label: gt`Reply`,
        icon: "reply",
        run: () => replyToMessage(ownerDocument, threadRef, onReplyToResponse, message, itemId),
      });
    const copy = resolveAssistantMessageCopyState({
      text: message.text ?? null,
      showCopyButton: true,
      streaming: message.streaming,
    });
    if (copy.visible && copy.text) {
      const copyText = copy.text;
      actions.push({
        id: "copy",
        label: gt`Copy`,
        icon: "copy",
        separatorBefore: actions.length > 0,
        run: () => copyFromMessageMenu(copyText, gt`Could not copy message`),
      });
    }
    if (done && readAloudSettings.provider !== "off") {
      const action = readAloudButtonAction(readAloudController.getSnapshot(), readAloudId);
      actions.push({
        id: "read-aloud",
        icon: "volume-2",
        label:
          action === "stop" || action === "cancel"
            ? gt`Stop reading`
            : action === "resume"
              ? gt`Resume reading`
              : gt`Read aloud`,
        run: () =>
          void readAloudController
            .toggle(readAloudId, message.text, readAloudSettings, {
              windowsDrivePaths: ctx.windowsDrivePaths,
              appOrigins: threadLinkOrigins(ctx.activeThreadEnvironmentId),
            })
            .then(() => toastReadAloudError(readAloudId, gt`Could not read aloud`)),
      });
    }
    if (thread?.toggleUnread)
      actions.push(unreadMenuAction(gt, thread.unread, thread.toggleUnread));
    return actions;
  };
  const emptyResponse = !row.message.streaming && text.trim().length === 0;
  const hasDrafts = (row.message.cloud?.drafts?.length ?? 0) > 0;
  const hasAttachments = isElectron && (row.message.attachments?.length ?? 0) > 0;
  const messageText =
    emptyResponse && !hasAttachments && !hasDrafts && !row.suppressEmptyResponse
      ? gt`(empty response)`
      : prose;

  // The desktop app keeps every message's actions beside it, so each one can be answered and rows
  // stay close together.
  const meta =
    isElectron || row.showAssistantMeta ? (
      <AssistantMessageMeta
        className={isElectron ? "flex-wrap gap-y-0" : "mt-1.5"}
        projectedItem={row.projectedItem}
        message={row.message}
        showCopyButton={isElectron || row.showAssistantCopyButton}
        copyStreaming={isElectron ? row.message.streaming : row.assistantCopyStreaming}
      />
    ) : null;

  return (
    <>
      {hasAttachments ? <AssistantAttachments message={row.message} /> : null}
      <div
        className={
          isElectron
            ? "group/assistant relative flex min-w-0 flex-col items-start gap-1"
            : "group/assistant relative min-w-0 px-1 py-0.5"
        }
      >
        <MessageAuthorHeading>{APP_BASE_NAME}</MessageAuthorHeading>
        <ReplyLeadLine itemId={row.message.id} />
        <div className={isElectron ? "flex w-full min-w-0 items-center gap-1" : undefined}>
          <div
            className={
              isElectron ? (messageText ? cn(AGENT_BUBBLE, "relative") : "hidden") : undefined
            }
            data-thread-find-text="true"
            ref={readAloudHighlightRoot(readAloudId)}
            onMouseMove={(event) => hoverReadAloudWord(readAloudId, event.nativeEvent)}
            onMouseLeave={() => clearReadAloudHover(readAloudId)}
            onContextMenu={(event) =>
              openMessageContextMenu(event, menuActions(event.currentTarget.ownerDocument))
            }
            onClick={(event) => {
              const reading = jumpReadAloudOnClick(readAloudId, prose, event.nativeEvent);
              if (reading)
                void reading.then(() => toastReadAloudError(readAloudId, gt`Could not read aloud`));
            }}
          >
            <AssistantCitationSource
              messageId={row.message.id}
              {...(ctx.threadRef ? { threadRef: ctx.threadRef } : {})}
              itemKey={row.id}
              request={ctx.citationRequest}
              listRef={ctx.listRef}
            >
              <ChatMarkdown
                text={messageText}
                // Adding offsets only at completion replaces static list HTML and clears selections.
                speechOffsets={ctx.readAloudEnabled && !emptyResponse}
                renderInsights
                previewMarkdownFences
                cwd={ctx.markdownCwd}
                agentDirectories={() => {
                  const { threadRef, markdownCwd } = ctx;
                  const reply = row.projectedItem;
                  if (!threadRef || !reply || !markdownCwd) return { worked: [] };
                  const items = readThreadTurnItems(threadRef);
                  const visited = agentWorkingDirectories(items, reply, markdownCwd);
                  return {
                    git: () =>
                      agentGitDirectories(items, reply, markdownCwd, [markdownCwd, ...visited]),
                    worked: [
                      () => visited,
                      async () =>
                        agentDelegateWorktrees(
                          items,
                          reply,
                          [markdownCwd, ...visited],
                          await readEnvironmentThreadsWithFamily(
                            threadRef.environmentId,
                            reply.sourceThreadId,
                          ),
                        ),
                    ],
                  };
                }}
                threadRef={ctx.threadRef ?? undefined}
                isStreaming={Boolean(row.message.streaming)}
                streamingId={row.message.id}
                lineBreaks={shouldPreserveAssistantLineBreaks(messageText)}
                skills={ctx.skills}
                headingLevelOffset={MESSAGE_HEADING_LEVEL}
                onUseArtifactTemplate={ctx.onUseArtifactTemplate}
                onRunShellCommand={ctx.onRunShellCommand}
                onImageExpand={ctx.onImageExpand}
                mediaSizes={row.message.mediaSizes}
              />
            </AssistantCitationSource>
            {row.message.cloud ? <ReactionBadge messageId={row.message.id} mine /> : null}
          </div>
          {isElectron ? <BubbleSideActions>{meta}</BubbleSideActions> : null}
        </div>
        {!row.message.streaming ? (
          <MessageArtifactList
            artifacts={shownArtifacts}
            environmentId={ctx.activeThreadEnvironmentId}
            compact={threads !== null}
          />
        ) : null}
        {row.message.cloud?.approval ? (
          <CloudApprovalCard approval={row.message.cloud.approval} />
        ) : null}
        {row.message.cloud?.drafts?.map((draft) => (
          <CloudDraftCard key={`${draft.from}:${draft.id}`} {...draft} />
        ))}
        {row.message.connectApps?.length ? (
          <MessageConnectOffers
            names={row.message.connectApps}
            environmentId={ctx.activeThreadEnvironmentId}
          />
        ) : null}
        {thread ? (
          // In the gap below the reply, so work starting or ending in its thread never moves the chat.
          <div className="relative z-1 -my-0.5 h-0 whitespace-nowrap">
            <MessageThreadLink itemId={row.message.id} />
          </div>
        ) : null}
        {!isElectron &&
        !row.showAssistantMeta &&
        !row.assistantMetaBelow &&
        row.projectedItem?.item.status === "interrupted" ? (
          <div className="mt-1.5 flex">
            <AssistantStatusBadge status="interrupted" />
          </div>
        ) : null}
        {isElectron ? null : meta}
      </div>
    </>
  );
}

/** A phone Home Screen widget an agent saved; only the mobile app can place it. */
export function HomeWidgetTimelineRow() {
  return (
    <div className="mx-1 flex items-center gap-3 rounded-xl border border-border bg-card px-3 py-2.5 text-sm">
      <LayoutGridIcon className="size-4 shrink-0 text-muted-foreground" />
      <div className="min-w-0">
        <p className="font-medium">
          <T>Home Screen widget</T>
        </p>
        <p className="text-muted-foreground text-xs">
          <T>
            Home Screen widgets aren't supported on this platform. The next version of the T3 Code
            phone app can add this widget.
          </T>
        </p>
      </div>
    </div>
  );
}

/** Text an agent sent with `send_to_user`, shown as its own words. */
export function SentMessageTimelineRow({
  row,
}: {
  row: Extract<TimelineRow, { kind: "sent-message" }>;
}) {
  const ctx = use(TimelineRowCtx);

  return (
    <div className="min-w-0 px-1 py-0.5">
      <MessageAuthorHeading>{APP_BASE_NAME}</MessageAuthorHeading>
      {/* Sent messages have no message id; citations name their turn item instead. */}
      <AssistantCitationSource
        messageId={MessageId.make(row.id)}
        {...(ctx.threadRef ? { threadRef: ctx.threadRef } : {})}
        itemKey={row.id}
        request={ctx.citationRequest}
        listRef={ctx.listRef}
      >
        <ChatMarkdown
          text={row.text}
          previewMarkdownFences
          cwd={ctx.markdownCwd}
          threadRef={ctx.threadRef ?? undefined}
          lineBreaks={shouldPreserveAssistantLineBreaks(row.text)}
          skills={ctx.skills}
          headingLevelOffset={MESSAGE_HEADING_LEVEL}
          onUseArtifactTemplate={ctx.onUseArtifactTemplate}
          onRunShellCommand={ctx.onRunShellCommand}
          onImageExpand={ctx.onImageExpand}
        />
      </AssistantCitationSource>
    </div>
  );
}

function AssistantForkButton({
  projectedItem,
}: {
  readonly projectedItem: NonNullable<Extract<TimelineRow, { kind: "message" }>["projectedItem"]>;
}) {
  const ctx = use(TimelineRowCtx);
  const gt = useGT();
  const [busy, setBusy] = useState(false);
  const support = useV2ItemSupport({
    environmentId: ctx.activeThreadEnvironmentId,
    sourceThreadId: projectedItem.sourceThreadId,
    sourceItemId: projectedItem.sourceItemId,
  });
  const canFork = canForkProjectedAssistantItem({
    projectedItem,
    capabilities: support.providerSession?.capabilities,
  });

  const onForkFromRun = ctx.onForkFromRun;
  if (isElectron || !canFork || onForkFromRun === undefined || projectedItem.item.runId === null)
    return null;
  const runId = projectedItem.item.runId;

  return (
    <SharedTooltipTrigger
      render={
        <Button
          type="button"
          size="icon-xs"
          variant="ghost"
          disabled={busy}
          onClick={() => {
            setBusy(true);
            void onForkFromRun({ sourceThreadId: projectedItem.sourceThreadId, runId }).finally(
              () => setBusy(false),
            );
          }}
          aria-label={gt`Fork from this response`}
        />
      }
      label={
        <>
          <T>Fork from this response</T>
        </>
      }
    >
      <GitForkIcon className={cn("size-3", busy && "motion-safe:animate-pulse")} />
    </SharedTooltipTrigger>
  );
}

export function AssistantMetaTimelineRow({
  row,
}: {
  row: Extract<TimelineRow, { kind: "assistant-meta" }>;
}) {
  return (
    <div className="px-1">
      <AssistantMessageMeta
        className="mt-0.5"
        projectedItem={row.projectedItem}
        message={row.message}
        showCopyButton={row.showAssistantCopyButton}
        copyStreaming={row.assistantCopyStreaming}
        alwaysVisible
      />
    </div>
  );
}

function AssistantMessageMeta({
  className,
  projectedItem,
  message,
  showCopyButton,
  copyStreaming,
  alwaysVisible = false,
}: {
  className?: string;
  projectedItem?: Extract<TimelineRow, { kind: "message" }>["projectedItem"];
  message: ChatMessage;
  showCopyButton: boolean;
  copyStreaming: boolean;
  alwaysVisible?: boolean;
}) {
  const ctx = use(TimelineRowCtx);
  const m = useMessages();

  return (
    <div
      className={cn(
        "flex items-center gap-2 text-xs tabular-nums transition-opacity duration-200",
        alwaysVisible
          ? "opacity-100"
          : "opacity-0 pointer-coarse:opacity-100 focus-within:opacity-100 hover:opacity-100 group-hover/assistant:opacity-100 has-[[aria-describedby]]:opacity-100",
        className,
      )}
    >
      {/* The time leads, so the buttons after it never move it as they come and go. */}
      {!message.streaming && (
        <SharedTooltipTrigger
          render={<p className="text-muted-foreground text-xs tabular-nums" />}
          label={formatChatTimestampTooltip(message.updatedAt, ctx.timestampFormat, m)}
        >
          {formatDayAwareTimestamp(message.updatedAt, ctx.timestampFormat, undefined, undefined, m)}
        </SharedTooltipTrigger>
      )}
      {projectedItem && projectedItem.item.status !== "completed" ? (
        <AssistantStatusBadge status={projectedItem.item.status} />
      ) : null}
      <div className="flex items-center gap-0.5">
        <AssistantCopyButton
          message={message}
          showCopyButton={showCopyButton}
          streaming={copyStreaming}
        />
        {!message.streaming && projectedItem ? (
          <AssistantReplyButton message={message} itemId={projectedItem.sourceItemId} />
        ) : message.cloud ? (
          <AssistantReplyButton message={message} itemId={TurnItemId.make(message.id)} />
        ) : null}
        {projectedItem?.item.type === "assistant_message" ? (
          <AssistantForkButton projectedItem={projectedItem} />
        ) : null}
        {!copyStreaming && message.text?.trim() && (
          <ReadAloudButton
            id={`${ctx.routeThreadKey}:${message.id}`}
            text={message.text}
            environmentId={ctx.activeThreadEnvironmentId}
            windowsDrivePaths={ctx.windowsDrivePaths}
          />
        )}
      </div>
    </div>
  );
}

function AssistantReplyButton({ message, itemId }: { message: ChatMessage; itemId: TurnItemId }) {
  const ctx = use(TimelineRowCtx);
  const gt = useGT();
  const { threadRef, onReplyToResponse } = ctx;
  if (!threadRef || !onReplyToResponse || !message.text.trim()) return null;

  return (
    <SharedTooltipTrigger
      render={
        <Button
          type="button"
          size="icon-xs"
          variant="ghost-muted"
          onClick={(event) =>
            replyToMessage(
              event.currentTarget.ownerDocument,
              threadRef,
              onReplyToResponse,
              message,
              itemId,
            )
          }
          aria-label={gt`Reply to this response`}
        />
      }
      label={
        <>
          <T>Reply to this response</T>
        </>
      }
    >
      <MessageReplyIcon />
    </SharedTooltipTrigger>
  );
}

function AssistantStatusBadge({ status }: { status: string }) {
  return (
    <span className="rounded-full border border-border/70 px-1.5 py-0.5 font-mono text-3xs text-muted-foreground">
      {status}
    </span>
  );
}

function AssistantCopyButton({
  message,
  showCopyButton,
  streaming,
}: {
  message: ChatMessage;
  showCopyButton: boolean;
  streaming: boolean;
}) {
  const assistantCopyState = resolveAssistantMessageCopyState({
    text: message.text ?? null,
    showCopyButton,
    streaming,
  });

  if (!assistantCopyState.visible) {
    return null;
  }

  return <MessageCopyButton text={assistantCopyState.text ?? ""} variant="ghost" size="icon-xs" />;
}

export function ProposedPlanTimelineRow({
  row,
}: {
  row: Extract<TimelineRow, { kind: "proposed-plan" }>;
}) {
  const ctx = use(TimelineRowCtx);

  return (
    <div className="min-w-0 px-1 py-0.5">
      <ProposedPlanCard
        planMarkdown={row.proposedPlan.planMarkdown}
        environmentId={ctx.activeThreadEnvironmentId}
        threadRef={ctx.threadRef ?? undefined}
        cwd={ctx.markdownCwd}
        workspaceRoot={ctx.workspaceRoot}
        findActive={ctx.findActive}
        citationSource={{
          messageId: MessageId.make(row.id),
          ...(ctx.threadRef ? { threadRef: ctx.threadRef } : {}),
          itemKey: row.id,
          request: ctx.citationRequest,
          listRef: ctx.listRef,
        }}
      />
    </div>
  );
}

export function HtmlRenderTimelineRow({
  row,
}: {
  row: Extract<TimelineRow, { kind: "html-render" }>;
}) {
  const ctx = use(TimelineRowCtx);
  const active = use(ThreadFindTimelineContext)?.activeFindMatch?.entryId === row.id;
  const { onAppFullscreenChange } = ctx;
  const onFullscreenChange = (fullscreen: boolean) => onAppFullscreenChange(row.id, fullscreen);
  const { threadRef } = ctx;
  const selectionAction = (action: typeof ctx.onCiteAssistantText) =>
    threadRef && action
      ? (text: string, sourceAnchor?: AssistantCitationSourceAnchor) =>
          action(htmlRenderCitation(threadRef, row.id, text), sourceAnchor)
      : undefined;

  if (ctx.renderHtmlRender) {
    return <div className="min-w-0 px-1">{ctx.renderHtmlRender(row)}</div>;
  }
  return (
    <div className="html-preview-lane relative min-w-0 px-1">
      <AssistantCitationSource
        messageId={MessageId.make(row.id)}
        itemKey={row.id}
        {...(ctx.threadRef ? { threadRef: ctx.threadRef } : {})}
        request={ctx.citationRequest}
        listRef={ctx.listRef}
        textInFrame
      >
        <HtmlRenderFrame
          onCite={selectionAction(ctx.onCiteAssistantText)}
          onAskInSideChat={selectionAction(ctx.onAskAssistantTextInSideChat)}
          key={row.htmlRender.attachmentId}
          environmentId={ctx.activeThreadEnvironmentId}
          htmlRender={row.htmlRender}
          threadRef={ctx.threadRef ?? undefined}
          onFullscreenChange={onFullscreenChange}
        />
      </AssistantCitationSource>
      {/* The highlight observer needs a data-thread-find-text node to notice this row mounting. */}
      <span
        aria-hidden
        data-thread-find-text
        data-thread-find-visual
        className={cn(
          "pointer-events-none absolute inset-0 rounded-md",
          active &&
            "outline-2 outline-(color:--app-theme-search-match-active-background,oklch(0.774202_0.151946_74.331))",
        )}
      />
    </div>
  );
}

export function McpAppTimelineRow({ row }: { row: Extract<TimelineRow, { kind: "mcp-app" }> }) {
  const ctx = use(TimelineRowCtx);
  const { awaitingUser } = use(TimelineRowActivityCtx);

  return (
    <div className="min-w-0 px-1">
      <McpAppFrame
        key={row.mcpApp.attachmentId}
        environmentId={ctx.activeThreadEnvironmentId}
        threadId={row.sourceThreadId}
        conversationThreadId={ctx.threadRef?.threadId ?? row.sourceThreadId}
        itemId={row.itemId}
        revision={row.revision}
        app={row.mcpApp}
        onSendMessage={ctx.onSendAppMessage}
        awaitingUser={awaitingUser}
        onFullscreenChange={(fullscreen) => ctx.onAppFullscreenChange(row.id, fullscreen)}
      />
    </div>
  );
}
