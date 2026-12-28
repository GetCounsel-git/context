import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import type { MouseEvent as ReactMouseEvent } from "react";
import { contextMenuSourceOf } from "../../contextMenuSource";
import { writeTextToClipboard } from "../../hooks/useCopyToClipboard";
import { readLocalApi } from "../../localApi";
import { toastManager } from "../ui/toast";
import {
  type MessageMenuAction,
  messageMenuItems,
  opensMessageMenu,
  pickedMessageMenuAction,
} from "./messageContextMenu.logic";

export type { MessageMenuAction } from "./messageContextMenu.logic";

/** Opens a message's right-click menu with `actions`, Reply first. */
export function openMessageContextMenu(
  event: ReactMouseEvent<HTMLElement>,
  actions: readonly MessageMenuAction[],
): void {
  if (actions.length === 0 || event.defaultPrevented) return;
  const container = event.currentTarget;
  if (
    !opensMessageMenu({
      target: event.target as Partial<Element> | null,
      selection: container.ownerDocument.getSelection(),
      contains: (node: Node | null) => container.contains(node),
    })
  )
    return;
  const api = readLocalApi();
  if (!api) return;
  event.preventDefault();
  void api.contextMenu
    .show(
      messageMenuItems(actions),
      { x: event.clientX, y: event.clientY },
      contextMenuSourceOf(event),
    )
    .then(
      (clicked) => pickedMessageMenuAction(actions, clicked)?.run(),
      (error: unknown) => console.error(error),
    );
}

/** Copies from a message's menu, which has no button to flash, so only a failure shows. */
export function copyFromMessageMenu(
  text: string,
  failedTitle: string,
  extraFlavors?: Readonly<Record<string, string>>,
): void {
  void writeTextToClipboard(text, undefined, extraFlavors).then(undefined, (error: unknown) => {
    const description = thrownErrorMessage(error);
    toastManager.add({
      type: "error",
      title: failedTitle,
      ...(description ? { description } : {}),
    });
  });
}
