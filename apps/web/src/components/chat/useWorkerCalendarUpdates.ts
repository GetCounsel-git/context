/** The held calendar changes the main chat's workers proposed, refetched as they change. */
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { useEffect } from "react";

import { useQuietThreadShells } from "../../state/entities";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { workerCalendarUpdates, type WorkerCalendarUpdate } from "./mainChatCalendarUpdates.logic";

export function useWorkerCalendarUpdates(
  environmentId: EnvironmentId | null,
  threadIds: ReadonlyArray<ThreadId>,
): ReadonlyArray<WorkerCalendarUpdate> {
  const ids = [...new Set(threadIds)].toSorted();
  const list = useEnvironmentQuery(
    environmentId && ids.length > 0
      ? serverEnvironment.contextCalendarUpdateList({
          environmentId,
          input: { originThreadIds: ids },
        })
      : null,
  );
  const latestActivity =
    useQuietThreadShells()
      .filter((shell) => ids.includes(shell.id))
      .map((shell) => shell.updatedAt)
      .toSorted()
      .at(-1) ?? "";
  const { refresh } = list;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- refetches the server's held calendar changes when a worker changes, so a new proposal shows without a reload
  useEffect(() => {
    if (latestActivity !== "") refresh();
  }, [latestActivity, refresh]);
  return workerCalendarUpdates(list.data?.updates ?? []);
}
