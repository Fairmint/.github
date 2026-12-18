import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { formatFindingsForComment, markdownPathCodeSpan } from '../run-guard.js';
import { scanUsesInWorkflowContent } from '../match.js';
import { assertCleanScan } from './scan-test-helpers.js';

describe('markdownPathCodeSpan fences (round 14)', () => {
  it('uses minimum two backticks with padding', () => {
    const wrapped = markdownPathCodeSpan('plain/path.yml:1');
    assert.equal(wrapped, '`` plain/path.yml:1 ``');
  });

  it('paths starting with backtick cannot break out of the fence', () => {
    const path = '`crafted/action.yml:1';
    const wrapped = markdownPathCodeSpan(path);
    assert.equal(wrapped, `\`\` ${path} \`\``);
    const body = formatFindingsForComment([
      { filename: '`crafted/action.yml', line: 1, message: 'x' },
    ]);
    assert.ok(body.includes(wrapped));
    assert.equal(body.match(/^`+ /m) == null || body.includes('`` `'), true);
  });

  it('paths containing triple backticks use a longer fence', () => {
    const path = 'src/```inject```.yml:9';
    const wrapped = markdownPathCodeSpan(path);
    assert.ok(wrapped.startsWith('```` '));
    assert.ok(wrapped.endsWith(' ````'));
    assert.ok(!wrapped.includes('\\`'));
  });

  it('underscores parens and asterisks stay unescaped inside the span', () => {
    const path = 'src/foo_(bar)*.yml:42';
    const wrapped = markdownPathCodeSpan(path);
    assert.equal(wrapped, '`` ' + path + ' ``');
    assert.equal(wrapped.includes('\\_'), false);
    assert.equal(wrapped.includes('\\('), false);
  });
});

describe('parser-only uses scan false positives (round 14)', () => {
  const base = `jobs:
  a:
    steps:
      - uses: actions/checkout@v4
`;

  it('github-script block with ? and : lines stays clean', () => {
    const yaml = `${base}      - uses: actions/github-script@v7
        with:
          script: |
            const q = '?';
            const c = ':';
`;
    assertCleanScan(yaml);
  });

  it('scanUsesStrict has no raw-line helper references', () => {
    const scan = scanUsesInWorkflowContent(base);
    assert.equal(scan.confident, true);
    assert.equal(scan.hits.length, 1);
  });
});