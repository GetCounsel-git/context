/**
 * Signs in to a Context cloud account and talks to it. Google and Microsoft open in the person's
 * browser and come back on `counsel://`.
 */
// Plain promises and Node APIs: one request per click, outside any Effect runtime.
/* oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-fetch, effecttsgo/global-timers, effecttsgo/extends-native-error, effecttsgo/global-date -- this module is not Effect code */
import * as NodeCrypto from "node:crypto";

import {
  ContextCloudApproval,
  type ContextCloudMessage,
  type ContextCloudRequest,
  type ContextCloudResult,
} from "@t3tools/contracts/contextCloud";
import * as DateTime from "effect/DateTime";
import * as Schema from "effect/Schema";

import { toEmailDraft, toOutboxDraft } from "./ContextCloudDrafts.ts";

const DEFAULT_API_URL = "https://platform.getcounsel.co";
const CALLBACK_TIMEOUT_MS = 5 * 60_000;
const DEFAULT_WORKOS_URL = "https://api.workos.com";
/** A public client id: it names the app and is no secret. */
const WORKOS_CLIENT_ID = "client_01M34TZ933SNPZAFBK0GBBEND3";

export interface CloudSession {
  readonly email: string;
  readonly refreshToken: string;
  /** The organization their tokens are asked for, once known. */
  readonly organizationId?: string;
}

export interface CloudAuthHost {
  readonly apiUrl: string | undefined;
  readonly workosUrl: string | undefined;
  readonly loadSession: () => Promise<CloudSession | null>;
  readonly clearSession: () => Promise<void>;
  readonly openExternal: (url: string) => Promise<unknown>;
  /** Writes to the Downloads folder, never over a file already there, and shows it. */
  readonly saveDownload: (name: string, bytes: Uint8Array) => Promise<unknown>;
  /** Listens for links the system hands the app, until the returned function is called. */
  readonly onOpenUrl: (listener: (url: string) => void) => () => void;
  readonly saveSession: (session: CloudSession) => Promise<void>;
}

type Request = Exclude<ContextCloudRequest, { type: "status" | "signOut" | "cancel" }>;

class Refused extends Error {}
class Missing extends Refused {}

let waiting: AbortController | null = null;

/** Kept in memory only, and dropped whenever who is signed in changes. */
let access: { readonly token: string; readonly expiresAt: number } | null = null;

export function forgetCloudAccess() {
  access = null;
}

export function cancelCloudSignIn() {
  waiting?.abort();
  waiting = null;
}

async function call(
  url: URL,
  body: Readonly<Record<string, unknown>> | FormData | null,
  token?: string,
  method = body === null ? "GET" : "POST",
) {
  const upload = body instanceof FormData;
  const response = await fetch(url, {
    method,
    headers: {
      Accept: "application/json",
      ...(upload ? {} : { "Content-Type": "application/json" }),
      ...(token === undefined ? {} : { Authorization: `Bearer ${token}` }),
    },
    ...(body === null ? {} : { body: upload ? body : JSON.stringify(body) }),
    signal: AbortSignal.timeout(upload ? 90_000 : 30_000),
  });
  const payload = (await response.json().catch(() => null)) as Record<string, unknown> | null;
  if (response.ok && payload !== null) return payload;
  const message = payload?.message ?? payload?.error;
  if (response.status < 500 && typeof message === "string" && message !== "") {
    throw new (response.status === 404 ? Missing : Refused)(message);
  }
  throw new Error(`The server answered ${response.status}`);
}

const post = (host: CloudAuthHost, path: string, body: Record<string, string>) =>
  call(new URL(path, host.apiUrl || DEFAULT_API_URL), body);

const text = (payload: Record<string, unknown>, key: string) => {
  const value = payload[key];
  if (typeof value !== "string") throw new Error(`The answer had no ${key}`);
  return value;
};

/** What one sign-in step led to. Tokens go to storage and no further. */
async function outcome(
  host: CloudAuthHost,
  payload: Record<string, unknown>,
): Promise<ContextCloudResult> {
  switch (payload.object) {
    case "authenticated": {
      const email = text(payload, "email");
      forgetCloudAccess();
      await host.saveSession({ email, refreshToken: text(payload, "refresh_token") });
      return { type: "signedIn", email };
    }
    case "mfa_challenge": {
      const context = payload.mfa_integration_context;
      return {
        type: "mfa",
        pendingToken: text(payload, "pending_authentication_token"),
        challengeId: text(payload, "authentication_challenge_id"),
        ...(typeof context === "string" ? { integrationContext: context } : {}),
      };
    }
    case "email_verification_required":
      return {
        type: "emailVerification",
        pendingToken: text(payload, "pending_authentication_token"),
      };
    default:
      throw new Error("Unexpected sign-in step");
  }
}

/** The code the browser brings back for this attempt, told apart from any other by `state`. */
function waitForCallback(host: CloudAuthHost, state: string, signal: AbortSignal) {
  return new Promise<string>((resolve, reject) => {
    const done = (settle: () => void) => {
      stop();
      clearTimeout(timer);
      signal.removeEventListener("abort", abort);
      settle();
    };
    const abort = () => done(() => reject(new Error("Sign-in was stopped.")));
    const stop = host.onOpenUrl((value) => {
      const url = URL.canParse(value) ? new URL(value) : null;
      if (url?.protocol !== "counsel:" || url.host !== "auth") return;
      if (url.searchParams.get("state") !== state) return;
      const code = url.searchParams.get("code");
      done(() => (code === null ? reject(new Refused("Access wasn’t granted.")) : resolve(code)));
    });
    const timer = setTimeout(abort, CALLBACK_TIMEOUT_MS);
    signal.addEventListener("abort", abort);
  });
}

async function signInWithProvider(host: CloudAuthHost, provider: string) {
  cancelCloudSignIn();
  const attempt = new AbortController();
  waiting = attempt;
  const verifier = NodeCrypto.randomBytes(32).toString("base64url");
  const challenge = NodeCrypto.createHash("sha256").update(verifier).digest("base64url");
  const authorize = await post(host, "/api/v1/ios/auth/authorize", {
    provider,
    code_challenge: challenge,
  });
  const url = new URL(text(authorize, "authorization_url"));
  const state = url.searchParams.get("state");
  if (url.protocol !== "https:" || state === null) throw new Error("Unexpected sign-in address");
  attempt.signal.throwIfAborted();
  const callback = waitForCallback(host, state, attempt.signal);
  // Handled below; this keeps a browser that fails to open from leaving it unhandled.
  callback.catch(() => {});
  await host.openExternal(url.toString());
  const code = await callback;
  return outcome(
    host,
    await post(host, "/api/v1/ios/auth/token", { code, state, code_verifier: verifier }),
  );
}

/** Every use gives a new refresh token, so it is saved at once. */
async function refresh(host: CloudAuthHost, session: CloudSession) {
  const url = new URL("/user_management/authenticate", host.workosUrl || DEFAULT_WORKOS_URL);
  const payload = await call(url, {
    client_id: WORKOS_CLIENT_ID,
    grant_type: "refresh_token",
    refresh_token: session.refreshToken,
    ...(session.organizationId === undefined ? {} : { organization_id: session.organizationId }),
  }).catch(async (error: unknown) => {
    // Refused, not unreachable: this sign-in is over.
    if (error instanceof Refused) await host.clearSession();
    throw error;
  });
  const next = { ...session, refreshToken: text(payload, "refresh_token") };
  await host.saveSession(next);
  return { session: next, token: text(payload, "access_token") };
}

/** An access token for their organization. */
async function accessToken(host: CloudAuthHost) {
  if (access !== null && access.expiresAt > Date.now()) return access.token;
  let session = await host.loadSession();
  if (session === null) throw new Refused("Sign in again.");
  if (session.organizationId === undefined) {
    const first = await refresh(host, session);
    const url = new URL("/api/v1/ios/memberships", host.apiUrl || DEFAULT_API_URL);
    const { organization } = await call(url, null, first.token);
    const id = (organization as { id?: unknown } | null | undefined)?.id;
    if (typeof id !== "string") throw new Refused("This account isn’t on Context yet.");
    session = { ...first.session, organizationId: id };
  }
  const { token } = await refresh(host, session);
  access = { token, expiresAt: Date.now() + 4 * 60_000 };
  return token;
}

const MESSAGES_PATH = "/api/v1/ios/context-vm/messages";
const PAGE_SIZE = 50;

const Approval = Schema.Struct({
  id: Schema.String,
  kind: Schema.String,
  title: Schema.String,
  details: Schema.Array(Schema.String),
  status: ContextCloudApproval.fields.status,
  outbox_message_id: Schema.NullOr(Schema.String),
});

const approvalOf = ({
  id,
  kind,
  title,
  details,
  status,
  outbox_message_id,
}: typeof Approval.Type): ContextCloudApproval => ({
  id,
  kind,
  title,
  details,
  status,
  ...(outbox_message_id === null ? {} : { draftId: outbox_message_id }),
});

const readMessage = Schema.decodeUnknownSync(
  Schema.Struct({
    id: Schema.String,
    role: Schema.Literals(["user", "assistant"]),
    text: Schema.String,
    created_at: Schema.String,
    reply_to_id: Schema.NullOr(Schema.String),
    files: Schema.Array(
      Schema.Struct({
        file_id: Schema.String,
        name: Schema.String,
        size_bytes: Schema.NullOr(Schema.Number),
      }),
    ),
    reactions: Schema.Array(Schema.Struct({ emoji: Schema.String })),
    approval: Schema.NullOr(Approval),
  }),
);

const readApproval = Schema.decodeUnknownSync(
  Schema.Struct({ ...Approval.fields, message_id: Schema.String }),
);

const toApproval = (payload: unknown): ContextCloudResult => {
  const approval = readApproval(payload);
  return { type: "approval", messageId: approval.message_id, approval: approvalOf(approval) };
};

const toMessage = (payload: unknown): ContextCloudMessage => {
  const { id, role, text, created_at, reply_to_id, files, reactions, approval } =
    readMessage(payload);
  return {
    id,
    role,
    text,
    createdAt: created_at,
    replyToId: reply_to_id,
    files: files.map(({ file_id, name, size_bytes }) => ({
      fileId: file_id,
      name,
      sizeBytes: size_bytes,
    })),
    reactions,
    ...(approval === null ? {} : { approval: approvalOf(approval) }),
  };
};

const readPeople = Schema.decodeUnknownSync(
  Schema.Struct({
    data: Schema.Array(
      Schema.Struct({
        id: Schema.String,
        name: Schema.String,
        handle: Schema.NullOr(Schema.String),
        title: Schema.NullOr(Schema.String),
        image_url: Schema.NullOr(Schema.String),
      }),
    ),
  }),
);

const readChannels = Schema.decodeUnknownSync(
  Schema.Struct({
    data: Schema.Array(
      Schema.Struct({
        id: Schema.String,
        name: Schema.String,
        is_private: Schema.Boolean,
        is_member: Schema.Boolean,
      }),
    ),
  }),
);

const readSignature = Schema.decodeUnknownSync(
  Schema.Struct({ enabled: Schema.Boolean, signature: Schema.String }),
);

/** How long a send is followed. */
const SEND_FOLLOW_MS = 45_000;

/** The mailbox sends its own copy, so files that didn't reach it are worth saying. */
function checkMailbox(update: Record<string, unknown>, next: string) {
  if (update.mailbox_synced !== false) return;
  throw new Refused(`Your mailbox copy of this draft didn’t update. ${next}`);
}

async function runDraft(
  host: CloudAuthHost,
  request: Extract<Request, { type: "draft" }>,
): Promise<ContextCloudResult> {
  const email = request.from === "email";
  const path = `/api/v1/ios/${email ? "email-drafts" : "outbox-messages"}/${encodeURIComponent(request.id)}`;
  const at = (suffix = "") => new URL(`${path}${suffix}`, host.apiUrl || DEFAULT_API_URL);
  const read = async () => {
    const payload = await call(at(), null, await accessToken(host));
    return email ? toEmailDraft(payload) : toOutboxDraft(payload);
  };
  // Sent back in UTC, whatever offset it came with.
  const version = request.version === undefined ? Number.NaN : Date.parse(request.version);
  const seen: { readonly expected_updated_at?: string } = Number.isNaN(version)
    ? {}
    : { expected_updated_at: DateTime.formatIso(DateTime.makeUnsafe(version)) };
  try {
    switch (request.action) {
      case "save":
        await call(at(), { ...request.changes, ...seen }, await accessToken(host), "PATCH");
        break;
      case "attach": {
        if (request.file === undefined) throw new Error("No file to attach");
        const { name, type, data } = request.file;
        const form = new FormData();
        form.set("file", new Blob([new Uint8Array(data)], { type }), name);
        if (seen.expected_updated_at) form.set("expected_updated_at", seen.expected_updated_at);
        const update = await call(at("/attachments"), form, await accessToken(host));
        // It is on the draft here all the same, so attaching it again would add it twice.
        checkMailbox(update, "Remove the file and attach it again.");
        break;
      }
      case "detach": {
        if (request.fileId === undefined) throw new Error("No file to remove");
        if (email) {
          const change = { remove_attachments: [request.fileId], ...seen };
          const update = await call(at(), change, await accessToken(host), "PATCH");
          checkMailbox(update, "Try again.");
          break;
        }
        const url = at(`/attachments/${encodeURIComponent(request.fileId)}`);
        if (seen.expected_updated_at) {
          url.searchParams.set("expected_updated_at", seen.expected_updated_at);
        }
        await call(url, null, await accessToken(host), "DELETE");
        break;
      }
      case "discard":
        await call(at(), null, await accessToken(host), "DELETE");
        return { type: "draft", draft: null };
      case "send": {
        // The card has already held it for them to undo.
        const press = { request_id: NodeCrypto.randomUUID(), send_hold_seconds: 0, ...seen };
        await call(at("/send"), press, await accessToken(host));
        for (const until = Date.now() + SEND_FOLLOW_MS; Date.now() < until;) {
          await new Promise((resolve) => setTimeout(resolve, 1_000));
          // It is on its way whatever happens to this look at it.
          const draft = await read().catch(() => null);
          const status = draft?.kind === "chat" ? draft.message.status : null;
          const sending =
            draft?.kind === "email" ? draft.status === "sending" : status === "sending";
          if (draft !== null && !sending) return { type: "draft", draft };
        }
        break;
      }
    }
    return { type: "draft", draft: await read() };
  } catch (error) {
    if (error instanceof Missing) return { type: "draft", draft: null };
    throw error;
  }
}

async function run(host: CloudAuthHost, request: Request): Promise<ContextCloudResult> {
  switch (request.type) {
    case "messages": {
      const url = new URL(MESSAGES_PATH, host.apiUrl || DEFAULT_API_URL);
      url.searchParams.set("limit", String(PAGE_SIZE));
      if (request.startAfter !== undefined) {
        url.searchParams.set("start_after", request.startAfter);
      }
      const { data, has_more } = await call(url, null, await accessToken(host));
      if (!Array.isArray(data)) throw new Error("The answer had no messages");
      return { type: "messages", messages: data.map(toMessage), hasMore: has_more === true };
    }
    case "decide": {
      const url = new URL(
        `/api/v1/ios/context-vm/approvals/${encodeURIComponent(request.approvalId)}`,
        host.apiUrl || DEFAULT_API_URL,
      );
      const { decision } = request;
      return toApproval(await call(url, { decision }, await accessToken(host)));
    }
    case "draft":
      return runDraft(host, request);
    case "file": {
      const url = new URL(
        `/api/v1/ios/context-vm/files/${encodeURIComponent(request.fileId)}`,
        host.apiUrl || DEFAULT_API_URL,
      );
      const response = await fetch(url, {
        headers: { Authorization: `Bearer ${await accessToken(host)}` },
        signal: AbortSignal.timeout(60_000),
      });
      if (!response.ok) throw new Error(`The server answered ${response.status}`);
      await host.saveDownload(request.name, new Uint8Array(await response.arrayBuffer()));
      return { type: "saved" };
    }
    case "draftFile": {
      const url = new URL(
        `/api/v1/ios/file-versions/${encodeURIComponent(request.fileId)}/file`,
        host.apiUrl || DEFAULT_API_URL,
      );
      const response = await fetch(url, {
        headers: { Authorization: `Bearer ${await accessToken(host)}` },
        signal: AbortSignal.timeout(60_000),
      });
      if (!response.ok) throw new Error(`The server answered ${response.status}`);
      return {
        type: "draftFile",
        mimeType: response.headers.get("content-type")?.split(";")[0] ?? "application/octet-stream",
        data: new Uint8Array(await response.arrayBuffer()),
      };
    }
    case "people":
    case "channels": {
      const url = new URL(`/api/v1/ios/outbox-${request.type}`, host.apiUrl || DEFAULT_API_URL);
      url.searchParams.set("destination", request.platform);
      url.searchParams.set("q", request.query);
      const found = await call(url, null, await accessToken(host));
      if (request.type === "channels") {
        return {
          type: "channels",
          channels: readChannels(found).data.map(({ is_private, is_member, ...channel }) => ({
            ...channel,
            isPrivate: is_private,
            isMember: is_member,
          })),
        };
      }
      return {
        type: "people",
        people: readPeople(found).data.map(({ image_url, ...person }) => ({
          ...person,
          imageUrl: image_url,
        })),
      };
    }
    case "signature": {
      const url = new URL("/api/v1/ios/mobile-signature", host.apiUrl || DEFAULT_API_URL);
      const { save } = request;
      const body = save === undefined ? null : { enabled: save.enabled, signature: save.text };
      const stored = readSignature(
        await call(url, body, await accessToken(host), body === null ? "GET" : "PUT"),
      );
      return {
        type: "signature",
        signature: { enabled: stored.enabled, text: stored.signature },
      };
    }
    case "socket": {
      const url = new URL("/api/v1/ios/ws-token", host.apiUrl || DEFAULT_API_URL);
      const payload = await call(url, null, await accessToken(host));
      const socket = new URL(text(payload, "url"));
      socket.searchParams.set("token", text(payload, "token"));
      return { type: "socket", url: socket.href };
    }
    case "send": {
      const body = {
        id: request.id,
        text: request.text,
        ...(request.replyToId === undefined ? {} : { reply_to_id: request.replyToId }),
      };
      const url = new URL(MESSAGES_PATH, host.apiUrl || DEFAULT_API_URL);
      const sent = await call(url, body, await accessToken(host));
      // A lone ✅ or ❌ answers an approval instead of joining the chat.
      if (sent.object === "context_approval") return toApproval(sent);
      return { type: "sent", message: toMessage(sent) };
    }
    case "provider":
      return signInWithProvider(host, request.provider);
    case "emailCode":
      await post(host, "/api/v1/ios/auth/email/code", { email: request.email });
      return { type: "codeSent" };
    case "verifyEmail":
      return outcome(
        host,
        await post(host, "/api/v1/ios/auth/email/verify", {
          email: request.email,
          code: request.code,
        }),
      );
    case "mfa":
      return outcome(
        host,
        await post(host, "/api/v1/ios/auth/mfa", {
          code: request.code,
          pending_authentication_token: request.pendingToken,
          authentication_challenge_id: request.challengeId,
          ...(request.integrationContext === undefined
            ? {}
            : { mfa_integration_context: request.integrationContext }),
        }),
      );
    case "emailVerification":
      return outcome(
        host,
        await post(host, "/api/v1/ios/auth/email-verification", {
          code: request.code,
          pending_authentication_token: request.pendingToken,
        }),
      );
    case "signupStart":
      await post(host, "/api/v1/signup/start", { code: request.code, email: request.email });
      return { type: "codeSent" };
    case "signupRedeem": {
      const payload = await post(host, "/api/v1/signup/redeem", {
        code: request.code,
        email: request.email,
        verification_code: request.verificationCode,
        firm_name: request.organizationName,
        ...(request.firstName ? { first_name: request.firstName } : {}),
        ...(request.lastName ? { last_name: request.lastName } : {}),
      });
      return {
        type: "signup",
        status: payload.status === "created" ? "created" : "requested",
        organizationName: text(payload, "firm_name"),
      };
    }
  }
}

export async function runCloudAuth(
  host: CloudAuthHost,
  request: Request,
): Promise<ContextCloudResult> {
  try {
    return await run(host, request);
  } catch (error) {
    return { type: "failed", message: error instanceof Refused ? error.message : null };
  }
}
