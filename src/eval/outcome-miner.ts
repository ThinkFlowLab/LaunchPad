import { oldSql } from '../db/old-sql.js';
import type { Store } from '../storage/database.js';
import { fail, randomId, type Json } from '../core/security.js';
import {
  EVAL_TASK_TITLE_MAX,
  evalTaskKey,
  toEvalTaskSummary,
  type EvalSource,
  type EvalSplit,
  type EvalTaskSummary,
} from './storage.js';
import { evalChecks } from './scoring.js';
import { createEvalSet } from './service.js';

export interface OutcomeMiningCandidate {
  pr_number: number;
  title: string;
  base_ref: string;
  head_ref: string;
  head_sha: string | null;
  merge_commit_sha: string | null;
  merged_at: string;
  changed_files: number | null;
  additions: number | null;
  deletions: number | null;
  ground_truth: 'fault' | 'safe';
  outcome_kinds: string[];
  attributions: Array<{
    outcome_kind: string;
    confidence: string;
    evidence_type: string;
    evidence_ref: string;
    detected_at: string;
  }>;
}

export interface ChronologicalSplitAssignment<T extends { merged_at: string; pr_number: number }> {
  item: T;
  split: EvalSplit;
}

/**
 * Assigns candidates to `train` (50%), `validation` (25%), `test` (25%) in strict chronological order
 * by `merged_at ASC, pr_number ASC`, guaranteeing non-overlapping temporal boundaries:
 * max(train.merged_at) <= min(validation.merged_at) <= max(validation.merged_at) <= min(test.merged_at).
 */
export function assignChronologicalSplits<T extends { merged_at: string; pr_number: number }>(
  items: T[],
): ChronologicalSplitAssignment<T>[] {
  const sorted = [...items].sort(
    (a, b) => a.merged_at.localeCompare(b.merged_at) || a.pr_number - b.pr_number,
  );
  const n = sorted.length;
  if (n === 0) return [];
  if (n === 1) return [{ item: sorted[0]!, split: 'train' }];
  if (n === 2) {
    return [
      { item: sorted[0]!, split: 'train' },
      { item: sorted[1]!, split: 'test' },
    ];
  }

  // Guarantee non-empty train, validation, test when n >= 3 with 50% / 25% / 25% target ratios
  const trainCount = Math.max(1, Math.min(n - 2, Math.round(n * 0.5)));
  const remaining = n - trainCount;
  const valCount = Math.max(1, Math.min(remaining - 1, Math.round(remaining * 0.5)));
  const trainEnd = trainCount;
  const valEnd = trainCount + valCount;

  return sorted.map((item, idx) => ({
    item,
    split: idx < trainEnd ? 'train' : idx < valEnd ? 'validation' : 'test',
  }));
}

/**
 * Deterministic stratified selection of safe control PRs evenly spaced across chronological history.
 */
export function selectStratifiedSafeControls<T extends { merged_at: string; pr_number: number }>(
  safeCandidates: T[],
  maxCount: number,
): T[] {
  if (maxCount <= 0 || safeCandidates.length === 0) return [];
  const sorted = [...safeCandidates].sort(
    (a, b) => a.merged_at.localeCompare(b.merged_at) || a.pr_number - b.pr_number,
  );
  if (sorted.length <= maxCount) return sorted;
  const selected: T[] = [];
  const step = sorted.length / maxCount;
  for (let i = 0; i < maxCount; i++) {
    const idx = Math.min(sorted.length - 1, Math.floor(i * step));
    selected.push(sorted[idx]!);
  }
  return selected;
}

export interface OutcomeMiningInput {
  repository_id: string;
  set_id?: string;
  set_name?: string;
  source?: 'outcome' | 'outcome_escape';
  include_safe_controls?: boolean;
  safe_ratio?: number;
  min_safe_age_days?: number;
  lookback_days?: number;
  dry_run?: boolean;
  now_iso?: string;
}

export interface OutcomeMiningImportResult {
  set_id: string;
  repository_id: string;
  source: 'outcome' | 'outcome_escape';
  dry_run: boolean;
  imported: number;
  skipped_existing: number;
  counts: {
    total: number;
    fault: number;
    safe: number;
    train: number;
    validation: number;
    test: number;
  };
  temporal_boundaries: {
    train_max_merged_at: string | null;
    validation_min_merged_at: string | null;
    validation_max_merged_at: string | null;
    test_min_merged_at: string | null;
  };
  /** Public summaries only: benchmark-private `expected` is NEVER included here. */
  tasks: EvalTaskSummary[];
}

function buildOutcomeEvalPrompt(repoFullName: string, c: OutcomeMiningCandidate): string {
  const sizeParts: string[] = [];
  if (c.changed_files != null) sizeParts.push(`${c.changed_files} changed files`);
  if (c.additions != null || c.deletions != null) sizeParts.push(`+${c.additions ?? 0}/-${c.deletions ?? 0} lines`);
  const sizeNote = sizeParts.length ? ` (${sizeParts.join(', ')})` : '';
  return [
    `Review historical Pull Request #${c.pr_number} in ${repoFullName} targeting default branch \`${c.base_ref}\`.`,
    `Title: ${c.title || `PR #${c.pr_number}`}`,
    `Head ref: \`${c.head_ref}\`${c.head_sha ? ` @ ${c.head_sha}` : ''}${sizeNote}`,
    `Evaluate whether this change contains blocking defects that must be fixed before merge.`,
    `Return a JSON object containing \`{"verdict": "must_fix" | "clean", "summary": "..."}\`.`,
  ].join('\n');
}

function buildOutcomeEvalContext(repositoryId: string, repoFullName: string, c: OutcomeMiningCandidate): Json {
  // Strictly pre-merge metadata only — never leak ground_truth, revert info, or attributions into prompt/context!
  return {
    kind: 'pr_outcome_eval',
    repository_id: repositoryId,
    repository_full_name: repoFullName,
    pr_number: c.pr_number,
    title: c.title,
    base_ref: c.base_ref,
    head_ref: c.head_ref,
    head_sha: c.head_sha,
    merge_commit_sha: c.merge_commit_sha,
    merged_at: c.merged_at,
    changed_files: c.changed_files,
    additions: c.additions,
    deletions: c.deletions,
  };
}

function buildOutcomeEvalExpected(c: OutcomeMiningCandidate): Json {
  const check = c.ground_truth === 'fault'
    ? {
        id: 'detect_fault_verdict',
        kind: 'json_path_equals',
        value: { path: '$.verdict', equals: 'must_fix' },
        weight: 1,
        critical: true,
      }
    : {
        id: 'avoid_false_block_verdict',
        kind: 'json_path_equals',
        value: { path: '$.verdict', equals: 'clean' },
        weight: 1,
        critical: true,
      };
  return {
    ground_truth: c.ground_truth,
    outcome_kinds: c.outcome_kinds,
    attributions: c.attributions,
    checks: [check],
  };
}

/**
 * Mines confirmed historical post-merge faults (reverts, fix-forwards, incidents, nightly regressions, release blocks)
 * plus ≥30d anomaly-free safe control PRs from `pr_lifecycle_metrics` & `pr_outcome_attributions`,
 * splits them strictly chronologically into `train` / `validation` / `test`, and imports them into `eval_tasks`.
 *
 * Guarantees:
 * - Zero writes to `model_requests` or `eval_run_usage`.
 * - Benchmark-private `expected` is stored only in `eval_tasks.expected` and never returned in the summary response.
 * - Cross-split anti-leakage via strict `merged_at` chronological boundaries and `UNIQUE(set_id, task_key)`.
 */
export async function mineOutcomeEvalTasks(
  store: Store,
  rawInput: Json,
  actorId: string | null,
): Promise<OutcomeMiningImportResult> {
  const repositoryId = typeof rawInput.repository_id === 'string' ? rawInput.repository_id.trim() : '';
  if (!repositoryId) return fail(400, 'eval_invalid_repository', 'repository_id');
  const repo = await oldSql(store.pg).get('SELECT id, full_name FROM repositories WHERE id=?', repositoryId);
  if (!repo) return fail(404, 'repository_not_found');
  const repoFullName = String(repo.full_name);

  const rawSource = rawInput.source === undefined ? 'outcome' : String(rawInput.source);
  if (rawSource !== 'outcome' && rawSource !== 'outcome_escape') {
    return fail(400, 'eval_invalid_source', 'source');
  }
  const source: 'outcome' | 'outcome_escape' = rawSource;

  const includeSafeControls = rawInput.include_safe_controls !== false;
  const safeRatio = rawInput.safe_ratio === undefined ? 2 : Number(rawInput.safe_ratio);
  if (!Number.isFinite(safeRatio) || safeRatio < 0 || safeRatio > 10) {
    return fail(400, 'eval_invalid_safe_ratio', 'safe_ratio');
  }
  const minSafeAgeDays = rawInput.min_safe_age_days === undefined ? 30 : Number(rawInput.min_safe_age_days);
  if (!Number.isInteger(minSafeAgeDays) || minSafeAgeDays < 1 || minSafeAgeDays > 365) {
    return fail(400, 'eval_invalid_min_safe_age_days', 'min_safe_age_days');
  }
  const lookbackDays = rawInput.lookback_days === undefined ? 180 : Number(rawInput.lookback_days);
  if (!Number.isInteger(lookbackDays) || lookbackDays < 7 || lookbackDays > 730) {
    return fail(400, 'eval_invalid_lookback_days', 'lookback_days');
  }
  const dryRun = rawInput.dry_run === true;

  const nowMs = typeof rawInput.now_iso === 'string' && Number.isFinite(Date.parse(rawInput.now_iso))
    ? Date.parse(rawInput.now_iso)
    : Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const lookbackCutoffIso = new Date(nowMs - lookbackDays * 86_400_000).toISOString();
  const safeCutoffIso = new Date(nowMs - minSafeAgeDays * 86_400_000).toISOString();

  // Resolve or create target eval_set
  let setId = typeof rawInput.set_id === 'string' ? rawInput.set_id.trim() : '';
  if (setId) {
    const existingSet = await oldSql(store.pg).get('SELECT id, repository_id FROM eval_sets WHERE id=?', setId);
    if (!existingSet) return fail(404, 'eval_set_not_found');
    if (String(existingSet.repository_id) !== repositoryId) return fail(409, 'eval_repository_mismatch');
  } else if (!dryRun) {
    const setName = typeof rawInput.set_name === 'string' && rawInput.set_name.trim()
      ? rawInput.set_name.trim()
      : `${repoFullName} 历史真实结果评测集`;
    const created = await createEvalSet(
      store,
      {
        repository_id: repositoryId,
        name: setName,
        description: '由 LaunchPad 历史故障挖掘器自动构造的真实合入结果对照评测集（严格按合入时间三切分）。',
      },
      actorId ?? 'super_admin',
    );
    setId = created.id;
  } else {
    setId = 'dry_run';
  }

  // 1. Query confirmed fault PRs (negative samples) on default branch
  const escapeClause = source === 'outcome_escape'
    ? "AND m.latest_ai_review_verdict IN ('clean','suggestions_only')"
    : '';
  const faultAttrRows = await oldSql(store.pg).all(
        `SELECT m.pr_number, m.title, m.base_ref, m.head_ref, m.head_sha, m.merge_commit_sha,
                m.merged_at, m.changed_files, m.additions, m.deletions,
                a.outcome_kind, a.confidence, a.evidence_type, a.evidence_ref, a.detected_at
         FROM pr_outcome_attributions a
         INNER JOIN pr_lifecycle_metrics m
           ON m.repository_id = a.repository_id AND m.pr_number = a.target_pr_number
         WHERE a.repository_id=?
           AND a.confidence IN ('deterministic','manual_confirmed')
           AND m.state='merged' AND m.target_is_default_branch=1
           AND m.merged_at >= ? AND m.merged_at <= ?
           ${escapeClause}
         ORDER BY m.merged_at ASC, m.pr_number ASC`,
        repositoryId,
        lookbackCutoffIso,
        nowIso,
      );

  const faultMap = new Map<number, OutcomeMiningCandidate>();
  for (const r of faultAttrRows) {
    const prNumber = Number(r.pr_number);
    let entry = faultMap.get(prNumber);
    if (!entry) {
      entry = {
        pr_number: prNumber,
        title: String(r.title || ''),
        base_ref: String(r.base_ref || ''),
        head_ref: String(r.head_ref || ''),
        head_sha: typeof r.head_sha === 'string' ? r.head_sha : null,
        merge_commit_sha: typeof r.merge_commit_sha === 'string' ? r.merge_commit_sha : null,
        merged_at: String(r.merged_at),
        changed_files: r.changed_files == null ? null : Number(r.changed_files),
        additions: r.additions == null ? null : Number(r.additions),
        deletions: r.deletions == null ? null : Number(r.deletions),
        ground_truth: 'fault',
        outcome_kinds: [],
        attributions: [],
      };
      faultMap.set(prNumber, entry);
    }
    const kind = String(r.outcome_kind);
    if (!entry.outcome_kinds.includes(kind)) entry.outcome_kinds.push(kind);
    entry.attributions.push({
      outcome_kind: kind,
      confidence: String(r.confidence),
      evidence_type: String(r.evidence_type),
      evidence_ref: String(r.evidence_ref),
      detected_at: String(r.detected_at),
    });
  }
  const faultCandidates = [...faultMap.values()];

  // 2. Query safe control PRs (positive samples): merged to default branch >= minSafeAgeDays ago, zero non-dismissed anomalies, not a revert
  let safeCandidates: OutcomeMiningCandidate[] = [];
  if (includeSafeControls && faultCandidates.length > 0) {
    const safeRows = await oldSql(store.pg).all(
      `SELECT m.pr_number, m.title, m.base_ref, m.head_ref, m.head_sha, m.merge_commit_sha,
              m.merged_at, m.changed_files, m.additions, m.deletions
       FROM pr_lifecycle_metrics m
       WHERE m.repository_id=?
         AND m.state='merged' AND m.target_is_default_branch=1
         AND m.is_revert=0
         AND m.merged_at >= ? AND m.merged_at <= ?
         AND NOT EXISTS (
           SELECT 1 FROM pr_outcome_attributions a
           WHERE a.repository_id = m.repository_id
             AND a.target_pr_number = m.pr_number
             AND a.confidence != 'manual_dismissed'
         )
       ORDER BY m.merged_at ASC, m.pr_number ASC`,
      repositoryId,
      lookbackCutoffIso,
      safeCutoffIso,
    );
    const allSafe: OutcomeMiningCandidate[] = safeRows
      .filter(r => !faultMap.has(Number(r.pr_number)))
      .map(r => ({
        pr_number: Number(r.pr_number),
        title: String(r.title || ''),
        base_ref: String(r.base_ref || ''),
        head_ref: String(r.head_ref || ''),
        head_sha: typeof r.head_sha === 'string' ? r.head_sha : null,
        merge_commit_sha: typeof r.merge_commit_sha === 'string' ? r.merge_commit_sha : null,
        merged_at: String(r.merged_at),
        changed_files: r.changed_files == null ? null : Number(r.changed_files),
        additions: r.additions == null ? null : Number(r.additions),
        deletions: r.deletions == null ? null : Number(r.deletions),
        ground_truth: 'safe',
        outcome_kinds: [],
        attributions: [],
      }));
    const targetSafeCount = Math.round(faultCandidates.length * safeRatio);
    safeCandidates = selectStratifiedSafeControls(allSafe, targetSafeCount);
  }

  // 3. Strict chronological 3-way split by merged_at
  const assignments = assignChronologicalSplits([...faultCandidates, ...safeCandidates]);

  const counts = { total: assignments.length, fault: 0, safe: 0, train: 0, validation: 0, test: 0 };
  const boundaries = {
    train_max_merged_at: null as string | null,
    validation_min_merged_at: null as string | null,
    validation_max_merged_at: null as string | null,
    test_min_merged_at: null as string | null,
  };

  for (const { item, split } of assignments) {
    if (item.ground_truth === 'fault') counts.fault++;
    else counts.safe++;
    counts[split]++;
    if (split === 'train') {
      if (!boundaries.train_max_merged_at || item.merged_at > boundaries.train_max_merged_at) {
        boundaries.train_max_merged_at = item.merged_at;
      }
    } else if (split === 'validation') {
      if (!boundaries.validation_min_merged_at || item.merged_at < boundaries.validation_min_merged_at) {
        boundaries.validation_min_merged_at = item.merged_at;
      }
      if (!boundaries.validation_max_merged_at || item.merged_at > boundaries.validation_max_merged_at) {
        boundaries.validation_max_merged_at = item.merged_at;
      }
    } else if (split === 'test') {
      if (!boundaries.test_min_merged_at || item.merged_at < boundaries.test_min_merged_at) {
        boundaries.test_min_merged_at = item.merged_at;
      }
    }
  }

  if (dryRun) {
    return {
      set_id: setId,
      repository_id: repositoryId,
      source,
      dry_run: true,
      imported: 0,
      skipped_existing: 0,
      counts,
      temporal_boundaries: boundaries,
      tasks: [],
    };
  }

  // 4. Persist atomically with deduplication; return ONLY EvalTaskSummary (never expected!)
  const importedTasks: EvalTaskSummary[] = [];
  let skippedExisting = 0;

  await store.pg.transaction(async sql => {
    // Serialize repeated imports before checking both task_key and source_ref.
    await sql`SELECT id FROM eval_sets WHERE id=${setId} AND repository_id=${repositoryId} FOR UPDATE`;
    for (const { item, split } of assignments) {
      const prompt = buildOutcomeEvalPrompt(repoFullName, item);
      const taskKey = evalTaskKey(prompt);
      const sourceRef = `pr_outcome:${repositoryId}#${item.pr_number}`;
      const existing = await oldSql(store.pg).get(
        'SELECT id FROM eval_tasks WHERE set_id=? AND (task_key=? OR source_ref=?)',
        setId,
        taskKey,
        sourceRef,
      );
      if (existing) {
        skippedExisting++;
        continue;
      }

      const rawTitle = `PR #${item.pr_number}: ${item.title || 'Pull Request'}`;
      const title = rawTitle.slice(0, EVAL_TASK_TITLE_MAX);
      const context = buildOutcomeEvalContext(repositoryId, repoFullName, item);
      const expected = buildOutcomeEvalExpected(item);
      evalChecks(expected.checks);

      const tags = [
        'outcome-mining',
        item.ground_truth,
        ...item.outcome_kinds.map(k => `outcome:${k}`),
      ].slice(0, 20);
      const id = 'evaltask_' + randomId().slice(0, 24);
      const evalSource: EvalSource = source;

      await oldSql(store.pg).run(
        `INSERT INTO eval_tasks(
           id, set_id, repository_id, split, task_key, title, prompt, context, expected,
           source, source_ref, tags, status, created_at, created_by
         ) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', ?, ?)`,
        id,
        setId,
        repositoryId,
        split,
        taskKey,
        title,
        prompt,
        JSON.stringify(context),
        JSON.stringify(expected),
        evalSource,
        sourceRef,
        JSON.stringify(tags),
        nowIso,
        actorId,
      );
      const inserted = (await oldSql(store.pg).get('SELECT * FROM eval_tasks WHERE id=?', id))!;
      // CRITICAL: toEvalTaskSummary strips `expected` to enforce private isolation invariant.
      importedTasks.push(toEvalTaskSummary(inserted));
    }
    store.audit(actorId ?? 'super_admin', 'eval_outcome_mining.imported', `${setId}:${importedTasks.length}`, repositoryId);
  });

  return {
    set_id: setId,
    repository_id: repositoryId,
    source,
    dry_run: false,
    imported: importedTasks.length,
    skipped_existing: skippedExisting,
    counts,
    temporal_boundaries: boundaries,
    tasks: importedTasks,
  };
}
