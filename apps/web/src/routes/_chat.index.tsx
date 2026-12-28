import { CONTEXT_COORDINATOR_THREAD_ID } from "../components/chat/messageThreads";
import { createFileRoute, useRouter } from "@tanstack/react-router";
import { useEffect } from "react";

import { HostedEmptyState } from "../components/HostedEmptyState";
import { useEnvironments, usePrimaryEnvironment } from "../state/environments";

function ChatIndexRouteView() {
  const { authGateState } = Route.useRouteContext();
  const { environments, isReady } = useEnvironments();

  if (authGateState.status === "hosted-static") {
    if (!isReady) return null;
    if (environments.length === 0) return <HostedEmptyState />;
  }

  return <CoordinatorLanding />;
}

/** Context mode's thread id for the Coordinator: the one conversation users are dropped into. */

function CoordinatorLanding() {
  const primary = usePrimaryEnvironment();
  const router = useRouter();
  const environmentId = primary?.environmentId ?? null;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- opens the Coordinator thread as soon as the primary environment is known
  useEffect(() => {
    if (environmentId === null) return;
    void router.navigate({
      to: "/$environmentId/$threadId",
      params: { environmentId, threadId: CONTEXT_COORDINATOR_THREAD_ID },
      replace: true,
    });
  }, [environmentId, router]);
  return null;
}

export const Route = createFileRoute("/_chat/")({
  component: ChatIndexRouteView,
});
