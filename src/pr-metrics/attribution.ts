import { metrics, writeMetrics } from './repo.js';
import { randomUUID } from 'node:crypto';
import type { Store } from '../storage/database.js';
import { fail } from '../core/security.js';
import {
  DEFAULT_HIGH_RISK_RULES,
  PR_OUTCOME_CONFIDENCES,
  PR_OUTCOME_EVIDENCE_TYPES,
  PR_OUTCOME_KINDS,
  type PrOutcomeAttributionRow,
  type PrOutcomeConfidence,
  type PrOutcomeEvidenceType,
  type PrOutcomeKind,
} from './types.js';
import { mapAttributionRow, readDeliveryHealthRow } from './storage.js';

const HIGH_RISK_LABELS = new Set([
  'security',
  'high-risk',
  'high_risk',
  'release',
  'compliance',
  'legal',
  'breaking-change',
  'breaking',
  'workflow',
  'ci-cd',
]);

const FIX_FORWARD_LABELS = new Set([
  'regression',
  'fix-forward',
  'fix_forward',
  'hotfix',
  'revert-alternative',
]);

const INCIDENT_LABELS = new Set([
  'incident',
  'regression',
  'postmortem',
  'outage',
  'sev0',
  'sev1',
  'p0',
]);

export interface HighRiskHeuristicResult {
  isHighRisk: boolean;
  reasons: string[];
}

export function classifyHighRiskHeuristic(input: {
  files?: string[];
  labels?: string[];
  title?: string;
  customPatterns?: string[];
}): HighRiskHeuristicResult {
  const reasons: string[] = [];
  const addReason = (reason: string) => {
    if (!reasons.includes(reason)) reasons.push(reason);
  };

  const files = Array.isArray(input.files) ? input.files : [];
  for (const rule of DEFAULT_HIGH_RISK_RULES) {
    const re = new RegExp(rule.pattern, 'i');
    const matched = files.find(f => re.test(f));
    if (matched) addReason(`${rule.label}: ${matched}`);
  }

  for (const pattern of input.customPatterns ?? []) {
    if (!pattern.trim()) continue;
    try {
      const re = new RegExp(pattern, 'i');
      const matched = files.find(f => re.test(f));
      if (matched) addReason(`自定义高风险范围(${pattern}): ${matched}`);
    } catch {
      // Ignore invalid legacy custom pattern
    }
  }

  for (const label of input.labels ?? []) {
    const normalized = label.trim().toLowerCase();
    if (HIGH_RISK_LABELS.has(normalized)) {
      addReason(`高风险标签: ${label.trim()}`);
    }
  }

  return {
    isHighRisk: reasons.length > 0,
    reasons: reasons.slice(0, 8),
  };
}

export interface RevertDetectionResult {
  isRevert: boolean;
  revertedPrNumbers: number[];
  revertedCommitShas: string[];
  revertedTitle: string | null;
}

/**
 * Pure parser for deterministic GitHub revert conventions:
 * - PR title: `Revert "..."` (odd nesting only; `Revert "Revert ..."` re-applies) or `revert: ...`
 * - Body / commits: `This reverts commit <sha>` / `Reverts #<N>` / `Reverts <owner>/<repo>#<N>` / PR URL
 */
export function parseRevertSignals(title: string, body: string, commitMessages: string[] = []): RevertDetectionResult {
  const trimmedTitle = title.trim();
  const prNums = new Set<number>();
  const shas = new Set<string>();
  let revertedTitle: string | null = null;
  let isRevert = false;

  // Count nested `Revert "..."` layers so re-reverts (`Revert "Revert ..."`) are not counted as reverts.
  let depth = 0;
  let cursor = trimmedTitle;
  while (/^revert\s+"(.+)"$/i.test(cursor)) {
    const match = /^revert\s+"(.+)"$/i.exec(cursor);
    if (!match?.[1]) break;
    depth++;
    cursor = match[1].trim();
  }
  if (depth % 2 === 1) {
    isRevert = true;
    revertedTitle = cursor;
  } else if (depth === 0 && /^revert(?:\([^)]*\))?:\s+/i.test(trimmedTitle)) {
    isRevert = true;
    revertedTitle = trimmedTitle.replace(/^revert(?:\([^)]*\))?:\s+/i, '').trim() || null;
  }

  const texts = [trimmedTitle, body || '', ...commitMessages];
  for (const text of texts) {
    if (!text) continue;
    for (const match of text.matchAll(/\bThis reverts commit\s+([0-9a-f]{7,40})\b/gi)) {
      if (match[1]) {
        shas.add(match[1].toLowerCase());
        isRevert = true;
      }
    }
    for (const match of text.matchAll(/\bReverts\s+(?:[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)?#(\d+)\b/gi)) {
      const n = Number(match[1]);
      if (Number.isSafeInteger(n) && n >= 1) {
        prNums.add(n);
        isRevert = true;
      }
    }
    for (const match of text.matchAll(/\bReverts\s+https?:\/\/github\.com\/[^/\s]+\/[^/\s]+\/pull\/(\d+)\b/gi)) {
      const n = Number(match[1]);
      if (Number.isSafeInteger(n) && n >= 1) {
        prNums.add(n);
        isRevert = true;
      }
    }
  }

  // Also extract trailing `(#123)` from `Revert "feat: something (#123)"`
  if (isRevert && revertedTitle) {
    const suffix = /\(#(\d+)\)\s*$/.exec(revertedTitle);
    if (suffix?.[1]) {
      const n = Number(suffix[1]);
      if (Number.isSafeInteger(n) && n >= 1) prNums.add(n);
    }
  }

  return {
    isRevert,
    revertedPrNumbers: [...prNums],
    revertedCommitShas: [...shas],
    revertedTitle,
  };
}

/**
 * Pure parser for inferred fix-forward / regression-fix references in PR title/body/labels.
 */
export function parseFixForwardSignals(title: string, body: string, labels: string[] = []): number[] {
  const refs = new Set<number>();
  const combined = `${title || ''}\n${body || ''}`;

  const explicitPatterns = [
    /\bfix(?:es|ed)?\s+(?:a\s+|the\s+)?(?:regression|bug|breakage|issue|fault|failure)\s+(?:from|in|introduced\s+(?:by|in)|caused\s+by)\s+(?:PR\s*)?#(\d+)\b/gi,
    /\bfix[- ]?forward\s+(?:for|of|from)?\s*(?:PR\s*)?#(\d+)\b/gi,
    /\bfollow[- ]?up\s+fix\s+(?:for|to|of)\s+(?:PR\s*)?#(\d+)\b/gi,
    /\bregression\s+(?:from|introduced\s+(?:by|in)|caused\s+by)\s+(?:PR\s*)?#(\d+)\b/gi,
    /(?:回归修复|修复回归|修复由)\s*(?:PR\s*)?#(\d+)/gi,
  ];
  for (const re of explicitPatterns) {
    for (const m of combined.matchAll(re)) {
      const n = Number(m[1]);
      if (Number.isSafeInteger(n) && n >= 1) refs.add(n);
    }
  }

  const hasFixForwardLabel = labels.some(l => FIX_FORWARD_LABELS.has(l.trim().toLowerCase()));
  if (hasFixForwardLabel) {
    for (const m of combined.matchAll(/(?:from|of|for|in|by)\s+(?:PR\s*)?#(\d+)\b/gi)) {
      const n = Number(m[1]);
      if (Number.isSafeInteger(n) && n >= 1) refs.add(n);
    }
  }

  return [...refs];
}

export function parseIncidentIssueSignals(title: string, body: string, labels: string[] = []): number[] {
  const hasIncidentLabel = labels.some(l => INCIDENT_LABELS.has(l.trim().toLowerCase()));
  const combined = `${title || ''}\n${body || ''}`;
  const refs = new Set<number>();

  const explicitPatterns = [
    /\b(?:introduced|caused|triggered|regressed)\s+(?:by|in)\s+(?:PR\s*)?#(\d+)\b/gi,
    /\bregression\s+(?:from|in|of)\s+(?:PR\s*)?#(\d+)\b/gi,
    /(?:由|引入自)\s*(?:PR\s*)?#(\d+)\s*(?:引入|导致)/gi,
  ];
  for (const re of explicitPatterns) {
    for (const m of combined.matchAll(re)) {
      const n = Number(m[1]);
      if (Number.isSafeInteger(n) && n >= 1) refs.add(n);
    }
  }

  if (hasIncidentLabel && refs.size === 0) {
    for (const m of combined.matchAll(/\bPR\s*#(\d+)\b/gi)) {
      const n = Number(m[1]);
      if (Number.isSafeInteger(n) && n >= 1) refs.add(n);
    }
  }

  return [...refs];
}

export async function upsertOutcomeAttribution(
  store: Store,
  input: {
    repositoryId: string;
    targetPrNumber: number;
    outcomeKind: PrOutcomeKind;
    evidenceType: PrOutcomeEvidenceType;
    evidenceRef: string;
    confidence: PrOutcomeConfidence;
    reason: string;
    detectedAt: string;
    reviewedBy?: string | null;
    reviewedAt?: string | null;
  },
): Promise<{ id: string; created: boolean }> {
  const existing = await metrics.get(store,
    `SELECT id, confidence FROM pr_outcome_attributions
     WHERE repository_id=? AND target_pr_number=? AND outcome_kind=? AND evidence_type=? AND evidence_ref=?`,
    input.repositoryId,
    input.targetPrNumber,
    input.outcomeKind,
    input.evidenceType,
    input.evidenceRef,
  );
  if (existing) {
    // Preserve explicit human confirmation/dismissal on automated re-detection.
    const existingConf = String(existing.confidence);
    if ((existingConf === 'manual_confirmed' || existingConf === 'manual_dismissed')
      && (input.confidence === 'deterministic' || input.confidence === 'inferred')) {
      return { id: String(existing.id), created: false };
    }
    await metrics.run(store,
      `UPDATE pr_outcome_attributions
       SET confidence=?, reason=?, reviewed_by=COALESCE(?, reviewed_by), reviewed_at=COALESCE(?, reviewed_at)
       WHERE id=?`,
      input.confidence,
      input.reason,
      input.reviewedBy ?? null,
      input.reviewedAt ?? null,
      existing.id,
    );
    await syncPrOutcomeSummary(store, input.repositoryId, input.targetPrNumber, input.detectedAt);
    return { id: String(existing.id), created: false };
  }

  const id = `poa_${randomUUID().replace(/-/g, '').slice(0, 16)}`;
  await metrics.run(store,
    `INSERT INTO pr_outcome_attributions(
       id, repository_id, target_pr_number, outcome_kind, evidence_type, evidence_ref,
       confidence, reason, detected_at, reviewed_by, reviewed_at
     ) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    id,
    input.repositoryId,
    input.targetPrNumber,
    input.outcomeKind,
    input.evidenceType,
    input.evidenceRef,
    input.confidence,
    input.reason,
    input.detectedAt,
    input.reviewedBy ?? null,
    input.reviewedAt ?? null,
  );
  await syncPrOutcomeSummary(store, input.repositoryId, input.targetPrNumber, input.detectedAt);
  return { id, created: true };
}

/**
 * Recomputes cached outcome summary fields on `pr_lifecycle_metrics` from all non-dismissed attributions.
 */
export async function syncPrOutcomeSummary(store: Store, repositoryId: string, targetPrNumber: number, nowIso = new Date().toISOString()): Promise<void> {
  const rows = await metrics.all(store,
    `SELECT outcome_kind, evidence_type, evidence_ref, detected_at
     FROM pr_outcome_attributions
     WHERE repository_id=? AND target_pr_number=? AND confidence != 'manual_dismissed'
     ORDER BY detected_at ASC`,
    repositoryId,
    targetPrNumber,
  );

  let revertedByPr: number | null = null;
  let revertedAt: string | null = null;
  let fixForwardCount = 0;
  let incidentCount = 0;

  for (const row of rows) {
    const kind = String(row.outcome_kind);
    if (kind === 'revert') {
      if (revertedAt === null) {
        revertedAt = String(row.detected_at);
        const ref = String(row.evidence_ref || '');
        const prMatch = /^pr:(\d+)$/.exec(ref) ?? /^#?(\d+)$/.exec(ref);
        revertedByPr = prMatch?.[1] ? Number(prMatch[1]) : 0;
      }
    } else if (kind === 'fix_forward') {
      fixForwardCount++;
    } else if (kind === 'incident_issue' || kind === 'nightly_regression' || kind === 'release_block') {
      incidentCount++;
    }
  }

  await metrics.run(store,
    `UPDATE pr_lifecycle_metrics
     SET reverted_by_pr_number=?, reverted_at=?, fixed_forward_by_count=?, linked_incident_count=?, updated_at=?
     WHERE repository_id=? AND pr_number=?`,
    revertedByPr,
    revertedAt,
    fixForwardCount,
    incidentCount,
    nowIso,
    repositoryId,
    targetPrNumber,
  );
}

/**
 * Runs deterministic revert & inferred fix-forward attribution for a merged PR.
 * Returns number of newly created attributions.
 */
export async function attributeMergedPullRequest(
  store: Store,
  input: {
    repositoryId: string;
    prNumber: number;
    title: string;
    body: string;
    labels?: string[];
    commitMessages?: string[];
    mergedAt: string;
    targetIsDefaultBranch: boolean;
  },
): Promise<{ created: number; isRevert: boolean; revertsPrNumber: number | null; fixForwardOfPrNumber: number | null }> {
  let created = 0;
  let revertsPrNumber: number | null = null;
  let fixForwardOfPrNumber: number | null = null;

  const revert = parseRevertSignals(input.title, input.body, input.commitMessages);
  if (revert.isRevert) {
    const targetNumbers = new Set<number>();
    for (const num of revert.revertedPrNumbers) {
      if (num !== input.prNumber) targetNumbers.add(num);
    }
    for (const sha of revert.revertedCommitShas) {
      const matched = await metrics.get(store,
        `SELECT pr_number FROM pr_lifecycle_metrics
         WHERE repository_id=? AND merge_commit_sha IS NOT NULL AND lower(merge_commit_sha) LIKE ?
         LIMIT 1`,
        input.repositoryId,
        `${sha}%`,
      );
      if (matched && Number(matched.pr_number) !== input.prNumber) {
        targetNumbers.add(Number(matched.pr_number));
      }
    }
    if (targetNumbers.size === 0 && revert.revertedTitle) {
      const strippedTitle = revert.revertedTitle.replace(/\s*\(#\d+\)\s*$/, '').trim();
      const matched = await metrics.get(store,
        `SELECT pr_number FROM pr_lifecycle_metrics
         WHERE repository_id=? AND state='merged' AND pr_number != ?
           AND (lower(title)=lower(?) OR lower(title)=lower(?))
         ORDER BY merged_at DESC LIMIT 1`,
        input.repositoryId,
        input.prNumber,
        revert.revertedTitle,
        strippedTitle,
      );
      if (matched) targetNumbers.add(Number(matched.pr_number));
    }

    for (const targetPr of targetNumbers) {
      if (revertsPrNumber === null) revertsPrNumber = targetPr;
      const res = await upsertOutcomeAttribution(store, {
        repositoryId: input.repositoryId,
        targetPrNumber: targetPr,
        outcomeKind: 'revert',
        evidenceType: 'pr',
        evidenceRef: `pr:${input.prNumber}`,
        confidence: 'deterministic',
        reason: `PR #${input.prNumber} 回滚了 PR #${targetPr}（${input.title.slice(0, 120)}）`,
        detectedAt: input.mergedAt,
      });
      if (res.created) created++;
    }

    await metrics.run(store,
      `UPDATE pr_lifecycle_metrics
       SET is_revert=1, reverts_pr_number=?, updated_at=?
       WHERE repository_id=? AND pr_number=?`,
      revertsPrNumber,
      input.mergedAt,
      input.repositoryId,
      input.prNumber,
    );
  }

  // Only infer fix-forward when not already a revert PR
  if (!revert.isRevert && input.targetIsDefaultBranch) {
    const fixRefs = parseFixForwardSignals(input.title, input.body, input.labels);
    const mergedMs = Date.parse(input.mergedAt);
    for (const targetPr of fixRefs) {
      if (targetPr === input.prNumber) continue;
      const targetRow = await metrics.get(store,
        `SELECT pr_number, merged_at, target_is_default_branch FROM pr_lifecycle_metrics
         WHERE repository_id=? AND pr_number=? AND state='merged'`,
        input.repositoryId,
        targetPr,
      );
      if (!targetRow || Number(targetRow.target_is_default_branch) !== 1) continue;
      const targetMergedMs = Date.parse(String(targetRow.merged_at || ''));
      if (Number.isFinite(mergedMs) && Number.isFinite(targetMergedMs) && targetMergedMs > mergedMs) continue;
      if (fixForwardOfPrNumber === null) fixForwardOfPrNumber = targetPr;
      const res = await upsertOutcomeAttribution(store, {
        repositoryId: input.repositoryId,
        targetPrNumber: targetPr,
        outcomeKind: 'fix_forward',
        evidenceType: 'pr',
        evidenceRef: `pr:${input.prNumber}`,
        confidence: 'inferred',
        reason: `PR #${input.prNumber} 疑似为 PR #${targetPr} 的回归修复（${input.title.slice(0, 120)}）`,
        detectedAt: input.mergedAt,
      });
      if (res.created) created++;
    }
    if (fixForwardOfPrNumber !== null) {
      await metrics.run(store,
        `UPDATE pr_lifecycle_metrics SET fix_forward_of_pr_number=?, updated_at=? WHERE repository_id=? AND pr_number=?`,
        fixForwardOfPrNumber,
        input.mergedAt,
        input.repositoryId,
        input.prNumber,
      );
    }
  }

  return { created, isRevert: revert.isRevert, revertsPrNumber, fixForwardOfPrNumber };
}

export async function attributeIncidentIssue(
  store: Store,
  input: {
    repositoryId: string;
    issueNumber: number;
    title: string;
    body: string;
    labels: string[];
    occurredAt: string;
  },
): Promise<number> {
  const refs = parseIncidentIssueSignals(input.title, input.body, input.labels);
  let created = 0;
  for (const targetPr of refs) {
    const targetRow = await metrics.get(store,
      `SELECT pr_number FROM pr_lifecycle_metrics WHERE repository_id=? AND pr_number=? AND state='merged'`,
      input.repositoryId,
      targetPr,
    );
    if (!targetRow) continue;
    const res = await upsertOutcomeAttribution(store, {
      repositoryId: input.repositoryId,
      targetPrNumber: targetPr,
      outcomeKind: 'incident_issue',
      evidenceType: 'issue',
      evidenceRef: `issue:${input.issueNumber}`,
      confidence: 'inferred',
      reason: `Issue #${input.issueNumber} 指向 PR #${targetPr}（${input.title.slice(0, 120)}）`,
      detectedAt: input.occurredAt,
    });
    if (res.created) created++;
  }
  return created;
}

export async function createManualAttribution(
  store: Store,
  repositoryId: string,
  input: Record<string, unknown>,
  reviewer: string,
  nowIso = new Date().toISOString(),
): Promise<PrOutcomeAttributionRow> {
  const targetPr = Number(input.target_pr_number);
  if (!Number.isSafeInteger(targetPr) || targetPr < 1) fail(400, 'pr_metrics_invalid_target_pr', 'target_pr_number');
  const outcomeKind = String(input.outcome_kind || '') as PrOutcomeKind;
  if (!(PR_OUTCOME_KINDS as readonly string[]).includes(outcomeKind)) fail(400, 'pr_metrics_invalid_outcome_kind', 'outcome_kind');
  const evidenceType = String(input.evidence_type || 'manual') as PrOutcomeEvidenceType;
  if (!(PR_OUTCOME_EVIDENCE_TYPES as readonly string[]).includes(evidenceType)) fail(400, 'pr_metrics_invalid_evidence_type', 'evidence_type');
  const evidenceRef = typeof input.evidence_ref === 'string' && input.evidence_ref.trim()
    ? input.evidence_ref.trim().slice(0, 200)
    : `manual:${Date.now()}`;
  const reason = typeof input.reason === 'string' ? input.reason.trim().slice(0, 1000) : '';
  const confidenceRaw = typeof input.confidence === 'string' ? input.confidence : 'manual_confirmed';
  if (confidenceRaw !== 'manual_confirmed' && confidenceRaw !== 'manual_dismissed') {
    return fail(400, 'pr_metrics_invalid_confidence', 'confidence');
  }
  const detectedAt = typeof input.detected_at === 'string' && Number.isFinite(Date.parse(input.detected_at))
    ? new Date(Date.parse(input.detected_at)).toISOString()
    : nowIso;

  return writeMetrics(store, repositoryId, async () => {
    const { id } = await upsertOutcomeAttribution(store, {
      repositoryId,
      targetPrNumber: targetPr,
      outcomeKind,
      evidenceType,
      evidenceRef,
      confidence: confidenceRaw,
      reason,
      detectedAt,
      reviewedBy: reviewer,
      reviewedAt: nowIso,
    });
    const row = await metrics.get(store, 'SELECT * FROM pr_outcome_attributions WHERE id=?', id);
    return mapAttributionRow(row!);
  });
}

export async function reviewAttribution(
  store: Store,
  repositoryId: string,
  attrId: string,
  input: Record<string, unknown>,
  reviewer: string,
  nowIso = new Date().toISOString(),
): Promise<PrOutcomeAttributionRow> {
  const existing = await metrics.get(store,
    'SELECT * FROM pr_outcome_attributions WHERE id=? AND repository_id=?',
    attrId,
    repositoryId,
  );
  if (!existing) return fail(404, 'pr_metrics_attribution_not_found');

  const confidence = String(input.confidence || '') as PrOutcomeConfidence;
  if (confidence !== 'manual_confirmed' && confidence !== 'manual_dismissed') {
    return fail(400, 'pr_metrics_invalid_confidence', 'confidence');
  }
  const reason = typeof input.reason === 'string' ? input.reason.trim().slice(0, 1000) : String(existing.reason || '');

  return writeMetrics(store, repositoryId, async () => {
    await metrics.run(store,
      `UPDATE pr_outcome_attributions
       SET confidence=?, reason=?, reviewed_by=?, reviewed_at=?
       WHERE id=? AND repository_id=?`,
      confidence,
      reason,
      reviewer,
      nowIso,
      attrId,
      repositoryId,
    );
    await syncPrOutcomeSummary(store, repositoryId, Number(existing.target_pr_number), nowIso);
    const updated = await metrics.get(store, 'SELECT * FROM pr_outcome_attributions WHERE id=?', attrId);
    return mapAttributionRow(updated!);
  });
}

export async function listRepositoryAttributions(
  store: Store,
  repositoryId: string,
  options: { confidence?: string; outcomeKind?: string; targetPr?: number; limit?: number; offset?: number } = {},
): Promise<{ attributions: PrOutcomeAttributionRow[]; total: number }> {
  const clauses = ['repository_id=?'];
  const args: (string | number)[] = [repositoryId];
  if (options.confidence && (PR_OUTCOME_CONFIDENCES as readonly string[]).includes(options.confidence)) {
    clauses.push('confidence=?');
    args.push(options.confidence);
  }
  if (options.outcomeKind && (PR_OUTCOME_KINDS as readonly string[]).includes(options.outcomeKind)) {
    clauses.push('outcome_kind=?');
    args.push(options.outcomeKind);
  }
  if (options.targetPr !== undefined && Number.isSafeInteger(options.targetPr) && options.targetPr >= 1) {
    clauses.push('target_pr_number=?');
    args.push(options.targetPr);
  }
  const where = clauses.join(' AND ');
  const totalRow = await metrics.get(store, `SELECT count(*) AS total FROM pr_outcome_attributions WHERE ${where}`, ...args);
  const limit = Math.max(1, Math.min(200, Math.floor(options.limit ?? 50)));
  const offset = Math.max(0, Math.floor(options.offset ?? 0));
  const rows = await metrics.all(store,
    `SELECT * FROM pr_outcome_attributions WHERE ${where} ORDER BY detected_at DESC, id DESC LIMIT ? OFFSET ?`,
    ...args,
    limit,
    offset,
  );
  return { attributions: rows.map(mapAttributionRow), total: Number(totalRow?.total || 0) };
}

/**
 * Finds default-branch PRs merged between a Nightly workflow's last green run and latest red run.
 */
export async function findNightlyRegressionCandidates(
  store: Store,
  repositoryId: string,
  lastSuccessAt: string | null,
  lastRunAt: string | null,
  limit = 15,
): Promise<Array<{ pr_number: number; title: string; merged_at: string; merge_commit_sha: string | null }>> {
  if (!lastRunAt) return [];
  const startIso = lastSuccessAt || new Date(Date.parse(lastRunAt) - 48 * 3600_000).toISOString();
  const rows = await metrics.all(store,
    `SELECT pr_number, title, merged_at, merge_commit_sha
     FROM pr_lifecycle_metrics
     WHERE repository_id=? AND state='merged' AND target_is_default_branch=1
       AND merged_at > ? AND merged_at <= ?
     ORDER BY merged_at DESC
     LIMIT ?`,
    repositoryId,
    startIso,
    lastRunAt,
    limit,
  );
  return rows.map(r => ({
    pr_number: Number(r.pr_number),
    title: String(r.title || ''),
    merged_at: String(r.merged_at),
    merge_commit_sha: typeof r.merge_commit_sha === 'string' ? r.merge_commit_sha : null,
  }));
}

export async function refreshPrHighRiskHeuristic(
  store: Store,
  repositoryId: string,
  prNumber: number,
  input: { files?: string[]; labels?: string[]; title?: string },
  nowIso = new Date().toISOString(),
): Promise<void> {
  const existing = await metrics.get(store,
    'SELECT high_risk_source FROM pr_lifecycle_metrics WHERE repository_id=? AND pr_number=?',
    repositoryId,
    prNumber,
  );
  if (!existing) return;
  // Never downgrade AI classifier or hard_floor classifications once Stage 3 is active.
  if (existing.high_risk_source === 'ai_classifier' || existing.high_risk_source === 'hard_floor') return;
  const health = await readDeliveryHealthRow(store, repositoryId);
  const result = classifyHighRiskHeuristic({
    files: input.files,
    labels: input.labels,
    title: input.title,
    customPatterns: health.high_risk_patterns,
  });
  await metrics.run(store,
    `UPDATE pr_lifecycle_metrics
     SET is_high_risk=?, high_risk_source=?, high_risk_reasons=?, updated_at=?
     WHERE repository_id=? AND pr_number=?`,
    result.isHighRisk ? 1 : 0,
    result.isHighRisk ? 'heuristic' : null,
    JSON.stringify(result.reasons),
    nowIso,
    repositoryId,
    prNumber,
  );
}
