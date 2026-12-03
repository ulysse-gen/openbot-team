# Fork releases and the update feed

This fork (`ulysse-gen/openbot-team`) is a customized OpenBot. Upstream is
`nightly-labs/openbot`. This document describes how the two stay in sync and how
fork releases reach the desktop app.

## Branch model

- `main` — pins the latest upstream **release** (the commit its tag points to),
  not upstream's working `main`. It moves only when upstream publishes the next
  release, and always by fast-forward: upstream release tags always point at
  commits on upstream `main` (their release workflow enforces this). Until the
  first pin move it stays at the upstream `main` tip, so the first pin lands as
  a clean fast-forward.
- Fork implementation branches — `{type}/{slug}`, one feature each, based on
  **`main`** (the release pin) plus that feature's changes, and nothing else.
- Upstream contribution branches — `upstream/{type}/{slug}`. Their PRs target
  `nightly-labs/openbot:main`. Replace every `/` with `-` for the worktree directory name.
- Before a pull request into `fork/main`: merge `fork/main` into the branch so
  it is up to date, then open the PR. Before a pull request into upstream:
  bring the branch up to date with upstream `main` (merge, or rebase while the
  branch has never been pushed or PR'd), then open the PR there. Upstream
  reviews and runs CI against their working `main`, so upstream-bound branches
  track it, and they never contain fork infrastructure.
- `fork/main` — the integration branch: pinned `main` plus fork-only changes
  (the update feed, the release script, fork docs) and approved fork features.
  Sync it by **merge**, never rebase or force-push.

Urgent upstream fixes that cannot wait for the next release are cherry-picked
into `fork/main` case by case, with Ulysse's approval.

## Syncing a new upstream release

When upstream publishes release `vX.Y.Z`:

1. `git fetch upstream --tags`.
2. In a worktree holding `main`: confirm the tag is a descendant
   (`git merge-base --is-ancestor main vX.Y.Z`), then
   `git merge --ff-only vX.Y.Z` and push `origin main`.
3. In the fork-main worktree: `git merge main`.
4. Cut the release: `scripts/fork-release.sh X.Y.Z-fork.1`.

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
- `docs/fork-contribution.md` — integration, PR, and branch rules.
