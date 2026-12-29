# Release Runbook

Context releases are built and published by [`.github/workflows/t3-context-release.yml`](../../.github/workflows/t3-context-release.yml) on `GetCounsel-git/context` (`main`).

## Channels and triggers

- **Nightly (`push` to `main` touching app/package/script paths):**
  - Builds and publishes signed, notarized macOS desktop builds (`arm64` + `x64` `.dmg`, `.zip`, `.blockmap`, and merged `nightly-mac.yml`) as a GitHub pre-release on `GetCounsel-git/context`.
  - Builds and uploads the `t3-app` server runtime bundle to S3 and updates `channels/canary.json`.
- **Stable macOS desktop release (`workflow_dispatch` on `main`, `promote_stable: false`, `bump: patch | minor | major`):**
  - Resolves the next `vX.Y.Z` version from published stable GitHub Releases, builds and notarizes `arm64` + `x64` artifacts with `latest-mac.yml`, and publishes a latest GitHub Release.
- **Stable server runtime promotion (`workflow_dispatch` on `main`, `promote_stable: true`):**
  - Validates `channels/canary.json` and promotes it atomically to `channels/stable.json` in S3 without rebuilding desktop artifacts.

## Required repository configuration

- **Secrets (macOS desktop signing & notarization):** `CSC_LINK`, `CSC_KEY_PASSWORD`, `APPLE_API_KEY`, `APPLE_API_KEY_ID`, `APPLE_API_ISSUER`, `T3CODE_APPLE_TEAM_ID`. If any are missing, the macOS desktop jobs skip gracefully with a notice.
- **Variables (S3 server runtime):** `CONTEXT_RELEASE_ROLE_ARN` (IAM role assumed via GitHub OIDC), `CONTEXT_RELEASE_BUCKET`, and optional `CONTEXT_RELEASE_REGION` (defaults to `us-east-1`).
