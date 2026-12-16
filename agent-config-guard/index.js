import { readFileSync } from 'node:fs';
import { createGithubClient } from './github-api.js';
import { coreError, runGuard } from './run-guard.js';

function inputEnvKey(name) {
  return `INPUT_${name.replace(/ /g, '_').toUpperCase()}`;
}

function readInput(name, defaultValue = '') {
  return process.env[inputEnvKey(name)] ?? defaultValue;
}

function readBooleanInput(name, defaultValue) {
  const raw = readInput(name, defaultValue ? 'true' : 'false');
  return raw === 'true' || raw === '1';
}

async function main() {
  const token = readInput('github-token') || process.env.GITHUB_TOKEN;
  if (!token) {
    coreError('GITHUB_TOKEN is required');
    process.exitCode = 1;
    return;
  }

  const eventPath = process.env.GITHUB_EVENT_PATH;
  if (!eventPath) {
    coreError('GITHUB_EVENT_PATH is required');
    process.exitCode = 1;
    return;
  }

  const event = JSON.parse(readFileSync(eventPath, 'utf8'));
  const eventName = process.env.GITHUB_EVENT_NAME ?? '';
  const repository = event.repository;
  if (!repository) {
    coreError('Event is missing repository context');
    process.exitCode = 1;
    return;
  }

  const client = createGithubClient(token);
  const owner = repository.owner.login;
  const repoName = repository.name;

  /** @type {string | number | null} */
  let currentWorkflowId = null;
  const githubRunId = process.env.GITHUB_RUN_ID;
  if (githubRunId && /^\d+$/.test(githubRunId)) {
    try {
      const currentRun = await client.getWorkflowRun(owner, repoName, githubRunId);
      const workflowId = currentRun?.workflow_id;
      if (workflowId != null && workflowId !== '') {
        currentWorkflowId = workflowId;
      }
    } catch {
      currentWorkflowId = null;
    }
  }

  const deps = {
    listPullFiles: client.listPullFiles.bind(client),
    listPullCommits: client.listPullCommits.bind(client),
    getPullRequest: client.getPullRequest.bind(client),
    getEarliestPullRequestRunCreatedAtForHead:
      client.getEarliestPullRequestRunCreatedAtForHead.bind(client),
    getBlobSize: client.getBlobSize.bind(client),
    getFileContent: client.getFileContent.bind(client),
    listTimelineEvents: client.listTimelineEvents.bind(client),
    getCollaboratorPermission: client.getCollaboratorPermission.bind(client),
    listIssueComments: client.listIssueComments.bind(client),
    createIssueComment: client.createIssueComment.bind(client),
    updateIssueComment: client.updateIssueComment.bind(client),
    listLabelsOnIssue: client.listLabelsOnIssue.bind(client),
    addLabelsToIssue: client.addLabelsToIssue.bind(client),
    removeLabelFromIssue: client.removeLabelFromIssue.bind(client),
    ensureLabelExists: client.ensureLabelExists.bind(client),
  };

  const result = await runGuard({
    event,
    eventName,
    repository,
    currentWorkflowId,
    inputs: {
      extraAllowlist: readInput('extra-allowlist', ''),
      extraPaths: readInput('extra-paths', ''),
      requireShaForAllowlisted: readBooleanInput('require-sha-for-allowlisted', false),
    },
    deps,
  });

  if (result.outcome === 'skipped') return;

  if (result.outcome === 'failed' && result.error) {
    process.exitCode = 1;
    return;
  }

  if (
    result.outcome === 'fail' ||
    result.outcome === 'fail_stale'
  ) {
    process.exitCode = 1;
    coreError(
      result.outcome === 'fail_stale'
        ? 'Agent config guard failed: new commits require maintainer re-review (agent-config-reviewed was cleared).'
        : 'Agent config guard failed: flagged agent-config or workflow action changes require maintainer review.',
    );
  }
}

main().catch((err) => {
  coreError(err.stack || String(err));
  process.exitCode = 1;
});