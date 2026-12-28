import {
  changeRequestLabelIsNumber,
  changeRequestOnKnownHost,
} from "@t3tools/client-runtime/change-request-links";
import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import type { PullRequestSummary } from "@t3tools/contracts/pullRequest";
import { useMessages } from "gt-react";
import type { ReactNode } from "react";

import { cn } from "~/lib/utils";
import { useProjects } from "~/state/entities";
import {
  inlinePullRequestSummaryAtom,
  linkedThreadPullRequestReference,
  useSharedPullRequestSummary,
} from "~/state/pullRequests";
import { useEnvironmentQuery } from "~/state/query";

import { ContextChip, ContextChipLabel } from "../ContextChip";
import { PULL_REQUEST_CHIP_KINDS } from "../contextChipParts";
import { PullRequestContextDetails } from "../PullRequestContextDetails";
import { PullRequestGlyph } from "../pullRequest/pullRequestIcons";
import { resolvePullRequestState } from "../pullRequest/pullRequestPresentation";
import { MarkdownExternalLinkContent } from "./MarkdownExternalLink";
import { resolveExternalWebLinkHost } from "./externalLinkContextMenu";

// Triple-click selection stops at flex and block boxes, so a chip inside prose is plain inline.
const INLINE_CHIP_CLASS_NAME =
  "inline whitespace-nowrap [&_svg]:inline-block [&_svg]:[vertical-align:-0.125em]";

interface WebLinkSource {
  readonly url: string;
  /** Null reads no state, as while the address is still being streamed. */
  readonly environmentId: EnvironmentId | null;
  readonly projectId: ProjectId | undefined;
}

interface PullRequestLinkSource extends WebLinkSource {
  readonly pullRequest: NonNullable<ReturnType<typeof changeRequestOnKnownHost>>;
}

function usePullRequestLinkSummary(source: PullRequestLinkSource): PullRequestSummary | null {
  const { environmentId, projectId, pullRequest } = source;
  const projects = useProjects();
  const reference =
    environmentId === null
      ? null
      : linkedThreadPullRequestReference(projects, environmentId, projectId ?? null, {
          host: pullRequest.authority ?? pullRequest.host,
          repository: pullRequest.repository,
          number: pullRequest.number,
        });
  // Mounted for its answers, which land in the shared summary read below.
  useEnvironmentQuery(
    environmentId === null || reference === null
      ? null
      : inlinePullRequestSummaryAtom({
          environmentId,
          input: { ...reference, allowStale: false },
        }),
  );
  return useSharedPullRequestSummary(environmentId, reference, { restoreDetail: true });
}

/**
 * The inside of a web link, the same in messages and in the composer: a pull request as its number
 * and state, any other page as its site icon and label.
 */
export function WebLinkContent({
  label,
  children,
  ...source
}: WebLinkSource & {
  /** The label as plain text; null when only `children` can draw it. */
  readonly label: string | null;
  readonly children?: ReactNode;
}) {
  const pullRequest = changeRequestOnKnownHost(source.url, useProjects());
  if (pullRequest !== null) {
    return (
      <PullRequestLinkContent {...source} pullRequest={pullRequest} label={label}>
        {children}
      </PullRequestLinkContent>
    );
  }
  return (
    <MarkdownExternalLinkContent
      host={resolveExternalWebLinkHost(source.url) ?? ""}
      plainText={label}
    >
      {children}
    </MarkdownExternalLinkContent>
  );
}

function PullRequestLinkContent({
  label,
  children,
  ...source
}: PullRequestLinkSource & { readonly label: string | null; readonly children: ReactNode }) {
  const messages = useMessages();
  const summary = usePullRequestLinkSummary(source);
  const state =
    summary === null
      ? null
      : resolvePullRequestState(
          { state: summary.state, isDraft: summary.isDraft ?? false },
          messages,
        );
  const Icon = state?.Icon ?? PullRequestGlyph.pullRequest;
  const icon = <Icon role="img" aria-label={state?.label} />;
  const kind =
    PULL_REQUEST_CHIP_KINDS[
      summary === null
        ? "unknown"
        : summary.state === "open" && summary.isDraft
          ? "draft"
          : summary.state
    ];
  const { number } = source.pullRequest;
  // The writer's own words carry meaning in a sentence, so they stay beside the state.
  if (
    label === null ||
    (label !== summary?.title && !changeRequestLabelIsNumber(label, source.url, number))
  ) {
    return (
      <MarkdownExternalLinkContent
        icon={
          <ContextChip kind={kind} className={INLINE_CHIP_CLASS_NAME}>
            {icon}
          </ContextChip>
        }
        plainText={label}
      >
        {children}
      </MarkdownExternalLinkContent>
    );
  }
  return (
    <ContextChip kind={kind} className={cn(INLINE_CHIP_CLASS_NAME, "[&_svg]:me-[0.2em]")}>
      {icon}
      <ContextChipLabel className="inline">#{number}</ContextChipLabel>
    </ContextChip>
  );
}

/** What hovering a web link shows: the pull request it names, else its address. */
export function WebLinkTooltip(source: WebLinkSource) {
  const pullRequest = changeRequestOnKnownHost(source.url, useProjects());
  return pullRequest === null ? (
    source.url
  ) : (
    <PullRequestLinkTooltip {...source} pullRequest={pullRequest} />
  );
}

function PullRequestLinkTooltip(source: PullRequestLinkSource) {
  const summary = usePullRequestLinkSummary(source);
  return summary === null ? (
    source.url
  ) : (
    <PullRequestContextDetails metadata={{ ...summary, isDraft: summary.isDraft ?? false }} />
  );
}
