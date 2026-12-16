/**
 * Minimal GitHub REST client using global fetch and GITHUB_TOKEN.
 */

/**
 * @param {object} run
 * @param {number} pullNumber
 * @param {string} headSha
 */
export function workflowRunMatchesPullRequest(run, pullNumber, headSha) {
  if (run.event !== 'pull_request') return false;
  if (typeof run.head_sha !== 'string') return false;
  if (run.head_sha.toLowerCase() !== headSha.toLowerCase()) return false;
  const prs = run.pull_requests;
  if (!Array.isArray(prs) || prs.length === 0) return false;
  return prs.some((p) => p.number === pullNumber);
}

/**
 * @param {object[]} runs
 * @param {number} pullNumber
 * @param {string} headSha
 * @param {string | number} workflowId
 * @returns {string | null}
 */
export function earliestPullRequestWorkflowRunCreatedAt(
  runs,
  pullNumber,
  headSha,
  workflowId,
  maxCreatedAtExclusive,
) {
  if (workflowId == null || workflowId === '') return null;
  /** @type {string | null} */
  let earliest = null;
  for (const run of runs) {
    if (String(run.workflow_id) !== String(workflowId)) continue;
    if (!workflowRunMatchesPullRequest(run, pullNumber, headSha)) continue;
    if (typeof run.created_at !== 'string') continue;
    if (maxCreatedAtExclusive && run.created_at >= maxCreatedAtExclusive) continue;
    if (!earliest || run.created_at < earliest) earliest = run.created_at;
  }
  return earliest;
}

/**
 * @param {string} token
 */
export function createGithubClient(token) {
  const apiBase = process.env.GITHUB_API_URL?.replace(/\/$/, '') || 'https://api.github.com';

  /**
   * @param {string} path
   * @param {RequestInit} [init]
   */
  async function request(path, init = {}) {
    const url = path.startsWith('http') ? path : `${apiBase}${path}`;
    const res = await fetch(url, {
      ...init,
      headers: {
        Accept: 'application/vnd.github+json',
        'X-GitHub-Api-Version': '2022-11-28',
        Authorization: `Bearer ${token}`,
        ...(init.headers || {}),
      },
    });
    if (!res.ok) {
      const body = await res.text().catch(() => '');
      const err = new Error(`GitHub API ${res.status} ${path}: ${body.slice(0, 500)}`);
      /** @type {Error & { status?: number }} */ (err).status = res.status;
      throw err;
    }
    if (res.status === 204) return null;
    return res.json();
  }

  return {
    /**
     * @param {string} owner
     * @param {string} repo
     * @param {number} pullNumber
     */
    async listPullFiles(owner, repo, pullNumber) {
      /** @type {import('./match.js').PrFile[]} */
      const all = [];
      let page = 1;
      while (true) {
        const batch = await request(
          `/repos/${owner}/${repo}/pulls/${pullNumber}/files?per_page=100&page=${page}`,
        );
        if (!Array.isArray(batch) || batch.length === 0) break;
        for (const f of batch) {
          all.push({
            filename: f.filename,
            previous_filename: f.previous_filename,
            status: f.status,
            patch: f.patch,
            sha: f.sha,
          });
        }
        if (batch.length < 100) break;
        page += 1;
      }
      return all;
    },

    /**
     * @param {string} owner
     * @param {string} repo
     * @param {string} blobSha
     */
    async getBlobSize(owner, repo, blobSha) {
      const data = await request(`/repos/${owner}/${repo}/git/blobs/${blobSha}`);
      if (!data || typeof data.size !== 'number') return null;
      return data.size;
    },

    /**
     * @param {string} owner
     * @param {string} repo
     * @param {string} path
     * @param {string} ref
     */
    async getFileContent(owner, repo, path, ref) {
      try {
        const encodedPath = path
          .split('/')
          .map((segment) => encodeURIComponent(segment))
          .join('/');
        const data = await request(
          `/repos/${owner}/${repo}/contents/${encodedPath}?ref=${encodeURIComponent(ref)}`,
        );
        if (!data || data.type !== 'file' || !data.content) return null;
        return Buffer.from(data.content, data.encoding === 'base64' ? 'base64' : 'utf8').toString('utf8');
      } catch (err) {
        if (/** @type {{ status?: number }} */ (err).status === 404) return null;
        throw err;
      }
    },

    /**
     * @param {string} owner
     * @param {string} repo
     * @param {number} issueNumber
     */
    async listTimelineEvents(owner, repo, issueNumber) {
      /** @type {object[]} */
      const all = [];
      let page = 1;
      while (true) {
        const batch = await request(
          `/repos/${owner}/${repo}/issues/${issueNumber}/timeline?per_page=100&page=${page}`,
        );
        if (!Array.isArray(batch) || batch.length === 0) break;
        all.push(...batch);
        if (batch.length < 100) break;
        page += 1;
      }
      return all;
    },

    /**
     * @param {string} owner
     * @param {string} repo
     * @param {string} username
     */
    async getCollaboratorPermission(owner, repo, username) {
      const data = await request(
        `/repos/${owner}/${repo}/collaborators/${encodeURIComponent(username)}/permission`,
      );
      return {
        role_name: data?.role_name,
        permission: data?.permission,
      };
    },

    /**
     * @param {string} owner
     * @param {string} repo
     * @param {number} issueNumber
     */
    /**
     * @param {string} owner
     * @param {string} repo
     * @param {number} pullNumber
     */
    async getPullRequest(owner, repo, pullNumber) {
      return request(`/repos/${owner}/${repo}/pulls/${pullNumber}`);
    },

    /**
     * @param {string} owner
     * @param {string} repo
     * @param {string | number} runId
     */
    async getWorkflowRun(owner, repo, runId) {
      return request(`/repos/${owner}/${repo}/actions/runs/${runId}`);
    },

    /**
     * Earliest `pull_request` workflow run for this PR, head SHA, and workflow (paginated).
     * @param {string} owner
     * @param {string} repo
     * @param {string} headSha
     * @param {number} pullNumber
     * @param {string | number} workflowId
     */
    async getEarliestPullRequestRunCreatedAtForHead(
      owner,
      repo,
      headSha,
      pullNumber,
      workflowId,
      maxCreatedAtExclusive,
    ) {
      /** @type {string | null} */
      let earliest = null;
      let page = 1;
      while (true) {
        const data = await request(
          `/repos/${owner}/${repo}/actions/runs?event=pull_request&head_sha=${encodeURIComponent(headSha)}&per_page=100&page=${page}`,
        );
        const runs = data?.workflow_runs;
        if (!Array.isArray(runs) || runs.length === 0) break;
        const pageEarliest = earliestPullRequestWorkflowRunCreatedAt(
          runs,
          pullNumber,
          headSha,
          workflowId,
          maxCreatedAtExclusive,
        );
        if (
          pageEarliest &&
          (!earliest || pageEarliest < earliest)
        ) {
          earliest = pageEarliest;
        }
        if (runs.length < 100) break;
        page += 1;
      }
      return earliest;
    },

    async listPullCommits(owner, repo, pullNumber) {
      /** @type {object[]} */
      const all = [];
      let page = 1;
      while (true) {
        const batch = await request(
          `/repos/${owner}/${repo}/pulls/${pullNumber}/commits?per_page=100&page=${page}`,
        );
        if (!Array.isArray(batch) || batch.length === 0) break;
        all.push(...batch);
        if (batch.length < 100) break;
        page += 1;
      }
      return all;
    },

    async listIssueComments(owner, repo, issueNumber) {
      /** @type {object[]} */
      const all = [];
      let page = 1;
      while (true) {
        const batch = await request(
          `/repos/${owner}/${repo}/issues/${issueNumber}/comments?per_page=100&page=${page}`,
        );
        if (!Array.isArray(batch) || batch.length === 0) break;
        all.push(...batch);
        if (batch.length < 100) break;
        page += 1;
      }
      return all;
    },

    /**
     * @param {string} owner
     * @param {string} repo
     * @param {number} issueNumber
     * @param {string} body
     */
    async createIssueComment(owner, repo, issueNumber, body) {
      await request(`/repos/${owner}/${repo}/issues/${issueNumber}/comments`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ body }),
      });
    },

    /**
     * @param {string} owner
     * @param {string} repo
     * @param {number} commentId
     * @param {string} body
     */
    async updateIssueComment(owner, repo, commentId, body) {
      await request(`/repos/${owner}/${repo}/issues/comments/${commentId}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ body }),
      });
    },

    /**
     * @param {string} owner
     * @param {string} repo
     * @param {number} issueNumber
     */
    async listLabelsOnIssue(owner, repo, issueNumber) {
      /** @type {object[]} */
      const all = [];
      let page = 1;
      while (true) {
        const batch = await request(
          `/repos/${owner}/${repo}/issues/${issueNumber}/labels?per_page=100&page=${page}`,
        );
        if (!Array.isArray(batch) || batch.length === 0) break;
        all.push(...batch);
        if (batch.length < 100) break;
        page += 1;
      }
      return all;
    },

    /**
     * @param {string} owner
     * @param {string} repo
     * @param {number} issueNumber
     * @param {string[]} labels
     */
    async addLabelsToIssue(owner, repo, issueNumber, labels) {
      await request(`/repos/${owner}/${repo}/issues/${issueNumber}/labels`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ labels }),
      });
    },

    /**
     * @param {string} owner
     * @param {string} repo
     * @param {number} issueNumber
     * @param {string} label
     */
    async removeLabelFromIssue(owner, repo, issueNumber, label) {
      await request(
        `/repos/${owner}/${repo}/issues/${issueNumber}/labels/${encodeURIComponent(label)}`,
        { method: 'DELETE' },
      );
    },

    /**
     * @param {string} owner
     * @param {string} repo
     * @param {string} name
     * @param {string} color
     * @param {string} description
     */
    async ensureLabelExists(owner, repo, name, color, description) {
      try {
        await request(`/repos/${owner}/${repo}/labels/${encodeURIComponent(name)}`);
      } catch (err) {
        if (/** @type {{ status?: number }} */ (err).status !== 404) throw err;
        try {
          await request(`/repos/${owner}/${repo}/labels`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ name, color, description }),
          });
        } catch (createErr) {
          if (/** @type {{ status?: number }} */ (createErr).status === 422) return;
          throw createErr;
        }
      }
    },
  };
}