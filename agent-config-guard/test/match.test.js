import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  SETUP_JS_SIZE_THRESHOLD_BYTES,
  analyzeUsesReference,
  diffNewUsesValues,
  flagPathsFromFile,
  scanUsesInWorkflowContent,
  flagUsesFromWorkflowFile,
  isOversizedSetupJs,
  matchesGuardedPath,
  parseUsesValue,
  shouldMeasureSetupJsSize,
} from '../match.js';
import { buildAllowlistedOwners } from '../run-guard.js';

describe('guarded paths', () => {
  it('matches agent/editor prefixes and exact paths', () => {
    assert.equal(matchesGuardedPath('.cursor/environment.json').matched, true);
    assert.equal(matchesGuardedPath('.claude/settings.json').matched, true);
    assert.equal(matchesGuardedPath('.gemini/foo').matched, true);
    assert.equal(matchesGuardedPath('.cursorrules').matched, true);
    assert.equal(matchesGuardedPath('.mcp.json').matched, true);
    assert.equal(matchesGuardedPath('.vscode/tasks.json').matched, true);
    assert.equal(matchesGuardedPath('.github/setup.js').matched, true);
    assert.equal(
      matchesGuardedPath('.github/workflows/agent-config-guard.yml').matched,
      true,
    );
    assert.equal(matchesGuardedPath('pkg/.cursor/foo').matched, true);
    assert.equal(matchesGuardedPath('not-.cursorrules').matched, false);
  });

  it('supports extra path patterns', () => {
    assert.equal(
      matchesGuardedPath('vendor/setup.sh', ['vendor/**']).matched,
      true,
    );
  });

  it('flags renames (old or new path) and deletions', () => {
    const renamed = flagPathsFromFile({
      filename: '.cursor/new.json',
      previous_filename: '.cursor/old.json',
      status: 'renamed',
    });
    assert.equal(renamed.length, 2);

    const deleted = flagPathsFromFile({
      filename: '.claude/hooks.json',
      status: 'removed',
    });
    assert.equal(deleted.length, 1);
    assert.match(deleted[0].reason, /removed/);
  });
});

describe('setup.js size rules', () => {
  it('always flags .github/setup.js via path rules', () => {
    const hits = flagPathsFromFile({
      filename: '.github/setup.js',
      status: 'modified',
    });
    assert.equal(hits.length, 1);
  });

  it('measures only added/modified setup.js outside .github', () => {
    assert.equal(
      shouldMeasureSetupJsSize('scripts/setup.js', 'added'),
      true,
    );
    assert.equal(
      shouldMeasureSetupJsSize('.github/setup.js', 'added'),
      false,
    );
    assert.equal(
      shouldMeasureSetupJsSize('scripts/setup.js', 'removed'),
      false,
    );
  });

  it('uses 500 KB threshold (499 pass, 501 flag)', () => {
    assert.equal(isOversizedSetupJs(499 * 1024), false);
    assert.equal(isOversizedSetupJs(501 * 1024), true);
    assert.equal(SETUP_JS_SIZE_THRESHOLD_BYTES, 500 * 1024);
  });
});

describe('uses: parsing', () => {
  const owners = buildAllowlistedOwners([]);

  it('parses quotes and trailing comments', () => {
    assert.equal(parseUsesValue(`'actions/checkout@v4' # pin`), 'actions/checkout@v4');
    assert.equal(parseUsesValue(`"someorg/action@v1"`), 'someorg/action@v1');
  });

  it('diffs new uses values between base and head content', () => {
    const base = `jobs:
  a:
    steps:
      - uses: actions/checkout@v4
`;
    const head = `jobs:
  a:
    steps:
      - uses: someorg/someaction@v1
      - uses: actions/checkout@v4
`;
    const added = diffNewUsesValues(base, head);
    assert.deepEqual(
      added.map((a) => a.value),
      ['someorg/someaction@v1'],
    );
    assert.equal(added[0].line, 4);
  });

  it('ignores local ./ references', () => {
    const reason = analyzeUsesReference('./agent-config-guard', {
      allowlistedOwners: owners,
      requireShaForAllowlisted: false,
    });
    assert.equal(reason, null);
  });

  it('flags all docker image references', () => {
    const bad = analyzeUsesReference('docker://node:18', {
      allowlistedOwners: owners,
      requireShaForAllowlisted: false,
    });
    assert.ok(bad);
    const digest = analyzeUsesReference(
      `docker://node@sha256:${'a'.repeat(64)}`,
      { allowlistedOwners: owners, requireShaForAllowlisted: false },
    );
    assert.ok(digest);
  });

  it('requires full SHA for allowlisted owners when configured', () => {
    const reason = analyzeUsesReference('actions/checkout@v4', {
      allowlistedOwners: owners,
      requireShaForAllowlisted: true,
    });
    assert.ok(reason);
    const ok = analyzeUsesReference(`actions/checkout@${'a'.repeat(40)}`, {
      allowlistedOwners: owners,
      requireShaForAllowlisted: true,
    });
    assert.equal(ok, null);
  });

  it('allowlisted tag passes; non-allowlisted tag and SHA flagged', () => {
    const tagOk = analyzeUsesReference('actions/checkout@v4', {
      allowlistedOwners: owners,
      requireShaForAllowlisted: false,
    });
    assert.equal(tagOk, null);

    const sha = 'a'.repeat(40);
    const nonAllowSha = analyzeUsesReference(`evilco/action@${sha}`, {
      allowlistedOwners: owners,
      requireShaForAllowlisted: false,
    });
    assert.ok(nonAllowSha);

    const nonAllowTag = analyzeUsesReference('evilco/action@v1', {
      allowlistedOwners: owners,
      requireShaForAllowlisted: false,
    });
    assert.ok(nonAllowTag);
  });

  it('treats action owners case-insensitively on allowlist', () => {
    const ok = analyzeUsesReference('Fairmint/foo@v1', {
      allowlistedOwners: owners,
      requireShaForAllowlisted: false,
    });
    assert.equal(ok, null);
    const ok2 = analyzeUsesReference('AWS-ACTIONS/configure-aws-credentials@v4', {
      allowlistedOwners: owners,
      requireShaForAllowlisted: false,
    });
    assert.equal(ok2, null);
  });

  it('diffs uses when patch is unavailable', () => {
    const base = 'steps:\n  - uses: actions/checkout@v4\n';
    const head = `${base}  - uses: someorg/someaction@v1\n`;
    const added = diffNewUsesValues(base, head);
    assert.deepEqual(added.map((a) => a.value), ['someorg/someaction@v1']);
  });

  it('reports file:line in workflow findings', () => {
    const head = `on: push
jobs:
  x:
    steps:
      - uses: someorg/someaction@v1
`;
    const findings = flagUsesFromWorkflowFile(
      {
        filename: '.github/workflows/ci.yml',
        status: 'added',
      },
      {
        allowlistedOwners: owners,
        requireShaForAllowlisted: false,
        baseContent: '',
        headContent: head,
      },
    );
    assert.equal(findings.length, 1);
    assert.match(findings[0].reason, /allowlist/);
  });

  it('parses composite action action.yaml', () => {
    const content = scanUsesInWorkflowContent('runs:\n  using: composite\n');
    assert.equal(content.hits.filter((h) => !h.parseIssue).length, 0);
    const f = flagUsesFromWorkflowFile(
      {
        filename: '.github/actions/foo/action.yaml',
        status: 'modified',
      },
      {
        allowlistedOwners: owners,
        requireShaForAllowlisted: false,
        baseContent: 'runs:\n  using: composite\n',
        headContent: 'runs:\n  using: composite\nsteps:\n  - uses: someorg/x@v1\n',
      },
    );
    assert.equal(f.length, 1);
  });
});