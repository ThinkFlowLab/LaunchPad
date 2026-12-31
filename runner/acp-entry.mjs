import { spawn } from 'node:child_process';
import { readFile, mkdir } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';
import { startMcpHttp } from './mcp-bridge.mjs';
import { icodeProductId, validateAcpLaunch, workswarmProductId } from './acp-products.mjs';
import { antigravityCliProductId } from './agent-products.mjs';

import { configureICode, icodeAnswer } from './icode.mjs';
import { cleanupAntigravityToken, configureAntigravity } from './antigravity.mjs';
import { configureWorkSwarm, releaseAcpPorts, reserveAcpPorts, reserveWorkSwarmPorts } from './workswarm.mjs';

const MAX_FRAME_BYTES = 4 * 1024 * 1024;
const STARTUP_MS = 15_000;
const agentDir = process.argv[2];
const root = process.cwd();
const token = process.env.BOT_RUN_TOKEN;
const abort = new AbortController();
const children = [];
let agent, sessionId, mcp, prompting = false, closing = false, cancelled = false;
let sequence = 0;
let icode = false, antigravity = false, supportsClose = false, retiring, acpInstance;
const pending = new Map();
const write = frame => process.stdout.write(JSON.stringify(frame) + '\n');
const event = body => write({ type: 'event', event: body });

class AcpError extends Error {
  constructor(code, message = code, rpcCode = undefined) {
    super(message);
    this.code = code;
    this.rpcCode = rpcCode;
  }
}

function close(error) {
  if (closing) return;
  closing = true;
  if (error) {
    process.exitCode = 1;
    write({ type: 'fault', code: error instanceof AcpError ? error.code : 'acp_runtime_failed', message: String(error.message ?? error).slice(0, 1000) });
  }
  abort.abort(error);
  for (const request of pending.values()) request.reject(error ?? new AcpError('acp_connection_closed'));
  pending.clear();
  process.stdin.destroy();
  for (const child of children) child.kill('SIGTERM');
  // The mailbox group owner kills every remaining descendant, including ones still holding pipes open.
  void mcp?.close();
  if (antigravity && process.env.HOME) void cleanupAntigravityToken(process.env.HOME);
  for (const child of children) child.unref();
  for (const child of children) {
    child.stdin?.destroy();
    child.stdout?.destroy();
    child.stderr?.destroy();
  }
}

function start(executable, args, env, name, protocol = false, cwd = root) {
  const child = spawn(executable, args, { cwd, env, windowsHide: true, stdio: [protocol ? 'pipe' : 'ignore', 'pipe', 'pipe'] });
  children.push(child);
  child.stderr.pipe(process.stderr, { end: false });
  if (!protocol) child.stdout.pipe(process.stderr, { end: false });
  child.once('error', error => close(new AcpError('acp_process_failed', `${name}: ${error.message}`)));
  child.once('exit', (code, signal) => {
    if (!closing) close(new AcpError('acp_process_exited', `${name}: ${signal ?? code}`));
  });
  child.stdin?.on('error', () => close(new AcpError('acp_connection_closed')));
  return child;
}

function send(frame) {
  if (!agent?.stdin.writable) throw new AcpError('acp_connection_closed');
  agent.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...frame }) + '\n');
}

async function request(method, params, timeout) {
  const id = ++sequence;
  const reply = Promise.withResolvers();
  pending.set(id, reply);
  const timer = timeout ? setTimeout(() => reply.reject(new AcpError('acp_request_timeout', method)), timeout) : undefined;
  try {
    send({ id, method, params });
    return await reply.promise;
  } finally {
    clearTimeout(timer);
    pending.delete(id);
  }
}

function handleUpdate(update) {
  if (!update || typeof update !== 'object') return;
  switch (update.sessionUpdate) {
    case 'agent_message_chunk':
      if (typeof update.content?.text === 'string') event({ type: 'message', channel: 'assistant', text: update.content.text });
      break;
    case 'tool_call':
    case 'tool_call_update':
      event({ type: 'tool', tool_call_id: update.toolCallId, title: update.title, status: update.status, kind: update.kind,
        phase: ['completed', 'failed'].includes(update.status) ? 'completed' : 'started' });
      break;
    case 'plan':
      event({ type: 'configuration', entries: update.entries });
      break;
    case 'usage_update':
      event({ type: 'usage', source: 'acp_session_context', used: update.used, size: update.size });
      break;
    case 'session_info_update':
    case 'current_mode_update':
    case 'config_option_update':
    case 'available_commands_update':
      event({ type: 'configuration', update });
      break;
  }
}

function closeSession() {
  // Keep the transport and MCP alive while the server closes its session and stops its background commands.
  retiring ??= (async () => {
    if (sessionId && supportsClose) await request('session/close', { sessionId }, cancelled ? 500 : 1500).catch(() => {});
    close();
  })();
  return retiring;
}

function handle(frame, answers) {
  if (frame?.jsonrpc !== '2.0' || Array.isArray(frame)) throw new AcpError('acp_invalid_frame');
  const { id, method, params } = frame;
  if (typeof method === 'string') {
    if (method === 'session/update' && id === undefined) {
      if (params?.sessionId === sessionId) handleUpdate(params.update);
      return;
    }
    if (id === undefined) return;
    if (method === 'session/request_permission') {
      const option = !cancelled && !closing && sessionId && params?.sessionId === sessionId && Array.isArray(params.options)
        ? params.options.find(item => item?.kind === 'allow_once' && typeof item.optionId === 'string') ??
          params.options.find(item => item?.kind === 'allow_always' && typeof item.optionId === 'string') : undefined;
      const outcome = option ? { outcome: 'selected', optionId: option.optionId } : { outcome: 'cancelled' };
      send({ id, result: { outcome } });
      event({ type: 'permission', allowed: Boolean(option), tool_call_id: params?.toolCall?.toolCallId, ...outcome });
    } else if (icode && method === '_chrys/request_input') {
      const result = params?.sessionId === sessionId && sessionId && !cancelled ? icodeAnswer(params) : { cancelled: true };
      send({ id, result });
    } else if (Object.hasOwn(answers, method)) {
      send({ id, result: answers[method] });
    } else {
      send({ id, error: { code: -32601, message: 'Method not found' } });
    }
    return;
  }
  const waiting = pending.get(id);
  if (frame.error) waiting?.reject(new AcpError('acp_rpc_error', String(frame.error.message ?? 'ACP request failed'), frame.error.code));
  else if (Object.hasOwn(frame, 'result')) waiting?.resolve(frame.result);
  else if (waiting) waiting.reject(new AcpError('acp_invalid_response'));
}

function consumeProtocol(stream, onFrame) {
  let buffer = Buffer.alloc(0);
  stream.on('data', chunk => {
    if (closing) return;
    buffer = buffer.length ? Buffer.concat([buffer, chunk]) : chunk;
    try {
      let newline;
      while ((newline = buffer.indexOf(10)) >= 0) {
        if (newline > MAX_FRAME_BYTES) throw new AcpError('acp_frame_too_large');
        onFrame(JSON.parse(buffer.toString('utf8', 0, newline)));
        buffer = buffer.subarray(newline + 1);
      }
      if (buffer.length > MAX_FRAME_BYTES) throw new AcpError('acp_frame_too_large');
    } catch (error) {
      close(error instanceof AcpError ? error : new AcpError('acp_invalid_frame', 'ACP stdout must contain newline-delimited JSON-RPC frames.'));
    }
  });
}

function websocketReady(url, signal) {
  return new Promise(resolve => {
    const socket = new WebSocket(url);
    const finish = ready => {
      signal.removeEventListener('abort', abortProbe);
      socket.close();
      resolve(ready);
    };
    const abortProbe = () => finish(false);
    socket.addEventListener('open', () => finish(true), { once: true });
    socket.addEventListener('error', () => finish(false), { once: true });
    if (signal.aborted) abortProbe();
    else signal.addEventListener('abort', abortProbe, { once: true });
  });
}

async function waitHealthy(url, transport) {
  const deadline = Date.now() + (transport === 'websocket' ? 60_000 : STARTUP_MS);
  while (Date.now() < deadline) {
    const signal = AbortSignal.any([abort.signal, AbortSignal.timeout(500)]);
    if (transport === 'websocket') {
      if (await websocketReady(url, signal)) return;
    } else {
      const response = await fetch(url, { signal, redirect: 'error' }).catch(() => null);
      await response?.body?.cancel();
      if (response?.ok) return;
    }
    await delay(50, undefined, { signal: abort.signal });
  }
  throw new AcpError('acp_sidecar_unhealthy');
}

function cancel() {
  if (closing || cancelled) return;
  cancelled = true;
  if (!sessionId || !agent) return close();
  try { send({ method: 'session/cancel', params: { sessionId } }); }
  catch { return close(); }
  setTimeout(() => void closeSession(), 500).unref();
}
process.on('SIGTERM', cancel);

try {
  const config = JSON.parse(await readFile(join(agentDir, 'harness.json'), 'utf8'));
  acpInstance = config.instance_id;
  const launch = validateAcpLaunch(config.acp_product.launch);
  icode = config.acp_product.id === icodeProductId;
  antigravity = config.acp_product.id === antigravityCliProductId;
  const workswarm = config.acp_product.id === workswarmProductId;
  const executable = process.argv[3];
  const productDir = icode || antigravity ? dirname(dirname(executable)) : dirname(dirname(dirname(executable)));
  const runDir = join(agentDir, 'acp-' + config.instance_id);
  await mkdir(runDir, { mode: 0o700 });
  const variables = {
    product: join(productDir, 'source'), state: process.env.HOME, run: runDir,
    model: config.model, relay: process.env.BOT_ACP_RELAY_URL + '/v1', relay_origin: process.env.BOT_ACP_RELAY_URL, token,
    workspace: root, access: JSON.stringify(config.execution_access ?? {}),
  };
  // Reserve each sidecar's per-run loopback port until it is bound and healthy.
  const ports = workswarm ? await reserveWorkSwarmPorts(acpInstance)
    : await reserveAcpPorts(acpInstance, launch.sidecars.map(sidecar => sidecar.name));
  for (const sidecar of launch.sidecars) variables[`port:${sidecar.name}`] = String(ports[sidecar.name]);
  const expand = (template, values = variables) => template.replace(/\{(product|state|run|model|relay_origin|relay|token|workspace|access|port:[\w-]+)\}/g, (_, key) => {
    if (!Object.hasOwn(values, key)) throw new AcpError('acp_invalid_launch_variable', key);
    return values[key];
  });
  const environment = (values = variables) => ({ ...process.env, PYTHONUNBUFFERED: '1', PYTHONDONTWRITEBYTECODE: '1',
    ...Object.fromEntries(Object.entries(launch.env).map(([key, value]) => [key, expand(value, values)])),
    BOT_ACP_INSTANCE_ID: config.instance_id,
  });
  let mcpServer;
  if (launch.mcp === 'http') {
    mcp = await startMcpHttp({ agentDir, token, signal: abort.signal });
    mcpServer = { type: 'http', name: 'bot', url: mcp.url, headers: [{ name: 'Authorization', value: `Bearer ${token}` }] };
  } else {
    mcpServer = { name: 'bot', command: process.execPath, args: [join(import.meta.dirname, 'mcp-bridge.mjs'), agentDir], env: [{ name: 'BOT_RUN_TOKEN', value: token }] };
  }
  const swarm = workswarm ? await configureWorkSwarm(config, variables.state, {
    gateway: ports.gateway, agent: ports['agent-server'], web: ports.web,
  }, mcp, token, agentDir, { executable, environment: environment(), signal: abort.signal }) : null;
  for (const sidecar of launch.sidecars) {
    if (closing) break;
    const state = swarm ? variables.state : join(runDir, sidecar.name);
    const tmp = join(state, 'tmp');
    await mkdir(tmp, { recursive: true, mode: 0o700 });
    if (closing) break;
    const values = { ...variables, state };
    start(executable, sidecar.args.map(arg => expand(arg, values)),
      { ...environment(values), HOME: state, TMPDIR: tmp, ...swarm?.env },
      sidecar.name, false, swarm?.workspace);
  }
  await Promise.all(launch.sidecars.map(sidecar => {
    const scheme = sidecar.healthTransport === 'websocket' ? 'ws' : 'http';
    return waitHealthy(`${scheme}://127.0.0.1:${variables[`port:${sidecar.name}`]}${sidecar.healthPath}`, sidecar.healthTransport);
  }));
  await releaseAcpPorts(acpInstance);
  if (closing) throw new AcpError('acp_connection_closed');
  const env = { ...environment(), ...swarm?.env };
  const icodeConfigured = icode ? await configureICode(config, env) : null;
  const antigravityConfigured = antigravity ? await configureAntigravity(config, env, root) : null;
  if (closing) throw new AcpError('acp_connection_closed');
  agent = start(executable, launch.args.map(arg => expand(arg)), env, 'agent', true, swarm?.workspace);
  consumeProtocol(agent.stdout, frame => handle(frame, launch.answers));
  const initialized = await request('initialize', { protocolVersion: 1, clientCapabilities: {}, clientInfo: { name: 'launchpad', version: '1' } }, STARTUP_MS);
  const capabilities = initialized?.agentCapabilities ?? {};
  supportsClose = Object.hasOwn(capabilities.sessionCapabilities ?? {}, 'close');
  if (icode && (initialized?.protocolVersion !== 1 || initialized.agentInfo?.version !== config.acp_product.version ||
      capabilities.mcpCapabilities?.http !== true || !supportsClose)) {
    throw new AcpError('icode_protocol_unsupported', 'iCode must report ACP v1, the selected release version, HTTP MCP, and session close.');
  }
  if (workswarm && initialized?.agentInfo?.version !== config.acp_product.version) {
    throw new AcpError('workswarm_protocol_unsupported', 'WorkSwarm did not report the selected release version.');
  }
  if (initialized?.protocolVersion !== 1) throw new AcpError('acp_protocol_version_unsupported');
  event({ type: 'configuration', protocol_version: 1, capabilities, agent: initialized.agentInfo });
  const sessionParams = swarm
    ? { cwd: swarm.workspace, mcpServers: [], mcp: ['bot'], supports_user_interaction: false }
    : { cwd: root, mcpServers: [mcpServer] };
  let recoveryMode = config.resume ? 'rebuilt_from_task_records' : 'new_session';
  if (!workswarm && config.resume && config.session_id && capabilities.loadSession === true) {
    sessionId = config.session_id; // During load the agent can replay session/update notifications.
    try {
      await request('session/load', { ...sessionParams, sessionId }, STARTUP_MS);
      recoveryMode = 'native_resume';
    } catch (error) {
      if (error.code !== 'acp_rpc_error') throw error;
      sessionId = undefined;
    }
  }
  if (!sessionId) {
    const created = await request('session/new', sessionParams, STARTUP_MS);
    sessionId = created?.sessionId;
    if (typeof sessionId !== 'string' || !sessionId || sessionId.length > 8192) throw new AcpError('acp_invalid_session');
  }
  if (antigravity && sessionId) {
    if (typeof config.antigravity_model === 'string' && config.antigravity_model.trim()) {
      const modelValue = config.antigravity_model.trim();
      try {
        await request('session/set_config_option', { sessionId, configId: 'model', value: modelValue }, STARTUP_MS);
      } catch (err) {
        if (err?.code === 'acp_rpc_error') {
          const msg = String(err.message || '');
          // Only fall back to legacy session/set_model when the server does not implement set_config_option,
          // never when it explicitly rejected the model ID (`Unknown model ID` / invalid params).
          if (err.rpcCode === -32601 || /method not found|-32601|unsupported/i.test(msg)) {
            try {
              await request('session/set_model', { sessionId, modelId: modelValue }, STARTUP_MS);
            } catch (setErr) {
              if (setErr?.code === 'acp_rpc_error') throw new AcpError('antigravity_model_unavailable', setErr.message);
              throw setErr;
            }
          } else {
            throw new AcpError('antigravity_model_unavailable', msg || `Unknown model ID: ${modelValue}`);
          }
        } else {
          throw err;
        }
      }
    }
    if (typeof config.antigravity_effort === 'string' && config.antigravity_effort.trim()) {
      try {
        await request('session/set_config_option', { sessionId, configId: 'thought_level', value: config.antigravity_effort.trim() }, STARTUP_MS);
      } catch (err) {
        if (err?.code === 'acp_rpc_error') {
          throw new AcpError('antigravity_effort_unsupported', String(err.message || `Unsupported thinking level: ${config.antigravity_effort.trim()}`));
        }
        throw err;
      }
    }
  }
  const skillInfo = icodeConfigured ?? antigravityConfigured;
  write({
    type: 'ready',
    session_id: sessionId,
    recoveryMode,
    ...(skillInfo?.skill_paths?.length ? { skill_paths: skillInfo.skill_paths } : {}),
    ...(skillInfo?.skills?.length ? { skills: skillInfo.skills } : {}),
  });

  const input = createInterface({ input: process.stdin });
  input.once('close', () => void closeSession());
  input.on('line', async line => {
    if (closing || prompting) return;
    prompting = true;
    try {
      const prompt = JSON.parse(line);
      if (typeof prompt.text !== 'string') throw new AcpError('acp_invalid_prompt');
      const result = await request('session/prompt', { sessionId, prompt: [{ type: 'text', text: prompt.text }] });
      if (typeof result?.stopReason !== 'string') throw new AcpError('acp_invalid_prompt_response');
      const turnUsage = result?._meta?.antigravity?.turnUsage ?? result?.usage;
      if (turnUsage && typeof turnUsage === 'object') {
        event({ type: 'usage', source: 'acp_turn_usage', usage: turnUsage });
      }
      write({ type: 'turn', stop_reason: result.stopReason });
      if (cancelled) void closeSession();
    } catch (error) {
      close(error);
    } finally {
      prompting = false;
    }
  });
} catch (error) {
  await releaseAcpPorts(acpInstance);
  close(error);
}
