import type { ContextMenuItem } from "@t3tools/contracts/ipc";

/** One entry in a message's right-click menu, mirroring a hover button beside the message. */
export interface MessageMenuAction {
  readonly id: string;
  readonly label: string;
  /** The hover button's icon, by its name in the app's menu icons. */
  readonly icon?: "reply" | "copy" | "link" | "pencil" | "volume-2" | "check" | "mail-open";
  readonly run: () => void;
  readonly disabled?: boolean;
  readonly separatorBefore?: boolean;
}

// Things inside a message with a menu of their own, or the browser's: links, media and fields.
const OWN_MENU_SELECTOR = "a, img, video, audio, input, textarea, [contenteditable='true']";

/**
 * Whether a right-click on a message opens its menu. Selected text in the message keeps the
 * ordinary menu, so Copy there still copies just the selection.
 */
export function opensMessageMenu(input: {
  readonly target: { readonly closest?: (selector: string) => unknown } | null;
  readonly selection: { readonly isCollapsed: boolean; readonly anchorNode: unknown } | null;
  readonly contains: (node: never) => boolean;
}): boolean {
  if (input.target?.closest?.(OWN_MENU_SELECTOR)) return false;
  const { selection } = input;
  return !selection || selection.isCollapsed || !input.contains(selection.anchorNode as never);
}

export function messageMenuItems(actions: readonly MessageMenuAction[]): ContextMenuItem[] {
  return actions.map(({ id, label, icon, disabled, separatorBefore }) => ({
    id,
    label,
    ...(icon ? { icon } : {}),
    ...(disabled ? { disabled } : {}),
    ...(separatorBefore ? { separatorBefore } : {}),
  }));
}

/** The action the menu returned, unless it was disabled or the menu was dismissed. */
export function pickedMessageMenuAction(
  actions: readonly MessageMenuAction[],
  clicked: string | null,
): MessageMenuAction | undefined {
  return actions.find((action) => action.id === clicked && !action.disabled);
}
