# Contributing

## Setup

```sh
nvm use          # Node 24, see .nvmrc
npm install      # also installs the git hooks (lefthook)
```

## Hooks

| Hook       | Checks                                                                             |
| ---------- | ---------------------------------------------------------------------------------- |
| pre-commit | Biome format and lint on staged files (fixes are re-staged), secretlint, typecheck |
| commit-msg | Conventional Commits (commitlint), no AI attribution                               |
| pre-push   | `npm test`                                                                         |

CI runs the same checks on every pull request, so `--no-verify` only moves the failure to CI.

## Commits

- [Conventional Commits](https://www.conventionalcommits.org): `feat: …`, `fix: …`, `chore: …`.
  release-please turns them into versions and `CHANGELOG.md`.
- No AI attribution: no `Co-authored-by`, `Signed-off-by` or `Generated with` lines naming an AI tool, and no AI
  session links. `.github/scripts/check-ai-attribution.mjs` enforces this in the commit-msg hook and in CI. The same
  rule holds for pull request descriptions: the `PR description` workflow removes such lines after every write.

## Releases

Merging to `main` updates the release-please pull request. Merging that pull request tags the version and creates
the GitHub release.
