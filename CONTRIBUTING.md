# Contributing

Thanks for helping improve Context. Bug fixes and small, focused improvements are the easiest to review. For anything larger, [open an issue](https://github.com/GetCounsel-git/context/issues) first so we can agree on the approach.

To report a security problem, follow [SECURITY.md](./SECURITY.md) instead of opening an issue.

## Build and run

Install [Vite+](https://viteplus.dev/guide/). It provides the right versions of Node.js and pnpm. Then:

```sh
git clone https://github.com/GetCounsel-git/context
cd context
vp i
vp run dev:desktop
```

To build the macOS installer, also install Xcode 26 or newer and [Rust 1.95 or newer](https://rustup.rs), then run `vp run dist:desktop:dmg`. The [development guide](./docs/operations/00_development.md) covers the details.

<a id="verification"></a>

## Check your change

1. Run `vp run check <changed files>` for formatting, lint and type errors.
2. Run the app and try the change yourself. Use a separate data folder, so you do not touch your own conversation: `vp run dev:desktop --home-dir /tmp/context-dev`.

<a id="one-problem"></a>

## Open a pull request

- Create a branch and open the pull request against `main`.
- Fix one problem per pull request.
- Use a short, plain title in the form `fix(web): search keeps its place`.
- Explain what was wrong, what you changed and what you saw when you tried it.
- Add before and after screenshots for anything visible. Use made-up data, never real messages or names.

## License of contributions

Context is licensed under [AGPL-3.0-only](./LICENSE). By contributing, you agree that your contribution is licensed under the same terms and confirm that you have the right to submit it.
