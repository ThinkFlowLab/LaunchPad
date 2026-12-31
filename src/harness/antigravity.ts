import { existsSync } from 'node:fs';
import { StringDecoder } from 'node:string_decoder';
import { setTimeout as delay } from 'node:timers/promises';
import type { AcpProductManifest } from '../../runner/acp-products.mjs';
import { antigravityCliProductId, antigravityCliTestedVersion } from '../../runner/agent-products.mjs';
import { TaskError, stop } from '../agent/common.js';
import type { AgentSpec } from '../agent/runtime.js';
import { traceEvent } from '../tasks/trace.js';
import { DEFAULT_AGENT_TOOLS_ROOT, selectCompatibleCliVersion } from './agent-tools.js';
import { withContainerHarnessSession, type ContainerHarnessLaunch, type RunningContainerHarness } from './container-session.js';
import type { HarnessEvent } from './session.js';
import { getStoreSubscriptionService } from '../subscriptions/gateway.js';
import type { CliSubscriptionService } from '../subscriptions/service.js';
import type { AntigravityAccountContainerMetadata } from '../subscriptions/types.js';

const maxOutputBytes = 8 * 1024 * 1024;

export const antigravityAcpLaunch: AcpProductManifest['launch'] = {
  args: ['acp', '--cloud_code_endpoint', '{relay_origin}', '--disable-telemetry'],
  mcp: 'http',
  access: 'native',
  untrustedCheckout: true,
  env: {},
  answers: {},
  sidecars: [],
};

export interface AntigravityPreparation {
  product: AcpProductManifest;
  cliVersion: string;
  accountId: string;
  accountLabel: string;
  metadata: AntigravityAccountContainerMetadata;
  model?: string;
  effort?: string;
  executableOverride?: ContainerHarnessLaunch['executableOverride'];
  subscriptionService: CliSubscriptionService;
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((ok, no) => { resolve = ok; reject = no; });
  return { promise, resolve, reject };
}

export async function prepareAntigravityCli<T>(spec: AgentSpec<T>): Promise<AntigravityPreparation> {
  const override = spec.containerOptions?.executableOverride;
  let cliVersion: string;
  let executableOverride = override;
  if (override) {
    cliVersion = override.version ?? antigravityCliTestedVersion;
  } else {
    const envBin = process.env.BOT_ANTIGRAVITY_CLI_BIN?.trim();
    if (envBin && existsSync(envBin)) {
      executableOverride = { executable: envBin, version: antigravityCliTestedVersion };
      cliVersion = antigravityCliTestedVersion;
    } else {
      const selected = selectCompatibleCliVersion(process.env.BOT_AGENT_TOOLS_DIR ?? DEFAULT_AGENT_TOOLS_ROOT, 'antigravity_cli');
      cliVersion = selected.version;
    }
  }

  const service = spec.containerOptions?.cliSubscriptionService ?? getStoreSubscriptionService(spec.store);
  const resolved = await service.resolveAccountForRun('antigravity_cli', spec.containerOptions?.subscriptionAccountId);
  const model = spec.containerOptions?.antigravityModel?.trim() || undefined;
  const effort = spec.containerOptions?.antigravityEffort?.trim() || undefined;

  const product: AcpProductManifest = {
    schema: 'bot.acp-product/1',
    id: antigravityCliProductId,
    version: cliVersion,
    source: 'agent-tools:antigravity_cli',
    sourceSha256: '0'.repeat(64),
    launch: antigravityAcpLaunch,
  };

  const prep: AntigravityPreparation = {
    product,
    cliVersion,
    accountId: resolved.account.id,
    accountLabel: resolved.account.label,
    metadata: resolved.metadata,
    ...(model ? { model } : {}),
    ...(effort ? { effort } : {}),
    ...(executableOverride ? { executableOverride } : {}),
    subscriptionService: service,
  };
  spec.harnessPreparation = prep;
  spec.harnessBinding = {
    harness_revision: `${antigravityCliProductId}:${cliVersion}:${resolved.account.id}:${model ?? ''}:${effort ?? ''}`,
    cli_version: cliVersion,
  };
  return prep;
}

export function antigravityCliHarness<T>(spec: AgentSpec<T>): NonNullable<AgentSpec<T>['adapter']> {
  return async () => {
    const prep = (spec.harnessPreparation as AntigravityPreparation | undefined) ?? await prepareAntigravityCli(spec);
    const access = spec.harnessAccess;
    const revision = spec.harnessBinding?.harness_revision
      ?? `${antigravityCliProductId}:${prep.cliVersion}:${prep.accountId}:${prep.model ?? ''}:${prep.effort ?? ''}`;
    const binding = spec.harnessState?.value;
    const resumeId = binding?.harness === antigravityCliProductId
      && binding.revision === revision
      && typeof binding.sessionId === 'string'
      && spec.roleRun?.recovery_mode !== 'rebuilt_from_task_records'
      ? binding.sessionId
      : undefined;
    const rebuilding = Boolean(
      resumeId
      || binding?.sessionId
      || spec.runContext?.()?.resume_from_run_id
      || spec.roleRun?.recovery_mode === 'rebuilt_from_task_records',
    );
    const signal = spec.executionSignal ?? new AbortController().signal;
    const ready = deferred<{ session_id: string; recoveryMode: string; skills?: string[]; skill_paths?: string[] }>();
    const turn = deferred<string>();
    const fault = deferred<never>();
    fault.promise.catch(() => {});
    const decoder = new StringDecoder('utf8');
    let buffer = '';
    let text = '';
    let bytes = 0;
    let prompting = false;
    let active: RunningContainerHarness<T> | undefined;
    let cancelReason: unknown;
    let cancelling: Promise<void> | undefined;
    let recorded: Promise<unknown> = Promise.resolve();

    const emit = (event: HarnessEvent) => {
      const cleaned = spec.redactor.clean(event);
      const at = new Date();
      recorded = recorded.then(() => traceEvent(spec.store, spec.task.id, 'harness_event', cleaned, spec.task.trace_run_id, 'harness', [], at));
      recorded.catch(error => fault.reject(error));
      spec.onHarnessEvent?.(cleaned);
    };

    const cancel = (reason: unknown) => {
      cancelReason ??= reason;
      if (!active) return;
      const session = active;
      cancelling ??= (async () => {
        await session.interrupt('graceful', 1250);
        await Promise.race([session.waitExit().catch(() => {}), delay(1500, undefined, { ref: false })]);
        fault.reject(cancelReason);
      })();
    };

    const onData = (chunk: Buffer) => {
      try {
        bytes += chunk.length;
        if (bytes > maxOutputBytes) throw new TaskError('agent_context_too_large', 'needs_replan');
        buffer += decoder.write(chunk);
        let end: number;
        while ((end = buffer.indexOf('\n')) >= 0) {
          const frame = JSON.parse(buffer.slice(0, end));
          buffer = buffer.slice(end + 1);
          if (frame.type === 'ready') ready.resolve(frame);
          else if (frame.type === 'fault') {
            const state = frame.code === 'acp_protocol_version_unsupported'
              ? 'needs_help'
              : (frame.code === 'antigravity_model_unavailable' || frame.code === 'antigravity_effort_unsupported')
                ? 'waiting_configuration'
                : 'retry_wait';
            fault.reject(new TaskError(frame.code, state, spec.redactor.text(String(frame.message))));
          } else if (frame.type === 'turn') {
            turn.resolve(frame.stop_reason);
          } else if (frame.type === 'event') {
            emit(frame.event);
            if (prompting && frame.event.type === 'message' && frame.event.channel === 'assistant') {
              text += frame.event.text;
            }
          }
        }
      } catch (error) {
        fault.reject(error);
      }
    };

    try {
      return await withContainerHarnessSession(spec, {
        cli: 'acp',
        backendId: antigravityCliProductId,
        acpProduct: prep.product,
        ...(prep.executableOverride ? { executableOverride: prep.executableOverride } : {}),
        antigravityRelay: {
          accountId: prep.accountId,
          metadata: prep.metadata,
          ...(prep.model ? { model: prep.model } : {}),
          ...(prep.effort ? { effort: prep.effort } : {}),
          subscriptionService: prep.subscriptionService,
          ...(spec.containerOptions?.antigravityUpstreamOrigin ? { upstreamOrigin: spec.containerOptions.antigravityUpstreamOrigin } : {}),
          ...(spec.containerOptions?.antigravityFetcher ? { fetcher: spec.containerOptions.antigravityFetcher } : {}),
        },
        resume: rebuilding,
        sessionId: resumeId,
        sessionKey: spec.harnessSessionKey ?? spec.roleRun?.instance_id,
        ...(spec.containerOptions?.localWorkspaceRoot ? { localWorkspaceRoot: spec.containerOptions.localWorkspaceRoot } : {}),
        ...(spec.containerOptions?.acpLocalLeaseMs ? { acpLocalLeaseMs: spec.containerOptions.acpLocalLeaseMs } : {}),
        manualCancel: cancel,
      }, signal, onData, async session => {
        active = session;
        if (cancelReason) cancel(cancelReason);
        const exited = session.waitExit().then(exit => {
          throw cancelReason ?? new TaskError(exit.error ?? 'acp_process_exited', 'retry_wait', exit.stderr_tail);
        });
        const bound = await Promise.race([ready.promise, fault.promise, exited]);
        if (cancelReason) { await cancelling; throw cancelReason; }
        spec.harnessState?.save({ harness: antigravityCliProductId, sessionId: bound.session_id, revision });
        const mountedSkills = Array.isArray(bound.skills)
          ? bound.skills.filter((name: unknown): name is string => typeof name === 'string' && name.length > 0)
          : [];
        emit({
          type: 'session_bound',
          session_id: bound.session_id,
          recoveryMode: bound.recoveryMode,
          version: session.cliVersion,
          model: prep.model ?? 'antigravity_cli:default',
          ...(prep.effort ? { effort: prep.effort } : {}),
          subscription_account_id: prep.accountId,
          workspace_id: session.workspaceId,
          ...(mountedSkills.length ? { skills: mountedSkills } : {}),
        });
        const submission = spec.finish ? '\nUse the offered bot MCP submission tool to submit the result before ending the turn.' : '';
        const trustedRules = access?.trustedCheckout === false && access.trustedAgentsMd
          ? `\n\nTrusted repository instructions:\n${access.trustedAgentsMd}`
          : '';
        const recovery = bound.recoveryMode === 'rebuilt_from_task_records'
          ? '\nRebuild context from the supplied task records. Check confirmed results before repeating work.'
          : '';
        const original = bound.recoveryMode !== 'native_resume' && spec.harnessInitialPrompt !== undefined
          ? `${spec.harnessInitialPrompt}\n\n`
          : '';
        const input = `${spec.system}${submission}${recovery}${trustedRules}\n\n${original}${spec.prompt}`;
        prompting = true;
        await Promise.race([session.writeStdin(JSON.stringify({ text: input }) + '\n'), fault.promise, exited]);
        const stopReason = await Promise.race([turn.promise, fault.promise, exited]);
        if (cancelReason) { await cancelling; throw cancelReason; }
        await session.closeStdin();
        const exit = await Promise.race([session.waitExit().catch(() => null), delay(2500, null, { ref: false })]);
        if (cancelReason) { await cancelling; throw cancelReason; }
        if (exit?.error === 'acp_lease_expired') stop('acp_lease_expired', 'retry_wait');
        if (stopReason === 'cancelled') stop('harness_cancelled', 'cancelled');
        await spec.guard();
        emit({ type: 'turn', stop_reason: stopReason, session_id: bound.session_id });
        await recorded;
        if (session.dispatcher.submitted) return session.dispatcher.result as T;
        if (spec.onTurnEnd) return spec.onTurnEnd({ text: spec.redactor.text(text), session_id: bound.session_id });
        if (spec.validate && !spec.finish) return spec.validate(spec.redactor.text(text));
        return stop('role_submission_required', 'retry_wait', 'Antigravity CLI 会话结束时未提交通过校验的角色结果。');
      });
    } catch (error) {
      if (cancelReason || signal.aborted || (error instanceof TaskError && error.state === 'cancelled')) {
        spec.harnessState?.save({});
      }
      throw cancelReason ?? error;
    }
  };
}
