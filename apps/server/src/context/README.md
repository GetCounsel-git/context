# Context

Context is developed in `GetCounsel-git/context` on a single primary branch:

- `main` — default branch; all Context changes target `main`.

`.github/workflows/t3-context-release.yml` builds and publishes Context releases from `main`.

- **Nightly:** merges to `main` that touch the app publish a pre-release. When several land close together, a newer build can replace a waiting one.
- **Stable:** run the workflow by hand on `main` and pick a version bump. The first stable release is always `1.0.0`. Don't merge workflow file changes until it has published, or GitHub may refuse to create the release:

  ```sh
  gh workflow run t3-context-release.yml -R GetCounsel-git/context --ref main -f bump=patch
  ```

Installed apps stay on their own track. A nightly install moves to stable only through **Settings → About → Update track**.
