import { describe, expect, it } from "vite-plus/test";
import { replyExcerpt } from "./replyContext.logic";

describe("replyExcerpt", () => {
  it("keeps a short message as one plain line", () => {
    expect(replyExcerpt("can we make the\n\nloading thing  a single **color**")).toBe(
      "can we make the loading thing a single color",
    );
  });

  it("drops the orchestrator wrapper and context blocks, keeping chip labels", () => {
    const text =
      '<inbound_message channel="desktop" ref="desktop:1">\nfix [ChatView.tsx](t3-context:file/abc) please\n<t3_context id="x">{"big":"payload"}</t3_context>\n</inbound_message>';
    expect(replyExcerpt(text)).toBe("fix ChatView.tsx please");
  });

  it("strips list and heading markers and code fences", () => {
    expect(replyExcerpt("# Title\n- one\n```ts\nconst a = 1;\n```\n> quoted")).toBe(
      "Title one quoted",
    );
  });

  it("cuts a long message at a character limit with an ellipsis", () => {
    const excerpt = replyExcerpt("word ".repeat(40), 20);
    expect(Array.from(excerpt)).toHaveLength(20);
    expect(excerpt.endsWith("…")).toBe(true);
  });

  it("does not split an emoji when cutting", () => {
    expect(replyExcerpt("\u{1F600}".repeat(10), 5)).toBe("\u{1F600}".repeat(4) + "…");
  });
});
