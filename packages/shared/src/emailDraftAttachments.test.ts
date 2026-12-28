import { describe, expect, it } from "vite-plus/test";

import { parseDraftAttachments, parseFileReference } from "./emailDraftTool.ts";

const HASH = "4e0b7a36782303fb84cd1f0c98de1164a0b42674e67e478ca54aeca179335014";

describe("parseDraftAttachments", () => {
  it("reads inline and referenced attachments, naming each", () => {
    expect(
      parseDraftAttachments({
        attachments: [
          { content: "SGk=", filename: "hi.txt", mimeType: "text/plain" },
          { content: `sha256:${HASH}:/Users/me/Report.pdf` },
          { content: "" },
          "junk",
        ],
      }),
    ).toEqual([
      { filename: "hi.txt", mimeType: "text/plain", content: "SGk=" },
      {
        filename: "Report.pdf",
        mimeType: "application/octet-stream",
        content: `sha256:${HASH}:/Users/me/Report.pdf`,
      },
    ]);
  });

  it("is empty for a call with no attachments", () => {
    expect(parseDraftAttachments({ to: ["a@b.co"] })).toEqual([]);
    expect(parseDraftAttachments(null)).toEqual([]);
  });
});

describe("parseFileReference", () => {
  it("reads a file reference and leaves inline contents alone", () => {
    expect(parseFileReference(`sha256:${HASH}:/tmp/a b.pdf`)).toEqual({
      sha256: HASH,
      path: "/tmp/a b.pdf",
    });
    expect(parseFileReference("SGk=")).toBeNull();
    expect(parseFileReference(`sha256:${HASH}:relative.pdf`)).toBeNull();
  });
});
