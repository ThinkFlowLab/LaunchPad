import { Redactor } from '../agent/common.js';
import { configuredRedactor, publicContent } from '../core/redaction.js';
import type { Json } from '../core/security.js';
import type { Store } from '../storage/database.js';
import {
  EVENT_ENVELOPE_SCHEMA_VERSION,
  EVENT_FILTER_LIMITS,
  resolveCanonicalEventType,
  type CanonicalEventEnvelope,
  type PlatformEventType,
} from './types.js';

/** Safe linear-time glob matcher supporting `*`, `**`, and `?` (zero regex backtracking / ReDoS). */
export function matchGlob(value: string, pattern: string, caseInsensitive = false): boolean {
  const src = caseInsensitive ? value.toLowerCase() : value;
  const pat = (caseInsensitive ? pattern.toLowerCase() : pattern).trim();
  if (!pat) return false;
  if (pat === '*' || pat === '**') return true;
  const norm = pat.replace(/\*{2,}/g, '*');
  let si = 0;
  let pi = 0;
  let starIdx = -1;
  let matchIdx = 0;
  while (si < src.length) {
    if (pi < norm.length && (norm[pi] === '?' || norm[pi] === src[si])) {
      si++;
      pi++;
    } else if (pi < norm.length && norm[pi] === '*') {
      starIdx = pi;
      matchIdx = si;
      pi++;
    } else if (starIdx !== -1) {
      pi = starIdx + 1;
      matchIdx++;
      si = matchIdx;
    } else {
      return false;
    }
  }
  while (pi < norm.length && norm[pi] === '*') pi++;
  return pi === norm.length;
}

/** Matches a file path against a glob pattern (`*` matches within a segment, `**` spans segments). */
export function matchPathGlob(filePath: string, pattern: string): boolean {
  const path = filePath.replace(/^\/+/, '').trim();
  const pat = pattern.replace(/^\/+/, '').trim();
  if (!path || !pat) return false;
  if (pat === '**' || pat === '*') return true;
  if (pat.endsWith('/')) return path.startsWith(pat);
  if (!pat.includes('**') && pat.includes('/')) {
    const pSegs = pat.split('/');
    const fSegs = path.split('/');
    if (pSegs.length !== fSegs.length) return false;
    return pSegs.every((seg, i) => matchGlob(fSegs[i]!, seg, false));
  }
  if (!pat.includes('/') && !pat.includes('**')) {
    const base = path.split('/').at(-1) ?? path;
    return matchGlob(path, pat, false) || matchGlob(base, pat, false);
  }
  const pSegs = pat.split('/');
  const fSegs = path.split('/');
  const memo = new Map<number, boolean>();
  const dp = (fi: number, pi: number): boolean => {
    if (fi === fSegs.length && pi === pSegs.length) return true;
    if (pi === pSegs.length) return false;
    const key = fi * (pSegs.length + 1) + pi;
    const cached = memo.get(key);
    if (cached !== undefined) return cached;
    let ok = false;
    const seg = pSegs[pi]!;
    if (seg === '**') {
      ok = dp(fi, pi + 1) || (fi < fSegs.length && dp(fi + 1, pi));
    } else if (fi < fSegs.length && matchGlob(fSegs[fi]!, seg, false)) {
      ok = dp(fi + 1, pi + 1);
    }
    memo.set(key, ok);
    return ok;
  };
  return dp(0, 0);
}

const EXCERPT_FIELDS = [
  'body_excerpt',
  'comment_body_excerpt',
  'review_body_excerpt',
  'root_cause_summary',
  'summary_excerpt',
] as const;

function strOrNull(value: unknown, maxLen = 160): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed ? trimmed.slice(0, maxLen) : null;
}

function isoTime(value: number | string | Date | undefined): string {
  if (value instanceof Date) return Number.isFinite(value.getTime()) ? value.toISOString() : new Date(0).toISOString();
  if (typeof value === 'number') return Number.isFinite(value) ? new Date(value).toISOString() : new Date(0).toISOString();
  if (typeof value === 'string' && value.trim()) {
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed)) return new Date(parsed).toISOString();
  }
  return new Date().toISOString();
}

function shrinkDataForCap(data: Json, excerptLimit: number, listLimit: number): Json {
  const out: Json = { ...data };
  for (const field of EXCERPT_FIELDS) {
    if (typeof out[field] === 'string' && String(out[field]).length > excerptLimit) {
      out[field] = excerptLimit > 0 ? String(out[field]).slice(0, excerptLimit) + '…' : null;
    }
  }
  if (Array.isArray(out.changed_files) && out.changed_files.length > listLimit) {
    out.changed_files = out.changed_files.slice(0, listLimit);
  }
  if (Array.isArray(out.paths) && out.paths.length > listLimit) {
    out.paths = out.paths.slice(0, listLimit);
  }
  if (Array.isArray(out.pull_requests) && out.pull_requests.length > listLimit) {
    out.pull_requests = out.pull_requests.slice(0, listLimit);
  }
  if (Array.isArray(out.issues) && out.issues.length > listLimit) {
    out.issues = out.issues.slice(0, listLimit);
  }
  if (Array.isArray(out.mentions) && out.mentions.length > listLimit) {
    out.mentions = out.mentions.slice(0, listLimit);
  }
  if (Array.isArray(out.team_mentions) && out.team_mentions.length > listLimit) {
    out.team_mentions = out.team_mentions.slice(0, listLimit);
  }
  if (Array.isArray(out.requested_reviewers) && out.requested_reviewers.length > listLimit) {
    out.requested_reviewers = out.requested_reviewers.slice(0, listLimit);
  }
  if (Array.isArray(out.assignees_detail) && out.assignees_detail.length > listLimit) {
    out.assignees_detail = out.assignees_detail.slice(0, listLimit);
  }
  return out;
}

function pruneRawCore(raw: Json | undefined, maxBytes = 16 * 1024): Json | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const encoded = JSON.stringify(raw);
  if (Buffer.byteLength(encoded, 'utf8') <= maxBytes) return raw;
  const compact: Json = {};
  for (const key of ['action', 'ref', 'ref_type', 'number', 'sender', 'label', 'workflow', 'workflow_run', 'workflow_job', 'pull_request', 'issue', 'comment', 'review', 'check_run', 'release']) {
    if (raw[key] !== undefined) compact[key] = raw[key];
  }
  const compactStr = JSON.stringify(compact);
  if (Buffer.byteLength(compactStr, 'utf8') <= maxBytes) return compact;
  return undefined;
}

export interface BuildCanonicalEnvelopeInput {
  event_type: string;
  occurred_at?: number | string | Date;
  project_id: string;
  repository: string;
  actor?: string | null;
  dedup_key: string;
  data: Json;
  raw?: Json;
  store?: Store | null;
  redactor?: Redactor;
  max_bytes?: number;
}

/**
 * Builds a redacted, size-bounded (<= 128 KiB) canonical event envelope conforming to the unified platform Event Schema.
 */
export function buildCanonicalEventEnvelope(input: BuildCanonicalEnvelopeInput): CanonicalEventEnvelope {
  const canonicalType = resolveCanonicalEventType(input.event_type);
  if (!canonicalType) {
    throw new Error(`Unsupported canonical event_type: ${input.event_type}`);
  }
  const redactor = input.redactor ?? (input.store ? configuredRedactor(input.store, input.project_id) : new Redactor());
  const cleanData = (publicContent(input.data, redactor) ?? {}) as Json;
  const cleanRaw = input.raw ? (publicContent(input.raw, redactor) as Json | undefined) : undefined;
  const actor = strOrNull(
    input.actor ?? cleanData.actor ?? cleanData.author ?? cleanData.pr_author ?? cleanData.issue_author,
    120,
  );
  const maxBytes = Math.min(input.max_bytes ?? EVENT_FILTER_LIMITS.max_event_bytes, EVENT_FILTER_LIMITS.max_event_bytes);

  const makeEnvelope = (data: Json, raw?: Json): CanonicalEventEnvelope => ({
    schema_version: EVENT_ENVELOPE_SCHEMA_VERSION,
    event_type: canonicalType,
    occurred_at: isoTime(input.occurred_at),
    project: {
      id: String(input.project_id),
      repository: String(input.repository),
    },
    actor,
    dedup_key: String(input.dedup_key),
    data,
    ...(raw ? { raw } : {}),
  });

  const prunedRaw = pruneRawCore(cleanRaw);
  let envelope = makeEnvelope(cleanData, prunedRaw);
  if (Buffer.byteLength(JSON.stringify(envelope), 'utf8') <= maxBytes) return envelope;

  // Drop optional raw first so structured data stays intact.
  envelope = makeEnvelope(cleanData, undefined);
  if (Buffer.byteLength(JSON.stringify(envelope), 'utf8') <= maxBytes) return envelope;

  // Progressively compact long excerpts & file arrays while keeping all structured fields.
  for (const [excerptLimit, listLimit] of [[600, 120], [200, 40], [0, 10]] as const) {
    envelope = makeEnvelope(shrinkDataForCap(cleanData, excerptLimit, listLimit), undefined);
    if (Buffer.byteLength(JSON.stringify(envelope), 'utf8') <= maxBytes) return envelope;
  }

  return makeEnvelope({
    repository: String(input.repository),
    event_type: canonicalType,
    title: typeof cleanData.title === 'string' ? cleanData.title.slice(0, 200) : null,
    html_url: typeof cleanData.html_url === 'string' ? cleanData.html_url.slice(0, 500) : null,
    conclusion: typeof cleanData.conclusion === 'string' ? cleanData.conclusion : null,
    truncated: true,
  });
}

/** Converts a normalized `channel_event_feed` / delivery event item into a canonical envelope. */
export function fromChannelEventItem(
  item: {
    project_id: string;
    repository?: string;
    event_type: string;
    dedup_key: string;
    created_at: number;
    payload: Json;
  },
  store?: Store | null,
): CanonicalEventEnvelope {
  const repository = String(
    item.repository
    ?? item.payload.repository
    ?? store?.directory.project(item.project_id)?.full_name
    ?? item.project_id,
  );
  const canonicalType = resolveCanonicalEventType(item.event_type) as PlatformEventType;
  const data: Json = {
    ...item.payload,
    repository,
    event_type: canonicalType,
  };
  return buildCanonicalEventEnvelope({
    event_type: canonicalType,
    occurred_at: item.created_at,
    project_id: item.project_id,
    repository,
    actor: strOrNull(data.actor ?? data.author, 120),
    dedup_key: item.dedup_key,
    data,
    store,
  });
}

/** Converts project event trigger facts (`workflow_run`, `workflow_job`, `status`, `check_run`, `board_data.uploaded`) into a canonical envelope. */
export function fromProjectTriggerFacts(input: {
  project_id: string;
  repository: string;
  event_type: string;
  dedup_key: string;
  facts: Record<string, unknown>;
  occurred_at_ms: number;
  bot_dispatched?: boolean;
  raw?: Json;
  store?: Store | null;
}): CanonicalEventEnvelope {
  const canonicalType = resolveCanonicalEventType(input.event_type);
  if (!canonicalType) throw new Error(`Unsupported trigger event type: ${input.event_type}`);
  const f = input.facts;
  let data: Json = {
    repository: input.repository,
    event_type: canonicalType,
    ...f,
  };

  if (canonicalType === 'workflow_run.completed') {
    data.workflow_name = f.workflow_name ?? f.workflow ?? null;
    data.workflow_path = f.workflow_path ?? null;
    data.run_name = f.run_name ?? f.display_title ?? f.workflow ?? null;
    data.workflow_run_name = f.workflow_run_name ?? f.display_title ?? f.workflow ?? null;
    data.display_title = f.display_title ?? f.workflow ?? null;
    data.schedule_guard_fallback = Boolean(f.schedule_guard_fallback);
    data.bot_dispatched = Boolean(input.bot_dispatched ?? f.bot_dispatched);
    delete data.event;
    delete data.action;
  } else if (canonicalType === 'workflow_job.completed') {
    data.workflow_name = f.workflow_name ?? f.workflow ?? null;
    data.workflow_path = f.workflow_path ?? null;
    data.run_name = f.run_name ?? f.display_title ?? f.workflow ?? null;
    data.workflow_run_name = f.workflow_run_name ?? f.display_title ?? f.workflow ?? null;
    data.display_title = f.display_title ?? f.workflow ?? null;
    data.trigger_event = f.trigger_event ?? null;
    data.schedule_guard_fallback = Boolean(f.schedule_guard_fallback);
    data.bot_dispatched = Boolean(input.bot_dispatched ?? f.bot_dispatched);
    data.actor = f.actor ?? null;
    delete data.event;
    delete data.action;
  } else if (canonicalType === 'status') {
    const rawState = typeof f.state === 'string' ? f.state.trim().toLowerCase()
      : typeof f.conclusion === 'string' ? f.conclusion.trim().toLowerCase()
        : 'pending';
    const state = ['pending', 'success', 'failure', 'error'].includes(rawState) ? rawState : 'pending';
    const branches = Array.isArray(f.branches)
      ? f.branches.filter((b): b is string => typeof b === 'string' && Boolean(b.trim()))
      : (typeof f.branch === 'string' && f.branch.trim() ? [f.branch.trim()] : []);
    data = {
      repository: input.repository,
      event_type: 'status',
      status_id: typeof f.status_id === 'number' && Number.isSafeInteger(f.status_id) ? f.status_id : null,
      context: strOrNull(f.context, 200),
      state,
      conclusion: state,
      description: strOrNull(f.description, 300),
      head_sha: strOrNull(f.head_sha ?? f.sha, 64),
      sha: strOrNull(f.sha ?? f.head_sha, 64),
      branch: strOrNull(f.branch ?? branches[0], 160),
      branches,
      target_url: strOrNull(f.target_url ?? f.html_url, 500),
      html_url: strOrNull(f.html_url ?? f.target_url, 500),
      actor: strOrNull(f.actor, 120),
      actor_user_id: strOrNull(f.actor_user_id, 64),
      created_at: strOrNull(f.created_at, 64),
      updated_at: strOrNull(f.updated_at, 64),
    };
  } else if (canonicalType === 'check_run.completed') {
    const checkRunId = typeof f.check_run_id === 'number' && Number.isSafeInteger(f.check_run_id)
      ? f.check_run_id
      : (typeof f.run_id === 'number' && Number.isSafeInteger(f.run_id) ? f.run_id : null);
    const conclusion = strOrNull(f.conclusion ?? f.check_conclusion, 64)?.toLowerCase() ?? null;
    const prs = Array.isArray(f.pull_requests) ? f.pull_requests : [];
    const prNumber = typeof f.pr_number === 'number' && Number.isSafeInteger(f.pr_number)
      ? f.pr_number
      : (typeof (prs[0] as any)?.number === 'number' ? Number((prs[0] as any).number) : null);
    data = {
      repository: input.repository,
      event_type: 'check_run.completed',
      check_run_id: checkRunId,
      run_id: checkRunId,
      check_name: strOrNull(f.check_name, 200),
      check_conclusion: conclusion,
      status: strOrNull(f.status, 40)?.toLowerCase() ?? 'completed',
      conclusion,
      pr_number: prNumber,
      pull_requests: prs,
      branch: strOrNull(f.branch, 160),
      head_sha: strOrNull(f.head_sha, 64),
      actor: strOrNull(f.actor, 120),
      actor_user_id: strOrNull(f.actor_user_id, 64),
      html_url: strOrNull(f.html_url, 500),
      started_at: strOrNull(f.started_at, 64),
      completed_at: strOrNull(f.completed_at, 64),
    };
  } else if (canonicalType === 'board_data.uploaded') {
    const gitRef = typeof f.git_ref === 'string' ? f.git_ref : null;
    if (gitRef && !data.branch) {
      data.branch = gitRef.startsWith('refs/heads/') ? gitRef.slice('refs/heads/'.length) : gitRef;
    }
    delete data.event;
  }

  return buildCanonicalEventEnvelope({
    event_type: canonicalType,
    occurred_at: input.occurred_at_ms,
    project_id: input.project_id,
    repository: input.repository,
    actor: strOrNull(data.actor, 120),
    dedup_key: input.dedup_key,
    data,
    raw: input.raw,
    store: input.store,
  });
}

/** Converts a live Personal Delegate PR snapshot + webhook metadata into a canonical envelope. */
export function fromPersonalDelegateEvent(input: {
  project_id: string;
  repository: string;
  event_type: string;
  delivery_id: string | null;
  occurred_at_ms?: number;
  actor?: string | null;
  snapshot: {
    number: number;
    title: string;
    body: string;
    htmlUrl: string;
    state: string;
    draft: boolean;
    headSha: string;
    baseRef: string;
    baseSha: string;
    authorUserId: string | null;
    authorLogin: string;
    labels: string[];
    requestedReviewerIds: string[];
    requestedReviewerLogins: string[];
    requestedTeamSlugs: string[];
    changedFiles: string[];
    changedLines: number;
    checkConclusions: Record<string, string>;
    latestReviewByUser: Record<string, { userId: string; login: string; state: string; commitId: string }>;
  };
  extra?: {
    added_label?: string | null;
    check_name?: string | null;
    check_conclusion?: string | null;
    review_state?: string | null;
    review_author?: string | null;
    review_body_excerpt?: string | null;
    comment_id?: number | null;
    comment_author?: string | null;
    comment_body_excerpt?: string | null;
    comment_url?: string | null;
  };
  raw?: Json;
  store?: Store | null;
}): CanonicalEventEnvelope {
  const canonicalType = resolveCanonicalEventType(input.event_type);
  if (!canonicalType) throw new Error(`Unsupported personal delegate event type: ${input.event_type}`);
  const s = input.snapshot;
  const dedupKey = canonicalType === 'issue_comment.created' && input.extra?.comment_id
    ? `delegate:${canonicalType}:pr:${s.number}:comment:${input.extra.comment_id}`
    : `delegate:${canonicalType}:pr:${s.number}:${s.headSha || input.delivery_id || 'na'}`;
  const latestReviews = Object.values(s.latestReviewByUser).map(r => ({
    user_id: r.userId,
    login: r.login,
    state: r.state.toLowerCase(),
    commit_id: r.commitId,
  }));

  const resolvedActor = strOrNull(
    input.actor ?? input.extra?.comment_author ?? input.extra?.review_author ?? s.authorLogin,
    120,
  );
  const data: Json = {
    repository: input.repository,
    event_type: canonicalType,
    pr_number: s.number,
    title: s.title.slice(0, 300),
    body_excerpt: s.body ? s.body.slice(0, 1200) : null,
    draft: s.draft,
    state: s.state,
    labels: s.labels.slice(0, 30),
    author: s.authorLogin || null,
    author_user_id: s.authorUserId ?? null,
    pr_author: s.authorLogin || null,
    pr_author_user_id: s.authorUserId ?? null,
    base_branch: s.baseRef || null,
    head_sha: s.headSha || null,
    changed_files: s.changedFiles.slice(0, 300),
    changed_lines: s.changedLines,
    requested_reviewers: s.requestedReviewerLogins.slice(0, 30),
    requested_teams: s.requestedTeamSlugs.slice(0, 30),
    check_conclusions: s.checkConclusions,
    latest_reviews: latestReviews,
    actor: resolvedActor,
    html_url: s.htmlUrl || null,
    ...(input.extra?.added_label ? { added_label: input.extra.added_label } : {}),
    ...(input.extra?.check_name ? { check_name: input.extra.check_name } : {}),
    ...(input.extra?.check_conclusion ? { check_conclusion: input.extra.check_conclusion.toLowerCase() } : {}),
    ...(input.extra?.review_state ? { review_state: input.extra.review_state.toLowerCase(), review_conclusion: input.extra.review_state.toLowerCase() } : {}),
    ...(input.extra?.review_body_excerpt ? { review_body_excerpt: input.extra.review_body_excerpt.slice(0, 1200) } : {}),
    ...(input.extra?.comment_id != null ? { comment_id: Number(input.extra.comment_id) } : {}),
    ...(input.extra?.comment_author ? { comment_author: input.extra.comment_author } : {}),
    ...(input.extra?.comment_body_excerpt ? { comment_body_excerpt: input.extra.comment_body_excerpt.slice(0, 1200) } : {}),
    ...(input.extra?.comment_url ? { comment_url: input.extra.comment_url } : {}),
  };

  return buildCanonicalEventEnvelope({
    event_type: canonicalType,
    occurred_at: input.occurred_at_ms ?? Date.now(),
    project_id: input.project_id,
    repository: input.repository,
    actor: resolvedActor,
    dedup_key: dedupKey,
    data,
    raw: input.raw,
    store: input.store,
  });
}
