import { commandLimit, commandOptions, requestTooLarge, runnerRequestLimit } from '../../runner/command-policy.mjs';
import type { Workspace } from './workspace.js';
import type { Store } from '../storage/database.js';
import { resolveExecutionConfig } from '../storage/execution-configs.js';

type CommandBudgetStore = Partial<Pick<Store, 'trajectories' | 'pg'>>;

// The command length contract and its transport backstop are shared with the manager (runner/command-policy.mjs), so
// the schema, the runner, the control plane and the manager always state and enforce the same numbers.
export { RUNNER_TRANSFER_CHUNK_BYTES, commandFailure, commandLimit, commandTooLong, requestTooLarge, runnerRequestLimit } from '../../runner/command-policy.mjs';

const maxTimerSeconds = Math.floor((2147483647 - 120000) / 1000);

// The command length contract, stated where the model reads it. maxLength is deliberately not used: Pi and other
// harnesses would then reject an over-long command at the schema with a generic validation error, before the runner can
// answer command_too_long with the limit and the actual length.
export const commandLengthNotice = `The /bin/sh command to run, as UTF-8: at most ${commandLimit} bytes (1 MiB). A longer command is refused with command_too_long; write the script to a file and run the file instead.`;

export function commandTimeoutLimit() {
  const seconds = Number(process.env.BOT_COMMAND_TIMEOUT_MAX_SECONDS ?? 600);
  // Reserve the workspace RPC grace period within Node’s signed 32-bit millisecond timer range.
  if (!Number.isSafeInteger(seconds) || seconds < 1 || seconds > maxTimerSeconds)
    throw new Error('BOT_COMMAND_TIMEOUT_MAX_SECONDS must be an integer between 1 and 2147363');
  return seconds;
}

/**
 * Resolves the optional command timeout budget configured on the role (`budget_policy_ref.command_timeout_seconds`) or
 * project (`policies.command_timeout_seconds`). Returns null when neither is set so entry defaults apply unchanged.
 */
export async function configuredCommandTimeout(
  store?: CommandBudgetStore,
  task?: Record<string, any>,
  role?: string,
): Promise<number | null> {
  if (!store?.pg || !task?.repository_id) return null;
  // The task's frozen configuration, the project's current roles (for a task without one) and the project's timeout, in
  // one statement.
  const sql = store.pg.sql, repositoryId = String(task.repository_id);
  let found: Record<string, any> | undefined;
  try {
    [found] = await sql`SELECT ${role && task.id ? sql`(SELECT snapshot FROM task_execution_configs WHERE task_id=${String(task.id)})` : sql`NULL`} AS snapshot,
      ${role ? sql`(SELECT config FROM role_config_heads WHERE repository_id=${repositoryId})` : sql`NULL`} AS roles,
      (SELECT command_timeout_seconds FROM policies WHERE repository_id=${repositoryId}) AS timeout`;
  } catch { return null; }
  if (role) {
    try {
      const raw = found?.snapshot ? resolveExecutionConfig(store, JSON.parse(String(found.snapshot)), ['roles'])?.roles
        : found?.roles ? JSON.parse(String(found.roles)) : null;
      const b = Array.isArray(raw?.roles) ? raw.roles.find((r: any) => r?.role_id === role)?.budget_policy_ref : null;
      if (b && (b.id === 'bounded' || b.id === 'metered') && Number.isSafeInteger(b.command_timeout_seconds) && b.command_timeout_seconds >= 10) return Number(b.command_timeout_seconds);
    } catch {}
  }
  const p = found?.timeout == null ? null : Number(found.timeout);
  if (p !== null && Number.isSafeInteger(p) && p >= 10) return p;
  return null;
}

export async function resolveCommandTimeout(
  store: CommandBudgetStore | undefined,
  task: Record<string, any> | undefined,
  role: string | undefined,
  fallbackDefault: number | null,
): Promise<{ defaultSeconds: number | null; maxSeconds: number }> {
  const configured = await configuredCommandTimeout(store, task, role);
  const envCap = process.env.BOT_COMMAND_TIMEOUT_MAX_SECONDS !== undefined ? commandTimeoutLimit() : null;
  const maxSeconds = envCap ?? Math.min(maxTimerSeconds, Math.max(commandTimeoutLimit(), configured ?? 0));
  return { defaultSeconds: configured ?? fallbackDefault, maxSeconds };
}

export function commandInstructions(defaultSeconds?: number | null, maxSeconds = commandTimeoutLimit()) {
  return `${defaultSeconds === undefined ? 'Default timeouts follow role/project command_timeout_seconds when configured, otherwise 120 seconds for stage observers and lightweight QA and 180 seconds for role development and request execution; ordinary workflow commands wait for completion without an explicit timeout. Check the shell command tool description for the current entry.' : defaultSeconds === null ? 'Without timeout_seconds, this entry waits for the command to finish.' : `The default timeout is ${Math.min(defaultSeconds, maxSeconds)} seconds.`} Explicit timeouts are capped at ${maxSeconds} seconds; larger values are reduced with a notice in the result. Use background execution (bash background: true with manage_background, or keep_background when using run_command) for servers and watchers; their output is automatically saved to the returned log_path, which later commands can read. Kept processes remain available until the task ends. Ordinary commands clean up their process group when the shell exits.`;
}
const commandDefaultKey = Symbol.for('launchpad.commandDefaultSeconds');

export function commandToolDefaultSeconds(tools: readonly any[] | undefined): number | null {
  const cmdTool = tools?.find(t => t?.function?.name === 'run_command');
  if (!cmdTool) return null;
  const tagged = cmdTool[commandDefaultKey];
  if (tagged === null || (typeof tagged === 'number' && Number.isSafeInteger(tagged) && tagged >= 1)) return tagged;
  const desc = String(cmdTool.function?.description ?? '');
  const match = /(?:The default timeout is (\d+) seconds|\(default (\d+),)/.exec(desc);
  return match ? Number(match[1] ?? match[2]) : null;
}

export function commandTool(defaultSeconds: number | null, description = 'Run a shell command in this task workspace inside the long-lived project container, with internet access for installing dependencies. Output is streamed to the console.', maxSeconds = commandTimeoutLimit()) {
  const tool = { type: 'function', function: { name: 'run_command', description: description + ' ' + commandInstructions(defaultSeconds, maxSeconds),
    parameters: { type: 'object', properties: {
      command: { type: 'string', description: commandLengthNotice },
      // The runtime clamps values above the limit, so the schema must allow them to reach it (including Pi validation).
      timeout_seconds: { type: 'integer', minimum: 1, description: `Optional timeout in seconds; configured maximum ${maxSeconds}. Larger values are reduced with a result notice.` },
      keep_background: { type: 'boolean', description: 'Run in background until task end (log_path). Pi reports first error keyword, exit or explicit timeout_seconds deadline in-session.' }
    }, required: ['command'], additionalProperties: false } } };
  Object.defineProperty(tool, commandDefaultKey, { value: defaultSeconds === null ? null : Math.min(defaultSeconds, maxSeconds) });
  return tool;
}
/**
 * The same run_command tool with other timeout fields (#1121 review): the entry's own description (for example QA's "do not
 * modify source", or a request's "never publish") is kept, and only the timeout sentences commandInstructions() appended are
 * replaced. A tool built without them keeps its whole description.
 */
export function retimeCommandTool(tool: { function: { description?: string } }, defaultSeconds: number | null, maxSeconds: number) {
  const description = String(tool.function.description ?? '');
  const cut = description.search(/ (?:Default timeouts follow|Without timeout_seconds, this entry|The default timeout is )/);
  return commandTool(defaultSeconds, (cut >= 0 ? description.slice(0, cut) : description) || undefined, maxSeconds);
}
export async function runCommand(workspace: Pick<Workspace, 'call'> & { store?: any; task?: any }, key: string, args: any, defaultSeconds: number | null, role?: string) {
  const budget = await resolveCommandTimeout(workspace.store, workspace.task, role ?? workspace.task?.active_role, defaultSeconds);
  const options = commandOptions(args, budget.defaultSeconds, budget.maxSeconds);
  if (!options.request) return { error: options.error, message: options.message };
  const result = await workspace.call(key, options.request);
  return { ...result, ...(options.timeout_notice ? { timeout_notice: options.timeout_notice } : {}) };
}
