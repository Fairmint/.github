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
  actions: read
  pull-requests: write
  issues: write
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
- Any `action.yml` / `action.yaml` at **any depth** (local composite actions outside `.github/actions/`)
- Any **added/modified/renamed/copied/changed** `setup.js` elsewhere **larger than 500 KB** (blob metadata)
- Workflow supply chain: for each changed workflow/composite file, the action loads **full base and head** contents at their commit SHAs (never PR patches), diffs `uses:` references, and flags new or changed non-allowlisted values — missing/unreadable head content or unparsable YAML **flags the file** (fail closed)
- Renames: the **previous path** is used as the workflow base **only** when that path is itself a workflow or composite action manifest; renaming an inert file into `.github/workflows/` does not inherit its old `uses:` as trusted base content

`uses:` rules (summary):

- **Base trust (v1):** `uses:` values already present anywhere in the **base** file are treated as trusted for diff purposes (set-based comparison). A reference that already existed in base is not re-flagged at another line in the same file. This accepts that v1 does not track per-line provenance; reviewers should treat newly introduced workflow paths as higher risk.
- Ignore local `./…` references
- **`docker://` references are never allowlisted** (digest-pinned or not); use GitHub Actions from approved owners instead
- Non-allowlisted GitHub Action owners are flagged even when SHA-pinned
- Allowlisted owners may use tags unless `require-sha-for-allowlisted` is set
- `uses:` scanning uses a **vendored YAML 1.2 parser** (`scanUsesStrict`): plain `uses` keys only, single-line string values, no aliases/anchors/tags/merge keys; non-plain or backslash-escaped `uses` keys **fail closed**
- Changed workflows: local `uses: ./path` references are resolved from the **repository root**. They flag when that action’s `action.yml`/`action.yaml` changed in the PR, or **fail closed** when the manifest cannot be resolved at head. Paths ending in `.yml`/`.yaml` are treated as reusable workflow calls, not composite actions.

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

Label: `agent-config-reviewed`. The sticky PR comment is **display only**; override decisions never read comment text.

**On `pull_request` / `labeled`:** override is valid in that run when `sender` is eligible (not the PR author or a PR committer; `admin` or `maintain`), a re-fetched pull request still has the same `head.sha` as the event, the override label is present, and the **latest** timeline `labeled` event for `agent-config-reviewed` was created by that same `sender` (stale workflow deliveries after someone else re-applied the label are rejected). Self-approval checks require every listed PR commit to have linked `author.login` and `committer.login` values (no git name/email fallback); `web-flow` is the only special-cased committer. If the commits API returns fewer commits than `pull_request.commits`, override is invalid.

**On all other events** (for example `synchronize`, `reopened`): override is valid only when the label is present, the **latest** timeline `labeled` event for that label is from an eligible actor, and that event’s `created_at` is **strictly after** “head activity” for the current `head.sha`:

- Earliest GitHub Actions `pull_request` workflow run for **this PR number**, head SHA, and **this guard workflow** (the run’s `workflow_id` is read from `GET /repos/{owner}/{repo}/actions/runs/{GITHUB_RUN_ID}` at job start; missing or failed lookup → override fails closed).
- Compared against the **latest** of: that run’s `created_at`, the newest timeline `head_ref_force_pushed` `created_at`, and the newest timeline `reopened` `created_at` (so a maintainer label on an old head before close/reopen cannot outrun a reopen on the current head).

Missing timeline, PR-scoped runs, or permissions data → **fail closed**.

On `pull_request` **`synchronize`** and **`reopened`**, the action clears a stale `agent-config-reviewed` label: it **lists** issue labels first and calls **DELETE only when the label is present**. A **404** from DELETE is treated as success (already removed). **403**, **5xx**, or other errors when the label was present **fail the job**. A clean PR with no override label does not call DELETE and does not fail.

Timeline `head_ref_force_pushed` and `reopened` events **must** include `created_at`; otherwise override validation **fails closed**.

### Limitations

- **Contributor identity for override:** Eligibility uses GitHub’s linked `author.login` / `committer.login` on each PR commit, not independent verification of git commit email. A maintainer whose email is mis-attributed on a contributor’s commit could theoretically be treated as a contributor; teams should protect branch write access and treat override as operational policy, not cryptographic proof of identity.

### Fork PRs

Pull requests whose **head branch lives on a fork** (`pull_request.head.repo.full_name` ≠ `github.repository`) **cannot be overridden** by this action (fail closed). Use a branch on the base repo instead. Label **listing** still runs on fork PRs; without `agent-config-reviewed` present, synchronize/reopened does not attempt DELETE (so a read-only token does not fail the job). If the override label **is** present, DELETE may 403 and the job **fails**.

## Permissions

Caller workflow needs:

```yaml
permissions:
  contents: read
  actions: read
  pull-requests: write
  issues: write
```

`contents: read` loads workflow files and blob sizes at known refs. `actions: read` resolves the earliest workflow run time for each head SHA (override staleness). Collaborator permission checks require sufficient repo access for the token (typically granted to `GITHUB_TOKEN` in same-repo PRs).

## Development

```bash
node --test agent-config-guard/test/**/*.test.js
```

No npm dependencies; Node built-in `node:test` and global `fetch`.

## Runtime

`action.yml` sets `runs.using: node24` (supported on `ubuntu-latest` hosted runners since [actions/runner v2.327.1](https://github.com/actions/runner/releases/tag/v2.327.1)).