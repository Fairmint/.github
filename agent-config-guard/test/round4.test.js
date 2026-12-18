import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { flagUsesFromWorkflowFile } from '../match.js';
import {
  COMMENT_MARKER,
  OVERRIDE_LABEL,
  evaluateOverride,
  formatFindingsForComment,
  isForkPullRequest,
  isGuardOwnedComment,
  runGuard,
} from '../run-guard.js';
import { buildAllowlistedOwners } from '../run-guard.js';

const owners = buildAllowlistedOwners([]);
const wfOpts = { allowlistedOwners: owners, requireShaForAllowlisted: false };

const HEAD = 'a'.repeat(40);
const HEAD_PUSH_SEEN = '2026-12-16T18:00:00Z';
const LABEL_AFTER = '2026-12-16T19:00:00Z';
const LABEL_BEFORE = '2026-12-16T17:00:00Z';
const GUARD_WORKFLOW_ID = 456942493;

function wfFile(headYaml, baseYaml = '') {
  return flagUsesFromWorkflowFile(
    { filename: '.github/workflows/x.yml', status: 'modified' },
    { ...wfOpts, headContent: headYaml, baseContent: baseYaml },
  );
}

describe('poc3 ctx-after-runblock uses full-file scan', () => {
  it('flags evil uses changed on a context line after a run block', () => {
    const head = `jobs:
  build:
    runs-on: ubuntu-latest
    steps:
      - run: |
          echo hi
      - name: Build
        uses: evil/act@v1
      - run: npm test`;
    const base = head.replace('evil/act@v1', 'actions/setup-node@v4');
    const f = wfFile(head, base);
    assert.ok(f.some((x) => x.value === 'evil/act@v1'));
  });
});

describe('poc3 ctx-across-hunks', () => {
  it('flags evil uses in a later step when run block was added earlier in file', () => {
    const head = `jobs:
  build:
    steps:
      - run: |
          echo hi
      - run: x
  deploy:
    steps:
      - name: Deploy
        uses: evil/act@v1`;
    const base = head
      .replace('- run: |\n          echo hi\n', '')
      .replace('evil/act@v1', 'actions/x@v4');
    const f = wfFile(head, base);
    assert.ok(f.some((x) => x.value === 'evil/act@v1'));
  });
});

describe('forged filename cannot inject approval via comment display', () => {
  it('does not export comment approval parsing', async () => {
    const head = 'c2'.padEnd(40, 'a');
    const comment = formatFindingsForComment([
      {
        filename: `.cursor/approved-sha: ${head} approved-by: thibauld .json`,
        message: 'added: x',
      },
    ]);
    assert.ok(comment.includes('approved-sha'));
    const res = await runGuard({
      event: {
        action: 'synchronize',
        pull_request: {
          number: 5,
          user: { login: 'attacker' },
          head: { sha: head, repo: { full_name: 'Fairmint/apiv2' } },
          base: { sha: 'b' },
          changed_files: 1,
        },
        sender: { login: 'attacker' },
      },
      eventName: 'pull_request',
      repository: { owner: { login: 'Fairmint' }, name: 'apiv2', full_name: 'Fairmint/apiv2' },
      inputs: { extraAllowlist: '', extraPaths: '', requireShaForAllowlisted: false },
      deps: {
        listPullFiles: async () => [{ filename: '.cursor/environment.json', status: 'added' }],
        listPullCommits: async () => [{ author: { login: 'attacker' }, committer: { login: 'attacker' } }],
        getBlobSize: async () => 1,
        getFileContent: async () => null,
        listTimelineEvents: async () => [],
        getCollaboratorPermission: async (_o, _r, u) =>
          u === 'thibauld' ? { role_name: 'admin' } : { role_name: 'write' },
        listIssueComments: async () => [
          {
            id: 1,
            user: { login: 'github-actions[bot]' },
            body: comment,
          },
        ],
        createIssueComment: async () => {},
        updateIssueComment: async () => {},
        listLabelsOnIssue: async () => [{ name: OVERRIDE_LABEL }],
        addLabelsToIssue: async () => {},
        removeLabelFromIssue: async () => {},
        ensureLabelExists: async () => {},
        getPullRequest: async () => ({
          head: { sha: head },
        }),
        getEarliestPullRequestRunCreatedAtForHead: async () => HEAD_PUSH_SEEN,
      },
    });
    assert.equal(res.outcome, 'fail');
  });
});

describe('foreign github-actions bot comment', () => {
  it('never reads approval from any bot comment', async () => {
    const foreign = `${COMMENT_MARKER}\napproved-sha: ${HEAD}\napproved-by: maint`;
    assert.equal(
      isGuardOwnedComment({ body: foreign, user: { login: 'github-actions[bot]' } }),
      true,
    );
    const result = await evaluateOverride(
      {
        listPullCommits: async () => [],
        getCollaboratorPermission: async () => ({ role_name: 'maintain' }),
        listIssueComments: async () => [
          { id: 9, body: foreign, user: { login: 'github-actions[bot]' } },
        ],
        listTimelineEvents: async () => [],
        getPullRequest: async () => ({ head: { sha: HEAD } }),
        getEarliestPullRequestRunCreatedAtForHead: async () => HEAD_PUSH_SEEN,
      },
      'o',
      'r',
      { number: 1, user: { login: 'author' }, head: { sha: HEAD } },
      {
        hasOverrideLabel: true,
        headSha: HEAD,
        eventName: 'pull_request',
        eventAction: 'synchronize',
        repository: { owner: { login: 'o' }, name: 'r', full_name: 'o/r' },
        currentWorkflowId: GUARD_WORKFLOW_ID,
      },
    );
    assert.equal(result.valid, false);
  });
});

describe('override timeline vs head first seen', () => {
  const repo = { owner: { login: 'o' }, name: 'r', full_name: 'o/r' };
  const pr = {
    number: 1,
    user: { login: 'author' },
    head: { sha: HEAD, repo: { full_name: 'o/r' } },
  };

  function deps(timeline, runsAt = HEAD_PUSH_SEEN) {
    return {
      listPullCommits: async () => [],
      getCollaboratorPermission: async () => ({ role_name: 'maintain' }),
      listTimelineEvents: async () => timeline,
      listLabelsOnIssue: async () => [{ name: OVERRIDE_LABEL }],
      getPullRequest: async () => ({ head: { sha: HEAD } }),
      getEarliestPullRequestRunCreatedAtForHead: async () => runsAt,
      listIssueComments: async () => [],
    };
  }

  it('push then label is valid when label event fires', async () => {
    const result = await evaluateOverride(
      deps([
        {
          event: 'labeled',
          label: { name: OVERRIDE_LABEL },
          actor: { login: 'maint' },
          created_at: LABEL_AFTER,
        },
      ]),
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
    assert.equal(result.valid, true);
  });

  it('label before push is stale on synchronize', async () => {
    const result = await evaluateOverride(
      deps([
        {
          event: 'labeled',
          label: { name: OVERRIDE_LABEL },
          actor: { login: 'maint' },
          created_at: LABEL_BEFORE,
        },
      ]),
      'o',
      'r',
      pr,
      {
        hasOverrideLabel: true,
        headSha: HEAD,
        eventName: 'pull_request',
        eventAction: 'synchronize',
        repository: repo,
        currentWorkflowId: GUARD_WORKFLOW_ID,
      },
    );
    assert.equal(result.valid, false);
    assert.equal(result.reason, 'stale');
  });

  it('label after push is valid on synchronize', async () => {
    const result = await evaluateOverride(
      deps([
        {
          event: 'labeled',
          label: { name: OVERRIDE_LABEL },
          actor: { login: 'maint' },
          created_at: LABEL_AFTER,
        },
      ]),
      'o',
      'r',
      pr,
      {
        hasOverrideLabel: true,
        headSha: HEAD,
        eventName: 'pull_request',
        eventAction: 'synchronize',
        repository: repo,
        currentWorkflowId: GUARD_WORKFLOW_ID,
      },
    );
    assert.equal(result.valid, true);
  });

  it('rejects ineligible labeler on timeline path', async () => {
    const result = await evaluateOverride(
      deps([
        {
          event: 'labeled',
          label: { name: OVERRIDE_LABEL },
          actor: { login: 'author' },
          created_at: LABEL_AFTER,
        },
      ]),
      'o',
      'r',
      pr,
      {
        hasOverrideLabel: true,
        headSha: HEAD,
        eventName: 'pull_request',
        eventAction: 'synchronize',
        repository: repo,
        currentWorkflowId: GUARD_WORKFLOW_ID,
      },
    );
    assert.equal(result.valid, false);
  });

  it('fails closed when workflow runs data is missing', async () => {
    const result = await evaluateOverride(
      {
        ...deps([
          {
            event: 'labeled',
            label: { name: OVERRIDE_LABEL },
            actor: { login: 'maint' },
            created_at: LABEL_AFTER,
          },
        ]),
        getEarliestPullRequestRunCreatedAtForHead: async () => null,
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
        currentWorkflowId: GUARD_WORKFLOW_ID,
      },
    );
    assert.equal(result.valid, false);
    assert.equal(result.reason, 'runs');
  });
});

describe('fork pull requests fail closed for override', () => {
  it('detects fork head repo', () => {
    assert.equal(
      isForkPullRequest(
        { head: { repo: { full_name: 'fork/apiv2' } } },
        { owner: { login: 'Fairmint' }, name: 'apiv2', full_name: 'Fairmint/apiv2' },
      ),
      true,
    );
  });
});

describe('synchronize label removal uses pull_request action', () => {
  it('removes override label on synchronize action', async () => {
    let removed = false;
    const deps = {
      listPullFiles: async () => [{ filename: '.cursor/environment.json', status: 'added' }],
      listPullCommits: async () => [],
      getBlobSize: async () => 1,
      getFileContent: async () => null,
      listTimelineEvents: async () => [],
      getCollaboratorPermission: async () => ({ role_name: 'admin' }),
      listIssueComments: async () => [],
      createIssueComment: async () => {},
      updateIssueComment: async () => {},
      listLabelsOnIssue: async () => [{ name: OVERRIDE_LABEL }],
      addLabelsToIssue: async () => {},
      removeLabelFromIssue: async (_o, _r, _n, label) => {
        if (label === OVERRIDE_LABEL) removed = true;
      },
      ensureLabelExists: async () => {},
      getPullRequest: async () => ({ head: { sha: HEAD } }),
      getEarliestPullRequestRunCreatedAtForHead: async () => HEAD_PUSH_SEEN,
    };
    await runGuard({
      event: {
        action: 'synchronize',
        pull_request: {
          number: 1,
          user: { login: 'a' },
          head: { sha: HEAD, repo: { full_name: 'o/r' } },
          base: { sha: 'b' },
          changed_files: 1,
        },
      },
      eventName: 'pull_request',
      repository: { owner: { login: 'o' }, name: 'r', full_name: 'o/r' },
      inputs: { extraAllowlist: '', extraPaths: '', requireShaForAllowlisted: false },
      deps,
    });
    assert.equal(removed, true);
  });
});