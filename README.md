<p align="center">
  <img src="./assets/context/macos-1024.png" width="112" height="112" alt="Context app icon" />
</p>

<h1 align="center">Context</h1>

<p align="center">Handle all your work from a single chat.</p>

<p align="center">
  <a href="https://github.com/GetCounsel-git/context/releases/latest"><strong>Download for macOS</strong></a> ·
  <a href="./docs/user/install.md">Install guide</a> ·
  <a href="./docs/user/faq.md">FAQ</a> ·
  <a href="./CONTRIBUTING.md">Contributing</a>
</p>

<p align="center">
  <img src="./.github/readme/context.png" width="100%" alt="Context planning a day in one conversation" />
</p>

Context is a personal assistant built on [T3 Code](https://github.com/pingdotgg/t3code). You talk to it in one place, and it does the work or hands longer jobs to helpers in the background.

- **One chat for everything.** No conversations to organize or switch between.
- **Proactive.** It can spot what needs your attention and run things on a schedule, without waiting to be asked.
- **Bring your subscriptions.** Use the accounts you already have: Claude, Codex, Antigravity and more.
- **Connects to your tools.** Works with the apps you use, such as email, calendar and chat. It drafts emails and messages for you to review and send.
- **Remembers you.** Learns your preferences over time and applies them across projects.

Your history and memory are stored on your computer, and the app sends no usage tracking. What you ask goes to the AI accounts and tools you connect.

## Download

Get the latest version from [GitHub Releases](https://github.com/GetCounsel-git/context/releases/latest). Context is available for Macs with Apple silicon or Intel.

Open the `.dmg`, drag Context to Applications, then follow the [install guide](./docs/user/install.md) to connect your AI account.

## Build from source

You need macOS with [Xcode 26 or newer](https://developer.apple.com/xcode/), [Rust 1.95 or newer](https://rustup.rs) and [Vite+](https://viteplus.dev/guide/).

```sh
git clone https://github.com/GetCounsel-git/context
cd context
vp i
vp run dist:desktop:dmg
```

The installer is written to `release/`. To work on the code, see [CONTRIBUTING.md](./CONTRIBUTING.md).

## Built on T3 Code

Context is built on [T3 Code](https://github.com/pingdotgg/t3code), the open-source app for coding agents by T3 Tools, Inc. We are grateful for their work. Context is a separate project and is not affiliated with or endorsed by T3 Tools, Inc.

## License

Context is licensed under the [GNU Affero General Public License v3.0](./LICENSE) (AGPL-3.0-only). Copyright © 2026 GetCounsel, Inc.

Parts that come from T3 Code remain available under the [MIT License](./LICENSE-MIT), copyright © 2026 T3 Tools Inc. See [NOTICE](./NOTICE).
