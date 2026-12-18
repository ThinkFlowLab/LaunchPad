import { TaskError } from '../agent/common.js';
import type { GitCache } from '../agent/git-cache.js';
import type { GitHub } from '../github/client.js';
import { isWorkflowFilePath } from './schedule-guard-parser.js';

const MAX_WORKFLOW_FILES = 200;
const MAX_WORKFLOW_FILE_BYTES = 512 * 1024;
const MAX_WORKFLOW_STATE_PAGES = 3;

// A read of workflow states that GitHub answers with an error leaves the stored states as they were.
const WORKFLOW_STATE_READ_FAILURE = /^github_(?:http_\d+|permission_\d+|unavailable|invalid_response)$/;

// Workflow states read from GitHub, keyed by lower-cased path. Only a complete listing shows that a stored workflow
// missing from it is gone from GitHub.
export type WorkflowStateListing = { states: Map<string, WorkflowGitHubState>; complete: boolean };

/** A workflow's state as GitHub's Actions API reports it, with the workflow's `updated_at` there. */
export interface WorkflowGitHubState {
  state: string;
  updated_at: string | null;
}

/** The state in a workflow object of GitHub's Actions API, or null when it has none. */
export function githubWorkflowState(workflow: unknown): WorkflowGitHubState | null {
  const wf = workflow as { state?: unknown; updated_at?: unknown } | null;
  if (!wf || typeof wf.state !== 'string' || !wf.state) return null;
  const at = typeof wf.updated_at === 'string' ? Date.parse(wf.updated_at) : NaN;
  return { state: wf.state, updated_at: Number.isFinite(at) ? new Date(at).toISOString() : null };
}

/**
 * Every workflow's state on GitHub (`GET /actions/workflows`, one page of 100 for most repositories), keyed by
 * lower-cased path. Null when GitHub answers with an error: the stored states then stay as they were. The listing is
 * complete only when it reached its end (a short page, or a numeric `total_count` it covers). One cut off after
 * MAX_WORKFLOW_STATE_PAGES updates the workflows it lists and leaves the stored states of the others alone; their
 * dispatches still get the live check.
 */
export async function readWorkflowStates(github: GitHub): Promise<WorkflowStateListing | null> {
  const states = new Map<string, WorkflowGitHubState>();
  try {
    for (let page = 1; page <= MAX_WORKFLOW_STATE_PAGES; page++) {
      const listing = await github.request('GET', github.path(`/actions/workflows?per_page=100&page=${page}`), undefined, true);
      if (!listing) return null;
      const items: unknown[] = Array.isArray(listing.workflows) ? listing.workflows : [];
      for (const item of items) {
        const path = (item as { path?: unknown } | null)?.path;
        const state = githubWorkflowState(item);
        if (typeof path === 'string' && path && state) states.set(path.toLowerCase(), state);
      }
      const total = listing.total_count;
      if (items.length < 100 || (typeof total === 'number' && page * 100 >= total)) return { states, complete: true };
    }
  } catch (error) {
    if (error instanceof TaskError && WORKFLOW_STATE_READ_FAILURE.test(error.code)) return null;
    throw error;
  }
  return { states, complete: false };
}

/** One workflow's state on GitHub right now; undefined when GitHub does not know the workflow file. */
export async function liveWorkflowState(github: GitHub, wfBasename: string): Promise<WorkflowGitHubState | null | undefined> {
  const workflow = await github.request('GET', github.path(`/actions/workflows/${encodeURIComponent(wfBasename)}`), undefined, true);
  return workflow ? githubWorkflowState(workflow) : undefined;
}

/** The caller selects the trusted default-branch commit before reading its workflow files. */
export async function readWorkflowFilesFromTrustedCommit(
  github: GitHub,
  repositoryId: string,
  commitSha: string,
  gitCache?: GitCache,
): Promise<Array<{ path: string; content: string }>> {
  // 1. Prefer existing local GitCache commit (0 extra GitHub API calls).
  if (gitCache) {
    try {
      const listing = await gitCache.listing(repositoryId, commitSha);
      const candidates = listing.tree
        .filter(
          e => e.type === 'blob'
            && ['100644', '100755'].includes(e.mode)
            && isWorkflowFilePath(e.path)
            && (e.size ?? 0) <= MAX_WORKFLOW_FILE_BYTES,
        )
        .slice(0, MAX_WORKFLOW_FILES);
      const out: Array<{ path: string; content: string }> = [];
      let complete = true;
      for (const entry of candidates) {
        const blob = await gitCache.blob(repositoryId, entry.sha);
        if (!blob) { complete = false; break; }
        if (blob.length <= MAX_WORKFLOW_FILE_BYTES) {
          out.push({ path: entry.path, content: blob.toString('utf8') });
        }
      }
      if (complete) return out;
    } catch {
      // Cache miss or unavailable: fall back cleanly to GitHub REST API for `.github/workflows`.
    }
  }

  // 2. Fallback to GitHub Contents + immutable Blob API pinned to the trusted default-branch commit SHA.
  const dir = await github.request(
    'GET',
    github.path('/contents/.github/workflows?ref=' + encodeURIComponent(commitSha)),
    undefined,
    true,
  );
  if (!Array.isArray(dir)) return [];

  const out: Array<{ path: string; content: string }> = [];
  for (const item of dir) {
    if (out.length >= MAX_WORKFLOW_FILES) break;
    if (!item || item.type !== 'file') continue;
    const path = typeof item.path === 'string' ? item.path : '';
    if (!isWorkflowFilePath(path)) continue;
    if (Number(item.size || 0) > MAX_WORKFLOW_FILE_BYTES) continue;

    if (typeof item.content === 'string') {
      const buf = Buffer.from(item.content, item.encoding === 'base64' ? 'base64' : 'utf8');
      if (buf.length <= MAX_WORKFLOW_FILE_BYTES) out.push({ path, content: buf.toString('utf8') });
      continue;
    }
    const sha = typeof item.sha === 'string' ? item.sha : '';
    if (!/^[a-f0-9]{40}$/.test(sha)) continue;
    const blob = await github.snapshotBlob(sha);
    if (!blob || blob.skipped || typeof blob.content !== 'string') continue;
    const buf = Buffer.from(blob.content, blob.encoding === 'base64' ? 'base64' : 'utf8');
    if (buf.length <= MAX_WORKFLOW_FILE_BYTES) out.push({ path, content: buf.toString('utf8') });
  }
  return out;
}
