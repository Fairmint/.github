import { scanUsesInWorkflowContent, YAML_HARD_FAIL_PARSE_ISSUE } from '../match.js';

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