# Context Mode (Counsel fork)

This fork lives at `GetCounsel-git/t3code` (private) and keeps two branches:

- `main` — untouched mirror of `pingdotgg/t3code` `main`. Never commit here.
- `context-mode` — Counsel's Context Mode (`T3CODE_CONTEXT_MODE=1`) on top of upstream. Default branch; all our work targets it.

`.github/workflows/sync-upstream.yml` runs every Monday 14:00 UTC (or on demand): it fast-forwards `main`
to upstream, merges it into a `sync/upstream-YYYY-MM-DD` branch, runs typecheck and lint, and opens a PR
against `context-mode`. On conflict it opens an issue listing the files instead.

Locally: `origin` = our fork, `upstream` = `pingdotgg/t3code` (fetch only).
