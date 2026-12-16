/** @typedef {{ filename: string, previous_filename?: string, status: string, patch?: string, sha?: string }} PrFile */

/**
 * Documented guarded path categories (matching is case-insensitive, many at any depth).
 */
export const GUARDED_PATH_RULES = Object.freeze({
  segmentDirs: ['.claude/', '.gemini/', '.cursor/'],
  segmentBasenames: ['.cursorrules', '.mcp.json'],
  segmentFiles: ['.vscode/tasks.json'],
  exactRepoRoot: ['.github/setup.js', '.github/workflows/agent-config-guard.yml'],
  compositeActionPattern: /^\.github\/actions\/.+\/action\.ya?ml$/i,
});

export const ALLOWLISTED_ACTION_OWNERS = Object.freeze([
  'actions',
  'github',
  'aws-actions',
  'fairmint',
]);

export const SETUP_JS_SIZE_THRESHOLD_BYTES = 500 * 1024;

const WORKFLOW_PATH_RE = /^\.github\/workflows\/.+\.ya?ml$/i;
const COMPOSITE_ACTION_PATH_RE = /^\.github\/actions\/.+\/action\.ya?ml$/i;
const ANY_ACTION_MANIFEST_RE = /(^|\/)action\.ya?ml$/i;

/**
 * @param {string} filename
 */
export function normalizeRepoPath(filename) {
  return filename.replace(/\\/g, '/');
}

/**
 * @param {string} pattern
 * @param {string} filename
 */
function simpleGlobMatch(pattern, filename) {
  const normalized = normalizeRepoPath(filename);
  const patternNorm = normalizeRepoPath(pattern);
  if (patternNorm.toLowerCase() === normalized.toLowerCase()) return true;
  if (patternNorm.endsWith('/**')) {
    const prefixLower = patternNorm.slice(0, -3).toLowerCase();
    const pathLower = normalized.toLowerCase();
    const dir = prefixLower.endsWith('/') ? prefixLower.slice(0, -1) : prefixLower;
    return pathLower === dir || pathLower.startsWith(`${dir}/`);
  }
  if (patternNorm.endsWith('**')) {
    return normalized.startsWith(patternNorm.slice(0, -2));
  }
  if (patternNorm.includes('*')) {
    const escaped = patternNorm
      .replace(/[.+?^${}()|[\]\\]/g, '\\$&')
      .replace(/\*/g, '.*');
    return new RegExp(`^${escaped}$`, 'i').test(normalized);
  }
  if (patternNorm.endsWith('/')) {
    return normalized.toLowerCase().startsWith(patternNorm.toLowerCase());
  }
  return false;
}

/**
 * @param {string} path
 * @param {string} segment
 */
function pathContainsSegmentDir(path, segment) {
  const lower = path.toLowerCase();
  const seg = segment.toLowerCase();
  const bare = seg.endsWith('/') ? seg.slice(0, -1) : seg;
  return (
    lower === bare ||
    lower.startsWith(`${seg}`) ||
    lower.includes(`/${seg}`)
  );
}

/**
 * @param {string} path
 * @param {string} basename
 */
function pathEndsWithBasename(path, basename) {
  const lower = path.toLowerCase();
  const base = basename.toLowerCase();
  return lower === base || lower.endsWith(`/${base}`);
}

/**
 * @param {string} filename
 * @param {string[]} [extraPaths]
 */
export function matchesGuardedPath(filename, extraPaths = []) {
  const normalized = normalizeRepoPath(filename);

  for (const seg of GUARDED_PATH_RULES.segmentDirs) {
    if (pathContainsSegmentDir(normalized, seg)) {
      return { matched: true, reason: `matches guarded directory segment \`${seg}\` (any depth)` };
    }
  }
  for (const base of GUARDED_PATH_RULES.segmentBasenames) {
    if (pathEndsWithBasename(normalized, base)) {
      return { matched: true, reason: `matches guarded file \`${base}\` (any depth)` };
    }
  }
  for (const rel of GUARDED_PATH_RULES.segmentFiles) {
    if (pathEndsWithBasename(normalized, rel)) {
      return { matched: true, reason: `matches guarded file \`${rel}\` (any depth)` };
    }
  }
  for (const exact of GUARDED_PATH_RULES.exactRepoRoot) {
    if (normalized.toLowerCase() === exact.toLowerCase()) {
      return { matched: true, reason: `matches guarded path \`${exact}\`` };
    }
  }
  if (GUARDED_PATH_RULES.compositeActionPattern.test(normalized)) {
    return {
      matched: true,
      reason: 'matches guarded composite action definition under `.github/actions/**/action.y{a,}ml`',
    };
  }
  if (ANY_ACTION_MANIFEST_RE.test(normalized)) {
    return {
      matched: true,
      reason: 'matches composite action manifest `action.yml` / `action.yaml` (any depth)',
    };
  }
  for (const pattern of extraPaths) {
    const trimmed = pattern.trim();
    if (!trimmed) continue;
    if (simpleGlobMatch(trimmed, normalized)) {
      return { matched: true, reason: `matches extra path pattern \`${trimmed}\`` };
    }
  }
  return { matched: false };
}

/**
 * @param {PrFile} file
 * @param {string[]} extraPaths
 * @returns {{ filename: string, reason: string }[]}
 */
export function flagPathsFromFile(file, extraPaths = []) {
  const hits = [];
  const pathsToCheck = [file.filename];
  if (file.previous_filename) pathsToCheck.push(file.previous_filename);

  for (const path of pathsToCheck) {
    const { matched, reason } = matchesGuardedPath(path, extraPaths);
    if (matched) {
      hits.push({
        filename: path,
        reason: `${file.status}: ${reason}`,
      });
    }
  }
  return hits;
}

/**
 * @param {string} filename
 */
export function isWorkflowOrCompositeActionFile(filename) {
  const n = normalizeRepoPath(filename);
  return (
    WORKFLOW_PATH_RE.test(n) ||
    COMPOSITE_ACTION_PATH_RE.test(n) ||
    ANY_ACTION_MANIFEST_RE.test(n)
  );
}

/**
 * @param {string} workflowFilename
 * @param {string} usesValue
 */
/**
 * Resolve a local `uses: ./…` / `../…` path from the repository root (GitHub Actions semantics).
 * @param {string} _workflowFilename
 * @param {string} usesValue
 */
export function resolveLocalActionDirectory(_workflowFilename, usesValue) {
  return normalizeRepoRelativeUsesPath(usesValue);
}

/**
 * @param {string} usesValue
 * @returns {string | null}
 */
export function normalizeRepoRelativeUsesPath(usesValue) {
  if (!usesValue.startsWith('./') && !usesValue.startsWith('../')) return null;
  const parts = normalizeRepoPath(usesValue).split('/').filter((p) => p.length > 0);
  /** @type {string[]} */
  const stack = [];
  for (const p of parts) {
    if (p === '.') continue;
    if (p === '..') {
      if (stack.length === 0) return null;
      stack.pop();
      continue;
    }
    stack.push(p);
  }
  return stack.join('/');
}

/**
 * @param {string} usesValue
 */
export function isLocalReusableWorkflowRef(usesValue) {
  const path = normalizeRepoRelativeUsesPath(usesValue);
  if (!path) return false;
  return /\.ya?ml$/i.test(path);
}

/**
 * @param {string} actionDir
 * @returns {string[]}
 */
export function localActionManifestCandidates(actionDir) {
  return [`${actionDir}/action.yml`, `${actionDir}/action.yaml`];
}

/**
 * @param {string} raw
 */
export function parseUsesValue(raw) {
  let v = raw.trim();
  const hash = v.indexOf('#');
  if (hash >= 0) v = v.slice(0, hash).trim();
  if (
    (v.startsWith("'") && v.endsWith("'")) ||
    (v.startsWith('"') && v.endsWith('"'))
  ) {
    v = v.slice(1, -1).trim();
  }
  return v;
}

const BLOCK_SCALAR_HEADER_RE = /^(\||>)(?:[-+0-9]+)?$/;

/**
 * Any mapping `key: |` / `key: >` block scalar header (not bare `run:`).
 * @param {string} trimmedLine
 */
function isBlockScalarStart(trimmedLine) {
  if (/^\s*run\s*:\s*$/i.test(trimmedLine)) return false;
  const m = trimmedLine.match(/^(.+?)\s*:\s*(.*)$/);
  if (!m) return false;
  const valueWithoutComment = m[2].replace(/\s*#.*$/, '').trim();
  return BLOCK_SCALAR_HEADER_RE.test(valueWithoutComment);
}

export const YAML_HARD_FAIL_PARSE_ISSUE =
  'YAML construct is not safely parseable (fail closed)';

/**
 * @param {string} line
 */
function stripGitHubExpressions(line) {
  return line.replace(/\$\{\{[\s\S]*?\}\}/g, '');
}

/**
 * @param {string} line
 */
function stripYamlLineComment(line) {
  let out = '';
  let i = 0;
  while (i < line.length) {
    const ch = line[i];
    if (ch === '"' || ch === "'") {
      const q = ch;
      out += ch;
      i += 1;
      while (i < line.length) {
        if (line[i] === '\\' && q === '"') {
          out += line.slice(i, i + 2);
          i += 2;
          continue;
        }
        out += line[i];
        if (line[i] === q) {
          i += 1;
          break;
        }
        i += 1;
      }
      continue;
    }
    if (ch === '#') break;
    out += ch;
    i += 1;
  }
  return out;
}

/**
 * @param {string} line
 */
function stripQuotedScalars(line) {
  let out = '';
  let i = 0;
  while (i < line.length) {
    const ch = line[i];
    if (ch === '"' || ch === "'") {
      const q = ch;
      i += 1;
      while (i < line.length) {
        if (ch === '"' && line[i] === '\\') {
          i += 2;
          continue;
        }
        if (line[i] === q) {
          i += 1;
          break;
        }
        i += 1;
      }
      continue;
    }
    out += ch;
    i += 1;
  }
  return out;
}

/**
 * @param {string} trimmedLine
 * @returns {string | null}
 */
function quotedYamlMappingKeysContainBackslash(trimmedLine) {
  const patterns = [
    /(?:^|[\s,{\[])(["'])((?:\\.|(?!\1).)*)\1\s*:/g,
    /^-\s*(["'])((?:\\.|(?!\1).)*)\1\s*:/g,
  ];
  for (const re of patterns) {
    let m;
    while ((m = re.exec(trimmedLine)) !== null) {
      if (/\\/.test(m[2])) return true;
    }
  }
  return false;
}

/**
 * YAML explicit complex key/value (`?` / bare `:`) at line start on the raw trimmed line.
 * @param {string} trimmedLine
 */
function rawLineExplicitComplexYamlFail(trimmedLine) {
  let rest = trimmedLine;
  if (rest.startsWith('- ')) {
    rest = rest.slice(2);
  } else if (rest.startsWith('-')) {
    rest = rest.slice(1).trimStart();
  }
  rest = rest.trimStart();
  if (rest.startsWith('?')) {
    const after = rest.slice(1);
    if (after === '' || /^\s/.test(after)) return true;
  }
  if (rest.startsWith(':')) {
    const after = rest.slice(1);
    if (after === '' || /^\s/.test(after)) return true;
  }
  return false;
}

/**
 * @param {string} trimmedLine
 * @param {number} openCurl
 * @param {number} openSquare
 * @returns {{ issue: string | null, openCurl: number, openSquare: number }}
 */
export function workflowLineYamlHardFail(trimmedLine, openCurl, openSquare) {
  if (!trimmedLine || trimmedLine.startsWith('#')) {
    return { issue: null, openCurl, openSquare };
  }

  if (openCurl > 0 || openSquare > 0) {
    return {
      issue: YAML_HARD_FAIL_PARSE_ISSUE,
      openCurl,
      openSquare,
    };
  }

  if (quotedYamlMappingKeysContainBackslash(trimmedLine)) {
    return { issue: YAML_HARD_FAIL_PARSE_ISSUE, openCurl, openSquare };
  }
  if (/\b<<:\s/.test(trimmedLine)) {
    return { issue: YAML_HARD_FAIL_PARSE_ISSUE, openCurl, openSquare };
  }
  if (rawLineExplicitComplexYamlFail(trimmedLine)) {
    return { issue: YAML_HARD_FAIL_PARSE_ISSUE, openCurl, openSquare };
  }

  const strippedLine = stripQuotedScalars(
    stripGitHubExpressions(stripYamlLineComment(trimmedLine)),
  );
  if (/(?:^|[\s,{\[])\*\w+\s*:/.test(strippedLine)) {
    return { issue: YAML_HARD_FAIL_PARSE_ISSUE, openCurl, openSquare };
  }
  if (/:\s*\*\w+/.test(strippedLine)) {
    return { issue: YAML_HARD_FAIL_PARSE_ISSUE, openCurl, openSquare };
  }

  const forBrackets = strippedLine;
  let curl = openCurl;
  let square = openSquare;
  for (const ch of forBrackets) {
    if (ch === '{') curl += 1;
    if (ch === '}') curl -= 1;
    if (ch === '[') square += 1;
    if (ch === ']') square -= 1;
  }
  if (curl < 0 || square < 0) {
    return { issue: YAML_HARD_FAIL_PARSE_ISSUE, openCurl: 0, openSquare: 0 };
  }
  if (curl > 0 || square > 0) {
    return {
      issue: YAML_HARD_FAIL_PARSE_ISSUE,
      openCurl: curl,
      openSquare: square,
    };
  }
  return { issue: null, openCurl: curl, openSquare: square };
}

/** @deprecated use {@link workflowLineYamlHardFail} */
export function workflowLineStructuralParseIssue(trimmedLine) {
  return workflowLineYamlHardFail(trimmedLine, 0, 0).issue;
}

/** @deprecated use {@link workflowLineYamlHardFail} */
export function workflowLineFlowDebtIssue(trimmedLine, openCurl, openSquare) {
  return workflowLineYamlHardFail(trimmedLine, openCurl, openSquare);
}

/**
 * @param {string} trimmedLine
 * @returns {boolean}
 */
/**
 * @param {string} inner
 */
function decodeYamlKeyUnicodeEscapes(inner) {
  return inner.replace(/\\u([0-9a-fA-F]{4})/g, (_, hex) =>
    String.fromCharCode(parseInt(hex, 16)),
  );
}

/**
 * @param {string} rawKey
 */
function isObfuscatedUsesQuotedKey(rawKey) {
  const trimmed = rawKey.trim();
  if (!/^".*"$/.test(trimmed) && !/^'.*'$/.test(trimmed)) return false;
  if (!/\\/.test(trimmed)) return false;
  const inner = trimmed.slice(1, -1);
  return decodeYamlKeyUnicodeEscapes(inner) === 'uses';
}

/**
 * @param {string} rawKey
 * @returns {{ key: string } | { nonPlain: true }}
 */
function unquotePlainYamlKey(rawKey) {
  const trimmed = rawKey.trim();
  if (/^".*"$/.test(trimmed) || /^'.*'$/.test(trimmed)) {
    if (/\\/.test(trimmed)) return { nonPlain: true };
    return { key: trimmed.slice(1, -1) };
  }
  return { key: trimmed };
}

/**
 * @param {string} trimmedLine
 * @returns {{ key: string } | { nonPlain: true } | null}
 */
function usesKeyFromLine(trimmedLine) {
  const withoutBullet = trimmedLine.replace(/^-\s*/, '');
  const m = withoutBullet.match(/^(.+?)\s*:\s*/);
  if (!m) return null;
  return unquotePlainYamlKey(m[1]);
}

/**
 * @param {string} trimmedLine
 * @returns {boolean}
 */
function usesLineHasNonPlainKey(trimmedLine) {
  const parsed = usesKeyFromLine(trimmedLine);
  if (!parsed || !('nonPlain' in parsed)) return false;
  const rawKey = trimmedLine.match(/^(?:-\s*)?(.+?)\s*:\s*/)?.[1] ?? '';
  return isObfuscatedUsesQuotedKey(rawKey);
}

/**
 * @param {string} line
 * @returns {{ values: string[] } | { parseIssue: string } | null}
 */
function parseFlowMappingUses(line) {
  if (!line.includes('{') || !line.includes('}')) return null;

  const quotedKeyRe = /["']([^"']*)["']\s*:/g;
  let qm;
  while ((qm = quotedKeyRe.exec(line)) !== null) {
    const full = qm[0];
    if (!/\\/.test(full)) continue;
  const rawKey = full.slice(0, full.indexOf(':')).trim();
    if (isObfuscatedUsesQuotedKey(rawKey)) {
      return { parseIssue: 'uses key is not a plain uses reference (fail closed)' };
    }
  }

  const re = /(?:^|[{,]\s*)(?:uses|["']uses["'])\s*:\s*([^,}\n]+)/gi;
  /** @type {string[]} */
  const values = [];
  let m;
  while ((m = re.exec(line)) !== null) {
    const v = parseUsesValue(m[1]);
    if (v) values.push(v);
  }
  if (values.length > 0) return { values };
  if (/(?:^|[{,]\s*)(?:uses|["']uses["'])\s*:/i.test(line)) {
    return { parseIssue: 'flow mapping with uses could not be parsed confidently' };
  }
  return null;
}

function parseUsesKeyOnLine(trimmedLine) {
  if (usesLineHasNonPlainKey(trimmedLine)) {
    return { unparseable: true };
  }
  const keyInfo = usesKeyFromLine(trimmedLine);
  if (!keyInfo || 'nonPlain' in keyInfo) return null;
  if (keyInfo.key !== 'uses') return null;

  const patterns = [
    /^-\s*(?:["']uses["']|uses)\s*:\s*(.*)$/i,
    /^(?:["']uses["']|uses)\s*:\s*(.*)$/i,
  ];
  for (const re of patterns) {
    const m = trimmedLine.match(re);
    if (!m) continue;
    const rest = m[1].trim();
    if (rest === '' || rest === '|' || rest === '>' || rest === '-') {
      return { value: null, blockScalar: true };
    }
    return { value: parseUsesValue(rest), blockScalar: false };
  }
  return null;
}

/**
 * @param {string} line raw line (no diff prefix)
 * @returns {number}
 */
function lineIndent(line) {
  const m = line.match(/^(\s*)/);
  return m ? m[1].length : 0;
}

/** @param {string} rawLine */
function blockScalarBoundaryIndent(rawLine) {
  return lineIndent(rawLine);
}

/**
 * @typedef {{ line: number, value: string, parseIssue?: string }} UsesHit
 */

/**
 * Scan workflow YAML text for `uses` references and parse issues.
 * @param {string} content
 * @returns {{ hits: UsesHit[], confident: boolean }}
 */
/**
 * @param {string} content
 */
export function normalizeWorkflowYamlNewlines(content) {
  return content.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
}

export function scanUsesInWorkflowContent(content) {
  /** @type {UsesHit[]} */
  const hits = [];
  if (content == null) return { hits, confident: false };

  const lines = normalizeWorkflowYamlNewlines(content).split('\n');
  /** @type {{ line: number, indent: number } | null} */
  let pending = null;
  /** @type {{ keyLineIndent: number } | null} */
  let blockScalar = null;
  let flowCurl = 0;
  let flowSquare = 0;

  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i];
    const trimmed = raw.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;

    if (blockScalar) {
      if (!trimmed) continue;
      if (lineIndent(raw) <= blockScalar.keyLineIndent) blockScalar = null;
      else continue;
    }

    if (isBlockScalarStart(trimmed)) {
      blockScalar = { keyLineIndent: blockScalarBoundaryIndent(raw) };
      continue;
    }

    const lineNo = i + 1;
    const hardFail = workflowLineYamlHardFail(trimmed, flowCurl, flowSquare);
    flowCurl = hardFail.openCurl;
    flowSquare = hardFail.openSquare;
    if (hardFail.issue) {
      hits.push({ line: lineNo, value: '', parseIssue: hardFail.issue });
      pending = null;
      continue;
    }

    const keyHit =
      parseUsesKeyOnLine(trimmed.startsWith('-') ? trimmed : `- ${trimmed}`) ??
      parseUsesKeyOnLine(trimmed);

    if (keyHit) {
      if (keyHit.unparseable) {
        hits.push({
          line: lineNo,
          value: '',
          parseIssue: 'uses key is not a plain uses reference (fail closed)',
        });
        pending = null;
        continue;
      }
      if (keyHit.blockScalar || keyHit.value === null) {
        pending = { line: lineNo, indent: lineIndent(raw) };
      } else if (!keyHit.value) {
        hits.push({ line: lineNo, value: '', parseIssue: 'empty uses value' });
        pending = null;
      } else {
        hits.push({ line: lineNo, value: keyHit.value });
        pending = null;
      }
      continue;
    }

    const flow = parseFlowMappingUses(trimmed);
    if (flow) {
      if ('parseIssue' in flow) {
        hits.push({ line: lineNo, value: '', parseIssue: flow.parseIssue });
      } else {
        for (const v of flow.values) hits.push({ line: lineNo, value: v });
      }
      pending = null;
      continue;
    }

    if (pending) {
      const indent = lineIndent(raw);
      if (indent <= pending.indent && !trimmed.startsWith('-')) {
        hits.push({
          line: pending.line,
          value: '',
          parseIssue: 'uses key without parseable value',
        });
        pending = null;
      } else {
        const val = parseUsesValue(trimmed.replace(/^-\s*/, ''));
        if (!val) {
          hits.push({
            line: pending.line,
            value: '',
            parseIssue: 'uses key without parseable value',
          });
        } else {
          hits.push({ line: pending.line, value: val });
        }
        pending = null;
      }
    }
  }
  if (pending) {
    hits.push({
      line: pending.line,
      value: '',
      parseIssue: 'uses key without parseable value',
    });
  }

  return { hits, confident: true };
}

/**
 * @param {string} patch
 * @returns {{ hits: UsesHit[], confident: boolean }}
 */
export function scanUsesInWorkflowPatch(patch) {
  /** @type {UsesHit[]} */
  const hits = [];
  if (!patch) return { hits, confident: false };

  let newLine = 0;
  /** @type {{ line: number, indent: number } | null} */
  let pending = null;
  /** @type {{ keyLineIndent: number } | null} */
  let blockScalar = null;
  let flowCurl = 0;
  let flowSquare = 0;

  for (const line of normalizeWorkflowYamlNewlines(patch).split('\n')) {
    if (line.startsWith('@@')) {
      const m = line.match(/\+(\d+)(?:,(\d+))?/);
      if (m) newLine = Number(m[1]) - 1;
      continue;
    }
    if (line.startsWith('+++')) continue;
    if (line.startsWith('+')) {
      newLine += 1;
      const body = line.slice(1);
      const trimmedBody = body.trimEnd();
      const trimmed = trimmedBody.trim();
      if (!trimmed || trimmed.startsWith('#')) continue;

      if (blockScalar) {
        if (!trimmed) continue;
        if (lineIndent(body) <= blockScalar.keyLineIndent) blockScalar = null;
        else continue;
      }

      if (isBlockScalarStart(trimmed)) {
        blockScalar = { keyLineIndent: blockScalarBoundaryIndent(body) };
        continue;
      }

      const hardFail = workflowLineYamlHardFail(trimmed, flowCurl, flowSquare);
      flowCurl = hardFail.openCurl;
      flowSquare = hardFail.openSquare;
      if (hardFail.issue) {
        hits.push({ line: newLine, value: '', parseIssue: hardFail.issue });
        pending = null;
        continue;
      }

      const keyHit =
        parseUsesKeyOnLine(trimmed) ??
        parseUsesKeyOnLine(`- ${trimmed}`);

      if (keyHit) {
        if (keyHit.unparseable) {
          hits.push({
            line: newLine,
            value: '',
            parseIssue: 'uses key is not a plain uses reference (fail closed)',
          });
          pending = null;
          continue;
        }
        if (keyHit.blockScalar || keyHit.value === null) {
          pending = { line: newLine, indent: lineIndent(body) };
        } else if (!keyHit.value) {
          hits.push({ line: newLine, value: '', parseIssue: 'empty uses value' });
          pending = null;
        } else {
          hits.push({ line: newLine, value: keyHit.value });
          pending = null;
        }
        continue;
      }

      const flow = parseFlowMappingUses(trimmed);
      if (flow) {
        if ('parseIssue' in flow) {
          hits.push({ line: newLine, value: '', parseIssue: flow.parseIssue });
        } else {
          for (const v of flow.values) hits.push({ line: newLine, value: v });
        }
        pending = null;
        continue;
      }

      if (pending) {
        const val = parseUsesValue(trimmedBody.trim().replace(/^-\s*/, ''));
        if (!val) {
          hits.push({
            line: pending.line,
            value: '',
            parseIssue: 'uses key without parseable value',
          });
        } else {
          hits.push({ line: pending.line, value: val });
        }
        pending = null;
      }
    } else if (line.startsWith(' ')) {
      newLine += 1;
    }
  }
  if (pending) {
    hits.push({
      line: pending.line,
      value: '',
      parseIssue: 'uses key without parseable value',
    });
  }

  return { hits, confident: true };
}

/** @deprecated use scanUsesInWorkflowContent */
export function extractUsesFromYamlContent(content) {
  return scanUsesInWorkflowContent(content).hits.filter((h) => !h.parseIssue);
}

/** @deprecated use scanUsesInWorkflowPatch */
export function extractUsesFromPatch(patch) {
  return scanUsesInWorkflowPatch(patch).hits.filter((h) => !h.parseIssue);
}

/**
 * Added-line `uses` entries in head but not in base (by value).
 * @param {string} baseContent
 * @param {string} headContent
 */
export function diffNewUsesValues(baseContent, headContent) {
  const baseScan = scanUsesInWorkflowContent(baseContent);
  const headScan = scanUsesInWorkflowContent(headContent);
  const baseValues = new Set(
    baseScan.hits.filter((h) => h.value && !h.parseIssue).map((h) => h.value),
  );
  return headScan.hits.filter(
    (h) => (h.parseIssue || (h.value && !baseValues.has(h.value))),
  );
}

/**
 * @param {string} value
 * @param {{ allowlistedOwners: Set<string>, requireShaForAllowlisted: boolean }} opts
 * @returns {string | null} reason if flagged
 */
export function analyzeUsesReference(value, opts) {
  if (value == null || value === '') return 'empty uses reference';
  if (value.startsWith('./') || value.startsWith('../')) return null;

  if (value.startsWith('docker://')) {
    return 'docker:// action references are not allowlisted (use GitHub Actions from approved owners instead)';
  }

  const at = value.lastIndexOf('@');
  if (at <= 0) return 'action reference must include @version or @commit SHA';

  const actionPart = value.slice(0, at);
  const ref = value.slice(at + 1);
  const slash = actionPart.indexOf('/');
  if (slash <= 0) return 'unrecognized action reference format';

  const owner = actionPart.slice(0, slash);
  const ownerKey = owner.toLowerCase();
  const isAllowlisted = opts.allowlistedOwners.has(ownerKey);
  const isFullSha = /^[a-f0-9]{40}$/i.test(ref);

  if (!isAllowlisted) {
    return `action owner \`${owner}\` is not on the allowlist (SHA-pinned third-party actions are still flagged)`;
  }
  if (opts.requireShaForAllowlisted && !isFullSha) {
    return `allowlisted action \`${actionPart}\` must be pinned to a full 40-character commit SHA`;
  }
  return null;
}

/**
 * @param {UsesHit} hit
 * @param {object} opts
 * @param {string} filename
 */
function findingFromUsesHit(hit, opts, filename) {
  if (hit.parseIssue) {
    return {
      file: filename,
      line: hit.line,
      value: hit.value || '(unparseable)',
      reason: hit.parseIssue,
    };
  }
  const reason = analyzeUsesReference(hit.value, opts);
  if (!reason) return null;
  return {
    file: filename,
    line: hit.line,
    value: hit.value,
    reason,
  };
}

/**
 * @param {PrFile} file
 * @param {{
 *   allowlistedOwners: Set<string>,
 *   requireShaForAllowlisted: boolean,
 *   baseContent?: string | null,
 *   headContent?: string | null,
 * }} opts
 * @returns {{ file: string, line: number, value: string, reason: string }[]}
 */
/**
 * @param {PrFile} file
 * @param {string | null | undefined} headContent
 * @param {PrFile[]} prFiles
 * @param {(path: string) => Promise<boolean>} manifestExistsAtHead
 */
export async function flagLocalActionUsesInWorkflow(
  file,
  headContent,
  prFiles,
  manifestExistsAtHead,
) {
  /** @type {{ file: string, line: number, value: string, reason: string }[]} */
  const findings = [];
  const wfPath = normalizeRepoPath(file.filename);
  if (!WORKFLOW_PATH_RE.test(wfPath) || !headContent) return findings;

  const scan = scanUsesInWorkflowContent(headContent);
  for (const hit of scan.hits) {
    if (hit.parseIssue || !hit.value?.startsWith('./')) continue;
    if (isLocalReusableWorkflowRef(hit.value)) continue;
    const actionDir = resolveLocalActionDirectory(file.filename, hit.value);
    if (!actionDir) continue;
    const manifests = localActionManifestCandidates(actionDir);
    const changedManifest = prFiles.find(
      (f) =>
        f.status !== 'removed' &&
        manifests.some((m) => m.toLowerCase() === normalizeRepoPath(f.filename).toLowerCase()),
    );
    if (changedManifest) {
      findings.push({
        file: file.filename,
        line: hit.line,
        value: hit.value,
        reason: `local action references \`${changedManifest.filename}\` changed in this PR`,
      });
      continue;
    }
    let resolved = false;
    for (const m of manifests) {
      if (await manifestExistsAtHead(m)) {
        resolved = true;
        break;
      }
    }
    if (!resolved) {
      findings.push({
        file: file.filename,
        line: hit.line,
        value: hit.value,
        reason: 'local uses: reference could not be resolved to action.yml/action.yaml (fail closed)',
      });
    }
  }
  return findings;
}

export function flagUsesFromWorkflowFile(file, opts) {
  const findings = [];
  if (!isWorkflowOrCompositeActionFile(file.filename)) return findings;
  if (file.status === 'removed') return findings;

  const refOpts = {
    allowlistedOwners: opts.allowlistedOwners,
    requireShaForAllowlisted: opts.requireShaForAllowlisted,
  };

  if (opts.headContent == null) {
    findings.push({
      file: file.filename,
      line: 0,
      value: '',
      reason:
        'workflow or action file changed without patch or readable head contents; cannot verify uses: references safely',
    });
    return findings;
  }

  const headScan = scanUsesInWorkflowContent(opts.headContent);
  if (!headScan.confident) {
    findings.push({
      file: file.filename,
      line: 0,
      value: '',
      reason: 'could not confidently parse workflow file for uses: references',
    });
    return findings;
  }

  const baseContent = opts.baseContent ?? '';
  const newHits = diffNewUsesValues(baseContent, opts.headContent);
  for (const hit of newHits) {
    const f = findingFromUsesHit(hit, refOpts, file.filename);
    if (f) findings.push(f);
  }
  return findings;
}

/**
 * @param {string} filename
 * @param {string} status
 */
export function shouldMeasureSetupJsSize(filename, status) {
  const base = normalizeRepoPath(filename).split('/').pop();
  if (base?.toLowerCase() !== 'setup.js') return false;
  if (normalizeRepoPath(filename).toLowerCase() === '.github/setup.js') return false;
  return ['added', 'modified', 'renamed', 'copied', 'changed'].includes(status);
}

/**
 * @param {number} sizeBytes
 */
export function isOversizedSetupJs(sizeBytes) {
  return sizeBytes > SETUP_JS_SIZE_THRESHOLD_BYTES;
}