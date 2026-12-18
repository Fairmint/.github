import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { matchesGuardedPath } from '../match.js';
import {
  OVERRIDE_LABEL,
  evaluateOverride,
  verifyPullCommitsForOverride,
  WEB_FLOW_COMMITTER_LOGIN,
} from '../run-guard.js';

const HEAD = 'a'.repeat(40);
const GUARD_WORKFLOW_ID = 456942493;

describe('verifyPullCommitsForOverride', () => {
  const linked = {
    author: { login: 'dev' },
    committer: { login: 'dev' },
  };

  it('rejects missing author.login', () => {
    const result = verifyPullCommitsForOverride(
      [{ author: {}, committer: { login: 'dev' } }],
      'author',
      1,
    );
    assert.equal(result.ok, false);
    assert.equal(result.reason, 'unlinked_author');
  });

  it('rejects missing committer.login', () => {
    const result = verifyPullCommitsForOverride(
      [{ author: { login: 'dev' }, committer: {} }],
      'author',
      1,
    );
    assert.equal(result.ok, false);
    assert.equal(result.reason, 'unlinked_committer');
  });

  it('allows committer web-flow and does not count it as contributor', () => {
    const result = verifyPullCommitsForOverride(
      [{ author: { login: 'dev' }, committer: { login: WEB_FLOW_COMMITTER_LOGIN } }],
      'author',
      1,
    );
    assert.equal(result.ok, true);
    assert.equal(result.contributorLogins.has(WEB_FLOW_COMMITTER_LOGIN), false);
    assert.equal(result.contributorLogins.has('dev'), true);
  });

  it('rejects when commits list is shorter than pull_request.commits', () => {
    const result = verifyPullCommitsForOverride([linked], 'author', 3);
    assert.equal(result.ok, false);
    assert.equal(result.reason, 'commits_truncated');
  });
});

describe('evaluateOverride commit verification', () => {
  const repo = { owner: { login: 'o' }, name: 'r', full_name: 'o/r' };
  const pr = {
    number: 1,
    commits: 1,
    user: { login: 'author' },
    head: { sha: HEAD, repo: { full_name: 'o/r' } },
  };

  function maintainerDeps(commits) {
    return {
      listPullCommits: async () => commits,
      getCollaboratorPermission: async () => ({ role_name: 'maintain' }),
      listTimelineEvents: async () => [],
      listLabelsOnIssue: async () => [{ name: OVERRIDE_LABEL }],
      getPullRequest: async () => ({ head: { sha: HEAD } }),
      getEarliestPullRequestRunCreatedAtForHead: async () => '2026-12-16T12:00:00',
      listIssueComments: async () => [],
    };
  }

  it('labeled override invalid when author login is unlinked', async () => {
    const result = await evaluateOverride(
      maintainerDeps([{ author: {}, committer: { login: 'dev' } }]),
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
    assert.equal(result.reason, 'unlinked_author');
  });
});

describe('extra-path globs case-insensitive', () => {
  it('matches exact and /** patterns ignoring case', () => {
    assert.equal(
      matchesGuardedPath('VENDOR/pkg.sh', ['vendor/pkg.sh']).matched,
      true,
    );
    assert.equal(
      matchesGuardedPath('Vendor/Sub/file.txt', ['vendor/**']).matched,
      true,
    );
  });
});