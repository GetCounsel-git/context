import { useMainInputClaimStore } from "../../composerFocusStore";
import { cn } from "~/lib/utils";
import { COMPOSER_DOCK, STRIP_ROOM } from "./ActivityStrip";
import { setPanelSlot } from "./panelSlots";

/**
 * Native, because React sends events from the portaled messages to the main chat instead. Not in the
 * capture phase, so a control the press lands on acts before the input replaces it.
 */
const takeInputOnPress = (pane: HTMLElement | null) => {
  const take = () => useMainInputClaimStore.getState().claim(null);
  pane?.addEventListener("pointerdown", take);
  return () => pane?.removeEventListener("pointerdown", take);
};

/** The side panel's room for one thread. The main chat draws its messages and the input here. */
export function ReplyThreadPane({ threadKey }: { threadKey: string }) {
  const messages = (element: HTMLElement | null) => {
    setPanelSlot("thread-messages", threadKey, element);
    return () => setPanelSlot("thread-messages", threadKey, null);
  };
  const dock = (element: HTMLElement | null) => {
    setPanelSlot("thread-dock", threadKey, element);
    return () => setPanelSlot("thread-dock", threadKey, null);
  };
  const activity = (element: HTMLElement | null) => {
    setPanelSlot("thread-activity", threadKey, element);
    return () => setPanelSlot("thread-activity", threadKey, null);
  };
  const input = (element: HTMLElement | null) => {
    setPanelSlot("thread-input", threadKey, element);
    return () => setPanelSlot("thread-input", threadKey, null);
  };
  return (
    <div
      // Gives the messages the side gutters they have in the main chat.
      data-chat-canvas
      data-reply-pane
      className="relative flex h-full min-h-0 flex-col bg-background [--chat-timeline-gutter:var(--app-scrollbar-width)]"
      ref={takeInputOnPress}
    >
      <div ref={messages} className="relative flex min-h-0 flex-1 flex-col" />
      <div ref={dock} className={cn(COMPOSER_DOCK, "z-10")}>
        <div className="chat-composer-lane">
          <div
            ref={activity}
            className={cn("mx-auto w-full max-w-(--chat-content-max-width)", STRIP_ROOM)}
          />
        </div>
        <div ref={input} className="pointer-events-auto" />
      </div>
    </div>
  );
}
