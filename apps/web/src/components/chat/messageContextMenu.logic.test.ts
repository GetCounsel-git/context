import { describe, expect, it } from "@effect/vitest";
import {
  messageMenuItems,
  opensMessageMenu,
  pickedMessageMenuAction,
} from "./messageContextMenu.logic";

const noop = () => {};
const actions = [
  { id: "reply", label: "Reply", icon: "reply" as const, run: noop },
  { id: "copy", label: "Copy", run: noop, separatorBefore: true },
  { id: "edit", label: "Edit from here", run: noop, disabled: true },
];

describe("message context menu", () => {
  it("lists the actions in order with their separators", () => {
    expect(messageMenuItems(actions)).toEqual([
      { id: "reply", label: "Reply", icon: "reply" },
      { id: "copy", label: "Copy", separatorBefore: true },
      { id: "edit", label: "Edit from here", disabled: true },
    ]);
  });

  it("runs only an enabled action the menu returned", () => {
    expect(pickedMessageMenuAction(actions, "reply")?.id).toBe("reply");
    expect(pickedMessageMenuAction(actions, "edit")).toBeUndefined();
    expect(pickedMessageMenuAction(actions, null)).toBeUndefined();
  });

  it("leaves links, media, fields and selected text to their own menus", () => {
    const plain = { closest: () => null };
    const link = { closest: () => ({}) };
    const contains = () => true;
    expect(opensMessageMenu({ target: plain, selection: null, contains })).toBe(true);
    expect(opensMessageMenu({ target: link, selection: null, contains })).toBe(false);
    expect(
      opensMessageMenu({
        target: plain,
        selection: { isCollapsed: false, anchorNode: {} },
        contains,
      }),
    ).toBe(false);
    expect(
      opensMessageMenu({
        target: plain,
        selection: { isCollapsed: false, anchorNode: {} },
        contains: () => false,
      }),
    ).toBe(true);
  });
});
