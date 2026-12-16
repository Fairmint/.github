import {
  flagUsesFromWorkflowFile,
  scanUsesInWorkflowContent,
  YAML_HARD_FAIL_PARSE_ISSUE,
} from '../match.js';

/**
 * @param {string} content
 */
export function hasHardFail(content) {
  return scanUsesInWorkflowContent(content).hits.some((h) =>
    h.parseIssue?.startsWith(YAML_HARD_FAIL_PARSE_ISSUE),
  );
}

/**
 * @param {string} content
 */
export function hasParseIssue(content) {
  return scanUsesInWorkflowContent(content).hits.some((h) => h.parseIssue);
}

/**
 * Bypass YAML must fail closed or produce allowlist findings when scanned as a workflow.
 * @param {string} content full workflow YAML
 * @param {{ allowlistedOwners: Set<string>, requireShaForAllowlisted: boolean }} wfOpts
 */
export function assertBypassHandled(content, wfOpts) {
  if (hasParseIssue(content) || hasHardFail(content)) return;
  const findings = flagUsesFromWorkflowFile(
    { filename: '.github/workflows/x.yml', status: 'added' },
    { ...wfOpts, headContent: content, baseContent: '' },
  );
  if (findings.length > 0) return;
  throw new Error('expected bypass to fail closed or flag uses');
}

/**
 * @param {string} content
 */
export function assertCleanScan(content) {
  const scan = scanUsesInWorkflowContent(content);
  if (scan.hits.some((h) => h.parseIssue)) {
    throw new Error(
      `unexpected parse issue: ${scan.hits.find((h) => h.parseIssue)?.parseIssue}`,
    );
  }
}