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
    const prefixLower = patternNorm.slice(0, -2).toLowerCase();
    return normalized.toLowerCase().startsWith(prefixLower);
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

import {
  scanUsesStrict,
  FAIL_CLOSED as YAML_HARD_FAIL_PARSE_ISSUE,
  normalizeWorkflowYamlNewlines,
} from './scan-uses-strict.js';

export { scanUsesStrict, YAML_HARD_FAIL_PARSE_ISSUE, normalizeWorkflowYamlNewlines };

/** @typedef {{ line: number, value: string, parseIssue?: string }} UsesHit */

/**
 * @param {string} content
 * @returns {{ hits: UsesHit[], confident: boolean }}
 */
export function scanUsesInWorkflowContent(content) {
  return scanUsesStrict(content);
}

/**
 * @param {string} baseContent
 * @param {string} headContent
 */
export function diffNewUsesValues(baseContent, headContent) {
  const baseScan = scanUsesStrict(baseContent ?? '');
  const headScan = scanUsesStrict(headContent ?? '');
  const baseValues = new Set(
    baseScan.confident
      ? baseScan.hits.filter((h) => h.value && !h.parseIssue).map((h) => h.value)
      : [],
  );
  /** @type {UsesHit[]} */
  const out = [];
  for (const h of headScan.hits) {
    if (h.parseIssue) out.push(h);
    else if (h.value && !baseValues.has(h.value)) out.push(h);
  }
  return out;
}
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

  const scan = scanUsesStrict(headContent);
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

  const headScan = scanUsesStrict(opts.headContent);
  const parseHits = headScan.hits.filter((h) => h.parseIssue);
  if (!headScan.confident || parseHits.length > 0) {
    for (const hit of parseHits.length > 0 ? parseHits : [{ line: 0, value: '', parseIssue: YAML_HARD_FAIL_PARSE_ISSUE }]) {
      const f = findingFromUsesHit(hit, refOpts, file.filename);
      if (f) findings.push(f);
    }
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