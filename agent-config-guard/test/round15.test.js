import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  collectFindings,
  evaluateOverride,
  formatFindingsForComment,
  GITHUB_ISSUE_COMMENT_MAX_CHARS,
  markdownPathCodeSpan,
  OVERRIDE_LABEL,
} from '../run-guard.js';
import { buildAllowlistedOwners } from '../run-guard.js';
import { matchesGuardedPath } from '../match.js';

const owners = buildAllowlistedOwners([]);
const evilYaml = `jobs:
  build:
    steps:
      - uses: evil/act@v1
`;
const checkoutYaml = `jobs:
  build:
    steps:
      - uses: actions/checkout@v4
`;

describe('rename base path (FOCXm)', () => {
  it('flags evil uses when an inert file is renamed into .github/workflows', async () => {
    const findings = await collectFindings(
      [
        {
          filename: '.github/workflows/build.yml',
          previous_filename: 'docs/template.yml',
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
          if (which === 'head' && path === '.github/workflows/build.yml') return evilYaml;
          if (which === 'base' && path === 'docs/template.yml') return evilYaml;
          return null;
        },
      },
    );
    assert.ok(findings.some((f) => f.value === 'evil/act@v1'));
  });

  it('uses previous workflow path as base when renaming workflow to workflow', async () => {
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
            return checkoutYaml;
          }
          if (which === 'head') return evilYaml;
          return null;
        },
      },
    );
    assert.equal(basePathRead, '.github/workflows/old-name.yml');
    assert.ok(findings.some((f) => f.value === 'evil/act@v1'));
  });

  it('does not flag identical uses when only renaming a workflow path', async () => {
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
        getFileContent: async (path) => checkoutYaml,
      },
    );
    assert.equal(findings.filter((f) => f.value === 'actions/checkout@v4').length, 0);
  });

  it('keeps action.yml base when renaming composite action paths', async () => {
    const yaml = `runs:
  using: composite
  steps:
    - uses: evil/act@v1
`;
    let basePathRead = '';
    const findings = await collectFindings(
      [
        {
          filename: '.github/actions/new/action.yml',
          previous_filename: '.github/actions/old/action.yml',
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
            return yaml.replace('evil', 'actions/checkout');
          }
          if (which === 'head') return yaml;
          return null;
        },
      },
    );
    assert.equal(basePathRead, '.github/actions/old/action.yml');
    assert.ok(findings.some((f) => f.value === 'evil/act@v1'));
  });
});

describe('labeled override sender match (FOsZo)', () => {
  const HEAD = 'a'.repeat(40);
  const repo = { owner: { login: 'o' }, name: 'r', full_name: 'o/r' };
  const pr = {
    number: 1,
    commits: 1,
    user: { login: 'author' },
    head: { sha: HEAD, repo: { full_name: 'o/r' } },
  };

  const baseDeps = {
    listPullCommits: async () => [
      { author: { login: 'author' }, committer: { login: 'web-flow' } },
    ],
    getCollaboratorPermission: async () => ({ role_name: 'maintain' }),
    listLabelsOnIssue: async () => [{ name: OVERRIDE_LABEL }],
    getPullRequest: async () => ({ head: { sha: HEAD } }),
    listIssueComments: async () => [],
  };

  it('rejects stale labeled delivery when someone else applied the latest label', async () => {
    const result = await evaluateOverride(
      {
        ...baseDeps,
        listTimelineEvents: async () => [
          { event: 'labeled', label: { name: OVERRIDE_LABEL }, actor: { login: 'alice' }, created_at: '2025-01-02T00:00:00Z' },
          { event: 'unlabeled', label: { name: OVERRIDE_LABEL }, actor: { login: 'alice' }, created_at: '2025-01-02T01:00:00Z' },
          { event: 'labeled', label: { name: OVERRIDE_LABEL }, actor: { login: 'bob' }, created_at: '2025-01-02T02:00:00Z' },
        ],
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
        senderLogin: 'alice',
        repository: repo,
      },
    );
    assert.equal(result.valid, false);
    assert.equal(result.reason, 'label_sender_mismatch');
  });

  it('accepts labeled event when sender matches latest label timeline actor', async () => {
    const result = await evaluateOverride(
      {
        ...baseDeps,
        listTimelineEvents: async () => [
          { event: 'labeled', label: { name: OVERRIDE_LABEL }, actor: { login: 'bob' }, created_at: '2025-01-02T02:00:00Z' },
        ],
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
        senderLogin: 'bob',
        repository: repo,
      },
    );
    assert.equal(result.valid, true);
    assert.equal(result.by, 'bob');
  });
});

describe('sticky comment whole-finding truncation (FOsaN)', () => {
  it('drops whole findings until under limit and keeps override instructions', () => {
    const findings = Array.from({ length: 400 }, (_, i) => ({
      filename: `path/${i}.json`,
      line: 1,
      message: `detail ${i} ${'x'.repeat(400)}`,
    }));
    const body = formatFindingsForComment(findings);
    assert.ok(body.length <= GITHUB_ISSUE_COMMENT_MAX_CHARS);
    assert.match(body, /Override:/);
    assert.match(body, /agent-config-reviewed/);
    const omittedMatch = body.match(/(\d+) more flagged item\(s\) omitted/);
    assert.ok(omittedMatch);
    const omitted = Number(omittedMatch[1]);
    assert.ok(omitted > 0);
    const listed = body.match(/path\/\d+\.json/g) ?? [];
    assert.equal(listed.length, findings.length - omitted);
    assert.ok(listed.includes('path/0.json'));
    assert.equal(listed.includes(`path/${findings.length - 1}.json`), false);
    const listSection = body.split('**Flagged items:**')[1].split('**What to review**')[0];
    const lines = listSection.trim().split('\n').filter((l) => l.startsWith('-'));
    for (const line of lines) {
      assert.match(line, /^- `+ /);
      assert.ok(line.includes('.json'));
    }
  });
});

describe('trailing ** extra paths (FOCUz)', () => {
  it('matches vendor** case-insensitively', () => {
    const hit = matchesGuardedPath('VENDOR/x/foo.json', ['vendor**']);
    assert.equal(hit.matched, true);
  });
});

describe('code spans in comments (round 15)', () => {
  it('does not HTML-escape ampersand or angle brackets inside path spans', () => {
    const path = 'src/a&b<c>.yml:1';
    const wrapped = markdownPathCodeSpan(path);
    assert.ok(wrapped.includes('a&b<c>'));
    assert.equal(wrapped.includes('&amp;'), false);
    assert.equal(wrapped.includes('&lt;'), false);
  });

  it('still neutralizes HTML comment syntax in paths so later findings show', () => {
    const body = formatFindingsForComment([
      { filename: 'src/<!--evil-->.json', line: 1, message: 'first' },
      { filename: 'second.txt', line: 2, message: 'also flagged' },
    ]);
    assert.ok(body.includes('&lt;!--'));
    assert.ok(body.includes('also flagged'));
    assert.equal(body.includes('<!--evil-->'), false);
  });
});