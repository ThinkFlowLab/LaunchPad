import { blobSha, stop, TaskError } from '../agent/common.js';
import type { Workspace } from '../agent/workspace.js';
import { randomId } from '../core/security.js';
import { type GitHub, repositoryTree } from '../github/client.js';

export async function importConflictCommitsForSnapshot(github: GitHub, workspace: Workspace, conflictBaseSha: string, prHeadSha: string | null) {
  const baseNorm = String(conflictBaseSha || '').toLowerCase();
  const headNorm = prHeadSha && /^[a-f0-9]{40}$/i.test(prHeadSha) ? prHeadSha.toLowerCase() : null;
  if (!/^[a-f0-9]{40}$/.test(baseNorm)) {
    stop('candidate_unavailable', 'retry_wait', `Invalid conflict base SHA: ${conflictBaseSha}`);
  }

  type CommitMeta = { sha: string; tree_sha: string; parents: string[]; message: string };
  const commitMeta = new Map<string, CommitMeta>();
  const fetchMeta = async (shaVal: string): Promise<CommitMeta> => {
    const norm = String(shaVal || '').toLowerCase();
    if (!/^[a-f0-9]{40}$/.test(norm)) {
      stop('candidate_unavailable', 'retry_wait', `Invalid commit SHA in conflict history: ${shaVal}`);
    }
    const cached = commitMeta.get(norm);
    if (cached) return cached;
    let commit: any;
    try {
      commit = await github.request('GET', github.path('/git/commits/' + norm), undefined, true);
    } catch (error) {
      if (error instanceof TaskError) throw error;
      stop('candidate_unavailable', 'retry_wait', `Failed to read commit ${norm} for conflict resolution.`);
    }
    const treeShaVal = String(commit?.tree?.sha || '').toLowerCase();
    if (!/^[a-f0-9]{40}$/.test(treeShaVal)) {
      stop('candidate_unavailable', 'retry_wait', `Commit ${norm} is missing a valid tree SHA.`);
    }
    const parents = (Array.isArray(commit?.parents) ? commit.parents : []).map((p: any) => String(p?.sha || '').toLowerCase());
    if (parents.some((p: string) => !/^[a-f0-9]{40}$/.test(p))) {
      stop('candidate_unavailable', 'retry_wait', `Commit ${norm} has an invalid parent SHA.`);
    }
    const meta: CommitMeta = { sha: norm, tree_sha: treeShaVal, parents, message: String(commit?.message || 'commit') };
    commitMeta.set(norm, meta);
    return meta;
  };

  const maxHistoryCommits = 256;
  const selected = new Set<string>();
  const boundarySet = new Set<string>();

  if (!headNorm || headNorm === baseNorm) {
    const m = await fetchMeta(baseNorm);
    selected.add(baseNorm);
    if (m.parents.length) boundarySet.add(baseNorm);
  } else {
    // Alternating BFS across all parents of `baseNorm` and `headNorm` until a verified common ancestor is found.
    const seenBase = new Set<string>([baseNorm]);
    const seenHead = new Set<string>([headNorm]);
    const qBase: string[] = [baseNorm];
    const qHead: string[] = [headNorm];
    const common = new Set<string>();

    while ((qBase.length || qHead.length) && !common.size) {
      if (commitMeta.size >= maxHistoryCommits) {
        stop('candidate_unavailable', 'retry_wait', `Conflict base ${baseNorm} and PR head ${headNorm} did not converge within ${maxHistoryCommits} commits.`);
      }
      if (qBase.length) {
        const cur = qBase.shift()!;
        const meta = await fetchMeta(cur);
        if (seenHead.has(cur)) {
          common.add(cur);
        } else {
          for (const p of meta.parents) {
            if (!seenBase.has(p)) {
              seenBase.add(p);
              qBase.push(p);
            }
            if (seenHead.has(p)) common.add(p);
          }
        }
      }
      if (!common.size && qHead.length) {
        const cur = qHead.shift()!;
        const meta = await fetchMeta(cur);
        if (seenBase.has(cur)) {
          common.add(cur);
        } else {
          for (const p of meta.parents) {
            if (!seenHead.has(p)) {
              seenHead.add(p);
              qHead.push(p);
            }
            if (seenBase.has(p)) common.add(p);
          }
        }
      }
    }

    if (!common.size) {
      stop('candidate_unavailable', 'retry_wait', `Conflict base ${baseNorm} and PR head ${headNorm} share no common ancestor.`);
    }

    // Expand common ancestors a few hops deeper so any merge side-branch between tips and LCA also closes cleanly onto `cut`.
    const cut = new Set<string>(common);
    const cutQueue = [...common];
    while (cutQueue.length && cut.size < 32) {
      const cur = cutQueue.shift()!;
      const meta = await fetchMeta(cur);
      for (const p of meta.parents) {
        if (!cut.has(p) && cut.size < 32) {
          cut.add(p);
          cutQueue.push(p);
        }
      }
    }

    const work: string[] = [baseNorm, headNorm];
    while (work.length) {
      const cur = work.pop()!;
      if (selected.has(cur)) continue;
      if (selected.size >= maxHistoryCommits) {
        stop('candidate_unavailable', 'retry_wait', `Conflict history subgraph exceeds ${maxHistoryCommits} commits.`);
      }
      selected.add(cur);
      const meta = await fetchMeta(cur);
      if (cut.has(cur)) {
        if (meta.parents.length) boundarySet.add(cur);
        continue;
      }
      for (const p of meta.parents) {
        if (!selected.has(p)) work.push(p);
      }
    }
  }

  const blobCache = new Map<string, string>();
  const treeCache = new Map<string, any[]>();
  const loadTreeFiles = async (commitSha: string, treeShaVal: string): Promise<any[]> => {
    const cachedTree = treeCache.get(treeShaVal);
    if (cachedTree) return cachedTree;
    const tree = await repositoryTree(github, treeShaVal);
    if (!tree || !Array.isArray(tree.tree)) {
      stop('candidate_unavailable', 'retry_wait', `Invalid tree listing for conflict commit ${commitSha} (${treeShaVal}).`);
    }
    const files: any[] = [];
    for (const f of tree.tree) {
      if (f.type === 'tree') continue;
      const mode = String(f.mode || '');
      const fSha = String(f.sha || '').toLowerCase();
      const fPath = String(f.path || '');
      if (f.type === 'commit' && mode === '160000' && /^[a-f0-9]{40}$/.test(fSha)) {
        files.push({ path: fPath, mode: '160000', type: 'commit', sha: fSha });
        continue;
      }
      if (f.type !== 'blob' || !['100644', '100755', '120000'].includes(mode) || !/^[a-f0-9]{40}$/.test(fSha)) {
        stop('candidate_blob_unavailable', 'retry_wait', `Conflict commit ${commitSha} contains unsupported entry ${fPath} (${String(f.type)}/${mode}); refusing partial base import.`);
      }
      let encoded = blobCache.get(fSha);
      if (encoded === undefined) {
        const blob = await github.snapshotBlob(fSha);
        if (!blob || blob.skipped || blob.encoding !== 'base64' || typeof blob.content !== 'string') {
          stop('candidate_blob_unavailable', 'retry_wait', `Conflict commit ${commitSha} blob ${fPath} (${fSha}) could not be materialized (${String(blob?.skipped || 'unavailable')}).`);
        }
        const raw = Buffer.from(blob.content, 'base64');
        const actualSha = blobSha(raw);
        if (actualSha !== fSha) {
          stop('github_blob_mismatch', 'retry_wait', `Blob SHA mismatch for ${fPath} in ${commitSha}: expected ${fSha}, got ${actualSha}.`);
        }
        encoded = raw.toString('base64');
        blobCache.set(fSha, encoded);
      }
      files.push({ path: fPath, mode, sha: fSha, base64: encoded });
    }
    treeCache.set(treeShaVal, files);
    return files;
  };

  const ordered: any[] = [];
  const visited = new Set<string>();
  const topo = async (s: string) => {
    if (visited.has(s) || !selected.has(s)) return;
    visited.add(s);
    const meta = commitMeta.get(s)!;
    if (!boundarySet.has(s)) {
      for (const p of meta.parents) await topo(p);
    } else {
      for (const p of meta.parents) {
        if (selected.has(p)) await topo(p);
      }
    }
    const files = await loadTreeFiles(meta.sha, meta.tree_sha);
    ordered.push({
      sha: meta.sha,
      tree_sha: meta.tree_sha,
      parents: meta.parents,
      message: meta.message,
      files,
      ...(boundarySet.has(s) ? { boundary_lca: true } : {}),
    });
  };
  for (const s of selected) await topo(s);

  const imported = await workspace.call(`conflict-import:${randomId()}`, {
    type: 'workspace_import_commits',
    commits: ordered,
    conflict_base_sha: baseNorm,
    ...(headNorm ? { pr_head_sha: headNorm } : {}),
  });
  if (imported?.error) {
    stop('candidate_unavailable', 'retry_wait', `Failed to import conflict commits into workspace: ${String(imported.detail || imported.error)}`);
  }
}
