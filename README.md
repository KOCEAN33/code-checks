# code-checks

Code verification tools shared by KOCEAN33's repositories: a comment lint, a Go design structure
matrix extractor, and a weekly periodic check workflow. The rules these tools apply are kept in the
owner's private knowledge vault, on the practice pages for code comments and for periodic code
checks. This repository holds only the code that applies them.

## Tools

### comment-lint

`comment-lint/comment-lint.mjs` reads every comment and Python docstring through the
[ast-grep](https://ast-grep.github.io/) binary and reports three rules: a comment that cites a
repository file path or a doc section, a lint suppression without a reason, and a comment sentence
repeated in two files. It runs under Node.js or Bun with no npm dependency. Known violations live
in a baseline file, `.comment-lint-baseline.json` by default.

```bash
node comment-lint.mjs [--ast-grep <command>] [--baseline <file>] [--exclude <path>]... [paths...]
node comment-lint.mjs --write-baseline   # record every current violation
node comment-lint.mjs --prune-baseline   # drop entries that match no comment
```

A repository keeps an unedited copy of the file at `scripts/comment-lint.mjs` and runs it from a make target
or a CI step. `--exclude` leaves a folder out, such as committed generator output. A change to the lint is made
here, with the owner's approval, and copied over each copy. The check exits 1 on a violation that is not in the baseline, or on a stale baseline entry.

### dsm-extract

`dsm-extract/` builds the file-level and package-level design structure matrix of a Go module and
prints its measures as JSON: the Core (the largest cyclic group of files), its size and share of
non-test files, propagation cost, and the Core, Shared, Periphery, or Control class of each file.
Two runs on the same tree print the same output.

```bash
go run github.com/KOCEAN33/code-checks/dsm-extract@v1.0.0 -dir <module root> [-edges] [package patterns]
```

### periodic-checks

`periodic-checks/run.mjs` and the reusable workflow `.github/workflows/periodic-checks.yml` run a
fixed rule set once a week on a repository and commit the results to it:

| Language | Tools |
| --- | --- |
| TypeScript and JavaScript | oxlint with type-aware rules and import cycles |
| Python | ruff, bandit, pyright for import cycles only |
| Go | golangci-lint, govulncheck, dsm-extract for Core size |
| Rust | Clippy, cargo-deny for advisories |
| All | jscpd for the duplicated-lines percentage |

Each run appends one row per rule to `docs/checks/counts.tsv` and keeps each tool's full output in
`docs/checks/last/`. Findings new since the last run, new import cycles, a file that existed at the
last run and now joins the Go Core, every vulnerable symbol the code calls, and every RustSec
advisory on a locked crate go into `docs/next/periodic-checks-<date>.md`, linked from `docs/NEXT.md`
when that file exists. The repository's own linter configs are not read, so counts compare across
runs and repositories. The exception is `deny.toml`, where a Rust repository records the advisories
it accepts.

Clippy runs from the repository's own Rust toolchain and compiles the workspace, so the repository
commits its `Cargo.lock`, and `setup` installs any system library a crate links. Lint attributes in
the source, and a Clippy lint the manifest sets to `forbid`, still apply.

A language runs only when the repository has tracked files of it outside the excluded globs, a
`go.mod` for Go, or a `Cargo.toml` for Rust. When every commit since the last run is the workflow's own bot commit, the run ends
before any tool starts.

## Calling the workflow

A repository adds `.github/workflows/periodic-checks.yml`:

```yaml
name: periodic-checks

on:
  schedule:
    # Monday 06:17 in Asia/Seoul. Off the hour, when GitHub delays fewer scheduled runs.
    - cron: "17 21 * * 0"
  workflow_dispatch:

permissions:
  contents: write

jobs:
  periodic-checks:
    uses: KOCEAN33/code-checks/.github/workflows/periodic-checks.yml@v1
    with:
      branch: develop
```

The caller grants `contents: write`, since the workflow pushes its results to the branch.

| Input | Default | Meaning |
| --- | --- | --- |
| `branch` | the branch the run started on | branch to check and to push the results to |
| `node-version` | `26` | Node.js version |
| `pnpm-package-json` | none | a `package.json` whose `packageManager` field names the pnpm version to install |
| `setup` | none | shell command run at the repository root before the checks |

The type-aware oxlint rules read the types of the repository's dependencies, so a TypeScript
repository installs them through `setup`:

```yaml
    with:
      branch: develop
      pnpm-package-json: frontend/package.json
      setup: pnpm install --dir frontend --frozen-lockfile
```

### Repository config

What to scan differs per repository and lives in the calling repository at
`.github/periodic-checks.json`. Every key is optional:

```json
{
  "exclude": ["backend/tests/**", "backend/app/migrations/versions/**"],
  "languages": ["go", "typescript", "python", "rust"],
  "typescript": { "installed": ["frontend"] },
  "python": { "sources": ["backend/app"], "importRoot": "backend" },
  "go": { "dir": "." },
  "rust": { "dir": "." }
}
```

- `exclude`: globs left out of every tool, added to the built-in test, vendored, lockfile, and
  `docs/checks` globs.
- `languages`: limits the detected languages to this list.
- `typescript.installed`: directories whose `node_modules` must exist. The run stops when one is
  missing, since without dependency types the type-aware rules report less.
- `python.sources`: paths bandit and pyright scan. Default `.`.
- `python.importRoot`: the directory imports resolve from. Default `.`.
- `go.dir`: the directory of `go.mod`. Default `.`.
- `rust.dir`: the directory of the workspace's root `Cargo.toml`. Default `.`.

The same file drives a local run, from the repository root:

```bash
npm ci --prefix <code-checks>/periodic-checks
node <code-checks>/periodic-checks/run.mjs run
```

## Versioning

Each release gets a full tag, such as `v1.0.0`, and the moving major tag `v1` points at the newest
release of that major version. A caller pins `@v1` to take fixes, or `@v1.0.0` to stay on one
release. A change that breaks a caller, such as a renamed input, a config key, or the layout of
`docs/checks/`, starts the next major version.

The workflow checks out its own scripts at the commit the caller's ref resolved to, read from
`job.workflow_repository` and `job.workflow_sha`, so a caller pinned to `@v1.0.0` runs the
`v1.0.0` scripts. These properties are not available on GitHub Enterprise Server.

## License

MIT
