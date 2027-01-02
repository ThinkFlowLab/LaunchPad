import type { Row, Store } from '../storage/database.js';
import { pgScope, repository, type Actor } from '../app/auth.js';
import { actionStatusList } from '../app/task-states.js';
import { activeStatusList, statusIn } from '../app/project-activity.js';
import { explainFailure } from '../agent/failures.js';
import { fail, type Json } from '../core/security.js';
import { onboardingRepository } from '../management/onboarding.js';
import { requestLapseReason } from '../management/onboarding-requests.js';
import { liveRoleConfiguration } from '../roles/definition.js';
import { oldRows } from '../tasks/repo/shape.js';
import { loadDefaultBranches, loadDeliveryItems } from './delivery-progress.js';
import { blockedStatusCaption, DELIVERY_BUCKET_PRIORITY, stoppedByPerson, type DeliveryBucket, type DeliveryMainline, type DeliveryTaskRef } from './delivery-timeline.js';
import { loadRequiredChecksByRepo, resolveRequiredChecksForBranch } from './required-checks.js';

/**
 * The project's work as one list: every Issue and PR (`loadDeliveryItems`) plus the tasks that belong to neither.
 *
 * One thing is one row, in the tab of its most urgent part: a person's turn, then the bot at work, then checks, then
 * done. 「等我处理」 has one definition, and it is the `needs_human` rows of this list: a thing waits for a person when the
 * five-stage mainline says so, or when a task of it stopped (`actionStatusList`), however many did. That holds for a
 * closed Issue or PR too: `ObsoleteSweep` clears the stops that closing made pointless, and what it leaves, such as a
 * person's own pause, waits until someone continues or cancels it. A request to start a repository waits for a super
 * administrator; the repository is no project yet, so its row exists only in the list of all projects.
 * The sidebar number, the tab number, the rows and each project's subtotal all come from `loadWorkItems`.
 */

/** Why a row waits for a person: a question or a go-ahead, a PR to review or merge, or a task that stopped. */
export type AttentionKind = 'decide' | 'review' | 'stopped';
export type WorkItem = Omit<DeliveryMainline, 'object_type' | 'number' | 'task'> & {
  object_type: 'issue' | 'pr' | 'task' | 'request';
  /** The Issue or PR number; for a task, the number it works on, if any. */
  number: number | null;
  attention: AttentionKind | null;
  task: (DeliveryTaskRef & { priority?: string }) | null;
  /** The task the bot works on now, also when another one waits for a person. */
  working_task_id: string | null;
  /** Every unfinished task of this thing that the list knows, `task` included. */
  task_ids: string[];
};

const decisionStatuses = new Set<string>(['needs_help', 'needs_replan']);
const stoppedStatuses = new Set<string>(actionStatusList);
// Queued, running and waiting tasks the engine goes on with by itself.
const workingStatuses = [...activeStatusList, 'queued', 'retry_wait', 'waiting_coordination', 'waiting_event', 'waiting_pr_head'];
const workingLabels: Record<string, string> = {
  queued: '排队中', retry_wait: '等待自动重试', waiting_coordination: '等待其他任务', waiting_event: '等待事件', waiting_pr_head: '等待 PR 更新',
};
const finishedStatuses = ['succeeded', 'completed', 'pr_opened', 'cancelled', 'superseded'];
const finishedLabels: Record<string, string> = { cancelled: '已取消', superseded: '已被新任务取代' };

/** What a row has that is neither an Issue nor a PR: no delivery stages, and nothing on GitHub. */
const withoutDelivery = () => ({
  url: null, stages: [], pull_requests: [], linked_issues: [], shared_issues: [], delivery: null,
  is_bot_pr: false, is_external_bot: false, pr_origin: 'none' as const, governing_pr_number: null,
  is_high_risk: false, high_risk_stale: false, has_conflict: false, workflows_touched: false, merged: false, merged_at: null, closed_at: null,
});

/** A row for a task of its own. */
function taskItem(row: Row): WorkItem {
  const id = String(row.id), status = String(row.status), repositoryId = String(row.repository_id);
  const stopped = stoppedStatuses.has(status), finished = finishedStatuses.includes(status);
  const bucket: DeliveryBucket = stopped ? 'needs_human' : finished ? 'done' : 'bot_working';
  const paused = stopped && stoppedByPerson(row as Json);
  const label = paused ? '等你决定是否继续' : stopped ? blockedStatusCaption(status) : finished ? finishedLabels[status] ?? '已完成' : workingLabels[status] ?? '正在执行';
  const updated = String(row.updated_at || row.created_at), href = `#/tasks/${encodeURIComponent(id)}`;
  const cause = stopped && !paused && row.error_code ? explainFailure(String(row.error_code), status) : null;
  return {
    ...withoutDelivery(),
    object_type: 'task', repository_id: repositoryId, full_name: String(row.full_name || ''),
    number: row.object_number == null ? null : Number(row.object_number),
    title: row.summary ? String(row.summary) : null, detail_url: href, bucket,
    headline: {
      now: label, blocked_on: cause?.label ?? null,
      waiting_on: { actor: stopped ? 'human' : finished ? 'none' : 'bot', label, since: finished ? null : updated },
      primary_action: { label: '打开任务', href, kind: 'task' },
    },
    count_key: `task:${id}`, waiting_since: finished ? null : updated, last_activity: updated, github_state: finished ? 'closed' : 'open',
    attention: stopped ? (decisionStatuses.has(status) ? 'decide' : 'stopped') : null,
    task: { id, status, blocking: stopped, priority: String(row.priority || 'P2') },
    working_task_id: bucket === 'bot_working' ? id : null, task_ids: [id],
  };
}

/** The open requests to start a repository, which only a super administrator without a tenant may decide. */
async function requestItems(store: Store, user: Actor): Promise<WorkItem[]> {
  if (user.role !== 'super_admin' || user.context?.tenant_id) return [];
  const items: WorkItem[] = [];
  for (const row of oldRows(await store.pg.sql`SELECT id, repository_id, requested_at FROM onboarding_requests WHERE state='pending'`)) {
    const repositoryId = String(row.repository_id), found = await onboardingRepository(store, repositoryId);
    // A request that needs no decision any more is closed when the requests are read next; until then it does not count.
    if (!found || await requestLapseReason(store, repositoryId, found)) continue;
    const key = `request:${row.id}`, since = String(row.requested_at), href = `#/inbox?item=${encodeURIComponent(key)}`, name = String(found.full_name);
    items.push({
      ...withoutDelivery(),
      object_type: 'request', repository_id: repositoryId, full_name: name, number: null, title: null, detail_url: href, bucket: 'needs_human',
      headline: { now: '申请启动', blocked_on: null, waiting_on: { actor: 'human', label: '等你同意启动', since }, primary_action: { label: '打开申请', href, kind: 'console' } },
      count_key: key, waiting_since: since, last_activity: since, github_state: 'open', attention: 'decide', task: null, working_task_id: null, task_ids: [],
    });
  }
  return items;
}

function attentionOf(item: DeliveryMainline): AttentionKind | null {
  if (item.bucket !== 'needs_human') return null;
  if (item.task?.blocking && stoppedStatuses.has(item.task.status)) return decisionStatuses.has(item.task.status) ? 'decide' : 'stopped';
  const governing = item.pull_requests.find(pr => pr.number === item.governing_pr_number);
  return governing && !governing.merged && governing.github_state !== 'closed' ? 'review' : 'decide';
}

/** GitHub numbers Issues and PRs in one sequence, so a repository and a number name one object. */
function objectNumbers(item: WorkItem): (number | null)[] {
  return [item.number, ...item.pull_requests.map(pr => pr.number), ...item.shared_issues.map(issue => issue.number), ...item.linked_issues.map(issue => issue.number)];
}

/** The order in which tasks speak for the thing they belong to. A failure comes last: it only counts when nothing goes on. */
function byUrgency(a: WorkItem, b: WorkItem): number {
  const failed = (item: WorkItem) => Number(item.task!.status === 'failed');
  return failed(a) - failed(b) || DELIVERY_BUCKET_PRIORITY[a.bucket] - DELIVERY_BUCKET_PRIORITY[b.bucket] || Number(a.attention !== 'decide') - Number(b.attention !== 'decide')
    || (priorityRank[a.task!.priority!] ?? 2) - (priorityRank[b.task!.priority!] ?? 2) || a.last_activity.localeCompare(b.last_activity) || a.count_key.localeCompare(b.count_key);
}

/** Adds a task to the row of its thing. The row moves when the task is more urgent than what the row shows so far. */
function addTask(item: WorkItem, own: WorkItem): void {
  // The bot is already at work on what failed.
  const retried = own.task!.status === 'failed' && item.bucket === 'bot_working';
  if (!retried && DELIVERY_BUCKET_PRIORITY[own.bucket] < DELIVERY_BUCKET_PRIORITY[item.bucket]) {
    const { bucket, attention, headline, waiting_since, task } = own;
    Object.assign(item, { bucket, attention, headline, waiting_since, task });
  }
  item.working_task_id ??= own.working_task_id;
  item.task_ids = [...new Set([...item.task_ids, ...own.task_ids])];
}

/**
 * Every row of the visible projects. Finished rows need closed Issues and PRs too, which are most of the history, so a
 * caller that only asks about unfinished work leaves them out with `openOnly`.
 */
export async function loadWorkItems(store: Store, user: Actor, { repoId, openOnly = false }: { repoId: string; openOnly?: boolean }): Promise<WorkItem[]> {
  const sql = store.pg.sql;
  const tasks = await sql`SELECT t.id, t.repository_id, t.status, t.summary, t.priority, t.object_number, t.error_code, t.created_at, t.updated_at, r.full_name
    FROM tasks t JOIN repositories r ON r.id=t.repository_id
    WHERE ${pgScope(sql, user, 't.repository_id')} AND ${repoId ? sql`t.repository_id=${repoId}` : sql`true`}
      AND (${statusIn(sql, 't.status', [...workingStatuses, ...actionStatusList])}
        ${openOnly ? sql`` : sql`OR (${statusIn(sql, 't.status', finishedStatuses)} AND t.object_number IS NULL)`})`.then(oldRows);
  const keyOf = (repo: unknown, number: unknown) => `${repo}:${number}`, owns = tasks.map(taskItem).sort(byUrgency);
  const also = [...new Set(owns.filter(own => own.number != null).map(own => keyOf(own.repository_id, own.number)))];
  const priorities = new Map(tasks.map(row => [String(row.id), String(row.priority || 'P2')]));
  const items: WorkItem[] = (await loadDeliveryItems(store, user, { repoId, openOnly, also })).map(item => ({
    ...item, attention: attentionOf(item),
    task: item.task && { ...item.task, ...(priorities.has(item.task.id) ? { priority: priorities.get(item.task.id)! } : {}) },
    working_task_id: item.bucket === 'bot_working' ? item.task?.id ?? null : null, task_ids: item.task ? [item.task.id] : [],
  }));
  const owners = new Map<string, WorkItem[]>();
  for (const item of items) for (const number of new Set(objectNumbers(item))) {
    const key = keyOf(item.repository_id, number), list = owners.get(key);
    if (list) list.push(item); else owners.set(key, [item]);
  }
  for (const own of owns) {
    const key = keyOf(own.repository_id, own.number), rows = own.number == null ? [] : owners.get(key) ?? [];
    // A PR can belong to two rows; its task speaks for one of them, and for one that already has a person's turn if any.
    const owner = rows.find(item => item.bucket === own.bucket) ?? rows.find(item => [item.number, item.governing_pr_number].includes(own.number)) ?? rows[0];
    if (owner) { addTask(owner, own); continue; }
    items.push(own);
    // The board has not seen this Issue or PR: its first task stands for it.
    if (own.number != null) owners.set(key, [own]);
  }
  return repoId ? items : [...items, ...await requestItems(store, user)];
}

const buckets = ['needs_human', 'bot_working', 'waiting_ci_or_queue', 'done'] as const;
const attentionKinds = ['decide', 'review', 'stopped'] as const;

/**
 * How many things wait for a person, in total and for each visible project. `requests` are the start requests within
 * `decide`; they belong to no project, so the projects add up to `total` without them.
 */
function summarizeAttention(items: WorkItem[]): Json {
  const projects = new Map<string, { id: string; full_name: string; total: number; decide: number; review: number; stopped: number }>();
  const waiting = items.filter(item => item.attention), requests = waiting.filter(item => item.object_type === 'request').length;
  for (const item of waiting) {
    if (item.object_type === 'request') continue;
    let project = projects.get(item.repository_id);
    if (!project) projects.set(item.repository_id, project = { id: item.repository_id, full_name: item.full_name, total: 0, decide: 0, review: 0, stopped: 0 });
    project.total++; project[item.attention!]++;
  }
  const repositories = [...projects.values()].sort((a, b) => b.total - a.total || a.full_name.localeCompare(b.full_name));
  const kinds = Object.fromEntries(attentionKinds.map(kind => [kind, waiting.filter(item => item.attention === kind).length]));
  return { total: waiting.length, ...kinds, requests, repositories };
}

/** `GET /api/board/attention`: the numbers of one project, or of every visible one. */
export async function attentionSummary(store: Store, user: Actor, url: URL): Promise<Json> {
  const repoId = url.searchParams.get('repository_id')?.trim() || '';
  if (repoId) repository(store, user, repoId);
  const items = await store.pg.transaction(async () => loadWorkItems(store, user, { repoId, openOnly: true }), { isolation: 'repeatable read', readOnly: true });
  return { ...summarizeAttention(items), sampled_at: new Date().toISOString() };
}

const validBuckets = new Set<string>(['all', ...buckets]);
const validTypes = new Set(['all', 'issue', 'pr', 'task']);
const validAttention = new Set<string>(['all', ...attentionKinds]);
const validOrigins = new Set(['all', 'bot', 'human', 'no_pr']);
const validSorts = new Set(['priority', 'updated', 'waiting', 'number']);
const activeQueueStates = new Set(['queued', 'preparing', 'verifying', 'merging']);
const openPrs = (item: WorkItem) => item.pull_requests.filter(pr => !pr.merged && pr.github_state !== 'closed');
const hasFailedGate = (item: WorkItem) => item.stages[2]?.state === 'failed' || openPrs(item).some(pr => pr.stages[2]?.state === 'failed');
const isInMergeQueue = (item: WorkItem) => openPrs(item).some(pr => !!pr.merge_queue && activeQueueStates.has(pr.merge_queue.state));
function matchesOrigin(item: WorkItem, origin: string): boolean {
  if (origin === 'bot' || origin === 'human') return item.pr_origin === origin || item.pr_origin === 'mixed';
  return origin !== 'no_pr' || item.pr_origin === 'none';
}
function matchesSearch(item: WorkItem, q: string): boolean {
  if (!q) return true;
  const lower = q.toLowerCase(), handle = lower.startsWith('@') ? lower.slice(1) : lower, issues = [...item.linked_issues, ...item.shared_issues];
  const number = /^#?([1-9]\d*)$/.exec(q)?.[1];
  if (number && [item.number, ...item.pull_requests.map(pr => pr.number), ...issues.map(issue => issue.number)].includes(Number(number))) return true;
  if (item.task_ids.some(id => id.toLowerCase().startsWith(lower))) return true;
  return [item.title, ...(item.object_type === 'request' ? [item.full_name] : []), ...item.pull_requests.map(pr => pr.title), ...issues.map(issue => issue.title)].some(title => title?.toLowerCase().includes(lower))
    || (!!handle && item.pull_requests.some(pr => pr.author_login?.toLowerCase().includes(handle)));
}

const priorityRank: Record<string, number> = { P0: 0, P1: 1 };
function compare(a: WorkItem, b: WorkItem, sort: string): number {
  const bucket = DELIVERY_BUCKET_PRIORITY[a.bucket] - DELIVERY_BUCKET_PRIORITY[b.bucket];
  const recent = String(b.last_activity || '').localeCompare(String(a.last_activity || ''));
  // The longest wait first; a row without one goes last.
  const waiting = a.waiting_since && b.waiting_since ? a.waiting_since.localeCompare(b.waiting_since) : Number(!a.waiting_since) - Number(!b.waiting_since);
  const urgent = (priorityRank[a.task?.priority ?? ''] ?? 2) - (priorityRank[b.task?.priority ?? ''] ?? 2) || Number(b.high_risk_stale) - Number(a.high_risk_stale);
  const order = sort === 'updated' ? recent
    : sort === 'waiting' ? waiting || bucket
    : sort === 'number' ? (b.number ?? 0) - (a.number ?? 0)
    : bucket || (a.bucket === 'done' ? recent : urgent || waiting);
  return order || a.repository_id.localeCompare(b.repository_id) || a.object_type.localeCompare(b.object_type) || (b.number ?? 0) - (a.number ?? 0) || a.count_key.localeCompare(b.count_key);
}

function flag(url: URL, name: string): boolean {
  const raw = url.searchParams.get(name)?.trim() || '';
  if (raw && !['0', '1', 'true', 'false'].includes(raw)) fail(400, `invalid_${name}`);
  return raw === '1' || raw === 'true';
}
function choice(url: URL, name: string, allowed: Set<string>, fallback: string, error: string): string {
  const value = url.searchParams.get(name)?.trim() || fallback;
  if (!allowed.has(value)) fail(400, error);
  return value;
}

/** The tasks this account started, by themselves or through an assistant. */
async function startedBy(store: Store, user: Actor, ids: string[]): Promise<Set<string>> {
  if (!ids.length) return new Set();
  return new Set((await store.pg.sql`SELECT t.id FROM tasks t
    LEFT JOIN task_origins o ON o.task_id=t.id AND o.project_id=t.repository_id
    LEFT JOIN task_authorizations a ON a.task_id=t.id AND a.project_id=t.repository_id
    WHERE t.id=ANY(${ids}::text[]) AND coalesce(o.principal_id, a.principal_id)=${user.id}`).map(row => String(row.id)));
}

/** Who has (or had) the work: the author of a PR the bot did not write, otherwise the role that ran the task last. */
async function withOwners(store: Store, items: WorkItem[]): Promise<Json[]> {
  const ids = items.flatMap(item => item.task ? [item.task.id] : []);
  const roles = new Map(!ids.length ? [] : (await store.pg.sql`SELECT t.id, coalesce(
      (SELECT run.role FROM task_runs run WHERE run.task_id=t.id AND run.role IS NOT NULL ORDER BY run.seq DESC LIMIT 1), o.executor_role) AS role
    FROM tasks t LEFT JOIN task_origins o ON o.task_id=t.id WHERE t.id=ANY(${ids}::text[])`).map(row => [String(row.id), row.role ? String(row.role) : null]));
  const names = new Map<string, Map<string, string>>();
  for (const id of new Set(items.filter(item => item.task && roles.get(item.task.id)).map(item => item.repository_id))) {
    names.set(id, new Map((await liveRoleConfiguration(store, id)).roles.map(role => [role.role_id, role.name])));
  }
  return items.map(item => {
    const pr = item.pull_requests.find(row => row.number === item.governing_pr_number) ?? item.pull_requests[0], role = item.task ? roles.get(item.task.id) : null;
    const owner = pr && !pr.is_bot_pr && pr.author_login ? { kind: 'person', name: pr.author_login }
      : role ? { kind: 'role', id: role, name: names.get(item.repository_id)?.get(role) || role } : null;
    return { ...item, owner } as unknown as Json;
  });
}

/**
 * `GET /api/board/delivery-progress`: the work of one project, or of every visible one, one row per thing.
 *
 * `totals` are the tab numbers and never depend on a filter, so `totals.needs_human` equals `attentionSummary`.
 * `counts` describe the filters: what each one would leave within the others.
 * Without a project, what is finished is read only when it is asked for, and its numbers are null otherwise; `attention`
 * are then the numbers of `attentionSummary`, from the same reading as the rows.
 */
export async function listWorkItems(store: Store, user: Actor, url: URL): Promise<Json> {
  const repoId = url.searchParams.get('repository_id')?.trim() || '';
  if (repoId) repository(store, user, repoId);
  const bucket = choice(url, 'bucket', validBuckets, 'all', 'invalid_delivery_bucket');
  const type = choice(url, 'object_type', validTypes, 'all', 'invalid_object_type');
  const attention = choice(url, 'attention', validAttention, 'all', 'invalid_attention');
  const onlyBot = flag(url, 'only_bot');
  const origin = choice(url, 'origin', validOrigins, onlyBot ? 'bot' : 'all', 'invalid_origin');
  const sort = choice(url, 'sort', validSorts, 'priority', 'invalid_sort');
  const includeDone = flag(url, 'include_done') || bucket === 'done';
  const highRisk = flag(url, 'high_risk'), conflicted = flag(url, 'conflicted'), gateFailed = flag(url, 'gate_failed'), inQueue = flag(url, 'in_queue'), mine = flag(url, 'mine');
  const q = (url.searchParams.get('q') || '').trim().slice(0, 200);
  const limit = Number(url.searchParams.get('limit') || 20), offset = Number(url.searchParams.get('offset') || 0);
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100 || !Number.isSafeInteger(offset) || offset < 0 || offset > 100000) fail(400, 'invalid_pagination');

  const openOnly = !repoId && !includeDone;
  return store.pg.transaction(async () => {
    const all = await loadWorkItems(store, user, { repoId, openOnly });
    const tally = (items: WorkItem[]) => ({ ...Object.fromEntries(buckets.map(name => [name, items.filter(item => item.bucket === name).length])) as Record<DeliveryBucket, number>, all: items.length });
    const started = mine ? await startedBy(store, user, all.flatMap(item => item.task_ids)) : null;
    const searched = all.filter(item => matchesSearch(item, q) && (!started || item.task_ids.some(id => started.has(id))));
    const inType = (item: WorkItem) => type === 'all' || item.object_type === type;
    const inOrigin = (item: WorkItem) => matchesOrigin(item, origin) && (!onlyBot || matchesOrigin(item, 'bot'));
    const inFocus = (item: WorkItem) => (!highRisk || item.high_risk_stale) && (!conflicted || item.has_conflict) && (!gateFailed || hasFailedGate(item)) && (!inQueue || isInMergeQueue(item));
    const inAttention = (item: WorkItem) => attention === 'all' || item.attention === attention;
    const inBucket = (item: WorkItem) => inAttention(item) && (bucket === 'all' ? includeDone || item.bucket !== 'done' : item.bucket === bucket);
    const scoped = searched.filter(item => inType(item) && inOrigin(item) && inFocus(item)), visible = searched.filter(inBucket);
    const forType = visible.filter(item => inOrigin(item) && inFocus(item)), forOrigin = visible.filter(item => inType(item) && inFocus(item));
    const forFocus = visible.filter(item => inType(item) && inOrigin(item));
    const count = (items: WorkItem[], test: (item: WorkItem) => boolean = () => true) => items.filter(test).length;
    const perBucket = tally(scoped), botCount = count(forOrigin, item => matchesOrigin(item, 'bot'));
    const filtered = scoped.filter(inBucket).sort((a, b) => compare(a, b, sort)), page = filtered.slice(offset, offset + limit);

    const unread = openOnly ? { done: null, all: null } : {};
    let required: { configured: boolean | null; source: string | null } = { configured: null, source: null };
    if (repoId) {
      const [checks, branches] = await Promise.all([loadRequiredChecksByRepo(store.pg.sql, [repoId]), loadDefaultBranches(store.pg.sql, [repoId])]);
      const branch = branches.get(repoId) || 'main';
      required = resolveRequiredChecksForBranch(checks.get(repoId), branch, branch);
    }
    return {
      items: await withOwners(store, page),
      totals: { ...tally(all), ...unread },
      counts: {
        ...perBucket, ...(openOnly ? { done: null } : {}), all: includeDone ? perBucket.all : perBucket.all - perBucket.done,
        high_risk_stale: count(forFocus, item => item.high_risk_stale), conflicted: count(forFocus, item => item.has_conflict),
        gate_failed: count(forFocus, hasFailedGate), in_queue: count(forFocus, isInMergeQueue), only_bot: botCount,
        type_all: forType.length, type_issue: count(forType, item => item.object_type === 'issue'),
        type_pr: count(forType, item => item.object_type === 'pr'), type_task: count(forType, item => item.object_type === 'task'),
        origin_all: forOrigin.length, origin_bot: botCount, origin_human: count(forOrigin, item => matchesOrigin(item, 'human')),
        origin_no_pr: count(forOrigin, item => matchesOrigin(item, 'no_pr')),
      },
      ...(repoId ? {} : { attention: summarizeAttention(all) }),
      total: filtered.length, has_more: offset + page.length < filtered.length, limit, offset, sort,
      required_checks_configured: required.configured, required_checks_source: required.source,
      sampled_at: new Date().toISOString(),
    };
  }, { isolation: 'repeatable read', readOnly: true });
}
