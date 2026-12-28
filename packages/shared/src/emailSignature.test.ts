import { describe, expect, it } from "vite-plus/test";

import {
  DEFAULT_EMAIL_SIGNATURE,
  emailBodyHtml,
  resolveEmailSignature,
  splitEmailSignature,
} from "./emailDraftTool.ts";

describe("resolveEmailSignature", () => {
  it("uses the default line when the text is empty", () => {
    expect(resolveEmailSignature({ emailSignatureEnabled: true, emailSignature: "  " })).toBe(
      DEFAULT_EMAIL_SIGNATURE,
    );
  });
  it("uses the user's own text", () => {
    expect(
      resolveEmailSignature({ emailSignatureEnabled: true, emailSignature: "Alice\nAcme" }),
    ).toBe("Alice\nAcme");
  });
  it("is null when switched off", () => {
    expect(resolveEmailSignature({ emailSignatureEnabled: false, emailSignature: "x" })).toBe(null);
  });
});

describe("splitEmailSignature", () => {
  it("splits a multi-line custom signature off the end", () => {
    expect(splitEmailSignature("Hi\n\nThanks\n\nAlice Smith\nAcme\n", "Alice Smith\nAcme")).toEqual(
      { message: "Hi\n\nThanks", signature: "Alice Smith\nAcme" },
    );
  });
  it("still finds the default line when a custom signature is set", () => {
    expect(splitEmailSignature("Hi\n\nSent via Context Systems", "Alice")).toEqual({
      message: "Hi",
      signature: DEFAULT_EMAIL_SIGNATURE,
    });
  });
  it("leaves a body without a signature alone", () => {
    expect(splitEmailSignature("Hi there", DEFAULT_EMAIL_SIGNATURE)).toEqual({
      message: "Hi there",
      signature: null,
    });
  });
});

describe("emailBodyHtml", () => {
  it("draws the default signature small, grey and linked", () => {
    expect(emailBodyHtml(`Hi Bob,\n\nThanks,\nAlice\n\n${DEFAULT_EMAIL_SIGNATURE}`, null)).toBe(
      "<p>Hi Bob,</p><p>Thanks,<br>Alice</p>" +
        '<p style="font-size:12px;color:#8a8a8a">Sent via ' +
        '<a href="https://contextsystems.com" style="color:#3b82f6">Context Systems</a></p>',
    );
  });
  it("escapes the user's words and leaves a body with no signature unsigned", () => {
    expect(emailBodyHtml('Use <b> & "quotes"', null)).toBe(
      "<p>Use &lt;b&gt; &amp; &quot;quotes&quot;</p>",
    );
  });
  it("draws the user's own signature small and grey", () => {
    expect(emailBodyHtml("Hi\n\nAlice Smith\nAcme", "Alice Smith\nAcme")).toBe(
      '<p>Hi</p><p style="font-size:12px;color:#8a8a8a">Alice Smith<br>Acme</p>',
    );
  });
});
