import { Database, databaseConfigFromEnv } from './db/database.js';
import { randomBytes } from 'node:crypto';
import { defaultWaitMs, readPauseRow, requestKey, statusKey, writePauseRow, type PauseRequest, type PauseStatus, type WorkItem } from './maintenance/safe-shutdown.js';

/**
 * Safe shutdown from the deploy (#1463), run inside the bot container next to the running control plane:
 *
 *   node dist/safe-shutdown.js [--wait 15m] [--annotate]   pause, wait until everything paused or the limit passed
 *   node dist/safe-shutdown.js --cancel                    lift the pause; paused work continues in this process
 *   node dist/safe-shutdown.js --status                    print the current status
 *
 * It writes a request row into PostgreSQL and follows the status row the running process writes back
 * (src/maintenance/safe-shutdown.ts). Exit codes: 0 everything paused (or the pause was lifted with --cancel);
 * 3 the limit passed and some work did not pause; 2 the running process did not pick the request up (a version
 * without safe shutdown, or no running process); 4 the pause was lifted while waiting; 1 bad usage or an error.
 * --annotate prints GitHub Actions warnings for work that did not pause.
 */
const args = process.argv.slice(2);
const usage = (message?: string): never => {
  if (message) console.error(message);
  console.error('usage: node dist/safe-shutdown.js [--wait <duration>] [--annotate] | --cancel | --status');
  process.exit(1);
};
const duration = (value: string | undefined) => {
  const match = /^(\d+)(ms|s|m|h)?$/.exec(value ?? '');
  if (!match) return usage(`invalid duration: ${value}`);
  return Number(match[1]) * ({ ms: 1, s: 1000, m: 60_000, h: 3_600_000 } as Record<string, number>)[match[2] ?? 's']!;
};
let action: 'pause' | 'cancel' | 'status' = 'pause', waitMs = defaultWaitMs, annotate = false;
for (let i = 0; i < args.length; i++) {
  const arg = args[i];
  if (arg === '--wait') waitMs = duration(args[++i]);
  else if (arg === '--cancel') action = 'cancel';
  else if (arg === '--status') action = 'status';
  else if (arg === '--annotate') annotate = true;
  else usage(`unknown argument: ${arg}`);
}
if (waitMs < 1000 || waitMs > 6 * 3_600_000) usage('--wait must be between 1s and 6h');

const describe = (item: WorkItem) => `${item.kind} ${item.id}${item.label ? ' ' + item.label : ''}${item.detail ? ' (' + item.detail + ')' : ''}`;
const line = (text: string) => console.log(`[safe-shutdown] ${text}`);
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

async function run(db: Database): Promise<number> {
  const status = () => readPauseRow<PauseStatus>(db.pool, statusKey);
  if (action === 'status') {
    console.log(JSON.stringify({ status: await status(), request: await readPauseRow<PauseRequest>(db.pool, requestKey) }, null, 2));
    return 0;
  }
  const current = await status();
  const active = (value: PauseStatus | null) => !!value && ['pausing', 'paused', 'timed_out'].includes(value.state);
  if (action === 'cancel' && !active(current)) { line('no pause is on'); return 0; }
  // A pause already on in the running process is followed rather than requested again; its own limit applies.
  const joining = action === 'pause' && active(current) ? current : null;
  const id = joining ? joining.id : randomBytes(24).toString('hex');
  if (!joining) {
    const request: PauseRequest = { id, action, by: 'cli', at: Date.now(), ...(action === 'pause' ? { wait_ms: waitMs } : {}) };
    await writePauseRow(db.pool, requestKey, request);
  }
  line(action === 'cancel' ? 'asked the running control plane to lift its pause' : joining ? `following the pause already on (${joining.state}, by ${joining.by})` : `asked the running control plane to pause (limit ${Math.round(waitMs / 1000)} s)`);

  // The process picks a request up within a second or two; one that does not within 30 s has no safe shutdown.
  const pickup = Date.now() + 30_000;
  let reported = '', lastReport = 0;
  for (;;) {
    const now = Date.now(), seen = await status();
    const ours = action === 'cancel' ? seen?.cancel_request === id : seen?.id === id;
    if (!ours) {
      if (now > pickup) {
        line('the running control plane did not pick the request up: it does not support safe shutdown or is not running');
        return 2;
      }
      await sleep(1000); continue;
    }
    if (action === 'cancel') { line('pause lifted; queued and paused work continues'); return 0; }
    const summary = `${seen!.state}: ${seen!.paused.length} paused, ${seen!.working.length} still working${seen!.working.length ? ': ' + seen!.working.slice(0, 5).map(describe).join('; ') + (seen!.working.length > 5 ? '; …' : '') : ''}`;
    if (summary !== reported || now - lastReport >= 30_000) { line(summary); reported = summary; lastReport = now; }
    if (seen!.state === 'paused') { line('everything paused; the update can proceed'); return 0; }
    if (seen!.state === 'timed_out') {
      for (const item of seen!.working) {
        line(`not paused: ${describe(item)}`);
        if (annotate) console.log(`::warning title=Safe shutdown: not paused::${describe(item).replace(/[\r\n]/g, ' ')} keeps the interrupted handling of a restart`);
      }
      return 3;
    }
    if (seen!.state === 'cancelled' || seen!.state === 'ended') { line(`the pause ended before everything paused (${seen!.state})`); return 4; }
    // A process that stopped writing its status (it exited or hangs) is not waited on past the pause's own limit.
    if (now > seen!.deadline + 60_000 && now - seen!.updated_at > 30_000) { line('the running process stopped reporting'); return 3; }
    await sleep(1000);
  }
}

const database = new Database(databaseConfigFromEnv('BOT', process.env, 'bot-safe-shutdown'));
try { process.exitCode = await run(database); }
finally { await database.close(); }
