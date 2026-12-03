# Fork contribution rules

Rules for Ulysse's agents working in this repository. They supersede any
earlier briefing.

## Integrating into the fork

- Never merge a branch into `main` or `fork/main` without Ulysse's explicit
  approval for that exact integration. Preparing the merge in a dedicated
  worktree and reporting it is fine; merging itself is gated.
- `main` mirrors upstream `main` and never receives fork-only commits.
- `fork/main` carries only the fork infrastructure and the integrations Ulysse
  has approved. An unapproved feature merge is reverted or reset.

## Pull requests

- Assign Ulysse on every pull request this project creates. Never assign a
  reviewer, and never request a review.
- Open a pull request only when it is fully ready for review: implementation
  complete, checks green, description and verification notes complete. Be
  confident it would pass review before creating it. No drafts, no partial
  pull requests to gather early feedback.

## Branch and worktree names

- Use `{type}/{slug}` for fork work and `upstream/{type}/{slug}` for contributions intended for
  `nightly-labs/openbot:main`. Type is a clear category — `feature`, `fix`, `hotfix`, `chore`,
  or a similar obvious one (`docs`, `test`, `refactor`, `review`). Slug is short, lowercase,
  hyphen-separated, and describes the work: `fix/agent-list-duplicates`,
  `feature/offline-presets`, `upstream/feature/zcode-provider`. `main` and `fork/main` are exempt.
  Rename existing branches only when Ulysse requests it.
- Worktrees use the branch name with every `/` replaced by `-`, as one safe path segment under
  `.worktrees/`. Examples: `.worktrees/fix-agent-list-duplicates` and
  `.worktrees/upstream-feature-zcode-provider`.
- `changelog.d` files keep upstream's naming: named after the branch, with `-` for `/`
  (`changelog.d/fix-agent-list-duplicates.md`).
- Before opening an upstream PR, update against `nightly-labs/openbot:main` and verify the diff
  contains only the intended contribution.

## Worktree environment

- After creating a worktree, run `bun install --frozen-lockfile` in it
  immediately. The pre-commit hook (Biome), the typechecks, and the tests need
  it, and commits must be verified before they are pushed. Never work around a
  failing hook with `--no-verify` when the cause is a missing install.

## Diff hygiene

- Changes are additive. When editing a file — i18n message files,
  `untranslated.json`, configs, anything — add keys or lines where they belong
  without moving, re-sorting, or reformatting existing content. A diff should
  show only what changed semantically: moved blocks read as deletions plus
  re-additions and make review harder. If a file genuinely needs restructuring,
  that is its own separate, explicitly approved change, never a side effect of
  a feature.

## Branches

- When a pull request is merged, confirm with Ulysse whether the branch is
  deleted, unless the approval already stated it. Branches that are not meant
  to be integrated upstream are deleted after their merge lands; branches that
  might later be pull-requested upstream are kept.
