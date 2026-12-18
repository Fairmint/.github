import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it } from 'node:test';
import { flagUsesFromWorkflowFile, scanUsesInWorkflowContent } from '../match.js';
import { formatFindingsForComment } from '../run-guard.js';
import { buildAllowlistedOwners } from '../run-guard.js';
import { hasHardFail, hasParseIssue } from './scan-test-helpers.js';

const owners = buildAllowlistedOwners([]);
const wfOpts = { allowlistedOwners: owners, requireShaForAllowlisted: false };
const __dirname = dirname(fileURLToPath(import.meta.url));
const FIXTURES = join(__dirname, 'fixtures/representative');

/**
 * @param {string} yaml
 */
function assertFailClosedOrFlagged(yaml, opts = {}) {
  const r = scanUsesInWorkflowContent(yaml);
  if (hasParseIssue(yaml)) return;
  const findings = flagUsesFromWorkflowFile(
    { filename: opts.filename ?? '.github/workflows/x.yml', status: 'added' },
    { ...wfOpts, headContent: yaml, baseContent: '' },
  );
  assert.ok(
    findings.length > 0,
  );
}

function workflowSteps(body) {
  return `on: push\njobs:\n  j:\n    runs-on: ubuntu-latest\n    steps:\n${body}`;
}

function compositeSteps(body) {
  return `name: x\nruns:\n  using: composite\n  steps:\n${body}`;
}

describe('round 13 — block scalar name key bypasses', () => {
  for (const [label, wrap] of [
    ['workflow |', workflowSteps],
    ['composite |', compositeSteps],
  ]) {
    it(`fail closed or flag: - name: | with uses beneath (${label})`, () => {
      const yaml = wrap(`      - name: |
          hidden
        uses: evil/act@v1`);
      assertFailClosedOrFlagged(yaml, {
        filename: label.includes('composite')
          ? 'action.yml'
          : '.github/workflows/x.yml',
      });
    });

    it(`fail closed or flag: - name: >- (${label})`, () => {
      const yaml = wrap(`      - name: >-
          hidden
        uses: evil/act@v1`);
      assertFailClosedOrFlagged(yaml);
    });

    it(`fail closed or flag: - name: |2 (${label})`, () => {
      const yaml = wrap(`      - name: |2
          hidden
        uses: evil/act@v1`);
      assertFailClosedOrFlagged(yaml);
    });
  }
});

describe('round 13 — block/folded uses value', () => {
  it('fail closed on uses: >- with value on next line', () => {
    const yaml = workflowSteps(`      - uses: >-
          evil/act@v1`);
    assert.ok(hasParseIssue(yaml) || hasHardFail(yaml));
  });
});

describe('round 13 — dash line tricks', () => {
  it('fail closed or flag: another step key on dash line plus block scalar', () => {
    const yaml = workflowSteps(`      - name: prep
        run: |2
          x
      - uses: evil/act@v1`);
    const findings = flagUsesFromWorkflowFile(
      { filename: '.github/workflows/x.yml', status: 'added' },
      { ...wfOpts, headContent: yaml, baseContent: '' },
    );
    assert.ok(hasParseIssue(yaml) || findings.some((f) => f.value === 'evil/act@v1'));
  });
});

describe('round 13 — flow explicit uses', () => {
  it('fail closed or flag: { ? uses: evil }', () => {
    assertFailClosedOrFlagged(workflowSteps(`      - { ? uses: evil/act@v1 }`));
  });

  it('fail closed or flag: {? uses: evil }', () => {
    assertFailClosedOrFlagged(workflowSteps(`      - {? uses: evil/act@v1 }`));
  });

  it('fail closed or flag: steps: [ ? uses: x ]', () => {
    const yaml = `on: push\njobs:\n  j:\n    steps: [ ? uses: evil/act@v1 ]\n`;
    assertFailClosedOrFlagged(yaml);
  });
});

describe('round 13 — anchors and tags', () => {
  it('fail closed: &a uses: x on step', () => {
    assert.ok(hasHardFail(workflowSteps(`      - &a uses: evil/act@v1`)));
  });

  it('fail closed: job-level &x uses:', () => {
    assert.ok(
      hasHardFail(`on: push\njobs:\n  &x uses: evil/act@v1\n  j:\n    runs-on: ubuntu-latest\n`),
    );
  });

  it('fail closed: { &k uses: x }', () => {
    assert.ok(hasHardFail(workflowSteps(`      - { &k uses: evil/act@v1 }`)));
  });

  it('fail closed: *a-b : alias mapping key', () => {
    assert.ok(hasHardFail(`on: push\njobs:\n  j:\n    *a-b :\n      uses: evil/act@v1\n`));
  });

  it('fail closed: !!str uses: block', () => {
    assert.ok(hasHardFail(workflowSteps(`      - !!str uses: evil/act@v1`)));
  });

  it('fail closed: !<tag:yaml.org,2002:str> uses: block', () => {
    assert.ok(
      hasHardFail(
        workflowSteps(`      - !<tag:yaml.org,2002:str> uses: evil/act@v1`),
      ),
    );
  });

  it('fail closed: tagged uses in flow', () => {
    assert.ok(
      hasHardFail(workflowSteps(`      - { !!str uses: evil/act@v1 }`)),
    );
  });
});

describe('round 13 — sticky comment path escaping', () => {
  it('renders underscores parens and asterisks without backslash escapes', () => {
    const path = 'src/foo_(bar)*.yml:42';
    const body = formatFindingsForComment([
      { filename: 'src/foo_(bar)*.yml', line: 42, message: 'test finding' },
    ]);
    assert.ok(body.includes(path) || body.includes('foo_(bar)*.yml'));
    assert.equal(body.includes('foo\\_'), false);
    assert.equal(body.includes('\\('), false);
  });
});

describe('round 13 — representative fixtures (zero findings)', () => {
  const files = [
    {
      disk: '.github/workflows/ci.workflow.yml',
      guardPath: '.github/workflows/ci.workflow.yml',
    },
    {
      disk: '.github/workflows/reusable-called.workflow.yml',
      guardPath: '.github/workflows/reusable-called.workflow.yml',
    },
    {
      disk: 'composite-action/action.yml',
      guardPath: 'action.yml',
    },
  ];

  for (const { disk, guardPath } of files) {
    it(`clean scan: ${disk}`, () => {
      const content = readFileSync(join(FIXTURES, disk), 'utf8');
      const scan = scanUsesInWorkflowContent(content);
      assert.equal(scan.hits.some((h) => h.parseIssue), false, scan.hits);
      const findings = flagUsesFromWorkflowFile(
        {
          filename: guardPath,
          status: 'added',
        },
        { ...wfOpts, headContent: content, baseContent: '' },
      );
      assert.equal(findings.length, 0);
    });
  }
});