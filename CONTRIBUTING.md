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

## Pull request explorer

A pull request can come with an interactive page that explains it. Pages are served by GitHub Pages from the
`gh-pages` branch, one folder per pull request, at `https://dimbrici.github.io/pi-meter/pr-<number>/`.

- To publish one from a pull request, put it in `.pr-explorer/index.html` (a self-contained file; other files in the
  folder are copied too). The `PR explorer` workflow copies it to `pr-<number>/` on every push. Since the file is part
  of the branch, it also lands in `main` when the pull request merges.
- To keep `main` clean, add the page to `gh-pages` by hand instead: `pr-<number>/index.html`.
- Either way, the workflow removes `pr-<number>/` when the pull request is closed or merged.

## Releases

Merging to `main` updates the release-please pull request. Merging that pull request tags the version and creates
the GitHub release.
