/** @typedef {{ filename: string, previous_filename?: string, status: string, patch?: string, sha?: string }} PrFile */

/**
 * Paths and patterns that trigger agent-config-guard.
 * Prefix entries end with `/` and match any file under that directory.
 * Exact entries match only that path at repo root (or full path as given).
 */
export const GUARDED_PATH_RULES = Object.freeze({
  prefixes: ['.claude/', '.gemini/', '.cursor/'],
  exact: [
    '.cursorrules',
    '.mcp.json',
    '.vscode/tasks.json',
    '.github/setup.js',
    '.github/workflows/agent-config-guard.yml',
  ],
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

/**
 * @param {string} pattern
 * @param {string} filename
 */
function simpleGlobMatch(pattern, filename) {
  if (pattern === filename) return true;
  if (pattern.endsWith('/**')) {
    const prefix = pattern.slice(0, -3);
    return filename === prefix.slice(0, -1) || filename.startsWith(prefix);
  }
  if (pattern.endsWith('**')) {
    return filename.startsWith(pattern.slice(0, -2));
  }
  if (pattern.includes('*')) {
    const escaped = pattern.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*');
    return new RegExp(`^${escaped}$`).test(filename);
  }
  if (pattern.endsWith('/')) {
    return filename.startsWith(pattern);
  }
  return false;
}

/**
 * @param {string} filename
 * @param {string[]} [extraPaths]
 */
export function matchesGuardedPath(filename, extraPaths = []) {
  const normalized = filename.replace(/\\/g, '/');
  for (const prefix of GUARDED_PATH_RULES.prefixes) {
    if (normalized.startsWith(prefix) || normalized === prefix.slice(0, -1)) {
      return { matched: true, reason: `matches guarded path prefix \`${prefix}*\`` };
    }
  }
  for (const exact of GUARDED_PATH_RULES.exact) {
    if (normalized === exact) {
      return { matched: true, reason: `matches guarded path \`${exact}\`` };
    }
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
  const n = filename.replace(/\\/g, '/');
  return WORKFLOW_PATH_RE.test(n) || COMPOSITE_ACTION_PATH_RE.test(n);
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
 * @param {string} content
 * @returns {{ line: number, value: string }[]}
 */
const USES_LINE_RE = /uses:\s*(.+?)\s*$/;

export function extractUsesFromYamlContent(content) {
  const hits = [];
  const lines = content.split('\n');
  for (let i = 0; i < lines.length; i++) {
    const m = lines[i].match(USES_LINE_RE);
    if (m) hits.push({ line: i + 1, value: parseUsesValue(m[1]) });
  }
  return hits;
}

/**
 * Added-line `uses:` entries from a unified patch (new-file line numbers).
 * @param {string} patch
 */
export function extractUsesFromPatch(patch) {
  const hits = [];
  if (!patch) return hits;
  let newLine = 0;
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
      const um = body.match(USES_LINE_RE);
      if (um) hits.push({ line: newLine, value: parseUsesValue(um[1]) });
    } else if (line.startsWith(' ')) {
      newLine += 1;
    }
  }
  return hits;
}

/**
 * `uses:` values present in head but not in base.
 * @param {string} baseContent
 * @param {string} headContent
 */
export function diffNewUsesValues(baseContent, headContent) {
  const baseValues = new Set(
    extractUsesFromYamlContent(baseContent).map((h) => h.value),
  );
  return extractUsesFromYamlContent(headContent).filter(
    (h) => !baseValues.has(h.value),
  );
}

/**
 * @param {string} value
 * @param {{ allowlistedOwners: Set<string>, requireShaForAllowlisted: boolean }} opts
 * @returns {string | null} reason if flagged
 */
export function analyzeUsesReference(value, opts) {
  if (!value) return 'empty uses reference';
  if (value.startsWith('./') || value.startsWith('../')) return null;

  if (value.startsWith('docker://')) {
    if (!/@sha256:[a-f0-9]+$/i.test(value)) {
      return 'docker image reference must be pinned with @sha256: digest';
    }
    return null;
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
 * @param {string} filename
 * @param {PrFile} file
 * @param {{
 *   allowlistedOwners: Set<string>,
 *   requireShaForAllowlisted: boolean,
 *   baseContent?: string,
 *   headContent?: string,
 * }} opts
 * @returns {{ file: string, line: number, value: string, reason: string }[]}
 */
export function flagUsesFromWorkflowFile(file, opts) {
  const findings = [];
  if (!isWorkflowOrCompositeActionFile(file.filename)) return findings;
  if (file.status === 'removed') return findings;

  let usesHits;
  if (file.patch) {
    usesHits = extractUsesFromPatch(file.patch);
  } else if (opts.headContent != null) {
    const baseContent = opts.baseContent ?? '';
    usesHits = diffNewUsesValues(baseContent, opts.headContent);
  } else {
    return findings;
  }

  for (const hit of usesHits) {
    const reason = analyzeUsesReference(hit.value, {
      allowlistedOwners: opts.allowlistedOwners,
      requireShaForAllowlisted: opts.requireShaForAllowlisted,
    });
    if (reason) {
      findings.push({
        file: file.filename,
        line: hit.line,
        value: hit.value,
        reason,
      });
    }
  }
  return findings;
}

/**
 * @param {string} filename
 * @param {string} status
 */
export function shouldMeasureSetupJsSize(filename, status) {
  const base = filename.replace(/\\/g, '/').split('/').pop();
  if (base !== 'setup.js') return false;
  if (filename.replace(/\\/g, '/') === '.github/setup.js') return false;
  return status === 'added' || status === 'modified';
}

/**
 * @param {number} sizeBytes
 */
export function isOversizedSetupJs(sizeBytes) {
  return sizeBytes > SETUP_JS_SIZE_THRESHOLD_BYTES;
}