#!/usr/bin/env bash
# Cut a fork release on this machine. Fork releases are local: no GitHub Actions runners.
#
# Builds the Linux x64 AppImage from the current fork/main checkout and publishes it,
# with the electron-updater manifest, to GitHub Releases on the fork repository.
# The desktop app reads that release feed (electron-builder.yml publish config).
#
# Usage: scripts/fork-release.sh X.Y.Z
#   X.Y.Z is stable semver, chosen above upstream's latest published release.
#   Never a prerelease: the updater sets allowPrerelease = false and skips them.
set -euo pipefail

version="${1:?Usage: scripts/fork-release.sh X.Y.Z (stable semver, above the upstream release it must be newer than)}"
if [[ ! "$version" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]]; then
  echo "Fork release versions are stable semver (X.Y.Z), never prereleases." >&2
  exit 1
fi
branch="$(git branch --show-current)"
if [[ "$branch" != "fork/main" ]]; then
  echo "Run this on fork/main (you are on $branch)." >&2
  exit 1
fi
if [[ -n "$(git status --porcelain)" ]]; then
  echo "The working tree is not clean. Commit or stash first." >&2
  exit 1
fi
if git rev-parse -q --verify "refs/tags/v$version" >/dev/null; then
  echo "Tag v$version already exists." >&2
  exit 1
fi

export GH_TOKEN="${GH_TOKEN:-$(gh auth token)}"
repo="$(git remote get-url origin | sed -E 's#.*github.com[:/]##; s#\.git$##')"

echo "Building fork release $version and publishing release v$version to $repo."
jq --arg v "$version" '.version = $v' package.json > package.json.tmp && mv package.json.tmp package.json

bun install --frozen-lockfile
bun run dist:linux:fork

# electron-builder publishes during the build; these checks confirm the updater feed.
test -f dist/latest-linux.yml
grep -Fq "version: $version" dist/latest-linux.yml
grep -Fq ".AppImage" dist/latest-linux.yml

git checkout -- package.json
git tag -f "v$version"
git push origin fork/main
# electron-builder's publisher creates the release with the default branch head as
# target_commitish, so it also creates the remote tag pointing there. Force our local
# tag — the exact release commit — over it.
git push origin "v$version" --force

echo "Published. Verify the feed:"
echo "  gh api repos/$repo/releases/latest -q '.tag_name + \" \" + (.assets[].name)'"
