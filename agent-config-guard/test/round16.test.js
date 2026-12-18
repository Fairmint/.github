import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  escapeMarkdownInline,
  formatFindingsForComment,
  markdownPathCodeSpan,
} from '../run-guard.js';

const LINE_BREAK = /[\r\n\u2028\u2029]/;

const INJECT_PATH =
  '.cursor/x\r\r**bold** [l](http://evil) @thibauld <b>h</b>.yml';

function assertNoLineBreaks(s) {
  assert.equal(LINE_BREAK.test(s), false, `unexpected line break in: ${JSON.stringify(s)}`);
}

function assertSinglePathCodeSpan(wrapped, pathForContent) {
  assert.ok(wrapped.startsWith('`` '));
  assert.ok(wrapped.endsWith(' ``'));
  const inner = wrapped.slice(3, -3);
  assertNoLineBreaks(inner);
  assert.equal(inner.includes('**bold**'), true);
  assert.equal(inner.includes('[l](http://evil)'), true);
  assert.equal(inner.includes('@thibauld'), true);
}

describe('line-breaking characters in markdown (round 16)', () => {
  it('markdownPathCodeSpan neutralizes CR injection path', () => {
    const wrapped = markdownPathCodeSpan(`${INJECT_PATH}:1`);
    assertNoLineBreaks(wrapped);
    assertSinglePathCodeSpan(wrapped);
    assert.equal(wrapped.includes('\\*'), false);
  });

  it('escapeMarkdownInline neutralizes CR injection in summary text', () => {
    const escaped = escapeMarkdownInline(INJECT_PATH);
    assertNoLineBreaks(escaped);
    assert.equal(escaped.includes('**'), false);
    assert.match(escaped, /bold/);
  });

  it('formatFindingsForComment keeps CR path in one code span', () => {
    const body = formatFindingsForComment([
      { filename: INJECT_PATH, line: 1, message: 'check' },
    ]);
    const wrapped = markdownPathCodeSpan(`${INJECT_PATH}:1`);
    assert.ok(body.includes(wrapped));
    const findingLine = body.split('\n').find((l) => l.includes(wrapped));
    assert.ok(findingLine);
    assertNoLineBreaks(findingLine);
    assert.match(findingLine, /^- `` /);
  });

  it('markdownPathCodeSpan neutralizes U+2028 and U+2029', () => {
    for (const sep of ['\u2028', '\u2029']) {
      const path = `.cursor/x${sep}after.yml:1`;
      const wrapped = markdownPathCodeSpan(path);
      assertNoLineBreaks(wrapped);
      assert.ok(wrapped.includes('after.yml:1'));
    }
  });

  it('escapeMarkdownInline neutralizes U+2028 and U+2029', () => {
    for (const sep of ['\u2028', '\u2029']) {
      const escaped = escapeMarkdownInline(`a${sep}b`);
      assertNoLineBreaks(escaped);
      assert.ok(escaped.includes('a b') || escaped.includes('a  b'));
    }
  });
});