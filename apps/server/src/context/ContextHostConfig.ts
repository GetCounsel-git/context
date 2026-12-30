/**
 * Declarative host policy resolution for Context Mode (`local` vs. `hosted`).
 *
 * Local desktop mode carries zero vendor-specific defaults. Hosted mode reads explicit
 * `ServerSettings.contextHost` first and falls back to legacy hosted defaults only when
 * omitted so existing hosted VMs stay backward-compatible without config lockstep.
 */
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerSettings } from "@t3tools/contracts/settings";
import {
  IS_HOSTED_CONTEXT_MODE,
  IS_LOCAL_CONTEXT_MODE,
} from "@t3tools/provider-core/server/orchestrationInstructions";

const HOSTED_LEGACY_FALLBACK_PROVIDER_ID = ProviderInstanceId.make("counsel");
const HOSTED_LEGACY_EXTRA_CLAUDE_DISALLOWED_TOOLS: ReadonlyArray<string> = [
  "mcp__claude_ai_Counsel__*",
];
const HOSTED_LEGACY_MANAGED_LOCAL_PROXY_SERVERS: ReadonlyArray<string> = [
  "counsel",
  "context_messaging",
];

/** Desktop: mail leaves only through Context's own send step, so the Gmail and Outlook connectors' send tools stay off. */
const LOCAL_CLAUDE_MAIL_SEND_DISALLOWED_TOOLS: ReadonlyArray<string> = [
  "mcp__claude_ai_Gmail__send_message",
  "mcp__claude_ai_Gmail__reply",
  "mcp__claude_ai_Gmail__forward",
  "mcp__claude_ai_Microsoft_365__outlook_send_mail",
  "mcp__claude_ai_Microsoft_365__outlook_send_draft",
  "mcp__claude_ai_Microsoft_365__outlook_forward_mail",
];

/**
 * Desktop: calendar changes are proposed with `calendar_update_propose` and applied only when the
 * user confirms the card, so the connectors' calendar write tools stay off for thread sessions.
 * The one-shot run that applies a confirmed change is a separate process and keeps its one tool.
 */
const LOCAL_CLAUDE_CALENDAR_WRITE_DISALLOWED_TOOLS: ReadonlyArray<string> = [
  "mcp__claude_ai_Microsoft_365__outlook_create_event",
  "mcp__claude_ai_Microsoft_365__outlook_update_event",
  "mcp__claude_ai_Microsoft_365__outlook_delete_event",
  "mcp__claude_ai_Google_Calendar__create_event",
  "mcp__claude_ai_Google_Calendar__update_event",
  "mcp__claude_ai_Google_Calendar__delete_event",
];

/**
 * Desktop: Slack and Teams messages are proposed with `chat_message_propose` and posted only when
 * the user sends the card, so the connectors' posting tools stay off for thread sessions. Kept in
 * step with CHAT_SEND_TOOL_NAMES in ContextChatMessageActions.ts (the one-shot keeps its one tool).
 */
const LOCAL_CLAUDE_CHAT_SEND_DISALLOWED_TOOLS: ReadonlyArray<string> = [
  "mcp__claude_ai_Slack__slack_send_message",
  "mcp__claude_ai_Slack__slack_schedule_message",
  "mcp__claude_ai_Microsoft_365__teams_send_channel_message",
  "mcp__claude_ai_Microsoft_365__teams_send_chat_message",
  "mcp__claude_ai_Microsoft_365__teams_reply_channel_message",
];

/** The Gmail app's id in ChatGPT's connector catalog, which Codex keys its per-app settings by. */
const CODEX_GMAIL_APP_ID = "connector_2128aebfecb84f64a069897515042a44";

const CODEX_OUTLOOK_APP_ID = "connector_4aaab2856305417b993eca9a216aaf6e";
const CODEX_OUTLOOK_SEND_TOOLS = [
  "send_email",
  "send_email_on_behalf",
  "reply_to_email",
  "forward_email",
  "schedule_email",
  "unsubscribe_via_mailto",
];

// Codex's calendar apps, keyed as ChatGPT's connector catalog lists them. The Google tool names
// are from Codex's tool cache; the Outlook calendar app's are not cached here and follow its
// naming, so a wrong one only leaves that tool on.
const CODEX_GOOGLE_CALENDAR_APP_ID = "connector_947e0d954944416db111db556030eea6";
const CODEX_OUTLOOK_CALENDAR_APP_ID = "connector_e6a7394682e24467ac68c60696f275a4";
const CODEX_CALENDAR_WRITE_TOOLS = ["create_event", "update_event", "delete_event"];
const CODEX_OUTLOOK_CALENDAR_WRITE_TOOLS = [...CODEX_CALENDAR_WRITE_TOOLS, "cancel_event"];

const disabledTools = (prefix: string, tools: ReadonlyArray<string>) =>
  Object.fromEntries(tools.map((tool) => [`${prefix}.${tool}`, { enabled: false }]));

/**
 * Codex's per-app tool switches for desktop: mail leaves only through Context's send step, and
 * calendar changes only through `calendar_update_propose`. Codex names tools `<app>.<tool>`.
 */
export const codexConnectorWriteBlocks = (): Record<string, unknown> => ({
  [`apps.${CODEX_GMAIL_APP_ID}.tools`]: disabledTools("gmail", [
    "send_message",
    "reply",
    "forward",
  ]),
  [`apps.${CODEX_OUTLOOK_APP_ID}.tools`]: disabledTools(
    "microsoft_outlook_email",
    CODEX_OUTLOOK_SEND_TOOLS,
  ),
  [`apps.${CODEX_GOOGLE_CALENDAR_APP_ID}.tools`]: disabledTools(
    "google_calendar",
    CODEX_CALENDAR_WRITE_TOOLS,
  ),
  [`apps.${CODEX_OUTLOOK_CALENDAR_APP_ID}.tools`]: disabledTools(
    "microsoft_outlook_calendar",
    CODEX_OUTLOOK_CALENDAR_WRITE_TOOLS,
  ),
});

/** Desktop: the same rule for Codex as `LOCAL_CLAUDE_*_DISALLOWED_TOOLS` for Claude. */
export const resolveContextCodexMailSendConfig = (): Record<string, unknown> =>
  IS_LOCAL_CONTEXT_MODE ? codexConnectorWriteBlocks() : {};

/**
 * Base Claude built-ins disallowed in every Context Mode host because they bypass T3 messaging
 * or scheduling or wait on an unwatched interactive UI.
 */
export const BASE_CONTEXT_CLAUDE_DISALLOWED_TOOLS: ReadonlyArray<string> = [
  "AskUserQuestion",
  "EnterPlanMode",
  "ExitPlanMode",
  "SendMessage",
  "CronCreate",
  "CronDelete",
  "CronList",
  "ScheduleWakeup",
];

export type ContextKernelOwner = "t3" | "external";
export type ContextMemoryOwner = ContextKernelOwner;

export interface ContextKernelOwnership {
  readonly memoryOwner: ContextKernelOwner;
  readonly workspaceOwner: ContextKernelOwner;
  readonly builtInSchedulesOwner: ContextKernelOwner;
}

export function resolveFallbackProviderInstanceId(
  settings?: ServerSettings,
): ProviderInstanceId | null {
  const configured = settings?.contextHost?.fallbackProviderInstanceId;
  if (configured !== undefined && configured !== null) {
    return configured;
  }
  return IS_HOSTED_CONTEXT_MODE ? HOSTED_LEGACY_FALLBACK_PROVIDER_ID : null;
}

export function resolveContextClaudeDisallowedTools(
  settings?: ServerSettings,
): ReadonlyArray<string> {
  const configured = settings?.contextHost?.extraClaudeDisallowedTools ?? [];
  const extra =
    configured.length > 0
      ? configured
      : IS_HOSTED_CONTEXT_MODE
        ? HOSTED_LEGACY_EXTRA_CLAUDE_DISALLOWED_TOOLS
        : [];
  return [
    ...BASE_CONTEXT_CLAUDE_DISALLOWED_TOOLS,
    ...extra,
    ...(IS_LOCAL_CONTEXT_MODE
      ? [
          ...LOCAL_CLAUDE_MAIL_SEND_DISALLOWED_TOOLS,
          ...LOCAL_CLAUDE_CALENDAR_WRITE_DISALLOWED_TOOLS,
          ...LOCAL_CLAUDE_CHAT_SEND_DISALLOWED_TOOLS,
        ]
      : []),
  ];
}

export function resolveManagedLocalProxyServers(settings?: ServerSettings): ReadonlySet<string> {
  const configured = settings?.contextHost?.managedLocalProxyServers ?? [];
  if (configured.length > 0) {
    return new Set(configured);
  }
  if (IS_HOSTED_CONTEXT_MODE) {
    return new Set(HOSTED_LEGACY_MANAGED_LOCAL_PROXY_SERVERS);
  }
  return new Set();
}

export function resolveContextMemoryOwner(settings?: ServerSettings): ContextKernelOwner {
  const configured = settings?.contextHost?.memoryOwner;
  if (configured === "t3" || configured === "external") {
    return configured;
  }
  return IS_LOCAL_CONTEXT_MODE ? "t3" : "external";
}

export function resolveContextWorkspaceOwner(settings?: ServerSettings): ContextKernelOwner {
  const configured = settings?.contextHost?.workspaceOwner;
  if (configured === "t3" || configured === "external") {
    return configured;
  }
  return IS_LOCAL_CONTEXT_MODE ? "t3" : "external";
}

export function resolveContextBuiltInSchedulesOwner(settings?: ServerSettings): ContextKernelOwner {
  const configured = settings?.contextHost?.builtInSchedulesOwner;
  if (configured === "t3" || configured === "external") {
    return configured;
  }
  return IS_LOCAL_CONTEXT_MODE ? "t3" : "external";
}

export function resolveContextKernelOwnership(settings?: ServerSettings): ContextKernelOwnership {
  return {
    memoryOwner: resolveContextMemoryOwner(settings),
    workspaceOwner: resolveContextWorkspaceOwner(settings),
    builtInSchedulesOwner: resolveContextBuiltInSchedulesOwner(settings),
  };
}

const HOSTED_LEGACY_SLACK_MENTION_RE =
  /^\[Slack channel mention: channel_id=([^\s\]]+) thread_ts=([^\s\]]+)\]$/;
const HOSTED_MIGRATION_HEADER = "[System: Migrated Clerk context]";

/**
 * Strips hosted-only trailing system footer blocks (such as the one-time Clerk migration pointer
 * appended by the sidecar) so they never enter worker transcripts or mask legacy scope markers.
 */
export function stripHostedSystemFooters(body: string): string {
  if (!IS_HOSTED_CONTEXT_MODE) return body;
  const markerIndex = body.lastIndexOf(HOSTED_MIGRATION_HEADER);
  if (markerIndex === -1) return body;
  const before = body.slice(0, markerIndex);
  if (before.length > 0 && !before.endsWith("\n")) return body;
  const after = body.slice(markerIndex);
  const localTimeMatch = /\n\n(\[Local time: [^\]]*\])\s*$/u.exec(after);
  const trimmedBefore = before.trimEnd();
  if (!localTimeMatch) return trimmedBefore;
  return trimmedBefore ? `${trimmedBefore}\n\n${localTimeMatch[1]}` : localTimeMatch[1]!;
}

/**
 * Hosted-only legacy fallback for historical rows and sidecars that predate the explicit
 * `scope` attribute on `<inbound_message>`: parses the trailing `[Slack channel mention: ...]`
 * marker emitted on `channel="slack"` shared-channel mentions.
 */
export function resolveLegacyConversationScope(input: {
  readonly channel: string | undefined;
  readonly body: string;
}): string | undefined {
  if (!IS_HOSTED_CONTEXT_MODE || input.channel?.trim().toLowerCase() !== "slack") {
    return undefined;
  }
  const cleaned = stripHostedSystemFooters(input.body);
  const lines = cleaned.split(/\r?\n/u);
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i]!.trim();
    if (line === "") continue;
    if (line.startsWith("[Local time: ") || line.startsWith("[Attachments: ")) continue;
    const match = HOSTED_LEGACY_SLACK_MENTION_RE.exec(line);
    if (match) {
      return `shared:slack:${match[1]}:${match[2]}`;
    }
    break;
  }
  return undefined;
}
