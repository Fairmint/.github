import { appendFileSync } from 'node:fs';
import {
  ALLOWLISTED_ACTION_OWNERS,
  flagPathsFromFile,
  flagLocalActionUsesInWorkflow,
  flagUsesFromWorkflowFile,
  isOversizedSetupJs,
  isWorkflowOrCompositeActionFile,
  shouldMeasureSetupJsSize,
} from './match.js';

export const OVERRIDE_LABEL = 'agent-config-reviewed';
export const CHANGE_LABEL = 'agent-config-change';
export const COMMENT_MARKER = '<!-- agent-config-guard -->';
export const GUARD_BOT_LOGIN = 'github-actions[bot]';
export const MAX_PR_FILES = 3000;
export const GITHUB_ISSUE_COMMENT_MAX_CHARS = 65536;
export const COMMENT_TRUNCATION_NOTE =
  '\n\n… _Comment truncated (GitHub 65,536 character limit). See the **job summary** for the full findings list._';
export const WEB_FLOW_COMMITTER_LOGIN = 'web-flow';

/**
 * @param {string} message
 */
export function coreWarning(message) {
  const escaped = message.replace(/\r?\n/g, '%0A');
  console.log(`::warning::${escaped}`);
}

/**
 * @param {string} message
 */
export function coreError(message) {
  const escaped = message.replace(/\r?\n/g, '%0A');
  console.log(`::error::${escaped}`);
}

/**
 * @param {string} name
 * @param {string} value
 */
export function setOutput(name, value) {
  const file = process.env.GITHUB_OUTPUT;
  if (!file) return;
  const safe = String(value).replace(/\n/g, '%0A');
  appendFileSync(file, `${name}=${safe}\n`);
}

/**
 * @param {string} markdown
 */
export function writeStepSummary(markdown) {
  const file = process.env.GITHUB_STEP_SUMMARY;
  if (file) appendFileSync(file, `${markdown}\n`);
}

/**
 * Plain-text sanitizer for summary lines (not inside code spans).
 * @param {string} text
 */
export function escapeMarkdownInline(text) {
  let s = String(text).replace(/[\r\n\u2028\u2029]/g, ' ');
  s = s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  s = s.replace(/<!--/g, '&lt;!--').replace(/-->/g, '--&gt;');
  s = s.replace(/\\/g, '\\\\');
  s = s.replace(/([*_#[\]|()`])/g, '\\$1');
  return s;
}

/**
 * Wrap a path or identifier in a padded double-backtick code span (safe with inner backticks).
 * @param {string} text
 */
/**
 * Code span for paths/identifiers: HTML-safe, no markdown-char backslash escaping.
 * @param {string} text
 */
export function markdownPathCodeSpan(text) {
  let inner = String(text).replace(/[\r\n\u2028\u2029]/g, ' ');
  inner = inner.replace(/<!--/g, '&lt;!--').replace(/-->/g, '--&gt;');
  let maxRun = 0;
  for (const m of inner.matchAll(/`+/g)) {
    maxRun = Math.max(maxRun, m[0].length);
  }
  const fence = '`'.repeat(Math.max(2, maxRun + 1));
  return `${fence} ${inner} ${fence}`;
}

export function markdownCodeSpan(text) {
  return markdownPathCodeSpan(text);
}

/**
 * @param {string} raw
 * @returns {string[]}
 */
export function parseCsvInput(raw) {
  if (!raw || !raw.trim()) return [];
  return raw.split(',').map((s) => s.trim()).filter(Boolean);
}

/**
 * @param {string[]} extraAllowlist
 */
export function buildAllowlistedOwners(extraAllowlist) {
  const owners = new Set(
    ALLOWLISTED_ACTION_OWNERS.map((o) => o.toLowerCase()),
  );
  for (const o of extraAllowlist) owners.add(o.toLowerCase());
  return owners;
}

/**
 * @typedef {{
 *   message: string,
 *   filename?: string,
 *   line?: number,
 *   value?: string,
 * }} Finding
 */

/**
 * @param {import('./match.js').PrFile[]} files
 * @param {{
 *   extraPaths: string[],
 *   allowlistedOwners: Set<string>,
 *   requireShaForAllowlisted: boolean,
 *   getBlobSize: (path: string, blobSha: string) => Promise<number | null>,
 *   getFileContent: (path: string, ref: 'base' | 'head') => Promise<string | null>,
 *   baseSha: string,
 *   headSha: string,
 * }} ctx
 * @returns {Promise<Finding[]>}
 */
export async function collectFindings(files, ctx) {
  /** @type {Finding[]} */
  const findings = [];

  for (const file of files) {
    for (const hit of flagPathsFromFile(file, ctx.extraPaths)) {
      findings.push({
        message: hit.reason,
        filename: hit.filename,
      });
    }

    if (shouldMeasureSetupJsSize(file.filename, file.status) && file.sha) {
      const size = await ctx.getBlobSize(file.filename, file.sha);
      if (size != null && isOversizedSetupJs(size)) {
        findings.push({
          message: `added/modified setup.js larger than 500 KB (${size} bytes)`,
          filename: file.filename,
        });
      }
    }
  }

  for (const file of files) {
    if (!isWorkflowOrCompositeActionFile(file.filename)) continue;
    if (file.status === 'removed') continue;

    const wfOpts = {
      allowlistedOwners: ctx.allowlistedOwners,
      requireShaForAllowlisted: ctx.requireShaForAllowlisted,
    };

    const usePreviousFilenameAsBase =
      file.status === 'renamed' &&
      file.previous_filename != null &&
      isWorkflowOrCompositeActionFile(file.previous_filename);

    const [baseContent, headContent] = await Promise.all([
      usePreviousFilenameAsBase
        ? ctx.getFileContent(file.previous_filename, 'base')
        : file.status === 'renamed' && file.previous_filename
          ? Promise.resolve('')
          : ctx.getFileContent(file.filename, 'base'),
      ctx.getFileContent(file.filename, 'head'),
    ]);
    const useFindings = flagUsesFromWorkflowFile(file, {
      ...wfOpts,
      baseContent: baseContent ?? '',
      headContent,
    });

    for (const u of useFindings) {
      findings.push({
        message: `${u.file}:${u.line} → ${escapeMarkdownInline(u.value)} (${u.reason})`,
        filename: u.file,
        line: u.line,
        value: u.value,
      });
    }

    const localFindings = await flagLocalActionUsesInWorkflow(
      file,
      headContent,
      files,
      async (manifestPath) => (await ctx.getFileContent(manifestPath, 'head')) != null,
    );
    for (const u of localFindings) {
      findings.push({
        message: `${u.file}:${u.line} → ${escapeMarkdownInline(u.value)} (${u.reason})`,
        filename: u.file,
        line: u.line,
        value: u.value,
      });
    }
  }

  return dedupeFindings(findings);
}

/**
 * @param {Finding[]} findings
 */
function dedupeFindings(findings) {
  const seen = new Set();
  return findings.filter((f) => {
    const key = `${f.filename ?? ''}|${f.line ?? ''}|${f.message}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

/**
 * @param {object[]} commits
 * @param {string | undefined} prAuthorLogin
 * @param {number | undefined} totalCommitsOnPullRequest `pull_request.commits`
 * @returns {{ ok: true, contributorLogins: Set<string> } | { ok: false, reason: string }}
 */
export function verifyPullCommitsForOverride(
  commits,
  prAuthorLogin,
  totalCommitsOnPullRequest,
) {
  if (
    typeof totalCommitsOnPullRequest === 'number' &&
    commits.length < totalCommitsOnPullRequest
  ) {
    return { ok: false, reason: 'commits_truncated' };
  }

  const contributorLogins = new Set();
  if (prAuthorLogin) contributorLogins.add(prAuthorLogin);

  for (const c of commits) {
    const authorLogin = c.author?.login;
    const committerLogin = c.committer?.login;

    if (typeof authorLogin !== 'string' || !authorLogin) {
      return { ok: false, reason: 'unlinked_author' };
    }
    if (typeof committerLogin !== 'string' || !committerLogin) {
      return { ok: false, reason: 'unlinked_committer' };
    }

    contributorLogins.add(authorLogin);
    if (committerLogin !== WEB_FLOW_COMMITTER_LOGIN) {
      contributorLogins.add(committerLogin);
    }
  }

  return { ok: true, contributorLogins };
}

/**
 * @param {object[]} commits
 * @param {string | undefined} prAuthorLogin
 * @deprecated Use {@link verifyPullCommitsForOverride}; assumes commits are already verified.
 */
export function collectContributorLoginsFromCommits(commits, prAuthorLogin) {
  const verified = verifyPullCommitsForOverride(commits, prAuthorLogin, commits.length);
  if (!verified.ok) return new Set(prAuthorLogin ? [prAuthorLogin] : []);
  return verified.contributorLogins;
}

/**
 * @param {number} listedCount
 * @param {number | undefined} changedFiles
 */
export function isPullFileListTruncated(listedCount, changedFiles) {
  if (typeof changedFiles === 'number' && changedFiles > MAX_PR_FILES) return true;
  if (typeof changedFiles === 'number' && listedCount < changedFiles) return true;
  return false;
}

/**
 * @param {Finding[]} findings
 */
/**
 * @param {Finding[]} findings
 * @param {{ truncatedCount?: number }} [opts]
 */
function buildFindingsCommentBody(findings, opts = {}) {
  const truncatedCount = opts.truncatedCount ?? 0;
  if (findings.length === 0 && truncatedCount === 0) {
    return `${COMMENT_MARKER}
### Agent config guard

No agent-config or high-risk workflow changes detected in this PR.`;
  }

  const list = findings
    .map((f) => {
      const path = f.filename ?? '?';
      const line = f.line ? `:${f.line}` : '';
      return `- ${markdownPathCodeSpan(`${path}${line}`)} — ${escapeMarkdownInline(f.message)}`;
    })
    .join('\n');

  const truncateLine =
    truncatedCount > 0
      ? `\n\n_…and ${truncatedCount} more flagged item(s) omitted from this comment (see job summary)._`
      : '';

  return `${COMMENT_MARKER}
### Agent config guard — review required

This PR touches files that can make AI agents or editors **run code automatically**, or changes third-party GitHub Actions references.

**Flagged items:**
${list}${truncateLine}

**What to review**
- Session-start hooks (e.g. \`.cursor/environment.json\`, \`.claude/settings.json\`, \`.gemini/settings.json\`)
- Always-applied rules that shell out (e.g. \`.cursor/rules/*.mdc\`)
- VS Code \`tasks.json\` configured to run on folder open
- Large \`setup.js\` loaders (e.g. \`node .github/setup.js\`)
- Unpinned or non-allowlisted \`uses:\` action references in workflows

**Override:** A maintainer who did **not** author or commit on this PR must add the \`${OVERRIDE_LABEL}\` label **after** the current head commit was first seen on GitHub (workflow run \`created_at\`). New pushes change the head SHA and invalidate an existing override until a maintainer labels again.`;
}

/**
 * @param {string} body
 */
export function truncateIssueCommentBody(body) {
  if (body.length <= GITHUB_ISSUE_COMMENT_MAX_CHARS) return body;
  return `${body.slice(0, GITHUB_ISSUE_COMMENT_MAX_CHARS - COMMENT_TRUNCATION_NOTE.length)}${COMMENT_TRUNCATION_NOTE}`;
}

/**
 * @param {Finding[]} findings
 */
export function formatFindingsForComment(findings) {
  if (findings.length === 0) {
    return buildFindingsCommentBody(findings);
  }

  for (let count = findings.length; count >= 0; count -= 1) {
    const omitted = findings.length - count;
    const body = buildFindingsCommentBody(findings.slice(0, count), {
      truncatedCount: omitted > 0 ? omitted : 0,
    });
    if (body.length <= GITHUB_ISSUE_COMMENT_MAX_CHARS) return body;
  }
  return buildFindingsCommentBody([], { truncatedCount: findings.length });
}

/**
 * @param {{
 *   actorLogin: string,
 *   contributorLogins: Set<string>,
 *   role_name?: string,
 *   permission?: string,
 * }} perm
 */
export function isValidOverridePermission(perm) {
  if (perm.contributorLogins.has(perm.actorLogin)) return false;
  const role = perm.role_name?.toLowerCase();
  if (role === 'admin' || role === 'maintain') return true;
  if (perm.permission === 'admin') return true;
  return false;
}

/**
 * @param {object} event
 */
export function getPullRequestFromEvent(event) {
  if (event.pull_request) return event.pull_request;
  return null;
}

/**
 * @typedef {{
 *   listPullFiles: (owner: string, repo: string, pullNumber: number) => Promise<import('./match.js').PrFile[]>,
 *   listPullCommits: (owner: string, repo: string, pullNumber: number) => Promise<object[]>,
 *   getBlobSize: (owner: string, repo: string, blobSha: string) => Promise<number | null>,
 *   getFileContent: (owner: string, repo: string, path: string, ref: string) => Promise<string | null>,
 *   listTimelineEvents: (owner: string, repo: string, issueNumber: number) => Promise<object[]>,
 *   getCollaboratorPermission: (owner: string, repo: string, username: string) => Promise<{ role_name?: string, permission?: string }>,
 *   listIssueComments: (owner: string, repo: string, issueNumber: number) => Promise<{ id: number, body?: string, user?: { login?: string } }[]>,
 *   createIssueComment: (owner: string, repo: string, issueNumber: number, body: string) => Promise<void>,
 *   updateIssueComment: (owner: string, repo: string, commentId: number, body: string) => Promise<void>,
 *   listLabelsOnIssue: (owner: string, repo: string, issueNumber: number) => Promise<{ name: string }[]>,
 *   addLabelsToIssue: (owner: string, repo: string, issueNumber: number, labels: string[]) => Promise<void>,
 *   removeLabelFromIssue: (owner: string, repo: string, issueNumber: number, label: string) => Promise<void>,
 *   ensureLabelExists: (owner: string, repo: string, name: string, color: string, description: string) => Promise<void>,
 *   getPullRequest: (owner: string, repo: string, pullNumber: number) => Promise<object>,
 *   getEarliestPullRequestRunCreatedAtForHead: (
 *     owner: string,
 *     repo: string,
 *     headSha: string,
 *     pullNumber: number,
 *     workflowId: string | number,
 *   ) => Promise<string | null>,
 * }} GuardDeps
 */

/**
 * @param {{
 *   event: object,
 *   eventName: string,
 *   repository: { owner: { login: string }, name: string },
 *   inputs: { extraAllowlist: string, extraPaths: string, requireShaForAllowlisted: boolean },
 *   deps: GuardDeps,
 *   currentWorkflowId?: string | number | null,
 * }} options
 */
/**
 * @param {object} pr
 * @param {{ owner: { login: string }, name: string, full_name?: string }} repository
 */
export function isForkPullRequest(pr, repository) {
  const headFull = pr.head?.repo?.full_name;
  const repoFull =
    repository.full_name ?? `${repository.owner.login}/${repository.name}`;
  if (!headFull) return true;
  return headFull !== repoFull;
}

export async function runGuard(options) {
  const { event, eventName, repository, inputs, deps, currentWorkflowId } = options;
  const pr = getPullRequestFromEvent(event);
  if (!pr) {
    writeStepSummary('### Agent config guard\n\nSkipped: not a `pull_request` event.');
    return { outcome: 'skipped', findings: [] };
  }

  const owner = repository.owner.login;
  const repo = repository.name;
  const prNumber = pr.number;
  const headSha = pr.head?.sha;
  const baseSha = pr.base?.sha;
  const changedFiles = pr.changed_files;

  let livePr;
  try {
    livePr = await deps.getPullRequest(owner, repo, prNumber);
  } catch (err) {
    const msg = `Could not fetch pull request for head verification: ${err.message}`;
    coreError(msg);
    writeStepSummary(`### Agent config guard\n\n${msg}`);
    return { outcome: 'failed', findings: [], error: msg };
  }
  const liveHeadSha = livePr?.head?.sha;
  if (
    !headSha ||
    !liveHeadSha ||
    headSha.toLowerCase() !== liveHeadSha.toLowerCase()
  ) {
    const msg =
      'Event head SHA does not match the live pull request head; refusing to scan (fail closed).';
    coreError(msg);
    writeStepSummary(`### Agent config guard\n\n${msg}`);
    return { outcome: 'failed', findings: [], error: msg };
  }

  const extraPaths = parseCsvInput(inputs.extraPaths);
  const extraAllowlist = parseCsvInput(inputs.extraAllowlist);
  const allowlistedOwners = buildAllowlistedOwners(extraAllowlist);
  const requireShaForAllowlisted = inputs.requireShaForAllowlisted;

  let files;
  try {
    files = await deps.listPullFiles(owner, repo, prNumber);
  } catch (err) {
    coreError(`Failed to list pull request files: ${err.message}`);
    throw err;
  }

  if (isPullFileListTruncated(files.length, changedFiles)) {
    const msg = `PR file list is incomplete or too large (listed ${files.length}, changed_files ${changedFiles ?? '?'}); cannot verify safely.`;
    coreError(msg);
    writeStepSummary(`### Agent config guard\n\n${msg}`);
    return { outcome: 'failed', findings: [], error: msg };
  }

  const findings = await collectFindings(files, {
    extraPaths,
    allowlistedOwners,
    requireShaForAllowlisted,
    baseSha,
    headSha,
    getBlobSize: async (path, blobSha) =>
      deps.getBlobSize(owner, repo, blobSha),
    getFileContent: async (path, which) => {
      const ref = which === 'head' ? headSha : baseSha;
      if (!ref) return null;
      return deps.getFileContent(owner, repo, path, ref);
    },
  });

  const shouldClearOverrideLabel =
    eventName === 'pull_request' &&
    (event.action === 'synchronize' || event.action === 'reopened');
  if (shouldClearOverrideLabel) {
    const removalError = await tryClearStaleOverrideLabel(
      deps,
      owner,
      repo,
      prNumber,
      event.action,
    );
    if (removalError) {
      coreError(removalError);
      writeStepSummary(`### Agent config guard\n\n${removalError}`);
      return { outcome: 'failed', findings, error: removalError };
    }
  }

  const labelsOnIssue = await safeListLabels(deps, owner, repo, prNumber);
  const hasChangeLabel = labelsOnIssue.some((l) => l.name === CHANGE_LABEL);
  const hasOverrideLabel = labelsOnIssue.some((l) => l.name === OVERRIDE_LABEL);

  const commentBody = formatFindingsForComment(findings);
  await safeUpsertComment(deps, owner, repo, prNumber, commentBody, findings.length === 0);

  let override = { valid: false };
  if (findings.length > 0 && hasOverrideLabel) {
    override = await evaluateOverride(deps, owner, repo, pr, {
      hasOverrideLabel: true,
      headSha,
      eventName,
      eventAction: event.action,
      eventLabelName: event.label?.name,
      senderLogin: event.sender?.login,
      repository,
      currentWorkflowId,
    });
  }

  if (findings.length > 0) {
    await safeEnsureAndSetLabel(
      deps,
      owner,
      repo,
      prNumber,
      CHANGE_LABEL,
      'd93f0b',
      'PR touches agent auto-run or workflow action config',
    );
  } else {
    await safeRemoveLabel(deps, owner, repo, prNumber, CHANGE_LABEL);
  }

  const summaryParts = ['### Agent config guard', ''];
  if (findings.length === 0) {
    summaryParts.push('**Result:** pass — no flagged files.');
  } else if (override.valid) {
    summaryParts.push(
      `**Result:** pass with override — flagged ${findings.length} item(s).`,
      '',
      `Override by ${markdownCodeSpan(override.by ?? '')} (${escapeMarkdownInline(override.role ?? override.permission ?? 'maintainer')}) for head ${markdownCodeSpan(override.sha ?? headSha ?? '')}.`,
    );
  } else {
    summaryParts.push(
      `**Result:** fail — ${findings.length} flagged item(s).`,
      '',
      'Add maintainer review and the `agent-config-reviewed` label to override.',
    );
  }
  if (findings.length > 0) {
    summaryParts.push('', '**Findings:**');
    for (const f of findings) {
      summaryParts.push(
        `- ${escapeMarkdownInline(f.filename ?? '?')} — ${escapeMarkdownInline(f.message)}`,
      );
    }
  }
  if (findings.length > 0 && hasOverrideLabel && !override.valid) {
    summaryParts.push(
      '',
      '_Override label is present but not valid: label predates the current head commit, actor is not eligible, or required GitHub API data (timeline / Actions runs) was unavailable._',
    );
  }
  writeStepSummary(summaryParts.join('\n'));

  setOutput('flagged', findings.length > 0 ? 'true' : 'false');
  setOutput('finding-count', String(findings.length));

  if (findings.length === 0) {
    return { outcome: 'pass', findings: [] };
  }
  if (override.valid) {
    return { outcome: 'pass_override', findings, override };
  }
  return { outcome: 'fail', findings };
}

/**
 * @param {GuardDeps} deps
 * @param {string} owner
 * @param {string} repo
 * @param {object} pr
 * @param {string} actorLogin
 */
export async function validateOverrideActor(deps, owner, repo, pr, actorLogin) {
  if (!actorLogin) return { valid: false, reason: 'no_actor' };

  let commits;
  try {
    commits = await deps.listPullCommits(owner, repo, pr.number);
  } catch (err) {
    coreWarning(`Could not list PR commits for override: ${err.message}`);
    return { valid: false, reason: 'commits' };
  }

  const commitCheck = verifyPullCommitsForOverride(
    commits,
    pr.user?.login,
    pr.commits,
  );
  if (!commitCheck.ok) {
    return { valid: false, reason: commitCheck.reason };
  }
  const contributorLogins = commitCheck.contributorLogins;

  if (contributorLogins.has(actorLogin)) {
    return { valid: false, reason: 'contributor' };
  }

  let perm;
  try {
    perm = await deps.getCollaboratorPermission(owner, repo, actorLogin);
  } catch (err) {
    coreWarning(`Could not read permission for @${actorLogin}: ${err.message}`);
    return { valid: false, reason: 'permission' };
  }

  const ok = isValidOverridePermission({
    actorLogin,
    contributorLogins,
    role_name: perm.role_name,
    permission: perm.permission,
  });
  if (!ok) return { valid: false, reason: 'permission' };

  return {
    valid: true,
    by: actorLogin,
    role: perm.role_name,
    permission: perm.permission,
  };
}

/**
 * @param {string | null | undefined} isoA
 * @param {string | null | undefined} isoB
 */
export function isIsoAfter(isoA, isoB) {
  if (!isoA || !isoB) return false;
  return isoA > isoB;
}

/**
 * @param {object[]} events
 */
export function findLatestOverrideLabelEvent(events) {
  for (let i = events.length - 1; i >= 0; i--) {
    const ev = events[i];
    if (ev.event === 'labeled' && ev.label?.name === OVERRIDE_LABEL) return ev;
  }
  return undefined;
}

/**
 * @param {object[]} events
 * @param {string} eventType
 * @returns {{ ok: true, latest: string | null } | { ok: false }}
 */
export function timelineEventLatestCreatedAt(events, eventType) {
  /** @type {string | null} */
  let latest = null;
  for (const ev of events) {
    if (ev.event !== eventType) continue;
    if (typeof ev.created_at !== 'string' || ev.created_at.length === 0) {
      return { ok: false };
    }
    if (!latest || ev.created_at > latest) latest = ev.created_at;
  }
  return { ok: true, latest };
}

/**
 * @param {object[]} events
 * @returns {{ ok: true, latest: string | null } | { ok: false }}
 */
export function headRefForcePushTimelineFloor(events) {
  return timelineEventLatestCreatedAt(events, 'head_ref_force_pushed');
}

/**
 * @param {object[]} events
 * @returns {{ ok: true, latest: string | null } | { ok: false }}
 */
export function reopenedTimelineFloor(events) {
  return timelineEventLatestCreatedAt(events, 'reopened');
}

/**
 * @param {object[]} events
 * @returns {string | null}
 */
export function findLatestHeadRefForcePushedCreatedAt(events) {
  const result = headRefForcePushTimelineFloor(events);
  return result.ok ? result.latest : null;
}

/**
 * @param {string} earliestRunCreatedAt
 * @param {...(string | null | undefined)} otherIsoTimestamps
 */
export function computeHeadActivityFloor(earliestRunCreatedAt, ...otherIsoTimestamps) {
  /** @type {string[]} */
  const candidates = [];
  if (earliestRunCreatedAt) candidates.push(earliestRunCreatedAt);
  for (const iso of otherIsoTimestamps) {
    if (iso) candidates.push(iso);
  }
  if (candidates.length === 0) return null;
  return candidates.reduce((max, iso) => (iso > max ? iso : max));
}

/**
 * @param {GuardDeps} deps
 * @param {string} owner
 * @param {string} repo
 * @param {object} pr
 * @param {{
 *   hasOverrideLabel?: boolean,
 *   headSha?: string,
 *   eventName?: string,
 *   eventAction?: string,
 *   eventLabelName?: string,
 *   senderLogin?: string,
 *   repository?: { owner: { login: string }, name: string, full_name?: string },
 *   currentWorkflowId?: string | number | null,
 * }} [options]
 */
export async function evaluateOverride(deps, owner, repo, pr, options = {}) {
  if (options.hasOverrideLabel === false) return { valid: false };
  if (options.repository && isForkPullRequest(pr, options.repository)) {
    return { valid: false, reason: 'fork' };
  }
  const headSha = (options.headSha ?? pr.head?.sha)?.toLowerCase();
  if (!headSha) return { valid: false, reason: 'no_head' };

  const isOverrideLabelEvent =
    options.eventName === 'pull_request' &&
    options.eventAction === 'labeled' &&
    options.eventLabelName === OVERRIDE_LABEL;

  if (isOverrideLabelEvent && options.senderLogin) {
    let fresh;
    try {
      fresh = await deps.getPullRequest(owner, repo, pr.number);
    } catch (err) {
      coreWarning(`Could not re-fetch pull request for override: ${err.message}`);
      return { valid: false, reason: 'pull' };
    }
    const freshSha = fresh?.head?.sha?.toLowerCase();
    if (!freshSha || freshSha !== headSha) {
      return { valid: false, reason: 'head_mismatch' };
    }

    let labelsNow;
    try {
      labelsNow = await deps.listLabelsOnIssue(owner, repo, pr.number);
    } catch (err) {
      coreWarning(`Could not list labels for override: ${err.message}`);
      return { valid: false, reason: 'label' };
    }
    if (!labelsNow.some((l) => l.name === OVERRIDE_LABEL)) {
      return { valid: false, reason: 'no_label' };
    }

    const actorCheck = await validateOverrideActor(
      deps,
      owner,
      repo,
      pr,
      options.senderLogin,
    );
    if (!actorCheck.valid) return { valid: false, reason: actorCheck.reason ?? 'invalid' };

    let labelTimelineEvents;
    try {
      labelTimelineEvents = await deps.listTimelineEvents(owner, repo, pr.number);
    } catch (err) {
      coreWarning(`Could not read issue timeline for override: ${err.message}`);
      return { valid: false, reason: 'timeline' };
    }
    const latestLabelOnLabeledPath = findLatestOverrideLabelEvent(labelTimelineEvents);
    if (
      !latestLabelOnLabeledPath ||
      latestLabelOnLabeledPath.actor?.login !== options.senderLogin
    ) {
      return { valid: false, reason: 'label_sender_mismatch' };
    }

    return {
      valid: true,
      by: options.senderLogin,
      sha: headSha,
      role: actorCheck.role,
      permission: actorCheck.permission,
    };
  }

  let events;
  try {
    events = await deps.listTimelineEvents(owner, repo, pr.number);
  } catch (err) {
    coreWarning(`Could not read issue timeline for override: ${err.message}`);
    return { valid: false, reason: 'timeline' };
  }

  const latestLabel = findLatestOverrideLabelEvent(events);
  const labelActor = latestLabel?.actor?.login;
  const labelAt = latestLabel?.created_at;
  if (!labelActor || !labelAt) return { valid: false, reason: 'no_label_event' };

  const actorCheck = await validateOverrideActor(deps, owner, repo, pr, labelActor);
  if (!actorCheck.valid) return { valid: false, reason: actorCheck.reason ?? 'invalid' };

  const workflowId = options.currentWorkflowId;
  if (workflowId == null || workflowId === '') {
    return { valid: false, reason: 'workflow' };
  }

  let earliestRun;
  try {
    earliestRun = await deps.getEarliestPullRequestRunCreatedAtForHead(
      owner,
      repo,
      headSha,
      pr.number,
      workflowId,
    );
  } catch (err) {
    coreWarning(`Could not list workflow runs for head SHA: ${err.message}`);
    return { valid: false, reason: 'runs' };
  }
  if (!earliestRun) return { valid: false, reason: 'runs' };

  const forcePushFloor = headRefForcePushTimelineFloor(events);
  if (!forcePushFloor.ok) {
    return { valid: false, reason: 'force_push_timeline' };
  }

  const reopenedFloor = reopenedTimelineFloor(events);
  if (!reopenedFloor.ok) {
    return { valid: false, reason: 'reopened_timeline' };
  }

  const headFirstSeen = computeHeadActivityFloor(
    earliestRun,
    forcePushFloor.latest,
    reopenedFloor.latest,
  );

  if (!headFirstSeen) {
    return { valid: false, reason: 'stale' };
  }

  if (!isIsoAfter(labelAt, headFirstSeen)) {
    return { valid: false, reason: 'stale' };
  }

  return {
    valid: true,
    by: labelActor,
    sha: headSha,
    role: actorCheck.role,
    permission: actorCheck.permission,
  };
}

/**
 * @param {{ id: number, body?: string, user?: { login?: string } }} comment
 */
export function isGuardOwnedComment(comment) {
  if (!comment.body?.includes(COMMENT_MARKER)) return false;
  const login = comment.user?.login;
  return login === GUARD_BOT_LOGIN || login === 'github-actions[bot]';
}

/**
 * @param {GuardDeps} deps
 * @param {string} owner
 * @param {string} repo
 * @param {number} issueNumber
 */
async function safeListLabels(deps, owner, repo, issueNumber) {
  try {
    return await deps.listLabelsOnIssue(owner, repo, issueNumber);
  } catch (err) {
    if (isPermissionError(err)) {
      coreWarning(`Cannot list labels (fork PR or read-only token): ${err.message}`);
      return [];
    }
    throw err;
  }
}

/**
 * @param {GuardDeps} deps
 * @param {string} owner
 * @param {string} repo
 * @param {number} issueNumber
 * @param {string} body
 * @param {boolean} nothingFlagged
 */
/**
 * @returns {Promise<boolean>} whether a comment was created or updated
 */
async function safeUpsertComment(deps, owner, repo, issueNumber, body, nothingFlagged) {
  try {
    const comments = await deps.listIssueComments(owner, repo, issueNumber);
    const existing = comments.find((c) => isGuardOwnedComment(c));
    if (existing) {
      await deps.updateIssueComment(owner, repo, existing.id, body);
      return true;
    }
    if (!nothingFlagged) {
      await deps.createIssueComment(owner, repo, issueNumber, body);
      return true;
    }
    return false;
  } catch (err) {
    if (isPermissionError(err)) {
      coreWarning(`Cannot post or update PR comment (typical on fork PRs): ${err.message}`);
      return false;
    }
    throw err;
  }
}

/**
 * @param {GuardDeps} deps
 * @param {string} owner
 * @param {string} repo
 * @param {number} issueNumber
 * @param {string} name
 * @param {string} color
 * @param {string} description
 */
async function safeEnsureAndSetLabel(deps, owner, repo, issueNumber, name, color, description) {
  try {
    await deps.ensureLabelExists(owner, repo, name, color, description);
    const labels = await deps.listLabelsOnIssue(owner, repo, issueNumber);
    if (!labels.some((l) => l.name === name)) {
      await deps.addLabelsToIssue(owner, repo, issueNumber, [name]);
    }
  } catch (err) {
    if (isPermissionError(err)) {
      coreWarning(`Cannot add label \`${name}\` (typical on fork PRs): ${err.message}`);
      return;
    }
    throw err;
  }
}

/**
 * @param {GuardDeps} deps
 * @param {string} owner
 * @param {string} repo
 * @param {number} issueNumber
 * @param {string} name
 */
async function safeRemoveLabel(deps, owner, repo, issueNumber, name) {
  try {
    await deps.removeLabelFromIssue(owner, repo, issueNumber, name);
  } catch (err) {
    if (isPermissionError(err)) {
      coreWarning(`Cannot remove label \`${name}\` (typical on fork PRs): ${err.message}`);
      return;
    }
    if (err.status === 404) return;
    throw err;
  }
}

/**
 * @param {unknown} err
 */
function isPermissionError(err) {
  const status = /** @type {{ status?: number }} */ (err).status;
  return status === 403 || status === 401;
}

export function isNotFoundError(err) {
  return /** @type {{ status?: number }} */ (err).status === 404;
}

/**
 * @param {GuardDeps} deps
 * @param {string} owner
 * @param {string} repo
 * @param {number} issueNumber
 * @param {string} eventAction `synchronize` or `reopened`
 * @returns {Promise<string | null>} error message when removal failed, else null
 */
export async function tryClearStaleOverrideLabel(
  deps,
  owner,
  repo,
  issueNumber,
  eventAction,
) {
  let labels;
  try {
    labels = await deps.listLabelsOnIssue(owner, repo, issueNumber);
  } catch (err) {
    return `Could not list labels before clearing ${OVERRIDE_LABEL}: ${err.message}`;
  }
  if (!labels.some((l) => l.name === OVERRIDE_LABEL)) {
    return null;
  }

  const onAction = eventAction === 'reopened' ? 'reopened' : 'synchronize';
  try {
    await deps.removeLabelFromIssue(owner, repo, issueNumber, OVERRIDE_LABEL);
    return null;
  } catch (err) {
    if (isNotFoundError(err)) return null;
    if (isPermissionError(err)) {
      return `Could not remove stale ${OVERRIDE_LABEL} label on ${onAction} (insufficient permissions).`;
    }
    return `Could not remove stale ${OVERRIDE_LABEL} label on ${onAction}: ${err.message}`;
  }
}