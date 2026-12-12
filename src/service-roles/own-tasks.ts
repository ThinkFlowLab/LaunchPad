import type { Store, Row } from '../storage/database.js';
import { fail, fields, HttpError, randomId, text, type Json } from '../core/security.js';
import { TaskError } from '../agent/common.js';
import { sendMessageName } from './stage-messages.js';
import { sshAccess } from '../projects/ssh-access.js';
import { secretAccess } from '../projects/secret-access.js';
import { oldRows } from '../tasks/repo/shape.js';
import { ownTasksChanged } from './view.js';

// A service role's own independent tasks (#312): it works one question through in a separate context, with the same tools
// and permissions as the conversation that started it, and only the conclusion returns to that conversation. They are not
// project tasks (no repository, no board, no executor), take no configuration and never widen what the host conversation may do.
const fn = (name: string, description: string, properties: Json, required: string[] = []) => ({ type: 'function', function: { name, description,
  parameters: { type: 'object', properties, required, additionalProperties: false } } });
const instruction = { type: 'string', maxLength: 8000 };
export const ownTaskTools = [
  fn('start_own_task', 'Start one of your own independent tasks: work one question through in a separate context with the same tools and permissions as this conversation, and get back only its conclusion. Use it to keep this conversation tidy. It never widens your permissions.',
    { title: { type: 'string', maxLength: 200 }, instruction }, ['title', 'instruction']),
  fn('continue_own_task', 'Continue one of your own independent tasks of this conversation with a further instruction; it sees its earlier instructions and conclusions.',
    { task_id: { type: 'string' }, instruction }, ['task_id', 'instruction']),
  fn('list_own_tasks', 'List your own independent tasks of this conversation, newest first, with their latest conclusions. Returns total and next_offset; pass offset to page older tasks.', { offset: { type: 'integer', minimum: 0 } }),
  fn('read_own_task','Read the instructions and conclusions of your own task in this conversation.',{task_id:{type:'string'}},['task_id']),
  fn('manage_own_task','Pause or cancel your own task in this conversation; continuing a paused task uses continue_own_task.',
    {task_id:{type:'string'},operation:{type:'string',enum:['pause','cancel']}},['task_id','operation']),
];
export const ownTaskNames: readonly string[] = ownTaskTools.map(t => t.function.name);
const roundsBytes = 96 * 1024;
const suffix = '\n\nYou are now working on one of your own independent tasks, separate from the main conversation. Work only on the instruction below with the offered tools, then reply with a concise conclusion for the main conversation: findings, evidence (links, numbers, paths) and open points. Do not address the users directly (progress messages are not available here) and do not start further own tasks.';

/** Whose task it is. A changed fence (authorization or binding scope) hides older tasks, like the host's own history. */
export interface OwnTaskOwner { service_role_id: string; kind: 'management' | 'channel'; owner_id: string; principal_id: string; fence: string }
/** What the host lends a task: its system prompt, tools and executor, guard and redaction, and `run`, which works the task
 * on the host's driver in a session of its own and returns its final answer. */
export interface OwnTaskHost {
  run: (input:{system:string;prompt:string;tools:Json[];scope:string;check:()=>void|Promise<void>;execute:(name:string,args:unknown,key:string)=>Promise<unknown>})=>Promise<string>;
  owner: OwnTaskOwner; system: string; tools: () => Json[];
  execute: (name: string, args: unknown, key: string) => Promise<unknown>;
  check: () => unknown; redact: (value: string) => string;
}

// A round holds its task by a lease. The round renews it on a timer while it runs, not only at its checks, so one model
// call or command longer than what is left of the lease does not lose the conclusion. A process that stopped leaves its
// running tasks to the start-up sweep (failInterruptedOwnTasks); the control plane is one process.
export interface OwnTaskLease { leaseMs: number; renewMs: number }
const ownLease: OwnTaskLease = { leaseMs: 15 * 60_000, renewMs: 5 * 60_000 };

export async function pageOwnTasks(store: Store, owner: OwnTaskOwner, limit: number, offset: number, ownerIds = [owner.owner_id]) {
  const sql = store.pg.sql;
  const scope = sql`owner_kind=${owner.kind} AND owner_id=ANY(${ownerIds}) AND service_role_id=${owner.service_role_id}
    AND principal_id=${owner.principal_id} AND fence=${owner.fence}`;
  const [count] = await sql`SELECT count(*) AS n FROM service_role_own_tasks WHERE ${scope}`;
  const rows = oldRows(await sql`SELECT * FROM service_role_own_tasks WHERE ${scope}
    ORDER BY updated_at DESC,seq DESC LIMIT ${limit} OFFSET ${offset}`);
  return { rows, total: Number(count!.n) };
}

export async function findOwnTask(store: Store, owner: OwnTaskOwner, id: string, ownerIds = [owner.owner_id], lock = false): Promise<Row | undefined> {
  const sql = store.pg.sql;
  return oldRows(await sql`SELECT * FROM service_role_own_tasks WHERE id=${id} AND owner_kind=${owner.kind}
    AND owner_id=ANY(${ownerIds}) AND service_role_id=${owner.service_role_id} AND principal_id=${owner.principal_id} AND fence=${owner.fence}
    ${lock ? sql`FOR UPDATE` : sql``}`)[0];
}

export class OwnTasks {
  constructor(readonly store: Store, private readonly timing: OwnTaskLease = ownLease) {}
  private history(row: Row): { instruction: string; conclusion: string; at: number }[] {
    return (this.store.secrets.open(row.history, 'own-task:' + row.id) as Json).rounds as any[];
  }
  async list(owner: OwnTaskOwner, offset = 0): Promise<Json> {
    const { rows, total } = await pageOwnTasks(this.store, owner, 20, offset);
    return { own_tasks: rows.map(row => ({ task_id: row.id, title: row.title, state: row.control??row.state, rounds: row.rounds, error: row.error ?? null,
      updated_at: row.updated_at, last_conclusion: (this.history(row).at(-1)?.conclusion ?? '').slice(0, 2000) })),
      total, next_offset: offset + rows.length < total ? offset + rows.length : null };
  }

  /** Runs one own-task tool for the host. Failures are observations for the host model; a stopped host still stops. */
  async invoke(name: string, args: unknown, host: OwnTaskHost): Promise<unknown> {
    if (!args || typeof args !== 'object' || Array.isArray(args)) return { error: 'invalid_arguments' };
    const input = args as Json, owner = host.owner, store = this.store, sql = store.pg.sql;
    const lease = randomId();
    let row: Row | undefined;
    try {
      await host.check();
      if (name === 'list_own_tasks') {
        fields(input, ['offset']);
        const offset = input.offset === undefined ? 0 : Number(input.offset);
        if (!Number.isSafeInteger(offset) || offset < 0) return { error: 'invalid_arguments' };
        return await this.list(owner, offset);
      }
      if (name === 'read_own_task') {
        fields(input, ['task_id']);
        const own = await findOwnTask(store, owner, text(input.task_id,100));
        if (!own) return { error:'own_task_not_found' };
        return {task_id:own.id,title:own.title,state:own.control??own.state,history:this.history(own)};
      }
      if (name === 'manage_own_task') {
        fields(input, ['task_id','operation']);
        if (!['pause','cancel'].includes(String(input.operation))) return {error:'invalid_arguments'};
        const id = text(input.task_id,100), control = input.operation==='pause'?'paused':'cancelled';
        const updated = await store.pg.transaction(async tx => {
          const own = await findOwnTask(store, owner, id, undefined, true);
          if (!own) return false;
          await tx`UPDATE service_role_own_tasks SET control=${control},updated_at=${Date.now()} WHERE id=${id}`;
          await ownTasksChanged(store, [id]);
          return true;
        });
        if (!updated) return {error:'own_task_not_found'};
        sshAccess.reconcile();
        secretAccess.reconcile();
        return {task_id:id,state:control};
      }
      if (name === 'start_own_task') {
        fields(input, ['title', 'instruction']);
        const id = randomId(), time = Date.now(), title = text(input.title, 200).trim() || '独立任务';
        row = await store.pg.transaction(async tx => {
          const [saved] = oldRows(await tx`INSERT INTO service_role_own_tasks(id,service_role_id,owner_kind,owner_id,principal_id,fence,title,state,history,created_at,updated_at,lease,lease_until)
            VALUES(${id},${owner.service_role_id},${owner.kind},${owner.owner_id},${owner.principal_id},${owner.fence},${title},'running',
              ${store.secrets.seal({rounds:[]},'own-task:'+id)},${time},${time},${lease},${time+this.timing.leaseMs}) RETURNING *`);
          await ownTasksChanged(store, [id]);
          return saved!;
        });
      } else if (name === 'continue_own_task') {
        fields(input, ['task_id', 'instruction']);
        const id = text(input.task_id,100);
        const result = await store.pg.transaction(async tx => {
          const own = await findOwnTask(store, owner, id, undefined, true), now = Date.now();
          if (!own) return {error:'own_task_not_found',detail:'只能继续本会话当前可见的独立任务；授权或绑定变化后，旧的独立任务不再可见。'};
          if (own.control==='cancelled') return {error:'own_task_cancelled'};
          if (own.state==='running' && Number(own.lease_until)>now) return {error:'own_task_running'};
          const [saved] = oldRows(await tx`UPDATE service_role_own_tasks SET state='running',control=NULL,error=NULL,
            lease=${lease},lease_until=${now+this.timing.leaseMs},updated_at=${now} WHERE id=${id} RETURNING *`);
          await ownTasksChanged(store, [id]);
          return {row:saved!};
        });
        if (!result.row) return result;
        row = result.row;
      } else return { error: 'tool_not_allowed' };
      return await this.work(row, lease, text(input.instruction, 8000), host);
    } catch (error) {
      if (row) await sql`UPDATE service_role_own_tasks SET state='failed',error=${String((error as any).code??'own_task_interrupted')},
        updated_at=${Date.now()},lease=NULL,lease_until=0 WHERE id=${String(row.id)} AND state='running' AND lease=${lease}`;
      if (!(error instanceof HttpError || error instanceof TaskError)) throw error;
      await host.check();
      return { error: error.code, ...(row ? { task_id: row.id } : {}) };
    }
  }

  private async work(row: Row, lease: string, request: string, host: OwnTaskHost): Promise<Json> {
    const previous = this.history(row), round = previous.length;
    // Own tasks run with the host's tools minus the own-task tools themselves (no recursion, nothing the host may not do)
    // and minus progress messages: only the host conversation addresses its people.
    const tools = () => host.tools().filter(t => !ownTaskNames.includes((t as any).function.name) && (t as any).function.name !== sendMessageName);
    // Without a round limit the earlier rounds share a budget, like a conversation's history: the oldest give way first
    // (read_own_task still returns all of them).
    const shown = [...previous]; let omitted = 0;
    while (shown.length > 1 && Buffer.byteLength(JSON.stringify(shown)) > roundsBytes) { shown.shift(); omitted++; }
    // No step or round limit (#435): a run ends with an answer, when it or its host is stopped, or when the service role's
    // budget runs out.
    const sql = this.store.pg.sql, id = String(row.id), { leaseMs } = this.timing;
    const check = async () => {
      await host.check();
      const at = Date.now();
      const [current] = await sql`SELECT control,lease_until FROM service_role_own_tasks WHERE id=${id} AND lease=${lease}
        AND state='running' AND lease_until>${at}`;
      if (!current) return fail(409, 'own_task_interrupted');
      if (current.control) return fail(409, 'own_task_' + current.control);
      if (Number(current.lease_until)-at<leaseMs/2 && !(await sql`UPDATE service_role_own_tasks SET lease_until=${at+leaseMs}
        WHERE id=${id} AND lease=${lease} AND state='running' AND lease_until>${at} AND control IS NULL`).count)
        return fail(409, 'own_task_interrupted');
    };
    const prompt = JSON.stringify({ own_task: { title: row.title, previous_rounds: shown, ...(omitted ? { earlier_rounds_omitted: omitted } : {}) }, instruction: request });
    // A renewal that finds the lease gone or the task stopped changes nothing; the next check reports it.
    const renew = setInterval(() => {
      const at = Date.now();
      void sql`UPDATE service_role_own_tasks SET lease_until=${at+leaseMs}
        WHERE id=${id} AND lease=${lease} AND state='running' AND lease_until>${at} AND control IS NULL`.then(() => {}, () => {});
    }, this.timing.renewMs);
    renew.unref?.();
    // The whole conclusion is kept (#532): the rounds byte budget bounds what the next round reads, not what is saved.
    let conclusion: string;
    try { conclusion = host.redact(await host.run({ system: host.system + suffix, prompt, tools: tools(), scope: row.id, check, execute: host.execute })); }
    finally { clearInterval(renew); }
    await check(); if (!conclusion.trim()) fail(502, 'own_task_reply_invalid');
    const at = Date.now(), history = this.store.secrets.seal({ rounds: [...previous, { instruction: request, conclusion, at }] }, 'own-task:' + id);
    const saved = await sql`UPDATE service_role_own_tasks SET state='completed',rounds=rounds+1,history=${history},error=NULL,
      updated_at=${at},lease=NULL,lease_until=0 WHERE id=${id} AND lease=${lease} AND state='running' AND control IS NULL AND lease_until>${at}`;
    if (!saved.count) return fail(409, 'own_task_interrupted');
    return { task_id: row.id, title: row.title, state: 'completed', round: round + 1, conclusion };
  }
}
