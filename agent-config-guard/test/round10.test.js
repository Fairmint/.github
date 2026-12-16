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
  const r = scanUsesInWorkflowContent(content);
  return r.hits.some((h) => h.parseIssue === YAML_HARD_FAIL_PARSE_ISSUE);
}

describe('quoted keys with backslashes fail closed', () => {
  it('fails on hex escape in double-quoted key', () => {
    assert.ok(hasHardFail('jobs:\n  a:\n    steps:\n      - "\\x75ses": evil/act@v1\n'));
  });

  it('fails on backslash in double-quoted key', () => {
    assert.ok(hasHardFail('jobs:\n  a:\n    steps:\n      - "u\\ses": evil/act@v1\n'));
  });

  it('fails on unicode escape in double-quoted key', () => {
    assert.ok(
      hasHardFail(String.raw`jobs:
  a:
    steps:
      - "us\u0065s": evil/act@v1
`),
    );
  });

  it('fails on backslash in single-quoted key', () => {
    assert.ok(hasHardFail("jobs:\n  a:\n    steps:\n      - 'u\\ses': evil/act@v1\n"));
  });
});

describe('unclosed flow collections fail closed', () => {
  it('fails on brace opened without close on same line', () => {
    assert.ok(hasHardFail('jobs:\n  a:\n    steps:\n      - {\n'));
  });

  it('fails on continuation lines inside multiline flow mapping', () => {
    const yaml = `jobs:
  x:
    steps:
      - {
          uses: evil/act@v1
        }`;
    assert.ok(hasHardFail(yaml));
  });

  it('fails on bracket list opened without close on same line', () => {
    assert.ok(hasHardFail('on:\n  push:\n    branches:\n      - [\n'));
  });
});

describe('complex and merge YAML fail closed', () => {
  it('fails on explicit ? complex key', () => {
    assert.ok(hasHardFail('? uses: evil/act@v1\n'));
  });

  it('fails on << merge key', () => {
    assert.ok(hasHardFail('defaults:\n  <<: *base\n'));
  });

  it('fails on alias as mapping key', () => {
    assert.ok(hasHardFail('*step: &ref\n  uses: evil/act@v1\n'));
  });

  it('fails on alias as value', () => {
    assert.ok(hasHardFail('jobs:\n  a:\n    uses: *evilref\n'));
  });
});

describe('realistic workflow false positives', () => {
  const normalWorkflow = `name: CI
on:
  pull_request:
    branches: [main, master]
jobs:
  test:
    strategy:
      matrix:
        os: [ubuntu-latest, macos-latest]
    runs-on: \${{ matrix.os }}
  steps:
    - uses: actions/checkout@v4
    - name: Show head
      run: echo "\${{ github.event.pull_request.head.sha }}"
    - name: Script with braces in body
      run: |
        echo '{ not yaml'
        arr=[1,2
    # comment with { bracket
    - uses: actions/setup-node@v4
      with: { node-version: 24 }
`;

  it('scans without unparseable hard-fail hits', () => {
    const r = scanUsesInWorkflowContent(normalWorkflow);
    assert.equal(
      r.hits.some((h) => h.parseIssue === YAML_HARD_FAIL_PARSE_ISSUE),
      false,
    );
    assert.ok(r.hits.some((h) => h.value === 'actions/checkout@v4'));
  });

  it('flags real evil uses in an otherwise normal workflow', () => {
    const head = normalWorkflow.replace(
      'actions/checkout@v4',
      'evil/act@v1',
    );
    const f = flagUsesFromWorkflowFile(
      { filename: '.github/workflows/ci.yml', status: 'modified' },
      { ...wfOpts, headContent: head, baseContent: normalWorkflow },
    );
    assert.ok(f.some((x) => x.value === 'evil/act@v1'));
    assert.equal(
      f.some((x) => x.reason?.includes(YAML_HARD_FAIL_PARSE_ISSUE)),
      false,
    );
  });
});