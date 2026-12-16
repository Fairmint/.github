# agent-config-guard

GitHub Action that **flags and fails** pull requests touching AI agent/editor **auto-run configuration**, suspicious `setup.js` loaders, or risky third-party GitHub Actions references in workflows.

Implementation follows [ENG-3740](https://linear.app/fairmint/issue/ENG-3740). The action uses the **GitHub REST API only** (`pulls.listFiles`, blob metadata, optional file contents for large diffs). It does **not** run `actions/checkout` on the PR head and never downloads or executes PR code.

## Usage (caller repo)

Add `.github/workflows/agent-config-guard.yml` (same in every target repo):

```yaml
name: Agent config guard
on:
  pull_request:
    types: [opened, synchronize, reopened, ready_for_review, labeled, unlabeled]
permissions:
  contents: read
  pull-requests: write
  issues: write
concurrency:
  group: agent-config-guard-${{ github.event.pull_request.number }}
  cancel-in-progress: true
jobs:
  guard:
    name: agent-config-guard
    runs-on: ubuntu-latest
    timeout-minutes: 5
    steps:
      - uses: Fairmint/.github/agent-config-guard@<full-40-char-sha> # v1
```

Pin the action to a **full commit SHA** after merge and `v1` tag.

## Inputs

| Input | Default | Description |
| --- | --- | --- |
| `github-token` | `${{ github.token }}` | Token for REST API calls (required for JavaScript action runtime; same as workflow `GITHUB_TOKEN`). |
| `extra-allowlist` | `''` | Comma-separated GitHub Action **owners** added to the built-in allowlist. |
| `extra-paths` | `''` | Comma-separated extra globs to guard (e.g. `vendor/**`). |
| `require-sha-for-allowlisted` | `false` | When `true`, allowlisted owners must use a 40-character commit SHA. |

Built-in allowlisted owners (case-insensitive): `actions`, `github`, `aws-actions`, `Fairmint`.

## What gets flagged

Path rules live in `match.js` as `GUARDED_PATH_RULES` (prefixes + exact paths):

- `.claude/**`, `.gemini/**`, `.cursor/**`
- Root `.cursorrules`, root `.mcp.json`
- `.vscode/tasks.json`
- `.github/setup.js` (always, any change)
- `.github/workflows/agent-config-guard.yml` (caller workflow)
- Any **added/modified** `setup.js` elsewhere **larger than 500 KB** (size from Git blob metadata)
- Workflow supply chain: under `.github/workflows/**` and `.github/actions/**/action.y{a,}ml`, new `uses:` lines on added patch lines—or, when GitHub omits the patch, new `uses:` values vs base/head file contents

`uses:` rules (summary):

- Ignore local `./…` references
- `docker://` must include `@sha256:` digest
- Non-allowlisted owners are flagged even when SHA-pinned
- Allowlisted owners may use tags unless `require-sha-for-allowlisted` is set

Renames match **old or new** paths; **deletions** still flag guarded paths.

## Behavior

On each `pull_request` event:

1. List changed files (paginated, max 3000 or fail).
2. Write results to the **job summary**.
3. Upsert a PR comment containing `<!-- agent-config-guard -->` with findings and review guidance. If nothing is flagged, update an existing comment to “no agent-config changes”; **do not** create a comment when none exists and the PR is clean.
4. Apply label `agent-config-change` when flagged; remove when clean.
5. **Pass** if nothing flagged; **pass** if flagged and a valid override exists; otherwise **fail**.

### Override

Label: `agent-config-reviewed`.

Valid when the **latest** `labeled` timeline event for that label was created by someone who:

- is **not** the PR author, and
- has `admin` or `maintain` on the repo (`repos.getCollaboratorPermissionLevel` → `role_name`), with fallback `permission === 'admin'` if `role_name` is absent.

On `synchronize`, any override is **stale**: the action removes `agent-config-reviewed` (best effort) and fails until a maintainer re-reviews.

### Fork PRs

`pull_request` from a fork uses a read-only `GITHUB_TOKEN`. Comment and label steps **warn** and continue; summary, fail/pass status, and override permission checks still run.

## Permissions

Caller workflow needs:

```yaml
permissions:
  contents: read
  pull-requests: write
  issues: write
```

`contents: read` is used for blob sizes and optional workflow file contents at known refs. Collaborator permission checks require sufficient repo access for the token (typically granted to `GITHUB_TOKEN` in same-repo PRs).

## Development

```bash
node --test agent-config-guard/test/**/*.test.js
```

No npm dependencies; Node built-in `node:test` and global `fetch`.

## Runtime

`action.yml` sets `runs.using: node24` (supported on `ubuntu-latest` hosted runners since [actions/runner v2.327.1](https://github.com/actions/runner/releases/tag/v2.327.1)).