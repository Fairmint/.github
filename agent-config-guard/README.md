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
jobs:
  guard:
    name: agent-config-guard
    runs-on: ubuntu-latest
    timeout-minutes: 5
    steps:
      - uses: Fairmint/.github/agent-config-guard@<full-40-char-sha> # v1
```

Pin the action to a **full commit SHA** after merge and `v1` tag.

Use a **concurrency group per PR** but do **not** set `cancel-in-progress: true`. A cancelled `synchronize` run may skip best-effort label cleanup; override validity is tied to the **head SHA** recorded in the bot comment (see below), not label removal alone.

## Inputs

| Input | Default | Description |
| --- | --- | --- |
| `github-token` | `${{ github.token }}` | Token for GitHub REST API calls inside the action. |
| `extra-allowlist` | `''` | Comma-separated GitHub Action **owners** added to the built-in allowlist. |
| `extra-paths` | `''` | Comma-separated extra globs to guard (e.g. `vendor/**`). |
| `require-sha-for-allowlisted` | `false` | When `true`, allowlisted owners must use a 40-character commit SHA. |

Built-in allowlisted owners (case-insensitive): `actions`, `github`, `aws-actions`, `Fairmint`.

The `github-token` input exists because JavaScript actions do not always inherit the job’s `GITHUB_TOKEN` environment variable; the default `${{ github.token }}` passes the same workflow token through. **Callers do not need to set this input** unless you use a custom token (not recommended for standard guard workflows).

## What gets flagged

Path rules live in `match.js` as `GUARDED_PATH_RULES`. Matching is **case-insensitive** (relevant on macOS/Windows checkouts). Directory segments match **at any depth**:

- `/.claude/`, `/.gemini/`, `/.cursor/` anywhere in the tree
- `.cursorrules` and `.mcp.json` anywhere (basename match)
- `.vscode/tasks.json` anywhere
- `.github/setup.js` (repo root path only; always flagged on any change)
- `.github/workflows/agent-config-guard.yml` (caller workflow)
- `.github/actions/**/action.yml` and `action.yaml` (composite action definitions — any edit is flagged, not only `uses:`)
- Any **added/modified/renamed/copied/changed** `setup.js` elsewhere **larger than 500 KB** (blob metadata)
- Workflow supply chain: under `.github/workflows/**` and composite action YAML, **new** `uses:` references on added patch lines, or (when no patch) new values vs base/head — unparsable YAML or missing patch/contents **flags the file** (fail closed)

`uses:` rules (summary):

- Ignore local `./…` references
- **`docker://` references are never allowlisted** (digest-pinned or not); use GitHub Actions from approved owners instead
- Non-allowlisted GitHub Action owners are flagged even when SHA-pinned
- Allowlisted owners may use tags unless `require-sha-for-allowlisted` is set
- Parser tolerates spacing/quotes around `uses`, values on the following line, quoted `"uses"` keys, and inline flow mappings (`- { uses: owner/action@v1 }`); it skips `run: |` / `run: >` block bodies so script text is not scanned as YAML keys

Renames match **old or new** paths; **deletions** still flag guarded paths.

Large PRs: if `pull_request.changed_files` exceeds the API list cap or listed files &lt; `changed_files`, the check **fails closed**.

## Behavior

On each `pull_request` event:

1. List changed files (paginated) and compare count to `changed_files` (fail if truncated).
2. Write results to the **job summary** (paths escaped for Markdown).
3. Upsert the sticky PR comment with marker `<!-- agent-config-guard -->` **only** when an existing comment was posted by `github-actions[bot]`. If nothing is flagged, update that comment to “no agent-config changes”; **do not** create a comment when none exists and the PR is clean.
4. Apply label `agent-config-change` when flagged; remove when clean.
5. **Pass** if nothing flagged; **pass** if flagged and a valid override exists; otherwise **fail**.

### Override

Label: `agent-config-reviewed`.

When a maintainer adds the label (`pull_request` / `labeled`), the action records an override in its sticky **`github-actions[bot]`** comment:

- `approved-sha: <pull_request.head.sha>` (current head at label time)
- `approved-by: <sender.login>` (the actor who applied the label)

On every later run the override is valid only when **all** of the following hold:

- the `agent-config-reviewed` label is still present,
- the bot comment’s `approved-sha` equals the **current** `pull_request.head.sha` (any push changes the head SHA and invalidates the override until a maintainer labels again),
- `approved-by` is still allowed: not the PR author, not a commit author/committer on the PR (`pulls.listCommits`), and still has `admin` or `maintain` (`repos.getCollaboratorPermissionLevel` → `role_name`, or `permission === 'admin'`).

Only comments authored by `github-actions[bot]` with the guard marker are trusted (a contributor cannot forge approval metadata).

On `synchronize`, the action still **tries** to remove `agent-config-reviewed` for clarity; validity does **not** depend on removal succeeding.

### Fork PRs

`pull_request` from a fork uses a read-only `GITHUB_TOKEN`. The guard **cannot create or update** the sticky comment, so it **cannot record** `approved-sha` / `approved-by`. An override label alone is **not** sufficient on fork PRs — the check **fails closed** until a maintainer uses another path (for example, pushing the same changes to a branch on the base repo). Comment and label mutation steps **warn** on 403; file-list and finding logic still run.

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