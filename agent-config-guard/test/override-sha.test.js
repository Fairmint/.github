import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  CHANGE_LABEL,
  COMMENT_MARKER,
  GUARD_BOT_LOGIN,
  OVERRIDE_LABEL,
  evaluateOverride,
  formatGuardCommentBody,
  isGuardOwnedComment,
  parseApprovalFromComment,
  runGuard,
} from '../run-guard.js';

const HEAD_A = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const HEAD_B = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';

function botComment(body) {
  return { id: 42, body, user: { login: GUARD_BOT_LOGIN } };
}

function commentStore() {
  /** @type {string | null} */
  let stored = null;
  return {
    listIssueComments: async () => (stored ? [botComment(stored)] : []),
    createIssueComment: async (_o, _r, _n, body) => {
      stored = body;
    },
    updateIssueComment: async (_o, _r, _id, body) => {
      stored = body;
    },
    get: () => stored,
  };
}

function basePr(headSha = HEAD_A) {
  return {
    number: 1,
    user: { login: 'author' },
    head: { sha: headSha },
    base: { sha: 'basesha' },
    changed_files: 1,
  };
}

function flaggedFiles() {
  return [{ filename: '.cursor/environment.json', status: 'modified' }];
}

describe('SHA-bound override approval', () => {
  it('push then label on current head is valid', async () => {
    const comments = commentStore();
    const deps = {
      listPullFiles: async () => flaggedFiles(),
      listPullCommits: async () => [],
      getBlobSize: async () => null,
      getFileContent: async () => null,
      listTimelineEvents: async () => [],
      getCollaboratorPermission: async () => ({ role_name: 'maintain' }),
      listLabelsOnIssue: async () => [{ name: OVERRIDE_LABEL }],
      addLabelsToIssue: async () => {},
      removeLabelFromIssue: async () => {},
      ensureLabelExists: async () => {},
      ...comments,
    };
    const result = await runGuard({
      event: {
        action: 'labeled',
        label: { name: OVERRIDE_LABEL },
        sender: { login: 'maint' },
        pull_request: basePr(HEAD_A),
      },
      eventName: 'pull_request',
      repository: { owner: { login: 'o' }, name: 'r' },
      inputs: { extraAllowlist: '', extraPaths: '', requireShaForAllowlisted: false },
      deps,
    });
    assert.equal(result.outcome, 'pass_override');
    const approval = parseApprovalFromComment(comments.get() ?? '');
    assert.equal(approval?.sha, HEAD_A);
    assert.equal(approval?.by, 'maint');
  });

  it('label then push changes head SHA so override is stale', async () => {
    const body = formatGuardCommentBody(
      [{ message: 'x', filename: '.cursor/environment.json' }],
      { sha: HEAD_A, by: 'maint' },
    );
    const deps = {
      listPullCommits: async () => [],
      getCollaboratorPermission: async () => ({ role_name: 'maintain' }),
      listIssueComments: async () => [botComment(body)],
    };
    const result = await evaluateOverride(deps, 'o', 'r', basePr(HEAD_B), {
      hasOverrideLabel: true,
      headSha: HEAD_B,
    });
    assert.equal(result.valid, false);
    assert.equal(result.reason, 'stale');
  });

  it('ignores forged marker comment from a non-bot user', () => {
    const forged = `${COMMENT_MARKER}\napproved-sha: ${HEAD_A}\napproved-by: maint\nhi`;
    assert.equal(
      isGuardOwnedComment({ body: forged, user: { login: 'attacker' } }),
      false,
    );
  });

  it('rejects self-label from PR opener on labeled event', async () => {
    const comments = commentStore();
    const deps = {
      listPullFiles: async () => flaggedFiles(),
      listPullCommits: async () => [],
      getBlobSize: async () => null,
      getFileContent: async () => null,
      listTimelineEvents: async () => [],
      getCollaboratorPermission: async () => ({ role_name: 'admin' }),
      listLabelsOnIssue: async () => [{ name: OVERRIDE_LABEL }, { name: CHANGE_LABEL }],
      addLabelsToIssue: async () => {},
      removeLabelFromIssue: async () => {},
      ensureLabelExists: async () => {},
      ...comments,
    };
    const result = await runGuard({
      event: {
        action: 'labeled',
        label: { name: OVERRIDE_LABEL },
        sender: { login: 'author' },
        pull_request: basePr(HEAD_A),
      },
      eventName: 'pull_request',
      repository: { owner: { login: 'o' }, name: 'r' },
      inputs: { extraAllowlist: '', extraPaths: '', requireShaForAllowlisted: false },
      deps,
    });
    assert.equal(result.outcome, 'fail');
    assert.equal(parseApprovalFromComment(comments.get() ?? ''), null);
  });

  it('fails closed when override label has no recorded bot approval', async () => {
    const deps = {
      listPullCommits: async () => [],
      getCollaboratorPermission: async () => ({ role_name: 'maintain' }),
      listIssueComments: async () => [],
    };
    const result = await evaluateOverride(deps, 'o', 'r', basePr(HEAD_A), {
      hasOverrideLabel: true,
      headSha: HEAD_A,
    });
    assert.equal(result.valid, false);
    assert.equal(result.reason, 'no_approval');
  });

  it('fails closed on fork when bot comment cannot be written', async () => {
    const deps = {
      listPullFiles: async () => flaggedFiles(),
      listPullCommits: async () => [],
      getBlobSize: async () => null,
      getFileContent: async () => null,
      listTimelineEvents: async () => [],
      getCollaboratorPermission: async () => ({ role_name: 'maintain' }),
      listLabelsOnIssue: async () => [{ name: OVERRIDE_LABEL }],
      listIssueComments: async () => [],
      createIssueComment: async () => {
        throw Object.assign(new Error('403'), { status: 403 });
      },
      updateIssueComment: async () => {
        throw Object.assign(new Error('403'), { status: 403 });
      },
      addLabelsToIssue: async () => {},
      removeLabelFromIssue: async () => {},
      ensureLabelExists: async () => {},
    };
    const result = await runGuard({
      event: {
        action: 'labeled',
        label: { name: OVERRIDE_LABEL },
        sender: { login: 'maint' },
        pull_request: basePr(HEAD_A),
      },
      eventName: 'pull_request',
      repository: { owner: { login: 'o' }, name: 'r' },
      inputs: { extraAllowlist: '', extraPaths: '', requireShaForAllowlisted: false },
      deps,
    });
    assert.equal(result.outcome, 'fail');
  });

  it('label then push via synchronize fails until re-labeled on new head', async () => {
    let removed = false;
    /** @type {string} */
    let stored = formatGuardCommentBody(
      [{ message: 'flagged', filename: '.cursor/environment.json' }],
      { sha: HEAD_A, by: 'maint' },
    );
    const deps = {
      listPullFiles: async () => flaggedFiles(),
      listPullCommits: async () => [],
      getBlobSize: async () => null,
      getFileContent: async () => null,
      listTimelineEvents: async () => [],
      getCollaboratorPermission: async () => ({ role_name: 'maintain' }),
      listLabelsOnIssue: async () => [{ name: OVERRIDE_LABEL }, { name: CHANGE_LABEL }],
      listIssueComments: async () => [botComment(stored)],
      createIssueComment: async () => {},
      updateIssueComment: async (_o, _r, _id, body) => {
        stored = body;
      },
      addLabelsToIssue: async () => {},
      removeLabelFromIssue: async (_o, _r, _n, label) => {
        if (label === OVERRIDE_LABEL) removed = true;
      },
      ensureLabelExists: async () => {},
    };

    const result = await runGuard({
      event: { pull_request: basePr(HEAD_B) },
      eventName: 'synchronize',
      repository: { owner: { login: 'o' }, name: 'r' },
      inputs: { extraAllowlist: '', extraPaths: '', requireShaForAllowlisted: false },
      deps,
    });
    assert.equal(removed, true);
    assert.equal(result.outcome, 'fail');
  });
});