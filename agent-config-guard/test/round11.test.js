import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  YAML_HARD_FAIL_PARSE_ISSUE,
  flagUsesFromWorkflowFile,
  scanUsesInWorkflowContent,
} from '../match.js';
import { buildAllowlistedOwners } from '../run-guard.js';

const owners = buildAllowlistedOwners([]);
const wfOpts = { allowlistedOwners: owners, requireShaForAllowlisted: false };

function hasHardFail(content) {
  return scanUsesInWorkflowContent(content).hits.some(
    (h) => h.parseIssue === YAML_HARD_FAIL_PARSE_ISSUE,
  );
}

describe('any-key block scalar skip', () => {
  it('ignores hard-fail patterns inside script: | body', () => {
    const yaml = `jobs:
  x:
    steps:
      - uses: actions/github-script@v7
        with:
          script: |
            const o = {
            if (a) {
            const q = '? noop';
            const star = '*x';
            console.log(o);
      - uses: actions/checkout@v4`;
    assert.equal(hasHardFail(yaml), false);
  });

  it('ignores hard-fail patterns inside body: | and description: >-', () => {
    const yaml = `jobs:
  x:
    steps:
      - name: notify
        body: |
          {? *merge
        description: >-
          line with [ open
`;
    assert.equal(hasHardFail(yaml), false);
  });

  it('still flags uses step after script: | at same step level', () => {
    const head = `jobs:
  x:
    steps:
      - name: prep
        script: |
          evil { ? *noop
      - uses: evil/act@v1`;
    const f = flagUsesFromWorkflowFile(
      { filename: '.github/workflows/w.yml', status: 'modified' },
      { ...wfOpts, headContent: head, baseContent: '' },
    );
    assert.ok(f.some((x) => x.value === 'evil/act@v1'));
  });

  it('does not treat key: | extra as a block scalar', () => {
    const yaml = `jobs:
  x:
    steps:
      - name: bad
        script: | not-a-block
          {
        run: echo hi`;
    assert.ok(hasHardFail(yaml));
  });

  it('supports |2 and |+ block headers', () => {
    const yaml = `jobs:
  a:
    steps:
      - run: |2
          uses: in-block
      - run: |+
          uses: also-in-block
      - uses: evil/act@v1`;
    const r = scanUsesInWorkflowContent(yaml);
    assert.equal(
      r.hits.filter((h) => h.value === 'evil/act@v1').length,
      1,
    );
    assert.equal(
      r.hits.some((h) => h.value === 'in-block' || h.value === 'also-in-block'),
      false,
    );
  });
});

describe('? and alias checks after stripping', () => {
  it('allows question mark inside quoted scalar', () => {
    assert.equal(
      hasHardFail('jobs:\n  a:\n    name: "Ready? yes"\n'),
      false,
    );
  });

  it('allows star in trailing comment', () => {
    assert.equal(
      hasHardFail('jobs:\n  a:\n    name: build # see *foo\n'),
      false,
    );
  });

  it('allows star inside github expression string', () => {
    assert.equal(
      hasHardFail("jobs:\n  a:\n    if: ${{ a && '*b' }}\n"),
      false,
    );
  });

  it('still fails on real complex key and alias value', () => {
    assert.ok(hasHardFail('? uses: evil/act@v1\n'));
    assert.ok(hasHardFail('jobs:\n  a:\n    uses: *evilref\n'));
  });
});