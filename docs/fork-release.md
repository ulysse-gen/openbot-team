# Fork releases and the update feed

This fork (`ulysse-gen/openbot-team`) is a customized OpenBot. Upstream is
`nightly-labs/openbot`. This document describes how the two stay in sync and how
fork releases reach the desktop app.

## Branch model

- `main` — a pure mirror of upstream `main`. Fast-forward only, no fork-only
  commits, ever. Sync with `git fetch upstream main && git merge --ff-only upstream/main`.
- Feature branches (`feat/…`) — branch off `main`, one feature each. These carry
  the pull requests to upstream. Keep features independent of each other so
  upstream can merge them in any order.
- `fork/main` — the integration branch: upstream `main` plus fork-only changes
  (the update feed, the release script, fork docs). Sync it with upstream by
  **merge** (`git merge upstream/main`), never rebase or force-push. When
  upstream merges one of our features, the next upstream sync brings the same
  changes in and the histories converge.

Upstream pull requests branch off `main` and never contain fork infrastructure.

## Update feed

A fork build checks for updates from **this repository's GitHub releases**, not
upstream's: `electron-builder.yml` sets `publish` to `ulysse-gen/openbot-team`
with `releaseType: release` (draft releases are invisible to electron-updater).
Everything else about the updater is upstream behavior: it checks about an hour
after launch and then hourly, downloads a newer release automatically, and
installs it (replacing the AppImage file in place) when the user clicks install.

Consequence: because the feed is ours, an upstream release can never overwrite
a fork install. It only changes what we merge into `fork/main`.

## Versioning

Fork releases align with the upstream release they are built from:
`X.Y.Z-fork.N` (e.g. `0.82.0-fork.1`), where `X.Y.Z` is the synced upstream
release and `N` increments per fork release on that base. Verified against the
pinned electron-updater (6.8.11): the feed lookup goes through GitHub's
`/releases/latest`, so the release must stay a **full release** — that is what
`releaseType: release` in `electron-builder.yml` guarantees; never change it to
`prerelease` or `draft`. The update comparison is a plain `semver.gt`, under
which `0.82.0-fork.2 > 0.82.0-fork.1` and `0.82.1-fork.1 > 0.82.0-fork.9`
order correctly even though the app sets `allowPrerelease = false`.

The version lives in the tag; the release script stamps it into the build.
Do not publish plain `X.Y.Z` releases on this feed: one would shadow every
`X.Y.Z-fork.N` release below it.

## Cutting a release

Releases are built **locally** (no GitHub Actions runners) and published with
the `gh` CLI token:

```bash
cd <fork-main worktree>
scripts/fork-release.sh 0.82.1
```

The script validates the version, stamps `package.json`, installs and builds
(`bun run dist:linux:fork` — the upstream Linux chain with `--publish always`),
checks `dist/latest-linux.yml`, and pushes the branch and tag. electron-builder
publishes the AppImage, the blockmap, and the updater manifest to the GitHub
release; the script then force-pushes the tag, because the publisher first
creates it pointing at the default branch head instead of the release commit.
Verify:

```bash
gh api repos/ulysse-gen/openbot-team/releases/latest -q '.tag_name, (.assets[].name)'
```

A plain local build that publishes nothing: `bun run dist:linux` (upstream script).

## Installing a fork build

Download the AppImage from the fork's releases, keep it at a stable path (the
updater overwrites that file in place when installing), and point the desktop
entry's `Exec=` at it. A fork build shares the user profile with the official
app (same app id); the profile database migrates forward, so do not go back to
an older official build on the same profile afterwards.

## Fork-only changes so far

- `electron-builder.yml` — publish feed points at the fork (see above).
- `dist:linux:fork` — the Linux build chain with `--publish always`.
- `scripts/fork-release.sh` — one-command local release.
- `docs/fork-release.md` — this document.
