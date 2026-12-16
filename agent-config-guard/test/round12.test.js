import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { scanUsesInWorkflowContent, flagUsesFromWorkflowFile } from '../match.js';
import { buildAllowlistedOwners } from '../run-guard.js';
import {
  assertBypassHandled,
  assertCleanScan,
  hasHardFail,
  hasParseIssue,
} from './scan-test-helpers.js';

const owners = buildAllowlistedOwners([]);
const wfOpts = { allowlistedOwners: owners, requireShaForAllowlisted: false };

describe('explicit YAML keys (parser-only)', () => {
  it('fails closed on ? uses mapping', () => {
    assert.ok(hasHardFail('? uses: evil/act@v1\n'));
  });

  it('fails closed on incomplete explicit uses key without value', () => {
    assert.ok(hasHardFail('? "uses"\n'));
    assert.ok(hasHardFail("? 'uses'\n"));
  });

  it('flags or fails closed on explicit quoted uses key with value', () => {
    const yaml = '? "uses"\n: evil/act@v1\n';
    assertBypassHandled(yaml, wfOpts);
  });

  it('fails closed on bare explicit value before step list', () => {
    const yaml = `jobs:
  a:
    steps:
      : evil/act@v1
      - uses: actions/checkout@v4`;
    assert.ok(hasParseIssue(yaml));
  });
});

describe('false positives without raw-line scanning', () => {
  it('still allows question mark inside mapping values', () => {
    assertCleanScan('jobs:\n  a:\n    name: "Ready? yes"\n');
  });

  it('does not fail closed on ? or : lines inside block scalars', () => {
    const yaml = `jobs:
  x:
    steps:
      - run: |
          ?
          : noop
      - script: |
          ? "hidden"
        uses: actions/checkout@v4`;
    assertCleanScan(yaml);
  });

  it('allows block headers with trailing comment and chomping indicators', () => {
    for (const header of ['run: | # comment', 'run: |2-', 'run: |2+']) {
      const yaml = `jobs:
  a:
    steps:
      - ${header}
          ?
          : noop
      - uses: actions/checkout@v4`;
      assertCleanScan(yaml);
    }
  });

  it('does not fail closed on run block with pipe and comment marker text', () => {
    const yaml = `jobs:
  a:
    steps:
      - run: | #"},
          uses: fake
      - uses: actions/checkout@v4`;
    const findings = flagUsesFromWorkflowFile(
      { filename: '.github/workflows/x.yml', status: 'modified' },
      {
        ...wfOpts,
        baseContent: yaml.replace('actions/checkout@v4', 'actions/checkout@v3'),
        headContent: yaml,
      },
    );
    assert.equal(findings.length, 0);
    assertCleanScan(yaml);
  });
});