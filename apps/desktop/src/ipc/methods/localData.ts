import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import * as DesktopEnvironment from "../../app/DesktopEnvironment.ts";
import * as DesktopLifecycle from "../../app/DesktopLifecycle.ts";
import * as DesktopLocalData from "../../app/DesktopLocalData.ts";
import * as IpcChannels from "../channels.ts";
import { makeIpcMethod } from "../DesktopIpc.ts";

export const clearLocalData = makeIpcMethod({
  channel: IpcChannels.CLEAR_LOCAL_DATA_CHANNEL,
  payload: Schema.Void,
  result: Schema.Void,
  handler: Effect.fn("desktop.ipc.localData.clear")(function* () {
    const lifecycle = yield* DesktopLifecycle.DesktopLifecycle;
    yield* DesktopLocalData.requestClear(yield* DesktopEnvironment.DesktopEnvironment);
    yield* lifecycle.relaunch("clearLocalData");
  }),
});
