# Context

Context is developed in `GetCounsel-git/context` on a single primary branch:

- `main` — default branch; all Context changes target `main`.

`.github/workflows/t3-context-release.yml` builds and publishes Context releases from `main`.

- **Nightly:** every merge to `main` that touches the app publishes a pre-release.
- **Stable:** run the workflow by hand on `main` and pick a version bump. The first stable release is always `1.0.0`:

  ```sh
  gh workflow run t3-context-release.yml -R GetCounsel-git/context --ref main -f bump=patch
  ```

Installed apps stay on their own track. A nightly install moves to stable only through **Settings → About → Update track**.
