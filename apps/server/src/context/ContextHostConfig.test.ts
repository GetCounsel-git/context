import { describe, expect, it } from "vite-plus/test";

import { codexConnectorWriteBlocks } from "./ContextHostConfig.ts";

describe("codexConnectorWriteBlocks", () => {
  it("switches off Codex's mail sends and calendar writes, leaving reads on", () => {
    const blocks = codexConnectorWriteBlocks() as Record<string, Record<string, unknown>>;
    const google = blocks["apps.connector_947e0d954944416db111db556030eea6.tools"];
    expect(Object.keys(google ?? {}).toSorted()).toEqual([
      "google_calendar.create_event",
      "google_calendar.delete_event",
      "google_calendar.update_event",
    ]);
    expect(google?.["google_calendar.create_event"]).toEqual({ enabled: false });
    const outlook = blocks["apps.connector_e6a7394682e24467ac68c60696f275a4.tools"];
    expect(outlook).toHaveProperty("microsoft_outlook_calendar.create_event");
    expect(blocks["apps.connector_2128aebfecb84f64a069897515042a44.tools"]).toHaveProperty(
      "gmail.send_message",
    );
  });
});
