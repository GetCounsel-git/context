import { describe, expect, it } from "vite-plus/test";

import {
  allDayTiles,
  attendeeDiff,
  calendarChangeNeedsApproval,
  calendarChanges,
  calendarConfirmLabel,
  calendarKindLabel,
  calendarUpdateFromToolCall,
  dayOfWeek,
  formatEventWhenParts,
  gridHours,
  isSameDayTimed,
  minutesOfDay,
  outsideGuests,
} from "./calendarUpdate.ts";

const event = {
  title: "Planning",
  start: "2026-10-27T14:00",
  end: "2026-10-27T15:30",
  timeZone: "Europe/London",
  allDay: false,
  location: "",
  description: "",
  attendees: [] as string[],
};

describe("formatEventWhenParts", () => {
  it("keeps the day and the times apart", () => {
    const event = {
      title: "",
      start: "2026-12-23T10:00",
      end: "2026-12-23T10:30",
      timeZone: "Europe/London",
      allDay: false,
      location: "",
      description: "",
      attendees: [],
    };
    expect(formatEventWhenParts(event, 2026)).toEqual({
      date: "Wed, Dec 23",
      time: "10 – 10:30 AM",
    });
    expect(
      formatEventWhenParts(
        { ...event, allDay: true, start: "2026-12-23", end: "2026-12-23" },
        2026,
      ),
    ).toEqual({ date: "Wed, Dec 23", time: "All day" });
  });
});

describe("dayOfWeek", () => {
  it("knows the weekday without a Date", () => {
    expect(dayOfWeek(2026, 12, 22)).toBe(2);
    expect(dayOfWeek(2000, 1, 1)).toBe(6);
  });
});

describe("calendarChanges", () => {
  it("lists what an update changes, treating guests case-insensitively", () => {
    expect(calendarChanges(null, event)).toEqual([]);
    expect(calendarChanges(event, { ...event, start: "2026-10-27T15:00" })).toEqual(["time"]);
    expect(
      calendarChanges(
        { ...event, attendees: ["a@x.com"] },
        { ...event, title: "Plan", attendees: ["A@x.com"] },
      ),
    ).toEqual(["title"]);
    expect(attendeeDiff(["a@x.com", "b@x.com"], ["B@x.com", "c@x.com"])).toEqual({
      added: ["c@x.com"],
      removed: ["a@x.com"],
    });
  });

  it("labels the change and its confirm like iOS", () => {
    expect(calendarKindLabel("update", ["time"])).toBe("Move event");
    expect(calendarKindLabel("update", ["time", "title"])).toBe("Change event");
    expect(calendarConfirmLabel("create", true)).toBe("Send invite");
    expect(calendarConfirmLabel("create", false)).toBe("Add event");
    expect(calendarConfirmLabel("cancel", false)).toBe("Remove event");
  });
});

describe("calendarUpdateFromToolCall", () => {
  it("finds the proposal in Context's own tool result, in any wrapping", () => {
    const result = { id: "abc", kind: "create", status: "pending", note: "" };
    expect(
      calendarUpdateFromToolCall({ toolName: "mcp__t3__calendar_update_propose", output: result }),
    ).toEqual({ id: "abc" });
    expect(
      calendarUpdateFromToolCall({
        toolName: "calendar_update_propose",
        output: { content: [{ type: "text", text: JSON.stringify(result) }] },
      }),
    ).toEqual({ id: "abc" });
  });

  it("ignores other tools and failed proposals", () => {
    expect(
      calendarUpdateFromToolCall({
        toolName: "outlook_create_event",
        output: { id: "x", kind: "y" },
      }),
    ).toBeNull();
    expect(
      calendarUpdateFromToolCall({
        toolName: "calendar_update_propose",
        output: { code: "invalid_request", message: "end must come after start." },
      }),
    ).toBeNull();
  });
});

describe("calendarChangeNeedsApproval", () => {
  const change = (attendees: string[], original: string[] | null = null) => ({
    account: "me@firm.com",
    fields: { attendees },
    original: original === null ? null : { attendees: original },
  });

  it("asks only when a guest is outside the account's firm, as iOS does", () => {
    expect(calendarChangeNeedsApproval(change([]))).toBe(false);
    expect(calendarChangeNeedsApproval(change(["colleague@FIRM.com", "me@firm.com"]))).toBe(false);
    expect(calendarChangeNeedsApproval(change(["client@other.com"]))).toBe(true);
  });

  it("counts the guests a cancel or update tells, not only the new list", () => {
    expect(calendarChangeNeedsApproval(change([], ["client@other.com"]))).toBe(true);
  });

  it("treats everyone else as outside for an account on a free mail domain", () => {
    expect(outsideGuests("me@gmail.com", ["friend@gmail.com", "me@gmail.com"])).toEqual([
      "friend@gmail.com",
    ]);
  });
});

describe("event pictures", () => {
  it("frames an event's hours tightly, an hour either side and at least four", () => {
    expect(gridHours([{ start: 14 * 60, end: 15 * 60 + 30 }])).toEqual({ from: 13, to: 17 });
    expect(gridHours([{ start: 19 * 60, end: 20 * 60 }])).toEqual({ from: 18, to: 22 });
    expect(gridHours([{ start: 23 * 60, end: 24 * 60 }])).toEqual({ from: 20, to: 24 });
    expect(gridHours([{ start: 6 * 60, end: 7 * 60 }])).toEqual({ from: 5, to: 9 });
    expect(minutesOfDay("2026-10-27T09:45")).toBe(585);
    expect(minutesOfDay("2026-10-27")).toBeNull();
  });

  it("lists an all-day event's days, across a month end, with the rest counted", () => {
    expect(allDayTiles("2026-10-30", "2026-11-02")).toEqual({
      days: ["2026-10-30", "2026-10-31", "2026-11-01", "2026-11-02"],
      more: 0,
    });
    expect(allDayTiles("2026-12-28", "2027-01-03")).toEqual({
      days: ["2026-12-28", "2026-12-29", "2026-12-30", "2026-12-31", "2027-01-01"],
      more: 2,
    });
    expect(
      isSameDayTimed({ start: "2026-10-27T23:00", end: "2026-10-28T01:00", allDay: false }),
    ).toBe(false);
  });
});
