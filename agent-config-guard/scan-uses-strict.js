import {
  isAlias,
  isPair,
  isScalar,
  parseAllDocuments,
  visit,
} from './vendor/yaml-2.9.1.mjs';

export const FAIL_CLOSED =
  'YAML or uses reference is not safely parseable (fail closed)';

/** @typedef {{ line: number, value: string, parseIssue?: string }} UsesHit */

/**
 * @param {string} source
 * @param {number | null | undefined} offset
 */
function lineAtOffset(source, offset) {
  if (offset == null || offset < 0) return 0;
  let line = 1;
  for (let i = 0; i < offset && i < source.length; i += 1) {
    if (source[i] === '\n') line += 1;
  }
  return line;
}

/**
 * @param {{ range?: number[] | null }} node
 * @param {string} source
 */
function nodeLine(node, source) {
  return lineAtOffset(source, node.range?.[0]);
}

/**
 * @param {import('./vendor/yaml-2.9.1.mjs').Document} doc
 */
function documentHasExplicitDirectives(doc) {
  const d = doc.directives;
  if (!d) return false;
  if (d.yaml?.explicit) return true;
  const tags = d.tags;
  if (tags) {
    for (const [handle, prefix] of Object.entries(tags)) {
      if (handle === '!!' && prefix === 'tag:yaml.org,2002:') continue;
      return true;
    }
  }
  return false;
}

/**
 * @param {import('./vendor/yaml-2.9.1.mjs').Scalar} scalar
 * @param {string} source
 */
/**
 * @param {import('./vendor/yaml-2.9.1.mjs').Scalar} key
 * @param {string} source
 */
function canonicalUsesKey(key, source) {
  if (String(key.value) !== 'uses') return false;
  const range = key.range;
  if (!range) return true;
  const slice = source.slice(range[0], range[1]);
  if (slice.includes('\\')) return false;
  if (slice === 'uses') return true;
  if (slice === '"uses"' || slice === "'uses'") return true;
  return false;
}

/**
 * Lines inside block literal/folded scalar bodies (content lines only).
 * @param {string} source
 * @returns {Set<number>} 0-based line indices to skip for raw-line scans
 */
function blockScalarContentLineIndices(source) {
  /** @type {Set<number>} */
  const skip = new Set();
  const lines = source.split('\n');
  for (let i = 0; i < lines.length; i += 1) {
    const m = lines[i].match(/^(\s*)([^#\s][^:]*?):\s*(\||>)([-+]?)(\d+)?\s*$/);
    if (!m) continue;
    const parentIndent = m[1].length;
    let j = i + 1;
    while (j < lines.length) {
      const ln = lines[j];
      if (ln.trim() === '') {
        j += 1;
        continue;
      }
      const indent = (ln.match(/^(\s*)/) ?? ['', ''])[1].length;
      if (indent <= parentIndent) break;
      skip.add(j);
      j += 1;
    }
  }
  return skip;
}

function isSingleLinePlainScalar(scalar, source) {
  if (!isScalar(scalar)) return false;
  if (scalar.type === 'BLOCK_FOLDED' || scalar.type === 'BLOCK_LITERAL') {
    return false;
  }
  const range = scalar.range;
  if (range) {
    const slice = source.slice(range[0], range[1]);
    if (slice.includes('\n')) return false;
  }
  const val = scalar.value;
  if (typeof val !== 'string') return false;
  if (val.includes('\n') || val.includes('\r')) return false;
  return true;
}

/**
 * @param {string | null | undefined} content
 * @returns {{ hits: UsesHit[], confident: boolean }}
 */
export function scanUsesStrict(content) {
  /** @type {UsesHit[]} */
  const hits = [];
  if (content == null) {
    return { hits, confident: false };
  }

  const source = content.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  /** @type {UsesHit[]} */
  const failures = [];

  const addFail = (line, reason = FAIL_CLOSED) => {
    failures.push({ line, value: '', parseIssue: reason });
  };

  let docs;
  try {
    docs = parseAllDocuments(source, {
      uniqueKeys: true,
      merge: false,
      strict: true,
      version: '1.2',
    });
  } catch (err) {
    hits.push({
      line: 1,
      value: '',
      parseIssue: `${FAIL_CLOSED}: ${err instanceof Error ? err.message : String(err)}`,
    });
    return { hits, confident: false };
  }

  if (docs.length !== 1) {
    hits.push({
      line: 0,
      value: '',
      parseIssue: `${FAIL_CLOSED}: expected exactly one YAML document`,
    });
    return { hits, confident: false };
  }

  const doc = docs[0];
  for (const err of doc.errors ?? []) {
    addFail(lineAtOffset(source, err.pos?.[0] ?? 0), `${FAIL_CLOSED}: ${err.message}`);
  }
  for (const warn of doc.warnings ?? []) {
    addFail(lineAtOffset(source, warn.pos?.[0] ?? 0), `${FAIL_CLOSED}: ${warn.message}`);
  }
  if (documentHasExplicitDirectives(doc)) {
    addFail(1, `${FAIL_CLOSED}: explicit YAML directive`);
  }

  const rawComplexLine = scanRawExplicitYamlLines(source);
  if (rawComplexLine > 0) {
    addFail(rawComplexLine, `${FAIL_CLOSED}: explicit complex YAML key`);
  }

  if (failures.length > 0) {
    return { hits: failures, confident: false };
  }

  /** @type {UsesHit[]} */
  const usesHits = [];

  visit(doc, {
    Alias(_idx, node) {
      addFail(nodeLine(node, source), `${FAIL_CLOSED}: alias`);
    },
    Map(_idx, node) {
      if (node.anchor) {
        addFail(nodeLine(node, source), `${FAIL_CLOSED}: anchor`);
      }
      if (node.tag) {
        addFail(nodeLine(node, source), `${FAIL_CLOSED}: explicit tag`);
      }
    },
    Seq(_idx, node) {
      if (node.anchor) {
        addFail(nodeLine(node, source), `${FAIL_CLOSED}: anchor`);
      }
      if (node.tag) {
        addFail(nodeLine(node, source), `${FAIL_CLOSED}: explicit tag`);
      }
    },
    Scalar(_idx, node) {
      if (node.anchor) {
        addFail(nodeLine(node, source), `${FAIL_CLOSED}: anchor`);
      }
      if (node.tag) {
        addFail(nodeLine(node, source), `${FAIL_CLOSED}: explicit tag`);
      }
    },
    Pair(_idx, pair) {
      const key = pair.key;
      if (isAlias(key)) {
        addFail(nodeLine(key, source), `${FAIL_CLOSED}: alias key`);
        return;
      }
      if (!isScalar(key)) {
        addFail(nodeLine(key, source), `${FAIL_CLOSED}: non-scalar key`);
        return;
      }
      if (key.type === 'QUOTE_SINGLE' || key.type === 'QUOTE_DOUBLE') {
        const keySlice = key.range ? source.slice(key.range[0], key.range[1]) : '';
        if (keySlice.includes('\\')) {
          addFail(nodeLine(key, source), `${FAIL_CLOSED}: backslash in quoted key`);
          return;
        }
      }
      if (key.anchor) {
        addFail(nodeLine(key, source), `${FAIL_CLOSED}: anchor`);
        return;
      }
      if (key.tag) {
        addFail(nodeLine(key, source), `${FAIL_CLOSED}: explicit tag`);
        return;
      }
      const keyText = String(key.value);
      if (keyText === '<<') {
        addFail(nodeLine(key, source), `${FAIL_CLOSED}: merge key`);
        return;
      }
      if (keyText.toLowerCase() === 'uses' && keyText !== 'uses') {
        addFail(nodeLine(key, source), `${FAIL_CLOSED}: non-canonical uses key`);
        return;
      }
      if (keyText === 'uses' && !canonicalUsesKey(key, source)) {
        addFail(nodeLine(key, source), `${FAIL_CLOSED}: non-canonical uses key`);
        return;
      }
      if (keyText !== 'uses') return;

      const value = pair.value;
      if (!isSingleLinePlainScalar(value, source)) {
        addFail(nodeLine(value, source), `${FAIL_CLOSED}: uses value must be a single-line string`);
        return;
      }
      usesHits.push({
        line: nodeLine(value, source),
        value: String(value.value).trim(),
      });
    },
  });

  if (failures.length > 0) {
    return { hits: [...failures, ...usesHits], confident: false };
  }

  return { hits: usesHits, confident: true };
}

export function normalizeWorkflowYamlNewlines(content) {
  return content.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
}

/**
 * Explicit `?` / bare `:` lines and flow explicit keys the parser may normalize.
 * @param {string} source
 * @returns {number} 1-based line or 0
 */
function scanRawExplicitYamlLines(source) {
  const lines = source.split('\n');
  const skip = blockScalarContentLineIndices(source);
  for (let i = 0; i < lines.length; i += 1) {
    if (skip.has(i)) continue;
    const line = lines[i];
    const t = line.trim();
    if (!t || t.startsWith('#')) continue;
    let rest = t;
    if (rest.startsWith('- ')) rest = rest.slice(2).trimStart();
    else if (rest.startsWith('-')) rest = rest.slice(1).trimStart();
    if (rest.startsWith('?') && (rest.length === 1 || /^\?\s/.test(rest))) {
      return i + 1;
    }
    if (rest.startsWith(':') && (rest.length === 1 || /^:\s/.test(rest))) {
      return i + 1;
    }
    const flowBody = rest.startsWith('{') || rest.startsWith('[') ? rest : '';
    if (
      flowBody
      && (/\{\s*\?\s*\S/.test(flowBody) || /\[\s*\?\s*\S/.test(flowBody))
    ) {
      return i + 1;
    }
  }
  return 0;
}