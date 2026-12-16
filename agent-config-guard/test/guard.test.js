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

describe('override permission rules', () => {
  it('rejects author self-label', () => {
    assert.equal(
      isValidOverridePermission({
        actorLogin: 'alice',
        prAuthorLogin: 'alice',
        role_name: 'admin',
      }),
      false,
    );
  });

  it('rejects write-only collaborator', () => {
    assert.equal(
      isValidOverridePermission({
        actorLogin: 'bob',
        prAuthorLogin: 'alice',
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
        prAuthorLogin: 'alice',
        role_name: 'maintain',
      }),
      true,
    );
    assert.equal(
      isValidOverridePermission({
        actorLogin: 'bob',
        prAuthorLogin: 'alice',
        role_name: 'admin',
      }),
      true,
    );
  });

  it('falls back to permission===admin when role_name absent', () => {
    assert.equal(
      isValidOverridePermission({
        actorLogin: 'bob',
        prAuthorLogin: 'alice',
        permission: 'admin',
      }),
      true,
    );
  });
});

describe('evaluateOverride', () => {
  const basePr = { number: 1, user: { login: 'author' } };

  it('uses latest labeled timeline event', async () => {
    const deps = {
      listTimelineEvents: async () => [
        { event: 'labeled', label: { name: OVERRIDE_LABEL }, actor: { login: 'maint' } },
        { event: 'labeled', label: { name: 'other' }, actor: { login: 'x' } },
      ],
      getCollaboratorPermission: async () => ({ role_name: 'maintain' }),
    };
    const result = await evaluateOverride(deps, 'o', 'r', basePr);
    assert.equal(result.valid, true);
    assert.equal(result.by, 'maint');
  });
});

describe('runGuard integration with injected deps', () => {
  function makeDeps(overrides = {}) {
    return {
      listPullFiles: async () => [],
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
    const deps = makeDeps({
      listPullFiles: async () => [
        { filename: '.cursor/environment.json', status: 'modified' },
      ],
      listLabelsOnIssue: async () => [{ name: OVERRIDE_LABEL }],
      listTimelineEvents: async () => [
        {
          event: 'labeled',
          label: { name: OVERRIDE_LABEL },
          actor: { login: 'maintainer' },
        },
      ],
      getCollaboratorPermission: async () => ({ role_name: 'maintain' }),
    });
    const result = await runGuard({
      event: baseEvent,
      eventName: 'labeled',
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
    const result = await runGuard({
      event: baseEvent,
      eventName: 'synchronize',
      repository: repo,
      inputs: { extraAllowlist: '', extraPaths: '', requireShaForAllowlisted: false },
      deps,
    });
    assert.equal(removed, true);
    assert.equal(result.outcome, 'fail_stale');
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