import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  earliestPullRequestWorkflowRunCreatedAt,
  workflowRunMatchesPullRequest,
} from '../github-api.js';
import { flagUsesFromWorkflowFile } from '../match.js';
import {
  OVERRIDE_LABEL,
  computeHeadActivityFloor,
  evaluateOverride,
  findLatestHeadRefForcePushedCreatedAt,
  headRefForcePushTimelineFloor,
  reopenedTimelineFloor,
  runGuard,
  timelineEventLatestCreatedAt,
  tryClearStaleOverrideLabel,
} from '../run-guard.js';
import { buildAllowlistedOwners } from '../run-guard.js';

const owners = buildAllowlistedOwners([]);
const wfOpts = { allowlistedOwners: owners, requireShaForAllowlisted: false };

const HEAD = 'a'.repeat(40);
const EARLY_RUN = '2026-12-16T10:00:00Z';
const HEAD_PUSH_SEEN = '2026-12-16T18:00:00Z';
const LABEL_AFTER = '2026-12-16T19:00:00Z';
const FORCE_PUSH = '2026-12-16T20:00:00Z';
const REOPEN_AT = '2026-12-16T21:00:00Z';
const LABEL_BEFORE_REOPEN = '2026-12-16T20:30:00Z';
const GUARD_WORKFLOW_ID = 456942493;
const OTHER_WORKFLOW_ID = 999001;

function wfFile(headYaml, baseYaml = '') {
  return flagUsesFromWorkflowFile(
    { filename: '.github/workflows/x.yml', status: 'modified' },
    { ...wfOpts, headContent: headYaml, baseContent: baseYaml },
  );
}

describe('job id run is scanned (round5 G1)', () => {
  it('flags uses in a job named run with steps', () => {
    const head = `jobs:
  run:
    runs-on: ubuntu-latest
    steps:
      - uses: evil/act@v1`;
    const base = head.replace('evil/act@v1', 'actions/checkout@v4');
    const f = wfFile(head, base);
    assert.ok(f.some((x) => x.value === 'evil/act@v1'));
  });

  it('flags reusable workflow call in a job named run', () => {
    const head = `jobs:
  run:
    uses: evil/org/.github/workflows/x.yml@main`;
    const f = wfFile(head, '');
    assert.ok(
      f.some((x) => x.value === 'evil/org/.github/workflows/x.yml@main'),
    );
  });

  it('does not treat bare step run: with nested keys as a script block skip', () => {
    const head = `jobs:
  build:
    steps:
      - run:
          shell: bash
        uses: evil/act@v1`;
    const base = head.replace('evil/act@v1', 'actions/x@v4');
    const f = wfFile(head, base);
    assert.ok(f.some((x) => x.value === 'evil/act@v1'));
  });

  it('still skips run: | block bodies in steps', () => {
    const head = `jobs:
  build:
    steps:
      - run: |
          uses: not-a-yaml-key
      - uses: evil/act@v1`;
    const base = head.replace('evil/act@v1', 'actions/x@v4');
    const f = wfFile(head, base);
    assert.ok(f.some((x) => x.value === 'evil/act@v1'));
    assert.equal(f.some((x) => x.value === 'not-a-yaml-key'), false);
  });
});

describe('workflowRunMatchesPullRequest', () => {
  const runShape = {
    event: 'pull_request',
    head_sha: HEAD,
    pull_requests: [{ number: 7 }],
  };

  it('accepts matching pull_request run for this PR', () => {
    assert.equal(workflowRunMatchesPullRequest(runShape, 7, HEAD), true);
  });

  it('rejects push and other events', () => {
    assert.equal(workflowRunMatchesPullRequest({ ...runShape, event: 'push' }, 7, HEAD), false);
  });

  it('rejects runs tied to a different PR number', () => {
    assert.equal(workflowRunMatchesPullRequest(runShape, 8, HEAD), false);
  });

  it('rejects when pull_requests is missing', () => {
    assert.equal(
      workflowRunMatchesPullRequest({ event: 'pull_request', head_sha: HEAD }, 7, HEAD),
      false,
    );
  });
});

describe('override head activity floor (round5 G2)', () => {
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
      getPullRequest: async () => ({ head: { sha: HEAD } }),
      getEarliestPullRequestRunCreatedAtForHead: async () => runsAt,
      listIssueComments: async () => [],
    };
  }

  it('computeHeadActivityFloor uses latest of run, force-push, and reopen', () => {
    assert.equal(
      computeHeadActivityFloor(EARLY_RUN, FORCE_PUSH),
      FORCE_PUSH,
    );
    assert.equal(
      computeHeadActivityFloor(EARLY_RUN, FORCE_PUSH, REOPEN_AT),
      REOPEN_AT,
    );
    assert.equal(
      computeHeadActivityFloor(HEAD_PUSH_SEEN, '2026-12-16T12:00:00Z'),
      HEAD_PUSH_SEEN,
    );
  });

  it('findLatestHeadRefForcePushedCreatedAt picks newest force-push', () => {
    const at = findLatestHeadRefForcePushedCreatedAt([
      { event: 'head_ref_force_pushed', created_at: '2026-01-01T00:00:00Z' },
      { event: 'head_ref_force_pushed', created_at: FORCE_PUSH },
    ]);
    assert.equal(at, FORCE_PUSH);
  });

  it('force-back: early PR run plus label invalidated by later head_ref_force_pushed', async () => {
    const result = await evaluateOverride(
      deps(
        [
          {
            event: 'labeled',
            label: { name: OVERRIDE_LABEL },
            actor: { login: 'maint' },
            created_at: LABEL_AFTER,
          },
          { event: 'head_ref_force_pushed', created_at: FORCE_PUSH },
        ],
        EARLY_RUN,
      ),
      'o',
      'r',
      pr,
      {
        hasOverrideLabel: true,
        headSha: HEAD,
        eventName: 'pull_request',
        eventAction: 'reopened',
        repository: repo,
        currentWorkflowId: GUARD_WORKFLOW_ID,
      },
    );
    assert.equal(result.valid, false);
    assert.equal(result.reason, 'stale');
  });

  it('label older than latest reopen is stale after close/reopen race', async () => {
    const result = await evaluateOverride(
      deps(
        [
          {
            event: 'labeled',
            label: { name: OVERRIDE_LABEL },
            actor: { login: 'maint' },
            created_at: LABEL_BEFORE_REOPEN,
          },
          { event: 'reopened', created_at: REOPEN_AT },
        ],
        EARLY_RUN,
      ),
      'o',
      'r',
      pr,
      {
        hasOverrideLabel: true,
        headSha: HEAD,
        eventName: 'pull_request',
        eventAction: 'labeled',
        eventLabelName: 'agent-config-change',
        repository: repo,
        currentWorkflowId: GUARD_WORKFLOW_ID,
      },
    );
    assert.equal(result.valid, false);
    assert.equal(result.reason, 'stale');
  });

  it('label newer than latest reopen is valid when run floor is earlier', async () => {
    const result = await evaluateOverride(
      deps(
        [
          { event: 'reopened', created_at: HEAD_PUSH_SEEN },
          {
            event: 'labeled',
            label: { name: OVERRIDE_LABEL },
            actor: { login: 'maint' },
            created_at: LABEL_AFTER,
          },
        ],
        EARLY_RUN,
      ),
      'o',
      'r',
      pr,
      {
        hasOverrideLabel: true,
        headSha: HEAD,
        eventName: 'pull_request',
        eventAction: 'labeled',
        eventLabelName: 'other-label',
        repository: repo,
        currentWorkflowId: GUARD_WORKFLOW_ID,
      },
    );
    assert.equal(result.valid, true);
  });

  it('pre-seeding: no pull_request run for this PR fails closed', async () => {
    const result = await evaluateOverride(
      deps(
        [
          {
            event: 'labeled',
            label: { name: OVERRIDE_LABEL },
            actor: { login: 'maint' },
            created_at: LABEL_AFTER,
          },
        ],
        null,
      ),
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

  it('missing currentWorkflowId fails closed on timeline override', async () => {
    const result = await evaluateOverride(
      deps(
        [
          {
            event: 'labeled',
            label: { name: OVERRIDE_LABEL },
            actor: { login: 'maint' },
            created_at: LABEL_AFTER,
          },
        ],
        HEAD_PUSH_SEEN,
      ),
      'o',
      'r',
      pr,
      {
        hasOverrideLabel: true,
        headSha: HEAD,
        eventName: 'pull_request',
        eventAction: 'synchronize',
        repository: repo,
        currentWorkflowId: null,
      },
    );
    assert.equal(result.valid, false);
    assert.equal(result.reason, 'workflow');
  });
});

describe('workflow_id filter on actions runs', () => {
  const prNumber = 1;

  function runRow(workflowId, createdAt) {
    return {
      event: 'pull_request',
      head_sha: HEAD,
      workflow_id: workflowId,
      pull_requests: [{ number: prNumber }],
      created_at: createdAt,
    };
  }

  it('ignores earlier pull_request run from a different workflow_id', () => {
    const runs = [
      runRow(OTHER_WORKFLOW_ID, EARLY_RUN),
      runRow(GUARD_WORKFLOW_ID, HEAD_PUSH_SEEN),
    ];
    const at = earliestPullRequestWorkflowRunCreatedAt(
      runs,
      prNumber,
      HEAD,
      GUARD_WORKFLOW_ID,
    );
    assert.equal(at, HEAD_PUSH_SEEN);
  });
});

function apiError(status, message) {
  const err = new Error(message);
  /** @type {Error & { status: number }} */ (err).status = status;
  return err;
}

function cleanPrRunDeps(overrides = {}) {
  return {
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
    getPullRequest: async () => ({ head: { sha: HEAD } }),
    getEarliestPullRequestRunCreatedAtForHead: async () => HEAD_PUSH_SEEN,
    ...overrides,
  };
}

describe('override label cleanup on synchronize and reopened', () => {
  const repo = { owner: { login: 'o' }, name: 'r', full_name: 'o/r' };

  it('synchronize with no override label skips DELETE and passes', async () => {
    let overrideDeleteCalled = false;
    const result = await runGuard({
      event: {
        action: 'synchronize',
        pull_request: {
          number: 1,
          user: { login: 'a' },
          head: { sha: HEAD, repo: { full_name: 'o/r' } },
          base: { sha: 'b' },
          changed_files: 0,
        },
      },
      eventName: 'pull_request',
      repository: repo,
      inputs: { extraAllowlist: '', extraPaths: '', requireShaForAllowlisted: false },
      deps: cleanPrRunDeps({
        removeLabelFromIssue: async (_o, _r, _n, label) => {
          if (label === OVERRIDE_LABEL) overrideDeleteCalled = true;
        },
      }),
    });
    assert.equal(overrideDeleteCalled, false);
    assert.equal(result.outcome, 'pass');
  });

  it('DELETE 404 on synchronize when label listed passes', async () => {
    const msg = await tryClearStaleOverrideLabel(
      cleanPrRunDeps({
        listLabelsOnIssue: async () => [{ name: OVERRIDE_LABEL }],
        removeLabelFromIssue: async () => {
          throw apiError(404, 'Label not found');
        },
      }),
      'o',
      'r',
      1,
      'synchronize',
    );
    assert.equal(msg, null);
  });

  it('DELETE 403 on synchronize when label present fails', async () => {
    const msg = await tryClearStaleOverrideLabel(
      cleanPrRunDeps({
        listLabelsOnIssue: async () => [{ name: OVERRIDE_LABEL }],
        removeLabelFromIssue: async () => {
          throw apiError(403, 'Forbidden');
        },
      }),
      'o',
      'r',
      1,
      'synchronize',
    );
    assert.match(msg ?? '', /insufficient permissions/);
  });

  it('DELETE 500 on synchronize when label present fails', async () => {
    const msg = await tryClearStaleOverrideLabel(
      cleanPrRunDeps({
        listLabelsOnIssue: async () => [{ name: OVERRIDE_LABEL }],
        removeLabelFromIssue: async () => {
          throw apiError(500, 'Internal error');
        },
      }),
      'o',
      'r',
      1,
      'synchronize',
    );
    assert.match(msg ?? '', /remove stale/);
    const result = await runGuard({
      event: {
        action: 'synchronize',
        pull_request: {
          number: 1,
          user: { login: 'a' },
          head: { sha: HEAD, repo: { full_name: 'o/r' } },
          base: { sha: 'b' },
          changed_files: 0,
        },
      },
      eventName: 'pull_request',
      repository: repo,
      inputs: { extraAllowlist: '', extraPaths: '', requireShaForAllowlisted: false },
      deps: cleanPrRunDeps({
        listLabelsOnIssue: async () => [{ name: OVERRIDE_LABEL }],
        removeLabelFromIssue: async () => {
          throw apiError(500, 'Internal error');
        },
      }),
    });
    assert.equal(result.outcome, 'failed');
  });

  it('fork PR with no override label passes synchronize cleanup', async () => {
    let overrideDeleteCalled = false;
    const result = await runGuard({
      event: {
        action: 'synchronize',
        pull_request: {
          number: 1,
          user: { login: 'a' },
          head: { sha: HEAD, repo: { full_name: 'fork/r' } },
          base: { sha: 'b' },
          changed_files: 0,
        },
      },
      eventName: 'pull_request',
      repository: repo,
      inputs: { extraAllowlist: '', extraPaths: '', requireShaForAllowlisted: false },
      deps: cleanPrRunDeps({
        removeLabelFromIssue: async (_o, _r, _n, label) => {
          if (label === OVERRIDE_LABEL) {
            overrideDeleteCalled = true;
            throw apiError(403, 'would fail if called');
          }
        },
      }),
    });
    assert.equal(overrideDeleteCalled, false);
    assert.equal(result.outcome, 'pass');
  });

  it('reopened removes override label when present', async () => {
    let removed = false;
    const result = await runGuard({
      event: {
        action: 'reopened',
        pull_request: {
          number: 1,
          user: { login: 'a' },
          head: { sha: HEAD, repo: { full_name: 'o/r' } },
          base: { sha: 'b' },
          changed_files: 0,
        },
      },
      eventName: 'pull_request',
      repository: repo,
      inputs: { extraAllowlist: '', extraPaths: '', requireShaForAllowlisted: false },
      deps: cleanPrRunDeps({
        listLabelsOnIssue: async () => [{ name: OVERRIDE_LABEL }],
        removeLabelFromIssue: async (_o, _r, _n, label) => {
          if (label === OVERRIDE_LABEL) removed = true;
        },
      }),
    });
    assert.equal(removed, true);
    assert.equal(result.outcome, 'pass');
  });
});

describe('reopened timeline in head activity floor', () => {
  it('reopened event without created_at fails closed', () => {
    const floor = reopenedTimelineFloor([{ event: 'reopened' }]);
    assert.equal(floor.ok, false);
  });

  it('evaluateOverride rejects when reopened event lacks created_at', async () => {
    const repo = { owner: { login: 'o' }, name: 'r', full_name: 'o/r' };
    const pr = {
      number: 1,
      user: { login: 'author' },
      head: { sha: HEAD, repo: { full_name: 'o/r' } },
    };
    const result = await evaluateOverride(
      {
        listPullCommits: async () => [],
        getCollaboratorPermission: async () => ({ role_name: 'maintain' }),
        listTimelineEvents: async () => [
          {
            event: 'labeled',
            label: { name: OVERRIDE_LABEL },
            actor: { login: 'maint' },
            created_at: LABEL_AFTER,
          },
          { event: 'reopened' },
        ],
        getPullRequest: async () => ({ head: { sha: HEAD } }),
        getEarliestPullRequestRunCreatedAtForHead: async () => HEAD_PUSH_SEEN,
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
        currentWorkflowId: GUARD_WORKFLOW_ID,
      },
    );
    assert.equal(result.valid, false);
    assert.equal(result.reason, 'reopened_timeline');
  });

  it('timelineEventLatestCreatedAt reads GitHub reopened shape', () => {
    const at = timelineEventLatestCreatedAt(
      [
        {
          event: 'reopened',
          created_at: REOPEN_AT,
          actor: { login: 'author' },
        },
      ],
      'reopened',
    );
    assert.equal(at.ok, true);
    assert.equal(at.latest, REOPEN_AT);
  });
});

describe('head_ref_force_pushed timeline', () => {
  const repo = { owner: { login: 'o' }, name: 'r', full_name: 'o/r' };
  const pr = {
    number: 1,
    user: { login: 'author' },
    head: { sha: HEAD, repo: { full_name: 'o/r' } },
  };

  it('head_ref_force_pushed without created_at fails closed', () => {
    const floor = headRefForcePushTimelineFloor([
      { event: 'head_ref_force_pushed' },
    ]);
    assert.equal(floor.ok, false);
  });

  it('evaluateOverride rejects when force-push event lacks created_at', async () => {
    const result = await evaluateOverride(
      {
        listPullCommits: async () => [],
        getCollaboratorPermission: async () => ({ role_name: 'maintain' }),
        listTimelineEvents: async () => [
          {
            event: 'labeled',
            label: { name: OVERRIDE_LABEL },
            actor: { login: 'maint' },
            created_at: LABEL_AFTER,
          },
          { event: 'head_ref_force_pushed' },
        ],
        getPullRequest: async () => ({ head: { sha: HEAD } }),
        getEarliestPullRequestRunCreatedAtForHead: async () => HEAD_PUSH_SEEN,
        listIssueComments: async () => [],
      },
      'o',
      'r',
      pr,
      {
        hasOverrideLabel: true,
        headSha: HEAD,
        eventName: 'pull_request',
        eventAction: 'reopened',
        repository: repo,
        currentWorkflowId: GUARD_WORKFLOW_ID,
      },
    );
    assert.equal(result.valid, false);
    assert.equal(result.reason, 'force_push_timeline');
  });
});