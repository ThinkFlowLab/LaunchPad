import type { Store } from '../storage/database.js';
import { mineProjectRuleSuggestions } from './suggestions.js';

/**
 * Periodic zero-LLM background worker (#422) that mines 14-day decided `dispatch_events`
 * history across enabled repositories and refreshes `automation_rule_suggestions`.
 * Never invokes any LLM and never mutates live automation rules without explicit human adoption.
 */
export class RuleSuggestionWorker {
  private timer: ReturnType<typeof setInterval> | null = null;
  private initial: ReturnType<typeof setTimeout> | null = null;
  private running = false;
  private stopped = false;
  private readonly intervalMs: number;
  private readonly initialDelayMs: number;
  private readonly now: () => number;

  constructor(
    private readonly store: Store,
    options: { intervalMs?: number; initialDelayMs?: number; now?: () => number } = {},
  ) {
    this.intervalMs = Math.max(60_000, options.intervalMs ?? 6 * 60 * 60_000);
    this.initialDelayMs = Math.max(0, options.initialDelayMs ?? 12 * 60_000);
    this.now = options.now ?? (() => Date.now());
  }

  start(): void {
    if (this.stopped) return;
    this.initial = setTimeout(() => void this.tick(), this.initialDelayMs);
    this.initial.unref?.();
    this.timer = setInterval(() => void this.tick(), this.intervalMs);
    this.timer.unref?.();
  }

  stop(): void {
    this.stopped = true;
    if (this.initial) { clearTimeout(this.initial); this.initial = null; }
    if (this.timer) { clearInterval(this.timer); this.timer = null; }
  }

  async tick(): Promise<void> {
    if (this.stopped || this.running || this.store.isClosed) return;
    this.running = true;
    try {
      const rows = await this.store.pg.sql`
        SELECT r.id
          FROM repositories r
          JOIN policies p ON p.repository_id = r.id
         WHERE p.enabled = 1
         ORDER BY r.id ASC
      `;
      for (const row of rows) {
        if (this.stopped || this.store.isClosed) break;
        try {
          const mined = await mineProjectRuleSuggestions(this.store, String(row.id), { nowMs: this.now() });
          if (mined.truncated) {
            console.warn(
              `[rule-suggestions] scan truncated for ${String(row.id)} after ${mined.scanned_events} events (budget or row cap reached); skipped suggestion update/expiration`,
            );
          }
        } catch (error) {
          console.error(`[rule-suggestions] mining failed for ${String(row.id)}:`, error);
        }
      }
    } catch (error) {
      console.error('[rule-suggestions] tick failed:', error);
    } finally {
      this.running = false;
    }
  }
}
