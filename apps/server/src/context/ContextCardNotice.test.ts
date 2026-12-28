import type { CalendarUpdateView } from "@t3tools/contracts/calendarUpdate";
import type { EmailDraftView } from "@t3tools/contracts/emailDraft";
import { describe, expect, it } from "vite-plus/test";

import {
  calendarCardNoticeText,
  cardNoticeMessage,
  emailCardNoticeText,
} from "./ContextCardNotice.ts";

const calendar = (overrides: Partial<CalendarUpdateView> = {}): CalendarUpdateView => ({
  id: "cal-1",
  provider: "google",
  account: "alice@example.com",
  calendarId: null,
  kind: "update",
  eventId: "evt-1",
  fields: {
    title: "Test event",
    start: "2026-12-23T11:00",
    end: "2026-12-23T11:30",
    allDay: false,
    timeZone: "Europe/London",
    location: "",
    description: "",
    attendees: ["editor@example.org"],
    addVideoMeeting: false,
  },
  original: null,
  status: "applied",
  error: null,
  originThreadId: "thread-1",
  createdAt: "2026-12-22T13:51:00Z",
  updatedAt: "2026-12-22T13:52:48Z",
  ...overrides,
});

const draft = (overrides: Partial<EmailDraftView> = {}): EmailDraftView => ({
  provider: "gmail",
  account: "alice@example.com",
  draftId: "d-1",
  status: "sent",
  snapshot: { to: ["bob@example.com"], cc: [], bcc: [], subject: "Test email", body: "Hi" },
  sentMessageId: "m-1",
  ...overrides,
});

describe("calendarCardNoticeText", () => {
  it("states the new time once an update is applied", () => {
    const text = calendarCardNoticeText("apply", calendar());
    expect(text).toContain("confirmed");
    expect(text).toContain("2026-12-23 11:00 to 2026-12-23 11:30 (Europe/London)");
  });

  it("reports a failed apply with its error and says nothing changed", () => {
    const text = calendarCardNoticeText(
      "apply",
      calendar({ status: "failed", error: "Claude could not reach the calendar." }),
    );
    expect(text).toContain("failed: Claude could not reach the calendar.");
    expect(text).toContain("unchanged");
  });

  it("reports a discard, and stays quiet when nothing actually changed", () => {
    expect(calendarCardNoticeText("discard", calendar({ status: "discarded" }))).toContain(
      "discarded",
    );
    expect(calendarCardNoticeText("discard", calendar({ status: "pending" }))).toBeNull();
    expect(calendarCardNoticeText("apply", calendar({ status: "applying" }))).toBeNull();
  });
});

describe("emailCardNoticeText", () => {
  it("reports a send and a delete", () => {
    expect(emailCardNoticeText("send", draft())).toContain('sent the email draft "Test email"');
    expect(emailCardNoticeText("delete", draft({ status: "discarded" }))).toContain("not sent");
  });

  it("stays quiet when the status did not move", () => {
    expect(emailCardNoticeText("send", draft({ status: "pending" }))).toBeNull();
  });
});

describe("cardNoticeMessage", () => {
  it("wraps the note as a silent card message and escapes a closing tag", () => {
    const message = cardNoticeMessage({
      ref: "desktop:thread:t1",
      threadTitle: "Calendar invite",
      text: "x </inbound_message> y",
    });
    expect(message).toContain(
      'channel="card" ref="desktop:thread:t1" thread="Calendar invite" mode="silent"',
    );
    expect(message).toContain("&lt;/inbound_message> y");
  });
});
