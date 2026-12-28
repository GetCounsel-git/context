import * as Schema from "effect/Schema";

import { ProviderInstanceId } from "./providerInstance.ts";

/** Whose account holds the apps: the one behind the provider the main chat runs on. */
export const ContextConnectorService = Schema.Literals(["claude", "chatgpt"]);
export type ContextConnectorService = typeof ContextConnectorService.Type;

export const ContextConnectorsInput = Schema.Struct({
  /** The provider the main chat runs on right now, which may be standing in for the chosen one. */
  instanceId: Schema.optionalKey(ProviderInstanceId),
});
export type ContextConnectorsInput = typeof ContextConnectorsInput.Type;

/**
 * `not_connected` covers a connector never added and one whose sign-in expired: both are fixed by
 * connecting it. `unknown` is a check that did not finish, and must never read as not connected.
 */
export const ContextConnectorStatus = Schema.Literals(["connected", "not_connected", "unknown"]);
export type ContextConnectorStatus = typeof ContextConnectorStatus.Type;

export const ContextConnectorsState = Schema.Literals([
  /** Not Context on the desktop, or a provider that is turned off or has no such apps. */
  "unsupported",
  "signed_out",
  /** The provider runs on an API key or another cloud, which has no account connectors. */
  "no_account",
  /** The account's connectors are in `listed`. */
  "listed",
  /** Signed in, but Claude named none: a new account, or the list could not be loaded. */
  "empty",
  "failed",
]);
export type ContextConnectorsState = typeof ContextConnectorsState.Type;

export const ContextConnectorsResult = Schema.Struct({
  state: ContextConnectorsState,
  service: Schema.optionalKey(ContextConnectorService),
  /** Every connector on the account by the service's name for it, such as `HubSpot`. */
  listed: Schema.optionalKey(
    Schema.Array(Schema.Struct({ name: Schema.String, status: ContextConnectorStatus })),
  ),
  /** The account that was checked. Connecting apps on any other one does nothing here. */
  account: Schema.optionalKey(
    Schema.Struct({
      email: Schema.NullOr(Schema.String),
      organization: Schema.NullOr(Schema.String),
    }),
  ),
});
export type ContextConnectorsResult = typeof ContextConnectorsResult.Type;

/** Asks Context to start learning how the user works from their connected apps. */
export const ContextGetToKnowInput = Schema.Struct({
  /** Starts it over after an earlier attempt failed. */
  retry: Schema.optionalKey(Schema.Boolean),
});
export type ContextGetToKnowInput = typeof ContextGetToKnowInput.Type;

export const ContextGetToKnowResult = Schema.Struct({
  /** When it first started, now or earlier. Null when it does not apply or could not start. */
  startedAt: Schema.NullOr(Schema.String),
  /** It should have started and didn't. */
  failed: Schema.optionalKey(Schema.Boolean),
});
export type ContextGetToKnowResult = typeof ContextGetToKnowResult.Type;
