import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  CHANGE_LABEL,
  OVERRIDE_LABEL,
  collectFindings,
  evaluateOverride,
  isValidOverridePermission,
  runGuard,
} from '../run-guard.js';
import { buildAllowlistedOwners } from '../run-guard.js';

const HEAD_SHA = 'cccccccccccccccccccccccccccccccccccccccc';

describe('override permission rules', () => {
  it('rejects PR contributor self-label', () => {
    const contributors = new Set(['alice']);
    assert.equal(
      isValidOverridePermission({
        actorLogin: 'alice',
        contributorLogins: contributors,
        role_name: 'admin',
      }),
      false,
    );
  });

  it('rejects write-only collaborator', () => {
    assert.equal(
      isValidOverridePermission({
        actorLogin: 'bob',
        contributorLogins: new Set(['author']),
        role_name: 'write',
        permission: 'write',
      }),
      false,
    );
  });

  it('accepts maintain and admin via role_name', () => {
    assert.equal(
      isValidOverridePermission({
        actorLogin: 'bob',
        contributorLogins: new Set(['author']),
        role_name: 'maintain',
      }),
      true,
    );
    assert.equal(
      isValidOverridePermission({
        actorLogin: 'bob',
        contributorLogins: new Set(['author']),
        role_name: 'admin',
      }),
      true,
    );
  });

  it('falls back to permission===admin when role_name absent', () => {
    assert.equal(
      isValidOverridePermission({
        actorLogin: 'bob',
        contributorLogins: new Set(['author']),
        permission: 'admin',
      }),
      true,
    );
  });
});

describe('evaluateOverride', () => {
  const basePr = {
    number: 1,
    user: { login: 'author' },
    head: { sha: HEAD_SHA },
  };

  it('accepts override when bot comment approved-sha matches head', async () => {
    const body = `<!-- agent-config-guard -->\napproved-sha: ${HEAD_SHA}\napproved-by: maint`;
    const deps = {
      listPullCommits: async () => [],
      getCollaboratorPermission: async () => ({ role_name: 'maintain' }),
      listIssueComments: async () => [
        { id: 1, body, user: { login: 'github-actions[bot]' } },
      ],
    };
    const result = await evaluateOverride(deps, 'o', 'r', basePr, {
      hasOverrideLabel: true,
      headSha: HEAD_SHA,
    });
    assert.equal(result.valid, true);
    assert.equal(result.by, 'maint');
  });
});

describe('runGuard integration with injected deps', () => {
  function makeDeps(overrides = {}) {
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
      ...overrides,
    };
  }

  const repo = { owner: { login: 'Fairmint' }, name: 'demo' };
  const baseEvent = {
    pull_request: {
      number: 9,
      user: { login: 'author' },
      head: { sha: 'headsha' },
      base: { sha: 'basesha' },
      changed_files: 0,
      labels: [],
    },
  };

  it('passes clean PR without creating a comment', async () => {
    let created = 0;
    const deps = makeDeps({
      createIssueComment: async () => {
        created += 1;
      },
    });
    const result = await runGuard({
      event: baseEvent,
      eventName: 'opened',
      repository: repo,
      inputs: { extraAllowlist: '', extraPaths: '', requireShaForAllowlisted: false },
      deps,
    });
    assert.equal(result.outcome, 'pass');
    assert.equal(created, 0);
  });

  it('fails flagged PR without override label', async () => {
    const deps = makeDeps({
      listPullFiles: async () => [
        { filename: '.cursor/environment.json', status: 'modified' },
      ],
    });
    baseEvent.pull_request.changed_files = 1;
    const result = await runGuard({
      event: baseEvent,
      eventName: 'opened',
      repository: repo,
      inputs: { extraAllowlist: '', extraPaths: '', requireShaForAllowlisted: false },
      deps,
    });
    assert.equal(result.outcome, 'fail');
    assert.ok(result.findings.length > 0);
  });

  it('passes flagged PR with valid maintainer override', async () => {
    /** @type {string | null} */
    let stored = null;
    const deps = makeDeps({
      listPullFiles: async () => [
        { filename: '.cursor/environment.json', status: 'modified' },
      ],
      listLabelsOnIssue: async () => [{ name: OVERRIDE_LABEL }],
      getCollaboratorPermission: async () => ({ role_name: 'maintain' }),
      listIssueComments: async () =>
        stored
          ? [{ id: 1, body: stored, user: { login: 'github-actions[bot]' } }]
          : [],
      createIssueComment: async (_o, _r, _n, body) => {
        stored = body;
      },
      updateIssueComment: async (_o, _r, _id, body) => {
        stored = body;
      },
    });
    baseEvent.pull_request.changed_files = 1;
    const result = await runGuard({
      event: {
        action: 'labeled',
        label: { name: OVERRIDE_LABEL },
        sender: { login: 'maintainer' },
        pull_request: baseEvent.pull_request,
      },
      eventName: 'pull_request',
      repository: repo,
      inputs: { extraAllowlist: '', extraPaths: '', requireShaForAllowlisted: false },
      deps,
    });
    assert.equal(result.outcome, 'pass_override');
  });

  it('stale override on synchronize removes label and fails', async () => {
    let removed = false;
    const deps = makeDeps({
      listPullFiles: async () => [
        { filename: '.cursor/environment.json', status: 'modified' },
      ],
      listLabelsOnIssue: async () => [
        { name: OVERRIDE_LABEL },
        { name: CHANGE_LABEL },
      ],
      removeLabelFromIssue: async (_o, _r, _n, label) => {
        if (label === OVERRIDE_LABEL) removed = true;
      },
    });
    baseEvent.pull_request.changed_files = 1;
    const result = await runGuard({
      event: baseEvent,
      eventName: 'synchronize',
      repository: repo,
      inputs: { extraAllowlist: '', extraPaths: '', requireShaForAllowlisted: false },
      deps,
    });
    assert.equal(removed, true);
    assert.equal(result.outcome, 'fail');
  });

  it('collectFindings does not flag setup.js at or below 500 KB', async () => {
    const owners = buildAllowlistedOwners([]);
    const findings = await collectFindings(
      [{ filename: 'pkg/setup.js', status: 'added', sha: 'blob1' }],
      {
        extraPaths: [],
        allowlistedOwners: owners,
        requireShaForAllowlisted: false,
        baseSha: 'b',
        headSha: 'h',
        getBlobSize: async () => 499 * 1024,
        getFileContent: async () => null,
      },
    );
    assert.equal(findings.length, 0);
  });

  it('collectFindings flags oversized setup.js via blob size', async () => {
    const owners = buildAllowlistedOwners([]);
    const findings = await collectFindings(
      [
        {
          filename: 'pkg/setup.js',
          status: 'added',
          sha: 'blob1',
        },
      ],
      {
        extraPaths: [],
        allowlistedOwners: owners,
        requireShaForAllowlisted: false,
        baseSha: 'b',
        headSha: 'h',
        getBlobSize: async () => 501 * 1024,
        getFileContent: async () => null,
      },
    );
    assert.ok(findings.some((f) => f.filename === 'pkg/setup.js'));
  });
});