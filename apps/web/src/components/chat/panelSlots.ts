import { useSyncExternalStore } from "react";

/**
 * Elements in side panels that the main chat renders into: the messages and input of its open
 * thread, and the dock that holds the input over the messages. The main chat owns that state, so it
 * draws there through a portal instead of the panel keeping a second copy.
 */
export type PanelSlot = "thread-messages" | "thread-dock" | "thread-activity" | "thread-input";

const slots = new Map<string, HTMLElement>();
const listeners = new Set<() => void>();
const slotKey = (slot: PanelSlot, threadKey: string) => `${slot}:${threadKey}`;

export function setPanelSlot(slot: PanelSlot, threadKey: string, element: HTMLElement | null) {
  const key = slotKey(slot, threadKey);
  if (element) slots.set(key, element);
  else slots.delete(key);
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function usePanelSlot(slot: PanelSlot, threadKey: string | null): HTMLElement | null {
  return useSyncExternalStore(subscribe, () =>
    threadKey ? (slots.get(slotKey(slot, threadKey)) ?? null) : null,
  );
}
