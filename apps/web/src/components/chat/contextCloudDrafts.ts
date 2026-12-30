/** Emails, messages and calendar changes Counsel holds in Cloud mode, for the cards that show them. */
import type { ContextCloudDraft, ContextCloudRequest } from "@t3tools/contracts/contextCloud";
import { extractMessageArtifacts } from "@t3tools/shared/messageArtifacts";
import { useGT } from "gt-react";
import { useEffect } from "react";
import { create } from "zustand";

/** Where a card reads what it shows, and how it acts on it. */
export interface CardSource<Input, Result> {
  readonly data: Result | null;
  readonly error: string | null;
  readonly refresh: () => void;
  readonly run: (input: Input) => Promise<Result>;
  /** `data` already holds what the last `run` answered. */
  readonly live?: boolean;
  /** Changes the files that go with it; each answers with what went wrong, or null. */
  readonly files?: {
    readonly attach: (files: ReadonlyArray<File>) => Promise<string | null>;
    readonly remove: (id: string) => Promise<string | null>;
  };
}

export type CloudDraftFrom = "email" | "outbox";
type Kind = ContextCloudDraft["kind"];
type DraftOf<K extends Kind> = Extract<ContextCloudDraft, { kind: K }>;
type DraftRequest = Extract<ContextCloudRequest, { type: "draft" }>;

/** `draft` is null once Counsel no longer holds it. */
interface Held {
  readonly draft?: ContextCloudDraft | null;
  readonly failed?: boolean;
  /** Thrown away from here, so its card can go on saying so. */
  readonly discarded?: boolean;
}

const MAX_FILE_BYTES = 25 * 1024 * 1024;

const useHeld = create<Record<string, Held>>(() => ({}));
const put = (id: string, held: Held) => useHeld.setState((all) => ({ ...all, [id]: held }));

/** Forgets them all, for when someone else signs in. */
export const clearCloudDrafts = () => useHeld.setState({}, true);

const ask = (request: Omit<DraftRequest, "type">) =>
  window.desktopBridge?.contextCloud?.({ type: "draft", ...request }).catch(() => null);

async function load(from: CloudDraftFrom, id: string) {
  const before = useHeld.getState()[id];
  const result = await ask({ from, id, action: "get" });
  // Something was done to it while this was on its way, and that answer is newer.
  if (useHeld.getState()[id] !== before || before?.discarded) return;
  if (result?.type === "draft") put(id, { draft: result.draft });
  else put(id, { ...before, failed: true });
}

/**
 * One held draft. It loads when its card shows, and again when the window comes back to the front
 * unless `busy`: what is about to be sent must stay what is on screen.
 */
export function useCloudDraft<K extends Kind>(from: CloudDraftFrom, id: string, kind: K) {
  const gt = useGT();
  const held = useHeld((all) => all[id]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- asks Counsel for the draft when its card appears
  useEffect(() => {
    void load(from, id);
  }, [from, id]);

  const draft = held?.draft;
  const act = async (
    action: Exclude<DraftRequest["action"], "get">,
    extra: Pick<DraftRequest, "changes" | "file" | "fileId"> = {},
  ): Promise<{ draft: DraftOf<K> | null } | { error: string }> => {
    const now = useHeld.getState()[id]?.draft;
    const result = await ask({
      from,
      id,
      action,
      ...(now ? { version: now.version } : {}),
      ...extra,
    });
    if (result?.type !== "draft") {
      // Refused, often because it changed: show how it is now beside the reason.
      if (result?.type === "failed" && result.message !== null) void load(from, id);
      return {
        error:
          (result?.type === "failed" ? result.message : null) ??
          gt`Couldn't reach Context. Try again.`,
      };
    }
    if (action === "discard") {
      put(id, { ...(now ? { draft: now } : {}), discarded: true });
      return { draft: null };
    }
    put(id, { draft: result.draft });
    return { draft: result.draft?.kind === kind ? (result.draft as DraftOf<K>) : null };
  };
  const attach = async (files: ReadonlyArray<File>) => {
    for (const file of files) {
      if (file.size > MAX_FILE_BYTES) {
        return gt`${{ name: file.name }} is over 25 MB, the most that can be attached.`;
      }
      const data = await file.arrayBuffer().then(
        (bytes) => new Uint8Array(bytes),
        () => null,
      );
      if (data === null) return gt`Couldn't read ${{ name: file.name }}.`;
      const result = await act("attach", { file: { name: file.name, type: file.type, data } });
      if ("error" in result) return result.error;
    }
    return null;
  };
  const remove = async (fileId: string) => {
    const result = await act("detach", { fileId });
    return "error" in result ? result.error : null;
  };
  return {
    files: { attach, remove },
    draft: draft?.kind === kind ? (draft as DraftOf<K>) : null,
    discarded: held?.discarded === true,
    missing: draft === null || (draft !== undefined && draft.kind !== kind),
    error: held?.failed && draft === undefined ? gt`Couldn't reach Context. Try again.` : null,
    refresh: () => void load(from, id),
    act,
  };
}

/** Looks again when the window comes back to the front, for what was done in another app. */
export function useRefreshOnFocus(active: boolean, refresh: () => void) {
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- listens for the window coming to the front
  useEffect(() => {
    if (!active) return;
    window.addEventListener("focus", refresh);
    return () => window.removeEventListener("focus", refresh);
  });
}

export interface CloudDraftLink {
  readonly from: CloudDraftFrom;
  readonly id: string;
}

const LINKS = {
  match: (href: string): CloudDraftLink | null => {
    const url = URL.canParse(href) ? new URL(href) : null;
    if (url?.protocol !== "https:" || !url.hostname.endsWith(".getcounsel.co")) return null;
    const [, path, id] =
      /^\/open\/(email-draft|outbox-message)\/([0-9A-Za-z]{27})$/u.exec(url.pathname) ?? [];
    if (id === undefined) return null;
    return { from: path === "email-draft" ? "email" : "outbox", id };
  },
  key: ({ from, id }: CloudDraftLink) => `${from}:${id}`,
};

/** A message's words without its links to held drafts, and those drafts. */
export function splitCloudDraftLinks(text: string) {
  if (!text.includes("/open/")) return { text, drafts: [] as ReadonlyArray<CloudDraftLink> };
  const { text: words, artifacts } = extractMessageArtifacts(text, LINKS);
  return { text: words, drafts: artifacts };
}
