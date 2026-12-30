import type { Store, Row } from '../storage/database.js';
import { blobValue, taskInput } from '../storage/payloads.js';
import { isBotPullRequest, resolveBotIdentity } from '../github/identity.js';
import { resolveTaskBaseBranch, resolveTaskOwnedBotBranch } from '../github/git-push.js';
import { changedWorkflowPaths, type CandidateFileEntry } from '../github/workflow-changes.js';
import { effectiveWrites, grantedWrites } from './grants.js';
import { genericTask, softwareRequest } from './pull-request.js';
import { TaskRecords, type Candidate } from './service.js';
import { taskPermissions } from './configuration.js';

export type DeliveryKind = 'pull_request' | 'review' | 'report';

export interface ChangeSummary {
  total: number;
  added_count: number;
  modified_count: number;
  deleted_count: number;
  added: string[];
  modified: string[];
  deleted: string[];
  truncated: boolean;
  touches_workflows: boolean;
  workflow_files: string[];
}

export interface DeliveryContext {
  target: Record<string, unknown> | null;
  bot_login: string | null;
  bot_actor_id: string | null;
  bot_pull_request?: boolean;
  base_branch: string | null;
  base_sha: string | null;
  base_ref_sha?: string;
  pr_number?: number;
  pr_branch?: string | null;
  goal: string | null;
  intended_delivery: DeliveryKind;
  writes: string[];
  pr_base_semantics: string;
}

export interface DeliveryHandoff {
  target: Record<string, unknown> | null;
  bot_login: string | null;
  bot_actor_id: string | null;
  bot_pull_request?: boolean;
  goal: string | null;
  intended_delivery: DeliveryKind;
  actual_delivery: DeliveryKind;
  baseline: {
    base_branch: string | null;
    base_sha: string | null;
    workspace_head_sha: string | null;
    head_matches_baseline: boolean | null;
  };
  changes: ChangeSummary | null;
  nomination: {
    source_ref: string | null;
    source_task_id: string | null;
    is_child_task: boolean;
    change_title: string | null;
    summary: string | null;
    checks_note: string | null;
    delivery: DeliveryKind | null;
  };
}

const isSha40 = (value: unknown): value is string => typeof value === 'string' && /^[a-f0-9]{40}$/i.test(value);

/** Summarizes added, modified, and deleted paths relative to the baseline snapshot, with bounded path lists. */
export function summarizeFileChanges(
  files: ReadonlyArray<CandidateFileEntry> = [],
  snapshotFiles: ReadonlyArray<CandidateFileEntry> = [],
  maxPerBucket = 100,
): ChangeSummary {
  const baseline = new Map<string, CandidateFileEntry>();
  for (const entry of snapshotFiles) {
    if (entry?.path) baseline.set(String(entry.path), entry);
  }
  const current = new Set<string>();
  const added: string[] = [];
  const modified: string[] = [];
  const deleted: string[] = [];
  for (const entry of files) {
    if (!entry?.path) continue;
    const p = String(entry.path);
    current.add(p);
    const prev = baseline.get(p);
    if (!prev) {
      added.push(p);
    } else if (prev.sha !== entry.sha || (prev.mode && entry.mode && prev.mode !== entry.mode)) {
      modified.push(p);
    }
  }
  for (const entry of snapshotFiles) {
    if (!entry?.path) continue;
    const p = String(entry.path);
    if (!current.has(p)) deleted.push(p);
  }
  added.sort();
  modified.sort();
  deleted.sort();
  const workflowFiles = changedWorkflowPaths(files, snapshotFiles);
  return {
    total: added.length + modified.length + deleted.length,
    added_count: added.length,
    modified_count: modified.length,
    deleted_count: deleted.length,
    added: added.slice(0, maxPerBucket),
    modified: modified.slice(0, maxPerBucket),
    deleted: deleted.slice(0, maxPerBucket),
    truncated: added.length > maxPerBucket || modified.length > maxPerBucket || deleted.length > maxPerBucket,
    touches_workflows: workflowFiles.length > 0,
    workflow_files: workflowFiles,
  };
}

function safeParseJson(raw: unknown): any {
  if (typeof raw !== 'string' || !raw.trim()) return {};
  try { return JSON.parse(raw); } catch { return {}; }
}

/** Resolves the workspace's expected baseline commit SHA (local synthetic commit for snapshot checkouts, remote SHA for git worktrees). */
export function resolveExpectedWorkspaceHead(task: Row, parsedInput?: any): string | null {
  // Only the inline SHA fields are needed when the caller has not already read the input.
  const input = parsedInput ?? safeParseJson(task?.input);
  const candidate = input?.workspace_base_head_sha ?? input?.snapshot_sha ?? task?.head_sha;
  return isSha40(candidate) ? candidate.toLowerCase() : null;
}

/** Checks whether the workspace HEAD drifted away from the recorded publication baseline (excluding valid conflict merges/rebases, integrations, or control-plane verified commit ancestry). */
export function checkWorkspaceHeadDrift(
  expectedHead: string | null | undefined,
  actualHead: string | null | undefined,
  options: { conflictResolved?: boolean; rebased?: boolean; integration?: boolean; commitAncestryVerified?: boolean } = {},
): { drifted: boolean; head_matches_baseline: boolean | null; expected_head_sha: string | null; workspace_head_sha: string | null } {
  const expected = isSha40(expectedHead) ? expectedHead.toLowerCase() : null;
  const actual = isSha40(actualHead) ? actualHead.toLowerCase() : null;
  if (!expected || !actual) {
    return { drifted: false, head_matches_baseline: null, expected_head_sha: expected, workspace_head_sha: actual };
  }
  const matches = expected === actual;
  if (matches) {
    return { drifted: false, head_matches_baseline: true, expected_head_sha: expected, workspace_head_sha: actual };
  }
  if (options.conflictResolved || options.rebased || options.integration || options.commitAncestryVerified) {
    return { drifted: false, head_matches_baseline: false, expected_head_sha: expected, workspace_head_sha: actual };
  }
  return { drifted: true, head_matches_baseline: false, expected_head_sha: expected, workspace_head_sha: actual };
}

async function resolveTaskWrites(store: Store, task: Row): Promise<string[]> {
  try {
    if (genericTask(task)) return await effectiveWrites(store, task);
  } catch { /* fall back below */ }
  try {
    const granted = await grantedWrites(store, String(task.id));
    if (granted) return granted;
  } catch { /* ignore */ }
  try {
    return (await taskPermissions(store, task)).writes;
  } catch {
    return [];
  }
}

export function resolveIntendedDelivery(task: Row, contract: any, writes: string[]): DeliveryKind {
  const endpoint = String(contract?.endpoint ?? '');
  const kind = String(task.kind ?? '');
  if (endpoint === 'reviewable_pull_request' || kind.startsWith('development.') || kind === 'task.development') return 'pull_request';
  if (endpoint === 'review' || kind.startsWith('review.')) return 'review';
  if (writes.includes('pull_request')) return 'pull_request';
  if (writes.includes('review')) return 'review';
  return 'report';
}

function resolveTarget(task: Row, input: any): Record<string, unknown> | null {
  if (input?.target_meta && typeof input.target_meta === 'object') return input.target_meta;
  if (input?.target && typeof input.target === 'object') return input.target;
  if (task?.object_number != null) {
    return { type: String(task.kind ?? '').endsWith('.pr') ? 'pr' : 'issue', number: Number(task.object_number) };
  }
  return null;
}

/** Deterministically builds structured delivery context shared across Task Manager, Dev, and Observer roles. */
export async function buildDeliveryContext(store: Store, task: Row): Promise<DeliveryContext> {
  const input = taskInput(store, safeParseJson(task?.input));
  let contract: any = input?.contract ?? null;
  try {
    contract = (await new TaskRecords(store).get(String(task.id))).contract ?? contract;
  } catch { /* task_records row may not exist in minimal fixtures */ }
  const writes = await resolveTaskWrites(store, task);
  const intended = resolveIntendedDelivery(task, contract, writes);
  const target = resolveTarget(task, input);
  const repoId = String(task?.repository_id ?? '');
  let policyBase: string | null = null;
  if (repoId) {
    try {
      const [policyRow] = await store.pg.sql<Row[]>`SELECT base_branch FROM policies WHERE repository_id=${repoId}`;
      if (typeof policyRow?.base_branch === 'string' && policyRow.base_branch.trim()) policyBase = policyRow.base_branch.trim();
    } catch { /* policies row may not exist in minimal fixtures */ }
  }
  const botPr = input?.bot_pr && typeof input.bot_pr === 'object' ? input.bot_pr : null;
  const defaultBranch = typeof input?.default_branch === 'string' && input.default_branch.trim() ? input.default_branch.trim() : null;
  const ownedBotBranch = resolveTaskOwnedBotBranch(input, defaultBranch, policyBase);
  const baseBranch: string | null = resolveTaskBaseBranch(input, {
    defaultBranch,
    policyBase,
    ownedBotBranch,
  });
  const baseSha: string | null =
    (isSha40(input?.snapshot_sha) ? input.snapshot_sha.toLowerCase() : null) ??
    (isSha40(task?.head_sha) ? String(task.head_sha).toLowerCase() : null);
  const baseRefSha = isSha40(input?.base_ref_sha) ? input.base_ref_sha.toLowerCase() : undefined;
  const botIdentity = await resolveBotIdentity(store, repoId, {
    login: typeof input?.target_meta?.bot_login === 'string' ? input.target_meta.bot_login : null,
    actorId: input?.target_meta?.bot_actor_id ?? null,
  });
  const isPrTarget = target?.type === 'pr' || Boolean(botPr?.number);
  const prTargetNumber = Number(target?.type === 'pr' ? (target as any).number : (botPr?.number ?? task?.object_number));
  const botPullRequest = isPrTarget
    ? (typeof input?.target_meta?.bot_pull_request === 'boolean'
        ? input.target_meta.bot_pull_request
        : Boolean(botPr?.number) || await isBotPullRequest(store, repoId, prTargetNumber, { prAuthorId: input?.object?.user?.id, botActorId: botIdentity.bot_actor_id }))
    : undefined;
  const shaLabel = baseSha ? baseSha.slice(0, 12) : 'unknown';
  const branchLabel = baseBranch ? `'${baseBranch}'` : 'the repository default branch';
  const prBranch = typeof botPr?.head?.ref === 'string' && botPr.head.ref.trim() ? botPr.head.ref.trim() : ownedBotBranch;

  let prBaseSemantics: string;
  if (intended === 'pull_request' || writes.includes('pull_request')) {
    const targetIssueNumber = target?.type === 'issue' && Number.isSafeInteger(Number((target as any).number)) && Number((target as any).number) > 0
      ? Number((target as any).number)
      : null;
    const issueLinkNote = targetIssueNumber
      ? ` including \`Closes #${targetIssueNumber}\` (or \`Fixes #${targetIssueNumber}\`) in the PR body when resolving Issue #${targetIssueNumber}—or \`Refs #${targetIssueNumber}\` for partial work that should not auto-close it—since the control plane does not auto-append closing keywords,`
      : ' including `Closes #<N>` / `Fixes #<N>` in the PR body for every resolved Issue named in the contract or request (one per resolved Issue when a cohesive PR addresses multiple related Issues)—or `Refs #<N>` for partial work—and preserving all Issue links on `PATCH /pulls/{n}`, since the control plane does not auto-append closing keywords,';
    if (botPr?.number) {
      const prKind = botPr.draft === true ? 'existing draft bot PR' : 'existing bot PR';
      const headLabel = prBranch ? `branch '${prBranch}', ${shaLabel}` : shaLabel;
      prBaseSemantics = `The workspace is checked out at ${prKind} #${botPr.number} head (${headLabel}) targeting base branch ${branchLabel}. Workflow: prepare clean Git commits (or merge/rebase onto ${branchLabel} when resolving conflicts), verify \`git diff ${branchLabel}...HEAD\`, call \`push_bot_branch\` to push through the control plane, then update PR #${botPr.number} body/title with \`github_write\` (\`PATCH /pulls/${botPr.number}\`, preserving any existing \`Closes #<N>\` / \`Fixes #<N>\` / \`Refs #<N>\` Issue-linking line) as needed and finish with \`submit_report\`. Never cite unpushed local commit SHAs.`;
    } else if (ownedBotBranch) {
      prBaseSemantics = `The workspace is checked out at existing bot branch '${ownedBotBranch}' (${shaLabel}) targeting base branch ${branchLabel}. Workflow: create clean Git commits on top of ${shaLabel} (do NOT switch to another base branch), verify \`git diff ${shaLabel}...HEAD\`, call \`push_bot_branch\` (pushing to '${ownedBotBranch}') through the control plane, then open or update the PR against ${branchLabel} via \`github_write\`,${issueLinkNote} citing only the confirmed remote SHA, and finish with \`submit_report\`. Never cite unpushed local commit SHAs.`;
    } else {
      prBaseSemantics = `The workspace is checked out at baseline commit ${shaLabel} on branch ${branchLabel}. Workflow: create clean Git commits on top of ${shaLabel} (do NOT switch to another base branch), verify \`git diff ${shaLabel}...HEAD\`, call \`push_bot_branch\` to push your bot branch through the control plane, then open the PR against ${branchLabel} via \`github_write\` (\`POST /pulls\`),${issueLinkNote} citing only the confirmed remote SHA, and finish with \`submit_report\`. Never cite unpushed local commit SHAs.`;
    }
  } else {
    prBaseSemantics = baseBranch
      ? `The workspace is checked out at commit ${shaLabel} (branch ${branchLabel}).`
      : `The workspace is checked out at commit ${shaLabel}.`;
  }

  return {
    target,
    bot_login: botIdentity.bot_login,
    bot_actor_id: botIdentity.bot_actor_id,
    ...(isPrTarget ? { bot_pull_request: botPullRequest } : {}),
    base_branch: baseBranch,
    base_sha: baseSha,
    ...(baseRefSha && baseRefSha !== baseSha ? { base_ref_sha: baseRefSha } : {}),
    ...(botPr?.number ? { pr_number: Number(botPr.number), pr_branch: prBranch } : prBranch ? { pr_branch: prBranch } : {}),
    goal: typeof contract?.goal === 'string' ? contract.goal : typeof input?.request === 'string' ? input.request : typeof task?.summary === 'string' ? task.summary : null,
    intended_delivery: intended,
    writes,
    pr_base_semantics: prBaseSemantics,
  };
}

/** Deterministically builds top-level QA delivery handoff (never folded by boundedCandidate). */
export async function buildDeliveryHandoff(
  store: Store,
  task: Row,
  candidate: Candidate,
  liveHeadSha?: string | null,
): Promise<DeliveryHandoff> {
  const input = taskInput(store, safeParseJson(task?.input));
  let contract: any = input?.contract ?? null;
  try {
    contract = (await new TaskRecords(store).get(String(task.id))).contract ?? contract;
  } catch { /* ignore */ }
  const writes = await resolveTaskWrites(store, task);
  const intended = resolveIntendedDelivery(task, contract, writes);
  const target = resolveTarget(task, input);

  const codeArtifact = candidate.artifacts.find(a => a.kind === 'code');
  const filesArtifact = codeArtifact ?? candidate.artifacts.find(a => a.kind === 'files');
  const reportArtifact = candidate.artifacts.find(a => a.kind === 'report');
  const codeContent = (codeArtifact?.content ?? null) as any;
  const filesContent = (filesArtifact?.content ?? null) as any;
  const reportContent = (reportArtifact?.content ?? null) as any;
  const claims = (candidate.claims ?? null) as any;

  let actualDelivery: DeliveryKind;
  if (codeArtifact && !codeContent?.no_changes) {
    actualDelivery = 'pull_request';
  } else if (reportContent?.delivery === 'pull_request' || reportContent?.delivery === 'review' || reportContent?.delivery === 'report') {
    actualDelivery = reportContent.delivery;
  } else if (input?.delivery === 'pull_request' || input?.delivery === 'review' || input?.delivery === 'report') {
    actualDelivery = input.delivery;
  } else if (softwareRequest(task)) {
    actualDelivery = 'pull_request';
  } else {
    actualDelivery = 'report';
  }

  const handoffRepoId = String(task?.repository_id ?? '');
  let handoffPolicyBase: string | null = null;
  if (handoffRepoId) {
    try {
      const [policyRow] = await store.pg.sql<Row[]>`SELECT base_branch FROM policies WHERE repository_id=${handoffRepoId}`;
      if (typeof policyRow?.base_branch === 'string' && policyRow.base_branch.trim()) handoffPolicyBase = policyRow.base_branch.trim();
    } catch { /* ignore */ }
  }
  const handoffDefaultBranch = typeof input?.default_branch === 'string' && input.default_branch.trim() ? input.default_branch.trim() : null;
  const handoffOwnedBotBranch = resolveTaskOwnedBotBranch(input, handoffDefaultBranch, handoffPolicyBase);
  const codeBaseBranch = typeof codeContent?.base_branch === 'string' && codeContent.base_branch.trim() ? codeContent.base_branch.trim() : null;
  const baseBranch: string | null =
    (codeBaseBranch && (!handoffOwnedBotBranch || codeBaseBranch !== handoffOwnedBotBranch || codeBaseBranch === handoffDefaultBranch || codeBaseBranch === handoffPolicyBase)
      ? codeBaseBranch
      : null) ??
    resolveTaskBaseBranch(input, {
      defaultBranch: handoffDefaultBranch,
      policyBase: handoffPolicyBase,
      ownedBotBranch: handoffOwnedBotBranch,
    });
  const baseSha: string | null =
    (isSha40(codeContent?.base_sha) ? codeContent.base_sha.toLowerCase() : null) ??
    (isSha40(filesContent?.base_sha) ? filesContent.base_sha.toLowerCase() : null) ??
    (isSha40(input?.snapshot_sha) ? input.snapshot_sha.toLowerCase() : null) ??
    (isSha40(task?.head_sha) ? String(task.head_sha).toLowerCase() : null);

  const expectedWorkspaceHead =
    (isSha40(codeContent?.expected_head_sha) ? codeContent.expected_head_sha.toLowerCase() : null) ??
    (isSha40(filesContent?.expected_head_sha) ? filesContent.expected_head_sha.toLowerCase() : null) ??
    resolveExpectedWorkspaceHead(task, input);

  const workspaceHeadSha: string | null =
    (isSha40(codeContent?.head_sha) ? codeContent.head_sha.toLowerCase() : null) ??
    (isSha40(filesContent?.head_sha) ? filesContent.head_sha.toLowerCase() : null) ??
    (isSha40(liveHeadSha) ? liveHeadSha.toLowerCase() : null);

  const headMatchesBaseline: boolean | null =
    typeof codeContent?.head_matches_baseline === 'boolean'
      ? codeContent.head_matches_baseline
      : typeof filesContent?.head_matches_baseline === 'boolean'
        ? filesContent.head_matches_baseline
        : expectedWorkspaceHead && workspaceHeadSha
          ? expectedWorkspaceHead === workspaceHeadSha
          : null;

  const currentFiles: CandidateFileEntry[] | null = Array.isArray(filesContent?.files) ? filesContent.files : null;
  const snapshotFilesRaw = Array.isArray(codeContent?.snapshot_files)
    ? codeContent.snapshot_files
    : blobValue(store, input?.snapshot_files);
  const snapshotFiles: CandidateFileEntry[] | null = Array.isArray(snapshotFilesRaw) ? snapshotFilesRaw : null;
  const changes: ChangeSummary | null = currentFiles && snapshotFiles ? summarizeFileChanges(currentFiles, snapshotFiles) : null;

  // Read latest delivery_nominated, manager_direct_delivery, or flat_role_direct_delivery event if it corresponds to this candidate.
  const [nomRow] = await store.pg.sql`SELECT id,type,data FROM task_history WHERE task_id=${String(task.id)}
    AND type IN ('delivery_nominated','manager_direct_delivery','flat_role_direct_delivery') ORDER BY id DESC LIMIT 1`;
  const latestWorkerId = (await store.pg.sql`SELECT max(id) AS id FROM task_history WHERE task_id=${String(task.id)}
    AND type='role_result' AND task_history_field(data,'role') NOT IN ('manager','qa')`)[0]?.id;
  const nomData = nomRow && (latestWorkerId == null || Number(nomRow.id) >= Number(latestWorkerId))
    ? safeParseJson(nomRow.data)
    : null;
  const primarySource = Array.isArray(nomData?.sources) ? nomData.sources[0] : null;
  const sourceTaskId = typeof primarySource?.task_id === 'string' ? primarySource.task_id : String(task.id);
  const isChildTask = typeof nomData?.is_child_task === 'boolean'
    ? nomData.is_child_task
    : Boolean(primarySource?.task_id && primarySource.task_id !== String(task.id));
  const rawSummary =
    (typeof nomData?.summary === 'string' && nomData.summary) ||
    (typeof codeContent?.summary === 'string' && codeContent.summary) ||
    (typeof reportContent?.summary === 'string' && reportContent.summary) ||
    (typeof claims?.summary === 'string' && claims.summary) ||
    null;
  const rawChangeTitle =
    (typeof nomData?.change_title === 'string' && nomData.change_title) ||
    (typeof codeContent?.change_title === 'string' && codeContent.change_title) ||
    (typeof reportContent?.change_title === 'string' && reportContent.change_title) ||
    (typeof claims?.change_title === 'string' && claims.change_title) ||
    null;

  const repoId = String(task?.repository_id ?? '');
  const botIdentity = await resolveBotIdentity(store, repoId, {
    login: typeof input?.target_meta?.bot_login === 'string' ? input.target_meta.bot_login : null,
    actorId: input?.target_meta?.bot_actor_id ?? null,
  });
  const botPr = input?.bot_pr && typeof input.bot_pr === 'object' ? input.bot_pr : null;
  const isPrTarget = target?.type === 'pr' || Boolean(botPr?.number);
  const prTargetNumber = Number(target?.type === 'pr' ? (target as any).number : (botPr?.number ?? task?.object_number));
  const botPullRequest = isPrTarget
    ? (typeof input?.target_meta?.bot_pull_request === 'boolean'
        ? input.target_meta.bot_pull_request
        : Boolean(botPr?.number) || await isBotPullRequest(store, repoId, prTargetNumber, { prAuthorId: input?.object?.user?.id, botActorId: botIdentity.bot_actor_id }))
    : undefined;

  return {
    target,
    bot_login: botIdentity.bot_login,
    bot_actor_id: botIdentity.bot_actor_id,
    ...(isPrTarget ? { bot_pull_request: botPullRequest } : {}),
    goal: typeof contract?.goal === 'string' ? contract.goal : typeof input?.request === 'string' ? input.request : null,
    intended_delivery: intended,
    actual_delivery: actualDelivery,
    baseline: {
      base_branch: baseBranch,
      base_sha: baseSha,
      workspace_head_sha: workspaceHeadSha,
      head_matches_baseline: headMatchesBaseline,
    },
    changes,
    nomination: {
      source_ref: typeof nomData?.result_ref === 'string' ? nomData.result_ref : null,
      source_task_id: sourceTaskId,
      is_child_task: isChildTask,
      change_title: rawChangeTitle ? rawChangeTitle.slice(0, 300) : null,
      summary: rawSummary ? rawSummary.slice(0, 2000) : null,
      checks_note: typeof nomData?.checks_note === 'string' ? nomData.checks_note : null,
      delivery: (nomData?.delivery === 'pull_request' || nomData?.delivery === 'review' || nomData?.delivery === 'report')
        ? nomData.delivery
        : actualDelivery,
    },
  };
}
