import type { AgentSpec, AgentServices } from '../agent/runtime.js';
import { runClaudeCode } from '../harness/claude-code.js';
import { traceEvent } from '../tasks/trace.js';
import { callbackWrites, toolReceipts, updateRun } from './role-run.js';

/** RoleRun owns prepare/start/events/checkpoint/cancel/collect/recover; this adapter drives Claude Code inside the container. */
export function claudeCodeHarness<T>(spec: AgentSpec<T>) {
  return async (services: AgentServices): Promise<T> => {
    const ctx = spec.runContext?.();
    const receipts = ctx?.resume_from_run_id ? await toolReceipts(spec.store, ctx.resume_from_run_id) : null;
    // Claude Code reports its events synchronously; their records are written in order, and the run waits for them.
    const writes = callbackWrites(spec.store);
    try {
      const result = await runClaudeCode(
        {
          ...spec,
          guard: services.guard,
          prompt: spec.prompt + '\nRun context: ' + JSON.stringify(ctx) + '\nPrevious tool receipts: ' + JSON.stringify(receipts),
        },
        spec.executionSignal!,
        event => {
          const runId = spec.task.trace_run_id, recorded = spec.redactor.clean(event), at = new Date();
          writes.write(async () => {
            if (event.type === 'session_bound' && runId) await updateRun(spec.store, String(runId), { recovery_mode: String(event.recoveryMode) });
            await traceEvent(spec.store, spec.task.id, 'harness_event', recorded, runId, 'harness', [], at);
          });
          spec.onHarnessEvent?.(spec.redactor.clean(event));
        },
      );
      await writes.flush();
      return result;
    } finally { await writes.settle(); }
  };
}
