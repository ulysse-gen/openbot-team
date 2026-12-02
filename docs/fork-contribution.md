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

## Branches

- When a pull request is merged, confirm with Ulysse whether the branch is
  deleted, unless the approval already stated it. Branches that are not meant
  to be integrated upstream are deleted after their merge lands; branches that
  might later be pull-requested upstream are kept.
