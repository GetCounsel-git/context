# FAQ

## What is Context?

A personal assistant for your desktop, built on T3 Code. You handle all your work from a single chat. It does the work itself or hands longer jobs to helpers that run in the background, connects to the tools you use, and remembers your preferences over time.

## Which AI accounts can I use?

Claude and ChatGPT (through Codex) are the most common choices. Google Antigravity, Grok Build, OpenCode, Kiro, Pi, Muse Code, fx and other [ACP agents](./providers-acp.md) also work. Features that depend on a connected app, such as email and calendar, need an account that offers that connection. See [Provider setup](./install.md#providers).

## How much does Context cost?

The app is free. You pay your own AI provider, for example through your Claude or ChatGPT subscription.

## Can I use an API key or OpenRouter instead of a subscription?

Yes. Add another provider in **Settings → Providers** with its own environment variables and endpoint. Your subscription setup stays as it is. See [OpenRouter for Claude](./providers-claude.md#openrouter-and-local-routers).

## Can I add a bunch of accounts for one provider?

You can add a separate work or personal account ([Codex](./providers-codex.md#use-multiple-accounts), [Claude](./providers-claude.md#multiple-accounts-and-presets)). Context does not switch between a pool of accounts automatically, because providers may not allow it. Check your provider's terms before you add several.

## Where does my data go?

Your conversation and files are stored on your computer, in `~/.context`. What you ask, along with anything needed to answer it, goes to the AI provider you chose and to the apps you connected.

Context sends no usage data, install IDs or automatic crash reports. See [Product usage data](./telemetry.md).

## Will Context send emails or messages without asking?

It is told to prepare a draft and wait for you to send it. For the Gmail and Outlook connections in Claude and Codex, and for Slack and Teams in Claude, the direct send tools are also turned off. If you connect other tools that can send messages, check their permissions first.

Calendar changes that reach people outside your organization also wait for you. Other calendar changes are made right away.

## Which computers does it run on?

Ready-made downloads are for macOS, on Apple silicon and Intel. The code also has build targets for Windows and Linux, but we do not publish those builds.

## Is there a phone app?

No.

## Why is my provider not showing up?

Usually its command-line tool is not installed, not signed in, or not on your `PATH`. Sign in first (for example `claude auth login` or `codex login`), then set **Binary path** in **Settings → Providers** if needed.

## How does Context relate to T3 Code?

Context is built on [T3 Code](https://github.com/pingdotgg/t3code), an open-source app for working with coding agents. It is a separate project and is not affiliated with or endorsed by T3 Tools, Inc. Please report problems with Context [here](https://github.com/GetCounsel-git/context/issues), not to T3 Code.

## What is the license?

Context is licensed under the [GNU Affero General Public License v3.0](https://github.com/GetCounsel-git/context/blob/main/LICENSE) (AGPL-3.0-only), copyright GetCounsel, Inc.

Parts that come from T3 Code are also available under the [MIT License](https://github.com/GetCounsel-git/context/blob/main/LICENSE-MIT), copyright T3 Tools Inc. The [NOTICE](https://github.com/GetCounsel-git/context/blob/main/NOTICE) file explains both.

## Can I change, share or host my own version?

Yes, under the terms of the AGPL. In short:

- Keep the copyright and license notices, including the MIT notice for the parts from T3 Code.
- If you share your version, share its complete source code under the AGPL too.
- If people use your changed version over a network, offer them its source code.

This is a summary, not legal advice. The license text is what counts.

The licenses cover the code, not names or logos. Use your own name and icon for your version. See [Trademarks](https://github.com/GetCounsel-git/context/blob/main/TRADEMARK.md).
