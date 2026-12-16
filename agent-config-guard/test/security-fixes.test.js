import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  analyzeUsesReference,
  flagUsesFromWorkflowFile,
  matchesGuardedPath,
  scanUsesInWorkflowPatch,
  shouldMeasureSetupJsSize,
} from '../match.js';
import {
  CHANGE_LABEL,
  OVERRIDE_LABEL,
  collectContributorLoginsFromCommits,
  formatFindingsForComment,
  isGuardOwnedComment,
  isPullFileListTruncated,
  isValidOverridePermission,
  markdownCodeSpan,
  runGuard,
} from '../run-guard.js';
import { buildAllowlistedOwners } from '../run-guard.js';
import { createGithubClient } from '../github-api.js';

const owners = buildAllowlistedOwners([]);
const wfOpts = { allowlistedOwners: owners, requireShaForAllowlisted: false };

describe('R3 inline flow mapping uses references', () => {
  it('flags flow mapping with name and uses', () => {
    const f = flagUsesFromWorkflowFile(
      {
        filename: '.github/workflows/x.yml',
        status: 'modified',
        patch: '@@ -1,0 +1,1 @@\n+      - { name: x, uses: evil/act@v1 }',
      },
      wfOpts,
    );
    assert.ok(f.some((x) => x.value === 'evil/act@v1'));
  });

  it('flags compact flow mapping uses', () => {
    const f = flagUsesFromWorkflowFile(
      {
        filename: '.github/workflows/x.yml',
        status: 'modified',
        patch: '@@ -1,0 +1,1 @@\n+      - {uses: evil/act@v1}',
      },
      wfOpts,
    );
    assert.ok(f.some((x) => x.value === 'evil/act@v1'));
  });

  it('flags quoted uses key inside flow mapping', () => {
    const f = flagUsesFromWorkflowFile(
      {
        filename: '.github/workflows/x.yml',
        status: 'modified',
        patch: '@@ -1,0 +1,1 @@\n+      - { "uses": evil/act@v1 }',
      },
      wfOpts,
    );
    assert.ok(f.some((x) => x.value === 'evil/act@v1'));
  });
});

describe('H2 robust uses parsing blocks bypass shapes', () => {
  const patchNext =
    '@@ -1,0 +1,3 @@\n+    steps:\n+      - uses:\n+          evil/act@v1';
  const patchQuoted =
    '@@ -1,0 +1,1 @@\n+      - "uses": evil/act@v1';
  const patchSpace =
    '@@ -1,0 +1,1 @@\n+      - uses : evil/act@v1';

  it('flags value on the line after uses:', () => {
    const f = flagUsesFromWorkflowFile(
      { filename: '.github/workflows/x.yml', status: 'modified', patch: patchNext },
      wfOpts,
    );
    assert.ok(f.some((x) => x.value === 'evil/act@v1'));
  });

  it('flags quoted JSON-style uses key', () => {
    const f = flagUsesFromWorkflowFile(
      { filename: '.github/workflows/x.yml', status: 'modified', patch: patchQuoted },
      wfOpts,
    );
    assert.ok(f.some((x) => x.value === 'evil/act@v1'));
  });

  it('flags uses key with space before colon', () => {
    const f = flagUsesFromWorkflowFile(
      { filename: '.github/workflows/x.yml', status: 'modified', patch: patchSpace },
      wfOpts,
    );
    assert.ok(f.some((x) => x.value === 'evil/act@v1'));
  });
});

describe('H3 composite action.yml is a guarded path', () => {
  it('flags .github/actions/foo/action.yml changes', () => {
    assert.equal(
      matchesGuardedPath('.github/actions/foo/action.yml').matched,
      true,
    );
    assert.equal(
      matchesGuardedPath('.github/actions/foo/action.yaml').matched,
      true,
    );
  });
});

describe('H4 truncated PR file list fails closed', () => {
  it('detects incomplete file list vs changed_files', () => {
    assert.equal(isPullFileListTruncated(3000, 3001), true);
    assert.equal(isPullFileListTruncated(100, 250), true);
    assert.equal(isPullFileListTruncated(10, 10), false);
  });

  it('runGuard fails when changed_files exceeds listed files', async () => {
    const result = await runGuard({
      event: {
        pull_request: {
          number: 1,
          user: { login: 'a' },
          head: { sha: 'h' },
          base: { sha: 'b' },
          changed_files: 4000,
        },
      },
      eventName: 'opened',
      repository: { owner: { login: 'o' }, name: 'r' },
      inputs: { extraAllowlist: '', extraPaths: '', requireShaForAllowlisted: false },
      deps: {
        listPullFiles: async () => Array.from({ length: 3000 }, (_, i) => ({
          filename: `f${i}.txt`,
          status: 'modified',
        })),
        listPullCommits: async () => [],
        getBlobSize: async () => null,
        getFileContent: async () => null,
        listTimelineEvents: async () => [],
        getCollaboratorPermission: async () => ({}),
        listIssueComments: async () => [],
        createIssueComment: async () => {},
        updateIssueComment: async () => {},
        listLabelsOnIssue: async () => [],
        addLabelsToIssue: async () => {},
        removeLabelFromIssue: async () => {},
        ensureLabelExists: async () => {},
      },
    });
    assert.equal(result.outcome, 'failed');
  });
});

describe('M1 case-insensitive and nested guarded paths', () => {
  it('flags case-variant and nested agent paths', () => {
    for (const f of [
      '.Claude/settings.json',
      '.CURSOR/environment.json',
      '.VSCode/tasks.json',
      '.MCP.json',
      'pkg/.claude/settings.json',
      'apps/web/.vscode/tasks.json',
    ]) {
      assert.equal(matchesGuardedPath(f).matched, true, f);
    }
  });
});

describe('M3 setup.js size on renamed copied and changed files', () => {
  it('measures renamed copied and changed setup.js', () => {
    for (const status of ['renamed', 'copied', 'changed']) {
      assert.equal(shouldMeasureSetupJsSize('scripts/setup.js', status), true, status);
    }
  });
});

describe('M4 docker references are never allowlisted', () => {
  it('flags docker image even with sha256 digest', () => {
    const sha = 'a'.repeat(64);
    const reason = analyzeUsesReference(`docker://evil.io/x@sha256:${sha}`, {
      allowlistedOwners: owners,
      requireShaForAllowlisted: false,
    });
    assert.ok(reason);
  });
});

describe('M5 self-approval includes committers not only PR author', () => {
  it('rejects override from a maintainer who committed on the PR', () => {
    const contributors = collectContributorLoginsFromCommits(
      [{ author: { login: 'maint' }, committer: { login: 'maint' }, commit: {} }],
      'author',
    );
    assert.equal(
      isValidOverridePermission({
        actorLogin: 'maint',
        contributorLogins: contributors,
        role_name: 'admin',
      }),
      false,
    );
  });
});

describe('L1 guard comment ownership', () => {
  it('ignores marker comments not authored by github-actions[bot]', () => {
    assert.equal(
      isGuardOwnedComment({
        body: `${'<!-- agent-config-guard -->'}\nhi`,
        user: { login: 'attacker' },
      }),
      false,
    );
    assert.equal(
      isGuardOwnedComment({
        body: `${'<!-- agent-config-guard -->'}\nhi`,
        user: { login: 'github-actions[bot]' },
      }),
      true,
    );
  });
});

describe('L2 paginate issue comments and labels', () => {
  it('requests multiple API pages until a short page is returned', async () => {
    const originalFetch = globalThis.fetch;
    /** @type {string[]} */
    const urls = [];
    globalThis.fetch = async (input) => {
      const url = String(input);
      urls.push(url);
      const page = new URL(url).searchParams.get('page') ?? '1';
      if (url.includes('/issues/1/comments?')) {
        if (page === '1') {
          return new Response(JSON.stringify(Array.from({ length: 100 }, (_, i) => ({ id: i }))), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        return new Response(JSON.stringify([{ id: 100 }]), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (url.includes('/issues/1/labels?')) {
        if (page === '1') {
          return new Response(
            JSON.stringify(Array.from({ length: 100 }, (_, i) => ({ name: `l${i}` }))),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        }
        return new Response(JSON.stringify([{ name: 'l100' }]), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      return new Response('not found', { status: 404 });
    };
    try {
      const client = createGithubClient('test-token');
      const comments = await client.listIssueComments('o', 'r', 1);
      const labels = await client.listLabelsOnIssue('o', 'r', 1);
      assert.equal(comments.length, 101);
      assert.equal(labels.length, 101);
      assert.ok(urls.some((u) => u.includes('comments') && u.includes('page=2')));
      assert.ok(urls.some((u) => u.includes('labels') && u.includes('page=2')));
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});

describe('L2 missing patch without head content flags workflow', () => {
  it('flags workflow file that cannot be verified', () => {
    const f = flagUsesFromWorkflowFile(
      { filename: '.github/workflows/x.yml', status: 'modified' },
      { ...wfOpts, headContent: null },
    );
    assert.equal(f.length, 1);
    assert.match(f[0].reason, /cannot verify/i);
  });
});

describe('L3 markdown path code spans', () => {
  it('wraps paths with backticks in double-backtick code spans', () => {
    const wrapped = markdownCodeSpan('we`ird.ts:1');
    const comment = formatFindingsForComment([
      { message: 'test', filename: 'we`ird.ts', line: 1 },
    ]);
    assert.ok(comment.includes(wrapped));
  });
});

describe('run block scalar contents', () => {
  it('does not flag uses-looking lines inside run block scalars', () => {
    const patch =
      '@@ -1,0 +1,4 @@\n+      - run: |\n+          echo "uses: something"\n+          npm test\n+      - uses: evil/act@v1';
    const f = flagUsesFromWorkflowFile(
      { filename: '.github/workflows/x.yml', status: 'modified', patch },
      wfOpts,
    );
    assert.ok(f.every((x) => x.value !== 'something'));
    assert.ok(f.some((x) => x.value === 'evil/act@v1'));
  });
});