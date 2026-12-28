import { MessageId, RunId } from "@t3tools/contracts/baseSchemas";
import { describe, expect, it } from "vite-plus/test";
import {
  observeTimelineRun,
  openTimelineAtEnd,
  readTimelinePosition,
  rememberTimelinePosition,
} from "./timelineScrollAnchoring";

describe("observeTimelineRun", () => {
  const existing = {
    threadKey: "environment:thread",
    hydrated: true,
    runId: RunId.make("existing-run"),
    queued: false,
    messageId: MessageId.make("existing-message"),
  };
  const next = {
    ...existing,
    runId: RunId.make("new-run"),
    messageId: MessageId.make("new-message"),
  };

  it("does not mistake delayed hydration for a newly started turn", () => {
    const loading = { ...existing, hydrated: false, runId: null, messageId: null };
    const opened = observeTimelineRun(null, loading);
    const stillLoading = observeTimelineRun(opened.observation, loading);
    const hydrated = observeTimelineRun(stillLoading.observation, existing);
    expect(hydrated.anchorMessageId).toBeNull();
    expect(observeTimelineRun(hydrated.observation, next).anchorMessageId).toBe(next.messageId);
  });

  it("waits for a new run's user message and frames it only once", () => {
    const opened = observeTimelineRun(null, existing);
    const waiting = observeTimelineRun(opened.observation, { ...next, messageId: null });
    expect(waiting.anchorMessageId).toBeNull();
    const ready = observeTimelineRun(waiting.observation, next);
    expect(ready.anchorMessageId).toBe(next.messageId);
    expect(observeTimelineRun(ready.observation, next).anchorMessageId).toBeNull();
  });

  it("waits for a queued run to start before framing it", () => {
    const opened = observeTimelineRun(null, { ...existing, queued: true });
    expect(opened.anchorMessageId).toBeNull();
    expect(observeTimelineRun(opened.observation, existing).anchorMessageId).toBe(
      existing.messageId,
    );
  });
});

describe("openTimelineAtEnd", () => {
  it("makes a thread left scrolled up open at its end, keeping the rest of its position", () => {
    const position = { rowId: "row", offsetWithinRow: 12, scrollOffset: 400, atEnd: false };
    rememberTimelinePosition("environment:side-chat", position, false);
    openTimelineAtEnd("environment:side-chat");
    expect(readTimelinePosition("environment:side-chat")).toEqual({ ...position, atEnd: true });
  });

  it("leaves a thread with no remembered position alone", () => {
    openTimelineAtEnd("environment:never-opened");
    expect(readTimelinePosition("environment:never-opened")).toBeUndefined();
  });
});
