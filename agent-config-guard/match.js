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
export function resolveLocalActionDirectory(workflowFilename, usesValue) {
  if (!usesValue.startsWith('./') && !usesValue.startsWith('../')) return null;
  const wf = normalizeRepoPath(workflowFilename);
  const slash = wf.lastIndexOf('/');
  const wfDir = slash >= 0 ? wf.slice(0, slash) : '';
  let rel = normalizeRepoPath(usesValue);
  if (rel.startsWith('./')) rel = rel.slice(2);
  const combined = wfDir ? `${wfDir}/${rel}` : rel;
  return combined.replace(/\/+$/, '');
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

/**
 * Step `run:` block scalars (`run: |` / `run: >` with optional chomping/indent). Never bare `run:`.
 * @param {string} trimmedLine
 */
function isRunBlockScalarStart(trimmedLine) {
  if (/^\s*run\s*:\s*$/i.test(trimmedLine)) return false;
  return /^\s*run\s*:\s*(\||>)[-+0-9]*\s*(?:#.*)?$/i.test(trimmedLine);
}

/**
 * @param {string} trimmedLine
 * @returns {boolean}
 */
function usesLineHasNonPlainKey(trimmedLine) {
  if (trimmedLine.includes('{') && trimmedLine.includes('}')) return false;
  const keyPrefix = trimmedLine.split(':')[0] ?? '';
  if (
    (/^(?:-\s*)?["'][^"']*\\/.test(trimmedLine) && /uses/i.test(keyPrefix.replace(/\\/g, ''))) ||
    /^(?:-\s*)?["'][^"']*\\u[0-9a-fA-F]{4}/.test(trimmedLine)
  ) {
    return true;
  }
  const keyMatch = trimmedLine.match(/^(?:-\s*)?(.+?)\s*:\s*/);
  if (!keyMatch) return false;
  const rawKey = keyMatch[1].trim();
  if (!/uses/i.test(rawKey.replace(/["']/g, ''))) return false;
  if (/^uses$/i.test(rawKey)) return false;
  if (/^["']uses["']$/i.test(rawKey)) {
    return /\\/.test(rawKey);
  }
  return true;
}

/**
 * @param {string} line
 * @returns {{ values: string[] } | { parseIssue: string } | null}
 */
function parseFlowMappingUses(line) {
  if (!line.includes('{') || !/(?:["']uses["']|uses)\s*:/i.test(line)) return null;
  const re = /(?:["']uses["']|uses)\s*:\s*([^,}\n]+)/gi;
  /** @type {string[]} */
  const values = [];
  let m;
  while ((m = re.exec(line)) !== null) {
    const v = parseUsesValue(m[1]);
    if (v) values.push(v);
  }
  if (values.length > 0) return { values };
  return { parseIssue: 'flow mapping with uses could not be parsed confidently' };
}

function parseUsesKeyOnLine(trimmedLine) {
  if (usesLineHasNonPlainKey(trimmedLine)) {
    return { unparseable: true };
  }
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

/**
 * Column of the `run` key (block content must be indented past this).
 * @param {string} line
 */
function runKeyColumn(line) {
  const idx = line.search(/\brun\s*:/i);
  if (idx >= 0) return idx;
  return lineIndent(line);
}

/**
 * @typedef {{ line: number, value: string, parseIssue?: string }} UsesHit
 */

/**
 * Scan workflow YAML text for `uses` references and parse issues.
 * @param {string} content
 * @returns {{ hits: UsesHit[], confident: boolean }}
 */
export function scanUsesInWorkflowContent(content) {
  /** @type {UsesHit[]} */
  const hits = [];
  if (content == null) return { hits, confident: false };

  const lines = content.split('\n');
  /** @type {{ line: number, indent: number } | null} */
  let pending = null;
  /** @type {{ indent: number } | null} */
  let runBlock = null;

  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i];
    const trimmed = raw.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;

    if (runBlock) {
      if (!trimmed) continue;
      if (lineIndent(raw) <= runBlock.indent) runBlock = null;
      else continue;
    }

    if (isRunBlockScalarStart(trimmed)) {
      runBlock = { indent: runKeyColumn(raw) };
      continue;
    }

    const lineNo = i + 1;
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
  /** @type {{ indent: number } | null} */
  let runBlock = null;

  for (const line of patch.split('\n')) {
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

      if (runBlock) {
        if (!trimmed) continue;
        if (lineIndent(body) <= runBlock.indent) runBlock = null;
        else continue;
      }

      if (isRunBlockScalarStart(trimmed)) {
        runBlock = { indent: runKeyColumn(body) };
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