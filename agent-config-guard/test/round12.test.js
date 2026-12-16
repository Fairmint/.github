import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  YAML_HARD_FAIL_PARSE_ISSUE,
  scanUsesInWorkflowContent,
} from '../match.js';

function hasHardFail(content) {
  return scanUsesInWorkflowContent(content).hits.some(
    (h) => h.parseIssue === YAML_HARD_FAIL_PARSE_ISSUE,
  );
}

describe('raw explicit ? and bare : complex keys', () => {
  it('fails on quoted ? key forms', () => {
    assert.ok(hasHardFail('? "uses"\n'));
    assert.ok(hasHardFail("? 'uses'\n"));
    assert.ok(hasHardFail('- ? x\n'));
    assert.ok(hasHardFail('?\n'));
  });

  it('fails on bare explicit value lines', () => {
    assert.ok(hasHardFail(': evil/act@v1\n'));
    assert.ok(hasHardFail('- : x\n'));
    assert.ok(hasHardFail(':\n'));
  });

  it('still allows question mark inside mapping values', () => {
    assert.equal(hasHardFail('jobs:\n  a:\n    name: "Ready? yes"\n'), false);
  });

  it('does not flag ? or : at line start inside block scalar bodies', () => {
    const yaml = `jobs:
  x:
    steps:
      - run: |
          ?
          : noop
      - script: |
          ? "hidden"
        uses: actions/checkout@v4`;
    assert.equal(hasHardFail(yaml), false);
  });
});