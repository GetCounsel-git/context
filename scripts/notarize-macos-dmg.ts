import * as NodeModule from "node:module";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Config from "effect/Config";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Path from "effect/Path";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

interface MutableDmgUpdateInfo {
  size?: number;
  sha512?: string;
}

interface ArtifactBuildCompletedEvent {
  readonly file: string;
  readonly packager?: {
    readonly codeSigningInfo?: {
      readonly value: Promise<{ readonly keychainFile: string | null }>;
    };
    readonly platformSpecificBuildOptions?: { readonly identity?: string | null };
  };
  updateInfo?: MutableDmgUpdateInfo | null;
}

interface BuildBlockMapResult {
  readonly size: number;
  readonly sha512: string;
}

type BuildBlockMapFn = (
  inFile: string,
  compressionFormat: "gzip" | "deflate",
  outFile?: string,
) => Promise<BuildBlockMapResult>;

const NotaryToolSubmitResult = Schema.Struct({
  status: Schema.String,
  id: Schema.optional(Schema.String),
  message: Schema.optional(Schema.String),
});
const decodeNotaryToolSubmitResult = Schema.decodeEffect(
  Schema.fromJsonString(NotaryToolSubmitResult),
);

const IDENTITY_LINE_PATTERN = /^\s*\d+\)\s+([0-9A-Fa-f]{40})\s+"([^"]+)"/u;
const CODESIGN_RETRIES = 2;
const STAPLER_RETRIES = 3;

const optionalEnv = (name: string) =>
  Config.String(name).pipe(
    Config.withDefault(""),
    Config.map((value) => {
      const trimmed = value.trim();
      return trimmed.length > 0 ? trimmed : undefined;
    }),
  );

const MacDmgSigningEnv = Config.all({
  appleApiKey: optionalEnv("APPLE_API_KEY"),
  appleApiKeyId: optionalEnv("APPLE_API_KEY_ID"),
  appleApiIssuer: optionalEnv("APPLE_API_ISSUER"),
  appleId: optionalEnv("APPLE_ID"),
  appleAppSpecificPassword: optionalEnv("APPLE_APP_SPECIFIC_PASSWORD"),
  appleTeamId: optionalEnv("APPLE_TEAM_ID"),
  t3codeAppleTeamId: optionalEnv("T3CODE_APPLE_TEAM_ID"),
  appleKeychainProfile: optionalEnv("APPLE_KEYCHAIN_PROFILE"),
  appleKeychain: optionalEnv("APPLE_KEYCHAIN"),
  cscKeychain: optionalEnv("CSC_KEYCHAIN"),
  cscIdentityAutoDiscovery: optionalEnv("CSC_IDENTITY_AUTO_DISCOVERY"),
});

class MacDmgCommandFailedError extends Schema.TaggedError<MacDmgCommandFailedError>()(
  "MacDmgCommandFailedError",
  {
    operation: Schema.String,
    dmgPath: Schema.String,
    exitCode: Schema.Number,
    output: Schema.String,
  },
) {
  override get message(): string {
    const suffix = this.output.length > 0 ? `\n${this.output}` : "";
    return `${this.operation} failed for ${this.dmgPath} (exit ${String(this.exitCode)}).${suffix}`;
  }
}

class MacDmgSigningIdentityNotFoundError extends Schema.TaggedError<MacDmgSigningIdentityNotFoundError>()(
  "MacDmgSigningIdentityNotFoundError",
  {
    dmgPath: Schema.String,
    qualifier: Schema.optional(Schema.String),
  },
) {
  override get message(): string {
    const qualifierNote = this.qualifier ? ` matching '${this.qualifier}'` : "";
    return `No valid 'Developer ID Application' code signing identity${qualifierNote} was found to sign ${this.dmgPath}.`;
  }
}

class MacDmgNotarizationConfigError extends Schema.TaggedError<MacDmgNotarizationConfigError>()(
  "MacDmgNotarizationConfigError",
  {
    reason: Schema.String,
  },
) {
  override get message(): string {
    return this.reason;
  }
}

class MacDmgNotarizationRejectedError extends Schema.TaggedError<MacDmgNotarizationRejectedError>()(
  "MacDmgNotarizationRejectedError",
  {
    dmgPath: Schema.String,
    status: Schema.String,
    submissionId: Schema.optional(Schema.String),
    detail: Schema.optional(Schema.String),
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    const idPart = this.submissionId ? ` (submission ${this.submissionId})` : "";
    const detailPart = this.detail ? `: ${this.detail}` : "";
    return `Apple notarization did not accept ${this.dmgPath}: status=${this.status}${idPart}${detailPart}`;
  }
}

class MacDmgBlockmapError extends Schema.TaggedError<MacDmgBlockmapError>()("MacDmgBlockmapError", {
  dmgPath: Schema.String,
  cause: Schema.Defect(),
}) {
  override get message(): string {
    return `Failed to rebuild blockmap and checksums for ${this.dmgPath}.`;
  }
}

const collectStream = Effect.fn("collectStream")(function* <E, R>(
  stream: Stream.Stream<Uint8Array, E, R>,
) {
  const decoder = new TextDecoder();
  let output = "";
  yield* Stream.runForEach(stream, (chunk) =>
    Effect.sync(() => {
      output += decoder.decode(chunk, { stream: true });
    }),
  );
  output += decoder.decode();
  return output;
});

const runProcess = Effect.fn("runProcess")(function* (
  command: string,
  args: ReadonlyArray<string>,
) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  return yield* Effect.scoped(
    Effect.gen(function* () {
      const child = yield* spawner.spawn(
        ChildProcess.make(command, args, { stdout: "pipe", stderr: "pipe" }),
      );
      const [stdout, stderr, exitCode] = yield* Effect.all(
        [
          collectStream(child.stdout),
          collectStream(child.stderr),
          child.exitCode.pipe(Effect.map(Number)),
        ],
        { concurrency: "unbounded" },
      );
      return { stdout, stderr, exitCode } as const;
    }),
  );
});

function formatCommandOutput(stdout: string, stderr: string): string {
  return [stdout.trim(), stderr.trim()].filter((part) => part.length > 0).join("\n");
}

function selectDeveloperIdHash(
  findIdentityStdout: string,
  qualifier: string | undefined,
  teamId: string | undefined,
): string | undefined {
  const candidates: Array<{ readonly hash: string; readonly name: string }> = [];
  for (const line of findIdentityStdout.split(/\r?\n/u)) {
    const match = IDENTITY_LINE_PATTERN.exec(line);
    if (!match?.[1] || !match[2]) continue;
    const [, hash, name] = match;
    if (!name.startsWith("Developer ID Application:")) continue;
    if (qualifier && !name.includes(qualifier) && hash.toUpperCase() !== qualifier.toUpperCase()) {
      continue;
    }
    candidates.push({ hash, name });
  }

  if (teamId) {
    const teamMatch = candidates.find((candidate) => candidate.name.includes(`(${teamId})`));
    if (teamMatch) return teamMatch.hash;
  }
  return candidates[0]?.hash;
}

const resolveNotaryToolArgs = Effect.fn("resolveNotaryToolArgs")(function* (
  dmgPath: string,
  env: Config.Success<typeof MacDmgSigningEnv>,
) {
  if (env.appleApiKey || env.appleApiKeyId || env.appleApiIssuer) {
    if (!env.appleApiKey || !env.appleApiKeyId || !env.appleApiIssuer) {
      return yield* new MacDmgNotarizationConfigError({
        reason: "APPLE_API_KEY, APPLE_API_KEY_ID, and APPLE_API_ISSUER must all be set.",
      });
    }
    return [
      "notarytool",
      "submit",
      dmgPath,
      "--key",
      env.appleApiKey,
      "--key-id",
      env.appleApiKeyId,
      "--issuer",
      env.appleApiIssuer,
      "--wait",
      "--output-format",
      "json",
    ] as const;
  }

  const teamId = env.appleTeamId ?? env.t3codeAppleTeamId;
  if (env.appleId || env.appleAppSpecificPassword) {
    if (!env.appleId || !env.appleAppSpecificPassword || !teamId) {
      return yield* new MacDmgNotarizationConfigError({
        reason: "APPLE_ID, APPLE_APP_SPECIFIC_PASSWORD, and APPLE_TEAM_ID must all be set.",
      });
    }
    return [
      "notarytool",
      "submit",
      dmgPath,
      "--apple-id",
      env.appleId,
      "--password",
      env.appleAppSpecificPassword,
      "--team-id",
      teamId,
      "--wait",
      "--output-format",
      "json",
    ] as const;
  }

  if (env.appleKeychainProfile) {
    return [
      "notarytool",
      "submit",
      dmgPath,
      "--keychain-profile",
      env.appleKeychainProfile,
      ...(env.appleKeychain ? ["--keychain", env.appleKeychain] : []),
      "--wait",
      "--output-format",
      "json",
    ] as const;
  }

  return undefined;
});

const loadBuildBlockMap = Effect.fn("loadBuildBlockMap")(function* () {
  const path = yield* Path.Path;
  const desktopPackagePath = yield* path.fromFileUrl(
    new URL("../apps/desktop/package.json", import.meta.url),
  );
  const requireFromDesktop = NodeModule.createRequire(desktopPackagePath);
  const electronBuilderPackagePath = requireFromDesktop.resolve("electron-builder/package.json");
  const requireFromElectronBuilder = NodeModule.createRequire(electronBuilderPackagePath);
  const mod = requireFromElectronBuilder("app-builder-lib/out/targets/blockmap/blockmap") as {
    readonly buildBlockMap: BuildBlockMapFn;
  };
  return mod.buildBlockMap;
});

const signAndNotarizeDmgEffect = Effect.fn("notarizeMacosDmg")(function* (
  event: ArtifactBuildCompletedEvent,
) {
  if ((yield* HostProcess.Platform) !== "darwin" || !event.file.endsWith(".dmg")) {
    return;
  }

  const configuredIdentity = event.packager?.platformSpecificBuildOptions?.identity;
  if (configuredIdentity === null) {
    return;
  }

  const env = yield* MacDmgSigningEnv;

  const codeSigningInfo = event.packager?.codeSigningInfo
    ? yield* Effect.tryPromise({
        try: () => event.packager!.codeSigningInfo!.value,
        catch: (cause) =>
          new MacDmgCommandFailedError({
            operation: "resolve macOS signing keychain",
            dmgPath: event.file,
            exitCode: 1,
            output: String(cause),
          }),
      })
    : null;
  const keychainFile = codeSigningInfo?.keychainFile ?? env.cscKeychain ?? null;

  if (env.cscIdentityAutoDiscovery === "false" && !keychainFile && !configuredIdentity) {
    return;
  }

  const findIdentityArgs = ["find-identity", "-v", "-p", "codesigning"];
  if (keychainFile) {
    findIdentityArgs.push(keychainFile);
  }
  const identityResult = yield* runProcess("/usr/bin/security", findIdentityArgs);
  if (identityResult.exitCode !== 0) {
    return yield* new MacDmgCommandFailedError({
      operation: "security find-identity",
      dmgPath: event.file,
      exitCode: identityResult.exitCode,
      output: formatCommandOutput(identityResult.stdout, identityResult.stderr),
    });
  }

  const teamId = (env.appleTeamId ?? env.t3codeAppleTeamId)?.toUpperCase();
  const identityHash = selectDeveloperIdHash(
    identityResult.stdout,
    configuredIdentity ?? undefined,
    teamId,
  );
  if (!identityHash) {
    return yield* new MacDmgSigningIdentityNotFoundError({
      dmgPath: event.file,
      ...(configuredIdentity ? { qualifier: configuredIdentity } : {}),
    });
  }

  // dmg-builder's built-in dmg.sign omits --timestamp and skips DMG notarization;
  // sign with a secure timestamp here while electron-builder's temp keychain is still active.
  const codesignArgs = [
    "--force",
    "--sign",
    identityHash,
    "--timestamp",
    ...(keychainFile ? ["--keychain", keychainFile] : []),
    event.file,
  ];
  yield* Effect.log(`[notarize-macos-dmg] Signing DMG: ${event.file}`);
  yield* runProcess("/usr/bin/codesign", codesignArgs).pipe(
    Effect.flatMap((result) =>
      result.exitCode === 0
        ? Effect.void
        : Effect.fail(
            new MacDmgCommandFailedError({
              operation: "codesign",
              dmgPath: event.file,
              exitCode: result.exitCode,
              output: formatCommandOutput(result.stdout, result.stderr),
            }),
          ),
    ),
    Effect.retry({
      schedule: Schedule.spaced(Duration.seconds(5)),
      times: CODESIGN_RETRIES,
    }),
  );

  const verifyResult = yield* runProcess("/usr/bin/codesign", [
    "--verify",
    "--strict",
    "--verbose=2",
    event.file,
  ]);
  if (verifyResult.exitCode !== 0) {
    return yield* new MacDmgCommandFailedError({
      operation: "codesign --verify",
      dmgPath: event.file,
      exitCode: verifyResult.exitCode,
      output: formatCommandOutput(verifyResult.stdout, verifyResult.stderr),
    });
  }

  const notaryArgs = yield* resolveNotaryToolArgs(event.file, env);
  if (!notaryArgs) {
    yield* Effect.logWarning(
      `[notarize-macos-dmg] Skipping DMG notarization for ${event.file}: no Apple notarization credentials configured.`,
    );
  } else {
    yield* Effect.log(`[notarize-macos-dmg] Submitting DMG for Apple notarization: ${event.file}`);
    const submitResult = yield* runProcess("/usr/bin/xcrun", notaryArgs);
    if (submitResult.exitCode !== 0) {
      return yield* new MacDmgCommandFailedError({
        operation: "xcrun notarytool submit",
        dmgPath: event.file,
        exitCode: submitResult.exitCode,
        output: formatCommandOutput(submitResult.stdout, submitResult.stderr),
      });
    }

    // notarytool submit --wait exits 0 even when status is Invalid; enforce Accepted explicitly.
    const parsedSubmission = yield* decodeNotaryToolSubmitResult(submitResult.stdout.trim()).pipe(
      Effect.mapError(
        (cause) =>
          new MacDmgNotarizationRejectedError({
            dmgPath: event.file,
            status: "UnparseableResponse",
            detail: formatCommandOutput(submitResult.stdout, submitResult.stderr),
            cause,
          }),
      ),
    );
    if (parsedSubmission.status !== "Accepted") {
      return yield* new MacDmgNotarizationRejectedError({
        dmgPath: event.file,
        status: parsedSubmission.status,
        ...(parsedSubmission.id ? { submissionId: parsedSubmission.id } : {}),
        ...(parsedSubmission.message ? { detail: parsedSubmission.message } : {}),
      });
    }

    yield* Effect.log(
      `[notarize-macos-dmg] Notarization accepted${parsedSubmission.id ? ` (${parsedSubmission.id})` : ""}; stapling DMG.`,
    );
    yield* runProcess("/usr/bin/xcrun", ["stapler", "staple", event.file]).pipe(
      Effect.flatMap((result) =>
        result.exitCode === 0
          ? Effect.void
          : Effect.fail(
              new MacDmgCommandFailedError({
                operation: "xcrun stapler staple",
                dmgPath: event.file,
                exitCode: result.exitCode,
                output: formatCommandOutput(result.stdout, result.stderr),
              }),
            ),
      ),
      Effect.retry({
        schedule: Schedule.spaced(Duration.seconds(5)),
        times: STAPLER_RETRIES,
      }),
    );

    const validateResult = yield* runProcess("/usr/bin/xcrun", ["stapler", "validate", event.file]);
    if (validateResult.exitCode !== 0) {
      return yield* new MacDmgCommandFailedError({
        operation: "xcrun stapler validate",
        dmgPath: event.file,
        exitCode: validateResult.exitCode,
        output: formatCommandOutput(validateResult.stdout, validateResult.stderr),
      });
    }
  }

  // Signing and stapling mutate the DMG after dmg-builder built its initial blockmap;
  // rebuild the blockmap and update event.updateInfo before PublishManager writes *-mac.yml.
  const buildBlockMap = yield* loadBuildBlockMap();
  const blockMapFile = `${event.file}.blockmap`;
  const updatedInfo = yield* Effect.tryPromise({
    try: () => buildBlockMap(event.file, "gzip", blockMapFile),
    catch: (cause) => new MacDmgBlockmapError({ dmgPath: event.file, cause }),
  });

  if (event.updateInfo && typeof event.updateInfo === "object") {
    event.updateInfo.size = updatedInfo.size;
    event.updateInfo.sha512 = updatedInfo.sha512;
  } else {
    event.updateInfo = { size: updatedInfo.size, sha512: updatedInfo.sha512 };
  }

  yield* Effect.log(
    `[notarize-macos-dmg] Updated DMG blockmap and manifest checksum (size=${String(updatedInfo.size)}, sha512=${updatedInfo.sha512}).`,
  );
});

export default function artifactBuildCompleted(event: ArtifactBuildCompletedEvent): Promise<void> {
  return signAndNotarizeDmgEffect(event).pipe(
    Effect.provide(NodeServices.layer),
    Effect.runPromise,
  );
}
