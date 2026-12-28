import {
  ServerNpmReleaseError,
  ServerNpmReleaseInput,
  type ServerNpmRelease,
} from "@t3tools/contracts/server";
import {
  APP_BRAND_ENV_VAR,
  isContextAppBrand,
  resolveAppBrand,
  type AppBrand,
} from "@t3tools/shared/appBrand";
import {
  cliReleaseByTagUrl,
  cliReleaseChannelOf,
  cliReleaseIndexPageUrl,
  cliReleaseLatestUrl,
  contextReleaseDatabaseMigration,
  npmReleaseDatabaseMigration,
} from "@t3tools/shared/cliRelease";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { compareSemverVersions } from "@t3tools/shared/semver";
import { resolveCommandPath } from "@t3tools/shared/shell";
import * as Cache from "effect/Cache";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientError from "effect/http/HttpClientError";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";

import * as ProcessRunner from "../processRunner.ts";

declare const __T3CODE_BUILD_APP_BRAND__: AppBrand | undefined;

const Version = Schema.String.check(Schema.isPattern(/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/));
const Manifest = Schema.Struct({ version: Version, t3code: Schema.optionalKey(Schema.Unknown) });
// npm prints a bare version string when the release has no `t3code` field.
const decodeManifest = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Union([Manifest, Schema.Tuple([Manifest]), Version])),
);
const decodeError = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Struct({ error: Schema.Struct({ code: Schema.String }) })),
);
const ContextGitHubRelease = Schema.Struct({
  tag_name: Schema.String,
  draft: Schema.optionalKey(Schema.Boolean),
  prerelease: Schema.optionalKey(Schema.Boolean),
  body: Schema.optionalKey(Schema.NullOr(Schema.String)),
});
const decodeContextGitHubRelease = Schema.decodeUnknownOption(
  Schema.fromJsonString(ContextGitHubRelease),
);
const decodeContextGitHubReleases = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Array(ContextGitHubRelease)),
);
const decodeInput = Schema.decodeUnknownEffect(ServerNpmReleaseInput);

const CONTEXT_RELEASE_INDEX_PAGE_SIZE = 100;
const CONTEXT_RELEASE_INDEX_MAX_PAGES = 10;
const CONTEXT_RELEASE_TAG_PATTERN = /^v(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)$/;
const CONTEXT_STABLE_VERSION_PATTERN = /^\d+\.\d+\.\d+$/;

export class NpmRelease extends Context.Service<
  NpmRelease,
  {
    readonly get: (
      input: ServerNpmReleaseInput,
    ) => Effect.Effect<ServerNpmRelease | null, ServerNpmReleaseError>;
  }
>()("t3/cloud/npmRelease") {}

function toRelease(spec: string, json: string) {
  const decoded = Option.getOrUndefined(decodeManifest(json));
  const manifest =
    typeof decoded === "string"
      ? { version: decoded }
      : decoded && ("version" in decoded ? decoded : decoded[0]);
  if (!manifest || (spec !== "latest" && spec !== "nightly" && manifest.version !== spec)) {
    return Effect.fail(
      new ServerNpmReleaseError({ reason: "npm returned invalid release metadata." }),
    );
  }
  const databaseMigration = npmReleaseDatabaseMigration(manifest);
  return Effect.succeed({
    version: manifest.version,
    ...(databaseMigration === undefined ? {} : { databaseMigration }),
  });
}

function toContextServerRelease(
  release: typeof ContextGitHubRelease.Type,
  spec: string,
): ServerNpmRelease | undefined {
  if (release.draft) return undefined;
  const version = CONTEXT_RELEASE_TAG_PATTERN.exec(release.tag_name)?.[1];
  if (version === undefined) return undefined;
  const matches =
    spec === "latest"
      ? release.prerelease !== true && CONTEXT_STABLE_VERSION_PATTERN.test(version)
      : spec === "nightly"
        ? cliReleaseChannelOf(version) === "nightly"
        : version === spec;
  if (!matches) return undefined;
  // Require the explicit release-note migration marker; missing markers stay undefined so track
  // switches fail closed rather than guessing compatibility from the local server's schema head.
  const databaseMigration = contextReleaseDatabaseMigration(release.body);
  return {
    version,
    ...(databaseMigration === undefined ? {} : { databaseMigration }),
  };
}

function pickNewestContextRelease(
  releases: ReadonlyArray<typeof ContextGitHubRelease.Type>,
  spec: string,
  currentBest: ServerNpmRelease | undefined,
): ServerNpmRelease | undefined {
  let best = currentBest;
  for (const release of releases) {
    const candidate = toContextServerRelease(release, spec);
    if (
      candidate !== undefined &&
      (best === undefined || compareSemverVersions(candidate.version, best.version) > 0)
    ) {
      best = candidate;
    }
  }
  return best;
}

export const make = Effect.fn("NpmRelease.make")(function* () {
  const runner = yield* ProcessRunner.ProcessRunner;
  const http = yield* HttpClient.HttpClient;
  const hostEnvironment = yield* HostProcess.Environment;
  const buildAppBrand =
    typeof __T3CODE_BUILD_APP_BRAND__ === "undefined" ? undefined : __T3CODE_BUILD_APP_BRAND__;
  const isContextBrand = isContextAppBrand(
    resolveAppBrand(hostEnvironment[APP_BRAND_ENV_VAR] ?? buildAppBrand),
  );

  const lookupContextRelease = Effect.fn("NpmRelease.lookupContextRelease")(function* (
    spec: string,
  ) {
    const githubToken =
      hostEnvironment.GH_TOKEN?.trim() || hostEnvironment.GITHUB_TOKEN?.trim() || undefined;
    const fetchGitHubJson = (url: string, options?: { readonly allowNotFound?: boolean }) => {
      const request = HttpClientRequest.get(url).pipe(
        HttpClientRequest.setHeader("Accept", "application/vnd.github+json"),
        HttpClientRequest.setHeader("User-Agent", "context-desktop"),
      );
      const authenticatedRequest =
        githubToken === undefined
          ? request
          : HttpClientRequest.setHeader(request, "Authorization", `Bearer ${githubToken}`);
      return http.execute(authenticatedRequest).pipe(
        Effect.flatMap((response) =>
          options?.allowNotFound && response.status === 404
            ? Effect.succeed(Option.none<string>())
            : HttpClientResponse.filterStatusOk(response).pipe(
                Effect.flatMap((ok) => ok.text),
                Effect.asSome,
              ),
        ),
        Effect.timeout(Duration.seconds(15)),
        Effect.mapError((error) => {
          const response =
            HttpClientError.isHttpClientError(error) && error.reason._tag === "StatusCodeError"
              ? error.reason.response
              : undefined;
          const status = response?.status;
          if (
            status === 403 &&
            (githubToken === undefined || response?.headers["x-ratelimit-remaining"] === "0")
          ) {
            return new ServerNpmReleaseError({
              reason: "GitHub rate-limited Context release lookups. Try again later.",
            });
          }
          if (status === 401 || (status === 403 && githubToken !== undefined)) {
            return new ServerNpmReleaseError({
              reason: "GitHub rejected credentials while checking Context releases.",
            });
          }
          return new ServerNpmReleaseError({
            reason: "Could not read Context release metadata from GitHub.",
          });
        }),
      );
    };

    // Fast paths avoid paginating the full index and preserve GitHub's anonymous rate limit.
    if (spec !== "latest" && spec !== "nightly") {
      const json = yield* fetchGitHubJson(cliReleaseByTagUrl(spec), { allowNotFound: true });
      if (Option.isNone(json)) return null;
      const release = Option.getOrUndefined(decodeContextGitHubRelease(json.value));
      if (release === undefined) {
        return yield* new ServerNpmReleaseError({
          reason: "GitHub returned invalid Context release metadata.",
        });
      }
      return toContextServerRelease(release, spec) ?? null;
    }

    if (spec === "latest") {
      const latestJson = yield* fetchGitHubJson(cliReleaseLatestUrl(), { allowNotFound: true });
      if (Option.isSome(latestJson)) {
        const release = Option.getOrUndefined(decodeContextGitHubRelease(latestJson.value));
        if (release === undefined) {
          return yield* new ServerNpmReleaseError({
            reason: "GitHub returned invalid Context release metadata.",
          });
        }
        const matched = toContextServerRelease(release, spec);
        if (matched !== undefined) return matched;
      }
    }

    let best: ServerNpmRelease | undefined;
    for (let page = 1; page <= CONTEXT_RELEASE_INDEX_MAX_PAGES; page += 1) {
      const json = yield* fetchGitHubJson(
        cliReleaseIndexPageUrl(page, CONTEXT_RELEASE_INDEX_PAGE_SIZE),
      );
      const releases = Option.isSome(json)
        ? Option.getOrUndefined(decodeContextGitHubReleases(json.value))
        : undefined;
      if (releases === undefined) {
        return yield* new ServerNpmReleaseError({
          reason: "GitHub returned invalid Context release metadata.",
        });
      }
      best = pickNewestContextRelease(releases, spec, best);
      if (best !== undefined || releases.length < CONTEXT_RELEASE_INDEX_PAGE_SIZE) {
        return best ?? null;
      }
    }
    return best ?? null;
  });

  const lookupPublic = Effect.fn("NpmRelease.lookupPublic")(function* (spec: string) {
    const unreachable = new ServerNpmReleaseError({
      reason: "npm is not installed and the public npm registry could not be reached.",
    });
    const json = yield* Effect.gen(function* () {
      const response = yield* http.get(`https://registry.npmjs.org/t3/${spec}`);
      if (response.status === 404) return Option.none<string>();
      if (response.status < 200 || response.status >= 300) return yield* unreachable;
      return Option.some(yield* response.text);
    }).pipe(
      Effect.timeout(Duration.seconds(15)),
      Effect.mapError(() => unreachable),
    );
    return Option.isNone(json) ? null : yield* toRelease(spec, json.value);
  });
  // npm loads the whole package history per lookup, so a burst of specs must not spawn one each.
  const npmPermits = yield* Semaphore.make(2);
  const cache = yield* Cache.makeWith(
    Effect.fn("NpmRelease.lookup")(function* (spec: string) {
      if (isContextBrand) {
        return yield* lookupContextRelease(spec);
      }
      // Without npm there is no configured registry to honor, so use the public one.
      const npmPath = yield* resolveCommandPath("npm");
      if (npmPath === null) return yield* lookupPublic(spec);
      const output = yield* npmPermits
        .withPermits(1)(
          runner.run({
            command: npmPath,
            // Named fields keep the output small; the full package document grows with every release.
            args: ["view", "--global", "--json", `t3@${spec}`, "version", "t3code"],
            timeout: Duration.seconds(15),
            maxOutputBytes: 256 * 1024,
          }),
        )
        .pipe(
          Effect.tapError((error) =>
            Effect.logInfo("npm release lookup failed", { tag: error._tag }),
          ),
          Effect.mapError(
            () => new ServerNpmReleaseError({ reason: "npm could not complete the lookup." }),
          ),
        );
      if (output.timedOut || output.stdoutTruncated || output.stdoutInvalidUtf8) {
        return yield* new ServerNpmReleaseError({ reason: "npm returned an incomplete response." });
      }
      if (output.code !== 0) {
        const error = Option.getOrUndefined(decodeError(output.stdout));
        if (error?.error.code === "E404") return null;
        yield* Effect.logInfo("npm release lookup failed", {
          exitCode: output.code,
          npmErrorCode: error?.error.code,
        });
        return yield* new ServerNpmReleaseError({ reason: "npm could not read release metadata." });
      }
      return yield* toRelease(spec, output.stdout);
    }),
    {
      capacity: 32,
      timeToLive: (exit) => (Exit.isSuccess(exit) ? Duration.minutes(1) : Duration.zero),
    },
  );
  return NpmRelease.of({
    get: Effect.fn("NpmRelease.get")(function* (input) {
      const { spec } = yield* decodeInput(input).pipe(
        Effect.mapError(
          // oxlint-disable-next-line t3code/require-error-cause -- RPC wire error with no cause field; the reason already names the invalid input
          () => new ServerNpmReleaseError({ reason: "Invalid release version or track." }),
        ),
      );
      return yield* Cache.get(cache, spec);
    }),
  });
});

export const layer = Layer.effect(NpmRelease, make()).pipe(Layer.provide(ProcessRunner.layer));
