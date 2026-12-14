import type { Row, Store } from '../storage/database.js';
import { digest, HttpError, randomId } from '../core/security.js';
import { ChannelHistoryError, ChannelRateLimitError, type FeishuAdapter } from './feishu.js';
import { ChannelLedger } from './ledger.js';
import type { StoredMessage } from './types.js';
import { channelGet, channelRun, channelTransaction } from './repo.js';
import { channelAll } from './repo.js';

/** Persistent ingestion jobs have their own leases; they never consume business task execution slots. */
export class ChannelHistorySync {
  private busy = false;
  private stopped = false;
  private lastRetentionCheckAt = -Infinity;
  /** `found` sees every message of a page in the page's transaction, so a message the live path lost is picked up (#1399). */
  constructor(readonly store: Store, readonly ledger: ChannelLedger, readonly adapter: (connector: Row, guard: () => void) => FeishuAdapter,
    readonly sourceGuard: (chat: Row) => void | Promise<void> = () => {}, readonly found: (chat: Row, message: StoredMessage) => void | Promise<void> = () => {}) {}
  close(): void { this.stopped = true; }
  /** Forces the next tick to re-evaluate per-chat retention rules immediately (e.g. after retention_days changes). */
  resetRetentionCheck(): void { this.lastRetentionCheckAt = -Infinity; }
  /** Claims a due job with an expiring lease: of two workers racing for one job, one gets it (UPDATE … RETURNING). */
  private async claim(id: string, now: number): Promise<Row | undefined> {
    return (await channelRun(this.store, `UPDATE channel_sync_jobs SET state='running',lease_token=?,lease_until=?,updated_at=?
      WHERE id=? AND state IN ('pending','retry','running') AND next_attempt<=? AND lease_until<=? RETURNING *`, randomId(), now + 120000, now, id, now, now)).rows[0];
  }
  async tick(now = Date.now()): Promise<void> {
    if (this.busy || this.stopped) return;
    this.busy = true;
    try {
      const retentionDue = !Number.isFinite(this.lastRetentionCheckAt)
        || Math.abs(now - this.lastRetentionCheckAt) >= 60_000
        || Math.floor(now / 86400000) !== Math.floor(this.lastRetentionCheckAt / 86400000);
      if (retentionDue) {
        this.lastRetentionCheckAt = now;
        for (const chat of (await channelAll(this.store, 'SELECT * FROM channel_chats WHERE retention_days IS NOT NULL'))) {
          const before = Math.floor(now / 86400000) * 86400000 - chat.retention_days * 86400000;
          // Another control plane, or a change to the chat, may move its revision first: the next tick reads the chat again.
          if (before > chat.retained_after) await this.ledger.cleanup(chat.id, before, chat.revision)
            .catch(error => { if (!(error instanceof HttpError && error.code === 'channel_revision_conflict')) throw error; });
        }
      }
      const jobs = (await channelAll(this.store, `SELECT j.id FROM channel_sync_jobs j JOIN channel_chats h ON h.id=j.chat_id
        JOIN channel_connectors c ON c.id=h.connector_id WHERE h.state='active' AND c.enabled=1 AND c.app_id=h.app_id
        AND c.installation_tenant=h.installation_tenant AND j.state IN ('pending','retry','running') AND j.next_attempt<=? AND j.lease_until<=?
        ORDER BY j.updated_at,j.id LIMIT 10`, now, now));
      for (const candidate of jobs) {
        if (this.stopped) return;
        const job = await this.claim(candidate.id, now); if (!job) continue;
        // The chat, its connector and the job's lease as they are now, in one query.
        const current = async () => {
          const [row] = await channelAll(this.store, `SELECT (SELECT row_to_json(h) FROM channel_chats h WHERE h.id=?) AS chat,
            (SELECT row_to_json(c) FROM channel_connectors c WHERE c.id=(SELECT connector_id FROM channel_chats WHERE id=?)) AS connector,
            (SELECT row_to_json(j) FROM (SELECT lease_token,lease_until FROM channel_sync_jobs WHERE id=?) j) AS lease`, job.chat_id, job.chat_id, job.id);
          const parse = (value: unknown) => value === null || value === undefined ? undefined : JSON.parse(String(value)) as Row;
          return { chat: parse(row!.chat), connector: parse(row!.connector), lease: parse(row!.lease) };
        };
        const first = await current(), chat = first.chat!, connector = first.connector!;
        // The download checks only that the worker runs (synchronously, between requests); the source is checked again
        // before the request and before the page is written.
        const guard = () => { if (this.stopped) throw new HttpError(409, 'channel_sync_stopped'); };
        const check = async () => {
          guard();
          const { connector: now, chat: currentChat, lease } = await current();
          if (currentChat) await this.sourceGuard(currentChat);
          if (!now?.enabled || now.revision !== connector.revision || now.app_id !== chat.app_id || now.installation_tenant !== chat.installation_tenant ||
            currentChat?.state !== 'active' || currentChat.connector_id !== connector.id || lease?.lease_token !== job.lease_token || !lease || lease.lease_until <= Date.now())
            throw new HttpError(409, 'channel_sync_source_changed');
        };
        try {
          await check();
          const page = await this.adapter(connector, guard).history(job);
          await check();
          await channelTransaction(this.store, async () => {
            await check();
            // The job row stays locked to the commit: a lease that expired and went to another worker writes nothing here.
            const lease = await channelGet(this.store, 'SELECT lease_token,lease_until FROM channel_sync_jobs WHERE id=? FOR UPDATE', job.id);
            if (!lease || lease.lease_token !== job.lease_token || lease.lease_until <= Date.now()) throw new HttpError(409, 'channel_sync_source_changed');
            if (page.has_more && (!page.page_token || page.page_token === job.page_token || await channelGet(this.store,
              'SELECT 1 FROM channel_sync_cursors WHERE job_id=? AND generation=? AND token_hash=?', job.id, job.generation, digest(page.page_token))))
              throw new ChannelHistoryError('channel_history_cursor_stalled', true);
            // Explicit retention cleanup can commit while history() is awaiting HTTP.
            // Use the boundary in this transaction, never the pre-request snapshot.
            const currentChat = (await channelGet(this.store, 'SELECT * FROM channel_chats WHERE id=? FOR UPDATE', chat.id))!;
            for (const message of page.items) { await this.ledger.merge(currentChat, message, 'history'); await this.found(currentChat, message); }
            if (page.has_more) await channelRun(this.store, 'INSERT INTO channel_sync_cursors VALUES(?,?,?)', job.id, job.generation, digest(page.page_token));
            else {
              // Ranges that overlap the finished one merge into a single row, and its cursors are spent: a catch-up every
              // minute (#1399) adds no rows per run.
              const span = (await channelGet(this.store, 'SELECT min(start_time) "start",max(end_time) "end" FROM channel_sync_ranges WHERE job_id=? AND start_time<=? AND end_time>=?',
                job.id, job.end_time, job.start_time))!;
              await channelRun(this.store, 'DELETE FROM channel_sync_ranges WHERE job_id=? AND start_time<=? AND end_time>=?', job.id, job.end_time, job.start_time);
              await channelRun(this.store, 'INSERT INTO channel_sync_ranges VALUES(?,?,?,?)', job.id, job.generation,
                Math.min(job.start_time, span.start ?? job.start_time), Math.max(job.end_time, span.end ?? job.end_time));
              await channelRun(this.store, 'DELETE FROM channel_sync_cursors WHERE job_id=? AND generation<=?', job.id, job.generation);
            }
            // Message writes and cursor advancement either both commit, or both roll back.
            await channelRun(this.store, `UPDATE channel_sync_jobs SET state=?,page_token=?,covered_until=?,pages=pages+1,messages=messages+?,
              attempts=0,last_error=NULL,next_attempt=0,lease_token=NULL,lease_until=0,updated_at=? WHERE id=? AND lease_token=?`,
              page.has_more ? 'pending' : 'complete', page.page_token, page.has_more ? job.covered_until : job.end_time,
              page.items.length, Date.now(), job.id, job.lease_token);
          });
        } catch (error) {
          if (this.stopped) return;
          const permanent = error instanceof ChannelHistoryError && error.permanent;
          const delay = error instanceof ChannelRateLimitError ? error.retryAfterMs : Math.min(3600000, 1000 * 2 ** Math.min(job.attempts, 12));
          await channelRun(this.store, `UPDATE channel_sync_jobs SET state=?,attempts=attempts+1,last_error=?,next_attempt=?,lease_token=NULL,lease_until=0,updated_at=?
            WHERE id=? AND lease_token=?`, permanent ? 'blocked' : 'retry', error instanceof HttpError ? error.code : 'channel_history_failed', Date.now() + delay, Date.now(), job.id, job.lease_token);
        }
      }
    } finally { this.busy = false; }
  }
}
