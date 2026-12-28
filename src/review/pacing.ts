import type { Store, Row } from '../storage/database.js';
import { oldSql } from '../db/old-sql.js';

/**
 * Review cadence & anti-loop guardrails for Issues and PRs:
 * - Push debounce (`pushDebounceMs`, capped by `maxPushDebounceMs`): coalesces rapid consecutive commits
 *   (`pull_request.synchronize`) into one review round on the latest head.
 * - Post-review cooldown (`reviewCooldownMs`): enforces minimum spacing between consecutive published review rounds on
 *   the same object; updates arriving during the cooldown accumulate in `review_updates` and merge into one round.
 * - Hourly burst protection (`maxRoundsPerHour` + `burstCooldownMs`): stretches cooldown once an object reaches the
 *   hourly publication threshold so heated PR/Issue discussions cannot loop dozens of times per hour.
 * - Explicit `@bot` mentions bypass debounce and cooldown so human requests stay responsive.
 */

export interface ReviewPacingConfig {
  pushDebounceMs: number;
  maxPushDebounceMs: number;
  reviewCooldownMs: number;
  maxRoundsPerHour: number;
  burstCooldownMs: number;
  now?: () => number;
}

export const DEFAULT_REVIEW_PACING: Readonly<Omit<ReviewPacingConfig, 'now'>> = Object.freeze({
  pushDebounceMs: 60_000,
  maxPushDebounceMs: 180_000,
  reviewCooldownMs: 300_000,
  maxRoundsPerHour: 4,
  burstCooldownMs: 900_000,
});

export type ReviewPacingReason = 'push_debounce' | 'review_cooldown' | 'hourly_burst_cooldown';

export interface ReviewSchedule {
  nextRunAt: number;
  delayMs: number;
  reason: ReviewPacingReason | null;
  recentHourPublishes: number;
  debounceStartedAt: number | null;
}

const HOUR_MS = 3_600_000;

let globalConfig: ReviewPacingConfig = { ...DEFAULT_REVIEW_PACING };

export function reviewPacingConfig(): Readonly<ReviewPacingConfig> {
  return globalConfig;
}

export function configureReviewPacing(patch: Partial<ReviewPacingConfig>): void {
  globalConfig = { ...globalConfig, ...patch };
}

export function resetReviewPacingConfig(): void {
  globalConfig = { ...DEFAULT_REVIEW_PACING };
}

function parsePublishes(raw: unknown, now: number): number[] {
  let list: unknown;
  try { list = typeof raw === 'string' ? JSON.parse(raw) : raw; } catch { return []; }
  if (!Array.isArray(list)) return [];
  const cutoff = now - HOUR_MS;
  return list
    .map(Number)
    .filter(ts => Number.isFinite(ts) && ts > cutoff && ts <= now + 60_000)
    .sort((a, b) => a - b);
}

/**
 * Reads the recent 60-minute publication history and latest publish timestamp for one Issue/PR, from
 * `review_publish_state` or, before the first recorded publication, the summary comment's `review_summaries` row.
 * `lock` keeps the state row locked until the caller's transaction ends.
 */
export async function objectReviewPublishHistory(
  store: Store,
  repositoryId: string,
  objectNumber: number,
  now = Date.now(),
  fallbackLastPublishedAt?: number | null,
  lock = false,
): Promise<{ lastPublishedAt: number; recentCount: number; recentPublishes: number[]; contentSha: string | null }> {
  let lastPublishedAt = 0;
  let recentPublishes: number[] = [];
  let contentSha: string | null = null;
  const row = await oldSql(store.pg).get(
    `SELECT content_sha, last_published_at, recent_publishes, updated_at FROM review_publish_state WHERE repository_id=? AND object_number=?${lock ? ' FOR UPDATE' : ''}`,
    repositoryId,
    objectNumber,
  );
  if (row) {
    contentSha = typeof row.content_sha === 'string' && row.content_sha ? row.content_sha : null;
    recentPublishes = parsePublishes(row.recent_publishes, now);
    const latestFromList = recentPublishes.at(-1) ?? 0;
    const recordedMs = Number(row.last_published_at || 0);
    const updatedMs = row.updated_at ? Date.parse(String(row.updated_at)) : NaN;
    lastPublishedAt = Math.max(latestFromList, Number.isFinite(recordedMs) ? recordedMs : 0, Number.isFinite(updatedMs) ? updatedMs : 0);
  }
  if (!lastPublishedAt) {
    const [row] = await store.pg.sql`SELECT updated_at FROM review_summaries WHERE repository_id = ${repositoryId} AND object_number = ${objectNumber}`;
    const updatedMs = row?.updated_at ? Date.parse(String(row.updated_at)) : NaN;
    if (Number.isFinite(updatedMs) && updatedMs > 0) {
      lastPublishedAt = updatedMs;
      if (updatedMs > now - HOUR_MS) recentPublishes = [updatedMs];
    }
  }
  if (!lastPublishedAt && fallbackLastPublishedAt && Number.isFinite(fallbackLastPublishedAt) && fallbackLastPublishedAt > 0) {
    lastPublishedAt = fallbackLastPublishedAt;
    if (fallbackLastPublishedAt > now - HOUR_MS) recentPublishes = [fallbackLastPublishedAt];
  }
  return { lastPublishedAt, recentCount: recentPublishes.length, recentPublishes, contentSha };
}

/** Persists the semantic summary hash and appends a review publication timestamp into the 60-minute window. */
export async function recordReviewPublishState(
  store: Store,
  repositoryId: string,
  objectNumber: number,
  contentSha: string | null,
  now = Date.now(),
): Promise<void> {
  // The window is read and rewritten with its row locked, so two publications of one object both stay in it.
  await store.pg.transaction(async () => {
    const { recentPublishes } = await objectReviewPublishHistory(store, repositoryId, objectNumber, now, undefined, true);
    recentPublishes.push(now);
    const trimmed = recentPublishes.slice(-120);
    await oldSql(store.pg).run(
      `INSERT INTO review_publish_state(repository_id,object_number,content_sha,last_published_at,recent_publishes,updated_at)
       VALUES(?,?,?,?,?,?)
       ON CONFLICT(repository_id,object_number) DO UPDATE SET
         content_sha=COALESCE(excluded.content_sha,review_publish_state.content_sha),
         last_published_at=GREATEST(review_publish_state.last_published_at,excluded.last_published_at),
         recent_publishes=excluded.recent_publishes,
         updated_at=excluded.updated_at`,
      repositoryId,
      objectNumber,
      contentSha,
      now,
      JSON.stringify(trimmed),
      new Date(now).toISOString(),
    );
  });
}

/** Computes the next run time for a newly created push-triggered review task. */
export async function scheduleNewReviewTask(
  store: Store,
  repositoryId: string,
  objectNumber: number | null,
  eventType: string,
  cfg: ReviewPacingConfig = globalConfig,
): Promise<ReviewSchedule> {
  const now = (cfg.now ?? Date.now)();
  if (eventType === 'issue.mention' || eventType === 'pull_request.mention') {
    return { nextRunAt: 0, delayMs: 0, reason: null, recentHourPublishes: 0, debounceStartedAt: null };
  }
  const isPush = eventType === 'pull_request.synchronize';
  let targetAt = 0;
  let reason: ReviewPacingReason | null = null;
  let recentCount = 0;

  if (isPush && cfg.pushDebounceMs > 0) {
    targetAt = now + cfg.pushDebounceMs;
    reason = 'push_debounce';
  }
  if (objectNumber && objectNumber > 0) {
    const history = await objectReviewPublishHistory(store, repositoryId, objectNumber, now);
    recentCount = history.recentCount;
    if (history.lastPublishedAt > 0) {
      if (cfg.maxRoundsPerHour > 0 && cfg.burstCooldownMs > 0 && recentCount >= cfg.maxRoundsPerHour) {
        const burstAt = history.lastPublishedAt + cfg.burstCooldownMs;
        if (burstAt > targetAt) { targetAt = burstAt; reason = 'hourly_burst_cooldown'; }
      } else if (cfg.reviewCooldownMs > 0) {
        const coolAt = history.lastPublishedAt + cfg.reviewCooldownMs;
        if (coolAt > targetAt) { targetAt = coolAt; reason = 'review_cooldown'; }
      }
    }
  }
  if (targetAt <= now) {
    return { nextRunAt: 0, delayMs: 0, reason: null, recentHourPublishes: recentCount, debounceStartedAt: null };
  }
  return {
    nextRunAt: targetAt,
    delayMs: targetAt - now,
    reason,
    recentHourPublishes: recentCount,
    debounceStartedAt: isPush && cfg.pushDebounceMs > 0 ? now : null,
  };
}

/** Computes the next run time when a finished review task (`succeeded`) continues to round N+1. */
export async function scheduleReviewContinuation(
  store: Store,
  task: Row,
  updates: Array<{ data: any }>,
  cfg: ReviewPacingConfig = globalConfig,
): Promise<ReviewSchedule> {
  const now = (cfg.now ?? Date.now)();
  const hasMention = updates.some(u => u?.data?.reason === 'mention');
  if (hasMention) {
    return { nextRunAt: 0, delayMs: 0, reason: null, recentHourPublishes: 0, debounceStartedAt: null };
  }

  const hasPush = updates.some(u => u?.data?.reason === 'pushed');
  let targetAt = 0;
  let reason: ReviewPacingReason | null = null;

  if (hasPush && cfg.pushDebounceMs > 0) {
    targetAt = now + cfg.pushDebounceMs;
    reason = 'push_debounce';
  }

  const objectNumber = Number(task.object_number || 0);
  const taskUpdatedMs = task.updated_at ? Date.parse(String(task.updated_at)) : NaN;
  const fallbackAt = task.status === 'succeeded' && Number.isFinite(taskUpdatedMs) && taskUpdatedMs <= now ? taskUpdatedMs : null;
  const history = objectNumber > 0
    ? await objectReviewPublishHistory(store, String(task.repository_id), objectNumber, now, fallbackAt)
    : { lastPublishedAt: fallbackAt ?? 0, recentCount: fallbackAt && fallbackAt > now - HOUR_MS ? 1 : 0, recentPublishes: [] };

  if (history.lastPublishedAt > 0) {
    if (cfg.maxRoundsPerHour > 0 && cfg.burstCooldownMs > 0 && history.recentCount >= cfg.maxRoundsPerHour) {
      const burstAt = history.lastPublishedAt + cfg.burstCooldownMs;
      if (burstAt > targetAt) { targetAt = burstAt; reason = 'hourly_burst_cooldown'; }
    } else if (cfg.reviewCooldownMs > 0) {
      const coolAt = history.lastPublishedAt + cfg.reviewCooldownMs;
      if (coolAt > targetAt) { targetAt = coolAt; reason = 'review_cooldown'; }
    }
  }

  if (targetAt <= now) {
    return { nextRunAt: 0, delayMs: 0, reason: null, recentHourPublishes: history.recentCount, debounceStartedAt: null };
  }
  return {
    nextRunAt: targetAt,
    delayMs: targetAt - now,
    reason,
    recentHourPublishes: history.recentCount,
    debounceStartedAt: hasPush && cfg.pushDebounceMs > 0 ? now : null,
  };
}

/**
 * Slides the push-debounce deadline forward when another `pull_request.synchronize` joins an already-queued review
 * task, bounded by `debounceStartedAt + maxPushDebounceMs` so continuous pushes still converge.
 */
export function slideQueuedPushDebounce(
  existingNextRunAt: number,
  debounceStartedAt: number | null | undefined,
  cfg: ReviewPacingConfig = globalConfig,
): { nextRunAt: number; debounceStartedAt: number } | null {
  if (cfg.pushDebounceMs <= 0) return null;
  const now = (cfg.now ?? Date.now)();
  const origin = debounceStartedAt && Number.isFinite(debounceStartedAt) && debounceStartedAt > 0 ? debounceStartedAt : now;
  const maxCap = Math.max(cfg.pushDebounceMs, cfg.maxPushDebounceMs);
  const desired = Math.min(origin + maxCap, now + cfg.pushDebounceMs);
  const nextRunAt = Math.max(existingNextRunAt || 0, desired);
  if (nextRunAt <= now) return null;
  return { nextRunAt, debounceStartedAt: origin };
}

export function reviewPacingDetail(schedule: ReviewSchedule): string {
  const secs = Math.max(1, Math.ceil(schedule.delayMs / 1000));
  const at = new Date(schedule.nextRunAt).toISOString().replace('T', ' ').slice(0, 19) + ' UTC';
  if (schedule.reason === 'hourly_burst_cooldown') {
    return `单对象近 1 小时已发布 ${schedule.recentHourPublishes} 轮检视，触发高频保护冷却 ${secs}s（${at} 后执行；期间新更新自动合并，@bot 可立即触发）。`;
  }
  if (schedule.reason === 'review_cooldown') {
    return `距上一轮检视发布间隔过近，按检视冷却窗口延迟 ${secs}s（${at} 后执行；期间新更新自动合并，@bot 可立即触发）。`;
  }
  return `PR 新提交按防抖窗口延迟 ${secs}s（${at} 后执行；期间连续推送自动合并为同一轮检视，@bot 可立即触发）。`;
}
