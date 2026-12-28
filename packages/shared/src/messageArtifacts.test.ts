import { describe, expect, it } from "vite-plus/test";

import { emailDraftFromLink } from "./emailDraftTool.ts";
import { extractMessageArtifacts } from "./messageArtifacts.ts";

const drafts = {
  match: emailDraftFromLink,
  key: (draft: { provider: string; draftId: string }) => `${draft.provider}:${draft.draftId}`,
};
const GMAIL = "https://mail.google.com/mail/?authuser=me#all?compose=thread-f:1%2Bmsg-a:r123";
const OTHER_GMAIL = "https://mail.google.com/mail/#drafts?compose=msg-a:r456";

const extract = (text: string) => extractMessageArtifacts(text, drafts);

describe("extractMessageArtifacts", () => {
  it("takes a bare link out of a sentence without leaving punctuation", () => {
    const result = extract(`I made a draft in your Gmail; it hasn't been sent: ${GMAIL}.`);
    expect(result.text).toBe("I made a draft in your Gmail; it hasn't been sent.");
    expect(result.artifacts).toEqual([{ provider: "gmail", draftId: "r123" }]);
  });

  it("keeps a descriptive label as plain words", () => {
    const result = extract(`I saved [a test email to Bob](${GMAIL}) as a draft.`);
    expect(result.text).toBe("I saved a test email to Bob as a draft.");
    expect(result.artifacts).toHaveLength(1);
  });

  it("drops a generic label and the list item that only introduced the link", () => {
    const result = extract(
      `Done.\n\n- **Draft:** [Open in Gmail](${GMAIL})\n- **To:** bob@example.com`,
    );
    expect(result.text).toBe("Done.\n\n- **To:** bob@example.com");
  });

  it("removes a link on its own line and empty parentheses", () => {
    expect(extract(`Saved it.\n\n<${GMAIL}>\n\nAnything else?`).text).toBe(
      "Saved it.\n\nAnything else?",
    );
    expect(extract(`Draft ready (${GMAIL}).`).text).toBe("Draft ready.");
  });

  it("shows each draft once, in order", () => {
    const result = extract(`First ${OTHER_GMAIL} then ${GMAIL} and again ${OTHER_GMAIL}`);
    expect(result.artifacts.map((draft) => draft.draftId)).toEqual(["r456", "r123"]);
  });

  it("leaves code, ordinary links and text without drafts untouched", () => {
    const code = `\`${GMAIL}\`\n\n\`\`\`\n${GMAIL}\n\`\`\``;
    expect(extract(code)).toEqual({ text: code, artifacts: [] });
    const plain = "See [the docs](https://example.com/docs): it's there.";
    expect(extract(plain)).toEqual({ text: plain, artifacts: [] });
  });
});
