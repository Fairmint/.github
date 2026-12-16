import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  flagLocalActionUsesInWorkflow,
  flagPathsFromFile,
  flagUsesFromWorkflowFile,
  scanUsesInWorkflowContent,
} from '../match.js';
import {
  OVERRIDE_LABEL,
  WEB_FLOW_COMMITTER_LOGIN,
  collectFindings,
  escapeMarkdownInline,
  evaluateOverride,
  formatFindingsForComment,
} from '../run-guard.js';
import { buildAllowlistedOwners } from '../run-guard.js';
import { createGithubClient } from '../github-api.js';

const owners = buildAllowlistedOwners([]);
const wfOpts = { allowlistedOwners: owners, requireShaForAllowlisted: false };

describe('local action manifests anywhere', () => {
  it('flags tools/evil/action.yml as guarded path', () => {
    const hits = flagPathsFromFile({
      filename: 'tools/evil/action.yml',
      status: 'added',
    });
    assert.ok(hits.length > 0);
  });

  it('flags evil uses in tools/evil/action.yml via whole-file scan', () => {
    const head = `name: evil
runs:
  using: composite
  steps:
    - uses: evil/act@v1`;
    const f = flagUsesFromWorkflowFile(
      { filename: 'tools/evil/action.yml', status: 'added' },
      { ...wfOpts, headContent: head, baseContent: '' },
    );
    assert.ok(f.some((x) => x.value === 'evil/act@v1'));
  });

  it('flags workflow referencing ./tools/x when tools/x/action.yml changed', async () => {
    const wf = `jobs:
  a:
    steps:
      - uses: ./tools/x`;
    const manifest = 'tools/x/action.yml';
    const findings = await flagLocalActionUsesInWorkflow(
      { filename: '.github/workflows/ci.yml', status: 'modified' },
      wf,
      [{ filename: manifest, status: 'modified' }],
      async (p) => p === manifest,
    );
    assert.ok(findings.some((f) => f.value === './tools/x'));
  });

  it('fail closed when local uses cannot resolve manifest', async () => {
    const findings = await flagLocalActionUsesInWorkflow(
      { filename: '.github/workflows/ci.yml', status: 'modified' },
      'jobs:\n  a:\n    steps:\n      - uses: ./missing/action\n',
      [],
      async () => false,
    );
    assert.ok(findings.some((f) => /could not be resolved/i.test(f.reason)));
  });
});

describe('quoted uses keys', () => {
  it('parses plain double-quoted uses key', () => {
    const r = scanUsesInWorkflowContent('jobs:\n  a:\n    steps:\n      - "uses": actions/checkout@v4\n');
    assert.ok(r.hits.some((h) => h.value === 'actions/checkout@v4'));
  });

  it('fail closed on backslash-escaped quoted uses key', () => {
    const yaml = String.raw`jobs:
  a:
    steps:
      - "us\u0065s": evil/act@v1
`;
    const r = scanUsesInWorkflowContent(yaml);
    assert.ok(r.hits.some((h) => h.parseIssue));
    const f = flagUsesFromWorkflowFile(
      { filename: '.github/workflows/x.yml', status: 'added' },
      { ...wfOpts, headContent: yaml, baseContent: '' },
    );
    assert.ok(f.length > 0);
  });
});

describe('run block at nested step indent', () => {
  it('skips uses inside run block after - name step key', () => {
    const head = `jobs:
  build:
    steps:
      - name: Script
        run: |
          uses: not-scanned
      - uses: evil/act@v1`;
    const base = head.replace('evil/act@v1', 'actions/checkout@v4');
    const f = flagUsesFromWorkflowFile(
      { filename: '.github/workflows/x.yml', status: 'modified' },
      { ...wfOpts, headContent: head, baseContent: base },
    );
    assert.ok(f.some((x) => x.value === 'evil/act@v1'));
    assert.equal(f.some((x) => x.value === 'not-scanned'), false);
  });
});

describe('renamed workflow base path', () => {
  it('loads base content from previous_filename', async () => {
    const baseYaml = `jobs:
  a:
    steps:
      - uses: actions/checkout@v4`;
    const headYaml = `jobs:
  a:
    steps:
      - uses: evil/act@v1`;
    let basePathRead = '';
    const findings = await collectFindings(
      [
        {
          filename: '.github/workflows/new-name.yml',
          previous_filename: '.github/workflows/old-name.yml',
          status: 'renamed',
        },
      ],
      {
        extraPaths: [],
        allowlistedOwners: owners,
        requireShaForAllowlisted: false,
        baseSha: 'b',
        headSha: 'h',
        getBlobSize: async () => null,
        getFileContent: async (path, which) => {
          if (which === 'base') {
            basePathRead = path;
            return baseYaml;
          }
          if (which === 'head') return headYaml;
          return null;
        },
      },
    );
    assert.equal(basePathRead, '.github/workflows/old-name.yml');
    assert.ok(findings.some((f) => f.value === 'evil/act@v1'));
  });
});

describe('comment escaping', () => {
  it('neutralizes HTML comment syntax in filenames', () => {
    const body = formatFindingsForComment([
      {
        filename: 'src/<!--evil-->.json',
        message: 'added: x & y <z>',
      },
      { filename: 'second.txt', message: 'also flagged' },
    ]);
    assert.ok(body.includes('&lt;!--'));
    assert.ok(body.includes('also flagged'));
    assert.equal(body.includes('<!--evil-->'), false);
    assert.match(escapeMarkdownInline('<script>'), /&lt;script&gt;/);
  });
});

describe('approval label vs guard labeled run (item 1)', () => {
  const HEAD = 'b'.repeat(40);
  const LABEL_AT = '2026-12-16T19:00:00.000Z';
  const GUARD_RUN_AT = '2026-12-16T19:00:05.000Z';
  const repo = { owner: { login: 'o' }, name: 'r', full_name: 'o/r' };
  const pr = {
    number: 1,
    commits: 1,
    user: { login: 'author' },
    head: { sha: HEAD, repo: { full_name: 'o/r' } },
  };

  it('timeline path stays valid when only post-label run is guard labeled trigger', async () => {
    let call = 0;
    const result = await evaluateOverride(
      {
        listPullCommits: async () => [
          { author: { login: 'author' }, committer: { login: WEB_FLOW_COMMITTER_LOGIN } },
        ],
        getCollaboratorPermission: async () => ({ role_name: 'maintain' }),
        listTimelineEvents: async () => [
          {
            event: 'labeled',
            label: { name: OVERRIDE_LABEL },
            actor: { login: 'maint' },
            created_at: LABEL_AT,
          },
        ],
        getPullRequest: async () => ({ head: { sha: HEAD } }),
        getEarliestPullRequestRunCreatedAtForHead: async () => {
          call += 1;
          if (call === 1) return null;
          return GUARD_RUN_AT;
        },
        listIssueComments: async () => [],
      },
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
        currentWorkflowId: 1,
      },
    );
    assert.equal(result.valid, true);
  });
});

describe('ensureLabelExists 422', () => {
  it('treats label create 422 as already existing', async () => {
    const originalFetch = globalThis.fetch;
    let posts = 0;
    globalThis.fetch = async (url, init) => {
      const u = String(url);
      if (u.includes('/labels/agent-config-change') && (!init || init.method === undefined)) {
        return new Response('{}', { status: 404 });
      }
      if (u.endsWith('/labels') && init?.method === 'POST') {
        posts += 1;
        return new Response('{"message":"Already exists"}', { status: 422 });
      }
      return new Response('{}', { status: 200 });
    };
    try {
      const client = createGithubClient('token');
      await client.ensureLabelExists('o', 'r', 'agent-config-change', '000000', 'd');
      assert.equal(posts, 1);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});