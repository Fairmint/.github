import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  flagLocalActionUsesInWorkflow,
  flagUsesFromWorkflowFile,
  normalizeRepoRelativeUsesPath,
  resolveLocalActionDirectory,
  scanUsesInWorkflowContent,
} from '../match.js';
import {
  GITHUB_ISSUE_COMMENT_MAX_CHARS,
  OVERRIDE_LABEL,
  computeHeadActivityFloor,
  evaluateOverride,
  formatFindingsForComment,
  isForkPullRequest,
  runGuard,
} from '../run-guard.js';
import { buildAllowlistedOwners } from '../run-guard.js';

const owners = buildAllowlistedOwners([]);
const wfOpts = { allowlistedOwners: owners, requireShaForAllowlisted: false };

describe('item 1 revert — head activity floor fail closed', () => {
  const HEAD = 'c'.repeat(40);
  const repo = { owner: { login: 'o' }, name: 'r', full_name: 'o/r' };
  const pr = {
    number: 1,
    commits: 1,
    user: { login: 'author' },
    head: { sha: HEAD, repo: { full_name: 'o/r' } },
  };

  it('computeHeadActivityFloor is null with no candidate timestamps', () => {
    assert.equal(computeHeadActivityFloor(null, null, undefined), null);
  });

  it('timeline override fails closed when no workflow run exists for head', async () => {
    const result = await evaluateOverride(
      {
        listPullCommits: async () => [
          { author: { login: 'author' }, committer: { login: 'web-flow' } },
        ],
        getCollaboratorPermission: async () => ({ role_name: 'maintain' }),
        listTimelineEvents: async () => [
          {
            event: 'labeled',
            label: { name: OVERRIDE_LABEL },
            actor: { login: 'maint' },
            created_at: '2026-12-16T19:00:00.000Z',
          },
        ],
        getPullRequest: async () => ({ head: { sha: HEAD } }),
        getEarliestPullRequestRunCreatedAtForHead: async () => null,
        listLabelsOnIssue: async () => [{ name: OVERRIDE_LABEL }],
        listIssueComments: async () => [],
      },
      'o',
      'r',
      pr,
      {
        hasOverrideLabel: true,
        headSha: HEAD,
        eventName: 'pull_request',
        eventAction: 'synchronize',
        repository: repo,
        currentWorkflowId: 1,
      },
    );
    assert.equal(result.valid, false);
    assert.equal(result.reason, 'runs');
  });
});

describe('local uses path from repo root', () => {
  it('resolveLocalActionDirectory ignores workflow directory', () => {
    assert.equal(
      resolveLocalActionDirectory('.github/workflows/nested/ci.yml', './tools/my-action'),
      'tools/my-action',
    );
    assert.equal(
      normalizeRepoRelativeUsesPath('./.github/actions/local'),
      '.github/actions/local',
    );
  });
});

describe('local reusable workflow refs', () => {
  const wf = `jobs:
  call:
    steps:
      - uses: ./.github/workflows/other.yml`;

  it('does not fail closed as unresolvable action manifest', async () => {
    const findings = await flagLocalActionUsesInWorkflow(
      { filename: '.github/workflows/ci.yml', status: 'modified' },
      wf,
      [],
      async () => false,
    );
    assert.equal(findings.length, 0);
  });

  it('flags evil uses when callee workflow file changed', () => {
    const findings = flagUsesFromWorkflowFile(
      { filename: '.github/workflows/other.yml', status: 'modified' },
      {
        ...wfOpts,
        baseContent: '',
        headContent: `jobs:\n  x:\n    steps:\n      - uses: evil/act@v1\n`,
      },
    );
    assert.ok(findings.some((f) => f.value === 'evil/act@v1'));
  });
});

describe('exact uses keys only', () => {
  it('does not treat causes or uses_cache as uses keys', () => {
    const yaml = `jobs:
  a:
    steps:
      - causes: trouble
      - uses_cache: true
      - uses: evil/act@v1`;
    const r = scanUsesInWorkflowContent(yaml);
    assert.equal(r.hits.length, 1);
    assert.equal(r.hits[0].value, 'evil/act@v1');
  });
});

describe('escaped uses in flow mapping', () => {
  it('fail closed on flow mapping with unicode-escaped uses key', () => {
    const yaml = String.raw`jobs:
  a:
    steps:
      - {"us\u0065s": evil/act@v1}`;
    const r = scanUsesInWorkflowContent(yaml);
    assert.ok(r.hits.some((h) => h.parseIssue));
  });
});

describe('labeled override fast path (FNTnn)', () => {
  const HEAD = 'd'.repeat(40);
  const repo = { owner: { login: 'o' }, name: 'r', full_name: 'o/r' };
  const pr = {
    number: 1,
    commits: 1,
    user: { login: 'author' },
    head: { sha: HEAD, repo: { full_name: 'o/r' } },
  };

  it('rejects when override label is not on the issue', async () => {
    const result = await evaluateOverride(
      {
        listPullCommits: async () => [
          { author: { login: 'author' }, committer: { login: 'web-flow' } },
        ],
        getCollaboratorPermission: async () => ({ role_name: 'maintain' }),
        listLabelsOnIssue: async () => [],
        getPullRequest: async () => ({ head: { sha: HEAD } }),
        listIssueComments: async () => [],
        listTimelineEvents: async () => [],
      },
      'o',
      'r',
      pr,
      {
        hasOverrideLabel: true,
        headSha: HEAD,
        eventName: 'pull_request',
        eventAction: 'labeled',
        eventLabelName: OVERRIDE_LABEL,
        senderLogin: 'maint',
        repository: repo,
      },
    );
    assert.equal(result.valid, false);
    assert.equal(result.reason, 'no_label');
  });

  it('rejects when payload head sha differs from live PR head', async () => {
    const result = await evaluateOverride(
      {
        listPullCommits: async () => [
          { author: { login: 'author' }, committer: { login: 'web-flow' } },
        ],
        getCollaboratorPermission: async () => ({ role_name: 'maintain' }),
        listLabelsOnIssue: async () => [{ name: OVERRIDE_LABEL }],
        getPullRequest: async () => ({ head: { sha: 'f'.repeat(40) } }),
        listIssueComments: async () => [],
        listTimelineEvents: async () => [],
      },
      'o',
      'r',
      pr,
      {
        hasOverrideLabel: true,
        headSha: HEAD,
        eventName: 'pull_request',
        eventAction: 'labeled',
        eventLabelName: OVERRIDE_LABEL,
        senderLogin: 'maint',
        repository: repo,
      },
    );
    assert.equal(result.valid, false);
    assert.equal(result.reason, 'head_mismatch');
  });
});

describe('live head verification (FNTnF)', () => {
  it('runGuard fails closed when event head sha is stale', async () => {
    const head = 'e'.repeat(40);
    const result = await runGuard({
      event: {
        action: 'opened',
        pull_request: {
          number: 1,
          user: { login: 'a' },
          head: { sha: head, repo: { full_name: 'o/r' } },
          base: { sha: 'b' },
          changed_files: 0,
        },
      },
      eventName: 'pull_request',
      repository: { owner: { login: 'o' }, name: 'r', full_name: 'o/r' },
      inputs: { extraAllowlist: '', extraPaths: '', requireShaForAllowlisted: false },
      deps: {
        listPullFiles: async () => [],
        listPullCommits: async () => [],
        getBlobSize: async () => null,
        getFileContent: async () => null,
        listTimelineEvents: async () => [],
        getCollaboratorPermission: async () => ({ role_name: 'admin' }),
        listIssueComments: async () => [],
        createIssueComment: async () => {},
        updateIssueComment: async () => {},
        listLabelsOnIssue: async () => [],
        addLabelsToIssue: async () => {},
        removeLabelFromIssue: async () => {},
        ensureLabelExists: async () => {},
        getPullRequest: async () => ({ head: { sha: 'a'.repeat(40) } }),
        getEarliestPullRequestRunCreatedAtForHead: async () => null,
      },
    });
    assert.equal(result.outcome, 'failed');
    assert.match(result.error ?? '', /live pull request head/i);
  });
});

describe('missing head.repo (FNTmI)', () => {
  it('treats missing head.repo as fork for override', () => {
    assert.equal(
      isForkPullRequest(
        { head: { sha: 'x' } },
        { owner: { login: 'o' }, name: 'r', full_name: 'o/r' },
      ),
      true,
    );
  });
});

describe('CR-only workflow newlines (FNTku)', () => {
  it('scans evil uses after CR-only comment line', () => {
    const content = '# comment\rjobs:\r  a:\r    steps:\r      - uses: evil/act@v1\r';
    const f = flagUsesFromWorkflowFile(
      { filename: '.github/workflows/w.yml', status: 'added' },
      { ...wfOpts, headContent: content, baseContent: '' },
    );
    assert.ok(f.some((x) => x.value === 'evil/act@v1'));
  });
});

describe('comment length limit (FLxxi)', () => {
  it('truncates sticky comment under GitHub limit with job summary note', () => {
    const huge = 'x'.repeat(80_000);
    const findings = Array.from({ length: 400 }, (_, i) => ({
      filename: `path/${i}.json`,
      message: huge,
    }));
    const body = formatFindingsForComment(findings);
    assert.ok(body.length <= GITHUB_ISSUE_COMMENT_MAX_CHARS);
    assert.match(body, /job summary/i);
    assert.match(body, /more flagged item/i);
    assert.match(body, /Override:/);
  });
});