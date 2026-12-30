/**
 * Counsel's native sign-in (`/api/v1/ios/auth`, `/api/v1/signup`), the same calls the iOS app
 * makes. Google and Microsoft open in the person's browser and come back on `counsel://`.
 */
// Plain promises and Node APIs: one request per click, outside any Effect runtime.
/* oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-fetch, effecttsgo/global-timers, effecttsgo/extends-native-error, effecttsgo/global-date -- this module is not Effect code */
import * as NodeCrypto from "node:crypto";

import type {
  ContextCloudMessage,
  ContextCloudRequest,
  ContextCloudResult,
} from "@t3tools/contracts/contextCloud";
import * as Schema from "effect/Schema";

const DEFAULT_API_URL = "https://platform.getcounsel.co";
const CALLBACK_TIMEOUT_MS = 5 * 60_000;
const DEFAULT_WORKOS_URL = "https://api.workos.com";
/** The iOS app's public client. The server takes no other app's tokens on these routes. */
const WORKOS_CLIENT_ID = "client_01M34TZ933SNPZAFBK0GBBEND3";

export interface CloudSession {
  readonly email: string;
  readonly refreshToken: string;
  /** The WorkOS organization their tokens are asked for, once known. */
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

async function call(url: URL, body: Record<string, string> | null, token?: string) {
  const response = await fetch(url, {
    method: body === null ? "GET" : "POST",
    headers: {
      Accept: "application/json",
      "Content-Type": "application/json",
      ...(token === undefined ? {} : { Authorization: `Bearer ${token}` }),
    },
    ...(body === null ? {} : { body: JSON.stringify(body) }),
    signal: AbortSignal.timeout(30_000),
  });
  const payload = (await response.json().catch(() => null)) as Record<string, unknown> | null;
  if (response.ok && payload !== null) return payload;
  const message = payload?.message ?? payload?.error;
  if (response.status < 500 && typeof message === "string" && message !== "") {
    throw new Refused(message);
  }
  throw new Error(`Counsel answered ${response.status}`);
}

const post = (host: CloudAuthHost, path: string, body: Record<string, string>) =>
  call(new URL(path, host.apiUrl || DEFAULT_API_URL), body);

const text = (payload: Record<string, unknown>, key: string) => {
  const value = payload[key];
  if (typeof value !== "string") throw new Error(`Counsel's answer had no ${key}`);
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

/** WorkOS turns the refresh token over on every use, so the new one is saved at once. */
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

/** An access token for their organization, which the signed-in routes require. */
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
  // Short of the token's own five minutes.
  access = { token, expiresAt: Date.now() + 4 * 60_000 };
  return token;
}

const MESSAGES_PATH = "/api/v1/ios/context-vm/messages";
const PAGE_SIZE = 50;

/** Counsel's `context_message`. */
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
  }),
);

const readReaction = Schema.decodeUnknownSync(
  Schema.Struct({ message_id: Schema.String, emoji: Schema.String }),
);

const toMessage = (payload: unknown): ContextCloudMessage => {
  const { id, role, text, created_at, reply_to_id, files, reactions } = readMessage(payload);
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
  };
};

async function run(host: CloudAuthHost, request: Request): Promise<ContextCloudResult> {
  switch (request.type) {
    case "messages": {
      const url = new URL(MESSAGES_PATH, host.apiUrl || DEFAULT_API_URL);
      url.searchParams.set("limit", String(PAGE_SIZE));
      if (request.startAfter !== undefined) {
        url.searchParams.set("start_after", request.startAfter);
      }
      const { data, has_more } = await call(url, null, await accessToken(host));
      if (!Array.isArray(data)) throw new Error("Counsel's answer had no messages");
      return { type: "messages", messages: data.map(toMessage), hasMore: has_more === true };
    }
    case "file": {
      const url = new URL(
        `/api/v1/ios/context-vm/files/${encodeURIComponent(request.fileId)}`,
        host.apiUrl || DEFAULT_API_URL,
      );
      const response = await fetch(url, {
        headers: { Authorization: `Bearer ${await accessToken(host)}` },
        signal: AbortSignal.timeout(60_000),
      });
      if (!response.ok) throw new Error(`Counsel answered ${response.status}`);
      await host.saveDownload(request.name, new Uint8Array(await response.arrayBuffer()));
      return { type: "saved" };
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
      if (sent.object === "context_reaction") {
        const { message_id, emoji } = readReaction(sent);
        return { type: "reacted", messageId: message_id, emoji };
      }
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
        firm_name: request.firmName,
        ...(request.firstName ? { first_name: request.firstName } : {}),
        ...(request.lastName ? { last_name: request.lastName } : {}),
      });
      return {
        type: "signup",
        status: payload.status === "created" ? "created" : "requested",
        firmName: text(payload, "firm_name"),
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
