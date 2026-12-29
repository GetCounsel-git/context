# Install Context

Context is a desktop app for macOS. It works through an AI account you already have, such as Claude or ChatGPT.

## Desktop app

1. Download the latest `.dmg` from [GitHub Releases](https://github.com/GetCounsel-git/context/releases/latest). Choose `arm64` for a Mac with Apple silicon, or `x64` for an Intel Mac.
2. Open it and drag **Context** to **Applications**.
3. Open Context and connect a [provider](#providers).

There are no ready-made downloads for Windows, Linux, iOS or Android, and no separate command-line installer.

Context keeps its data in `~/.context`. It does not share data with T3 Code, so you can have both installed.

## Build from source

You need macOS with [Xcode 26 or newer](https://developer.apple.com/xcode/), [Rust 1.95 or newer](https://rustup.rs) and [Vite+](https://viteplus.dev/guide/).

```bash
git clone https://github.com/GetCounsel-git/context
cd context
vp i
vp run dist:desktop:dmg
```

The installer is written to `release/`. The [development guide](https://github.com/GetCounsel-git/context/blob/main/docs/operations/00_development.md) covers other setups.

## Providers

A provider is the AI account Context works through. You need at least one.

Open **Settings → Providers**, select the environment, and enable the providers you use. Installation and sign-in always happen on the **environment's machine**. **Add provider** adds another account or provider to the environments you choose. If Codex, Claude or Antigravity is missing on an environment, you can install it there as you sign in. The same page updates a provider that is behind, or shows the command to run when Context can't update that installation.

| Provider         | Install and authenticate                                                                                                                | Guide                                     |
| ---------------- | --------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------- |
| **Codex**        | **Set up** on the Welcome page installs [Codex CLI](https://developers.openai.com/codex/cli) and signs in, or run `codex login`.        | [Codex](./providers-codex.md)             |
| **Claude**       | **Set up** on the Welcome page installs [Claude Code](https://claude.com/product/claude-code) and signs in, or run `claude auth login`. | [Claude](./providers-claude.md)           |
| **Grok Build**   | Enable Grok Build and sign in in Settings, or set `CURSOR_API_KEY`.                                                                     | [Grok Build](./providers-grok.md)         |
| **Antigravity**  | **Set up** on the Welcome page installs Google's CLI (or the managed runtime) and signs in with Google.                                 | [Antigravity](./providers-antigravity.md) |
| **OpenCode**     | Install [OpenCode](https://opencode.ai) and run `opencode auth login`.                                                                  | [OpenCode](./providers-opencode.md)       |
| **Kiro**         | Install [Kiro CLI](https://kiro.dev/docs/cli/) and run `kiro-cli login`.                                                                | [Kiro](./providers-kiro.md)               |
| **Pi**           | Install [Pi](./providers-pi.md) (Node.js 22.19+) and run `pi` → `/login`.                                                               | [Pi](./providers-pi.md)                   |
| **Muse Code**    | Install [Muse Code](https://dev.meta.ai/docs/muse-code) and run `muse login`.                                                           | [Muse Code](./providers-muse.md)          |
| **fx**           | Install [fx](https://fx.sh) and run `fx login`.                                                                                         | [fx](./providers-fx.md)                   |
| **ACP Registry** | Add GitHub Copilot and other agents in **Settings → Providers → Add provider → Show more**.                                             | [ACP](./providers-acp.md)                 |

- **Binary path**: If a CLI isn't on the server's `PATH` (common with version managers), set **Binary path** in the provider's settings.
- **Updates**: Click **Update now** on outdated provider cards (supports Homebrew, mise `latest`, npm/pnpm/Yarn/Bun/Volta/Vite+, or the CLI's own updater; update Nix, Chocolatey, or pinned mise installs manually).
- **Multiple instances**: Add extra provider instances for separate accounts, API keys, or custom endpoints (mark secret env vars as sensitive).

### Provider check timeouts

If a working CLI times out during Context's readiness check, raise its time limit (in milliseconds) in the app's environment, quit Context and open it again from the same terminal:

```bash
T3CODE_CLAUDE_PROBE_TIMEOUT_MS=60000 /Applications/Context.app/Contents/MacOS/Context
```

| Provider     | Environment variable                   |
| ------------ | -------------------------------------- |
| Codex        | `T3CODE_CODEX_PROBE_TIMEOUT_MS`        |
| Claude       | `T3CODE_CLAUDE_PROBE_TIMEOUT_MS`       |
| Grok Build   | `T3CODE_CURSOR_PROBE_TIMEOUT_MS`       |
| Antigravity  | `T3CODE_ANTIGRAVITY_PROBE_TIMEOUT_MS`  |
| Kiro         | `T3CODE_KIRO_PROBE_TIMEOUT_MS`         |
| fx           | `T3CODE_FX_PROBE_TIMEOUT_MS`           |
| Pi           | `T3CODE_PI_PROBE_TIMEOUT_MS`           |
| Muse Code    | `T3CODE_MUSE_PROBE_TIMEOUT_MS`         |
| OpenCode     | `T3CODE_OPENCODE_PROBE_TIMEOUT_MS`     |
| ACP Registry | `T3CODE_ACP_REGISTRY_PROBE_TIMEOUT_MS` |

## Next steps

- [FAQ](./faq.md): cost, privacy and licensing.
- [Permission modes](./permission-modes.md): control when agents ask before acting.
- [All guides](./README.md)
