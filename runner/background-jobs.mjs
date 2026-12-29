import { closeSync, constants, fstatSync, mkdirSync, openSync, readFileSync, readSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

export const DEFAULT_MAX_BACKGROUND_JOBS = 4;
export const DEFAULT_TAIL_BYTES = 8192;
export const MAX_TAIL_BYTES = 32768;
export const DEFAULT_WAIT_TIMEOUT_SECONDS = 30;
export const MAX_WAIT_TIMEOUT_SECONDS = 300;
export const STOP_GRACE_MS = 2000;
export const MAX_RETAINED_FINISHED_JOBS = 32;

/** Reads `/proc/<pid>/stat` start time (field 20) for PID-reuse-safe checks; null when dead or zombie. */
export function readProcStartTime(pid) {
  if (!Number.isInteger(pid) || pid <= 1) return null;
  try {
    const line = readFileSync(`/proc/${pid}/stat`, 'utf8');
    const fields = line.slice(line.lastIndexOf(')') + 2).split(' ');
    if (!fields[0] || fields[0] === 'Z') return null;
    return fields[19] || null;
  } catch {
    return null;
  }
}

export function isProcessAlive(pid, expectedStarted = null) {
  if (!Number.isInteger(pid) || pid <= 1) return false;
  const started = readProcStartTime(pid);
  if (started !== null) return expectedStarted ? started === expectedStarted : true;
  if (expectedStarted !== null) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code === 'EPERM';
  }
}

/**
 * Checks whether the detached background process group `-pid` still has live processes without risking signaling a
 * recycled PID. Linux does not reuse a PID while any member of its process group still exists; checking `expectedStarted`
 * guards against the case where the entire group exited and the PID was later recycled for another process.
 */
export function isProcessGroupAlive(pid, expectedStarted = null) {
  if (!Number.isInteger(pid) || pid <= 1) return false;
  const started = readProcStartTime(pid);
  if (started !== null) {
    if (expectedStarted && started !== expectedStarted) return false;
    return true;
  }
  try {
    process.kill(-pid, 0);
    return true;
  } catch (error) {
    return error?.code === 'EPERM';
  }
}

function trimUtf8Boundaries(buf, trimStart, trimEnd) {
  let start = 0;
  let end = buf.length;
  if (trimStart) {
    while (start < end && (buf[start] & 0xc0) === 0x80) start++;
  }
  if (trimEnd && end > start) {
    let idx = end - 1;
    let cont = 0;
    while (idx >= start && cont < 3 && (buf[idx] & 0xc0) === 0x80) {
      idx--;
      cont++;
    }
    if (idx >= start && buf[idx] >= 0xc0) {
      const lead = buf[idx];
      const expected = (lead & 0xe0) === 0xc0 ? 2 : (lead & 0xf0) === 0xe0 ? 3 : (lead & 0xf8) === 0xf0 ? 4 : 1;
      if (end - idx < expected) end = idx;
    }
  }
  return buf.subarray(start, end);
}

/** Reads up to `maxBytes` from the end of a background command log on UTF-8 codepoint boundaries and redacts it. */
export function readLogTail(logPath, maxBytes = DEFAULT_TAIL_BYTES, cleanText = value => String(value ?? '')) {
  const limit = Math.max(0, Math.min(MAX_TAIL_BYTES, Math.floor(Number(maxBytes) || 0)));
  if (!logPath || typeof logPath !== 'string') {
    return { tail: '', bytes: 0, total_bytes: 0, truncated: false, available: false };
  }
  let fd;
  try {
    fd = openSync(logPath, constants.O_RDONLY | constants.O_NOFOLLOW);
    const total = fstatSync(fd).size;
    if (total <= 0 || limit === 0) {
      return { tail: '', bytes: 0, total_bytes: total, truncated: total > 0 && limit === 0, available: true };
    }
    const start = Math.max(0, total - limit);
    const readLen = total - start;
    const raw = Buffer.alloc(readLen);
    let offset = 0;
    while (offset < readLen) {
      const got = readSync(fd, raw, offset, readLen - offset, start + offset);
      if (got <= 0) break;
      offset += got;
    }
    const slice = trimUtf8Boundaries(raw.subarray(0, offset), start > 0, true);
    const tail = cleanText(slice.toString('utf8'));
    return {
      tail,
      bytes: slice.length,
      total_bytes: total,
      truncated: start > 0 || slice.length < offset,
      available: true,
    };
  } catch {
    return { tail: '', bytes: 0, total_bytes: 0, truncated: false, available: false };
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

function atomicWriteJson(filePath, payload) {
  if (!filePath) return;
  try {
    mkdirSync(dirname(filePath), { recursive: true, mode: 0o700 });
    const tmp = `${filePath}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify(payload), { mode: 0o600 });
    renameSync(tmp, filePath);
  } catch {}
}

function safeUnlink(filePath) {
  if (!filePath) return;
  try { unlinkSync(filePath); } catch {}
}

/**
 * Consumes any persisted active-background-jobs snapshot from a previous run of the same Pi session (e.g. after safe
 * shutdown or process restart) and returns an English resume notice for the model, removing the snapshot so it is shown once.
 */
export function consumeInterruptedBackgroundNotice(statePath, pidsPath, expectedSessionId, cleanText = value => String(value ?? '')) {
  let saved = null;
  if (statePath) {
    try { saved = JSON.parse(readFileSync(statePath, 'utf8')); } catch {}
  }
  safeUnlink(statePath);
  safeUnlink(pidsPath);
  if (!saved || !Array.isArray(saved.jobs) || !saved.jobs.length) return null;
  if (expectedSessionId && saved.session_id && saved.session_id !== expectedSessionId) return null;
  const jobs = saved.jobs.map(item => ({
    job_id: String(item.job_id || 'bg'),
    pid: Number.isInteger(item.pid) ? item.pid : null,
    command: cleanText(String(item.command || '')).slice(0, 300),
    started_at: typeof item.started_at === 'string' ? item.started_at : null,
  }));
  const lines = jobs.map(j => `- ${j.job_id}${j.pid ? ` (pid ${j.pid})` : ''}: ${j.command}`);
  const notice = `Note: The following background command(s) from before this session paused or restarted were terminated and are no longer running:\n${lines.join('\n')}\nRe-run them with bash(background: true) if you still need them.`;
  return { notice, jobs };
}

export function clearBackgroundJobState(statePath, pidsPath) {
  safeUnlink(statePath);
  safeUnlink(pidsPath);
}

/**
 * Per-session manager for Pi native background commands started via `bash(background: true)`.
 * Enforces the concurrency cap (default 4), tracks live PIDs + log tails, supports event-driven `wait`,
 * PID-reuse-safe `SIGTERM` -> `SIGKILL` `stop`, and safe-shutdown / `native_resume` persistence.
 */
export function createBackgroundJobManager({
  maxActive = DEFAULT_MAX_BACKGROUND_JOBS,
  maxFinished = MAX_RETAINED_FINISHED_JOBS,
  statePath = null,
  pidsPath = null,
  sessionId = null,
  cleanText = value => String(value ?? ''),
  stopGraceMs = STOP_GRACE_MS,
  defaultWaitSeconds = DEFAULT_WAIT_TIMEOUT_SECONDS,
  maxWaitSeconds = MAX_WAIT_TIMEOUT_SECONDS,
  now = Date.now,
} = {}) {
  const cap = Number.isSafeInteger(maxActive) && maxActive > 0 ? maxActive : DEFAULT_MAX_BACKGROUND_JOBS;
  let idSeq = 0;
  let slotSeq = 0;
  let orderSeq = 0;
  const jobs = new Map();
  const pendingSlots = new Set();

  const summary = job => ({
    job_id: job.job_id,
    pid: job.pid,
    command: job.command,
    status: job.status,
    running: job.status === 'running',
    started_at: job.started_at,
    ...(job.ended_at ? { ended_at: job.ended_at } : {}),
    duration_ms: Math.max(0, (job.ended_ms ?? now()) - job.started_ms),
    exit_code: job.exit_code,
    signal: job.signal,
    timed_out: job.timed_out,
    log_path: job.log_path,
  });

  const persist = () => {
    const active = [...jobs.values()].filter(job => job.status === 'running');
    if (!active.length) {
      safeUnlink(statePath);
      safeUnlink(pidsPath);
      return;
    }
    atomicWriteJson(statePath, {
      session_id: sessionId,
      updated_at: now(),
      jobs: active.map(job => ({
        job_id: job.job_id,
        pid: job.pid,
        proc_started: job.proc_started,
        command: job.command,
        log_path: job.log_path,
        started_at: job.started_at,
      })),
    });
    atomicWriteJson(pidsPath, {
      pids: active.map(job => ({ pid: job.pid, proc_started: job.proc_started })),
    });
  };

  const pruneFinished = () => {
    const finished = [...jobs.values()]
      .filter(job => job.status !== 'running')
      .sort((a, b) => (b.ended_ms ?? b.started_ms) - (a.ended_ms ?? a.started_ms));
    for (const stale of finished.slice(maxFinished)) jobs.delete(stale.job_id);
  };

  const wakeWaiters = job => {
    for (const wake of job.waiters) {
      try { wake(); } catch {}
    }
    job.waiters.clear();
  };

  const reconcile = job => {
    if (!job || job.status !== 'running') return job;
    if (!isProcessGroupAlive(job.pid, job.proc_started)) {
      job.status = job.stopping ? 'stopped' : 'exited';
      job.ended_ms ??= now();
      job.ended_at ??= new Date(job.ended_ms).toISOString();
      wakeWaiters(job);
      pruneFinished();
      persist();
    }
    return job;
  };

  const reconcileAll = () => {
    for (const job of jobs.values()) reconcile(job);
  };

  const parseTailBytes = value => {
    if (value === undefined) return { value: DEFAULT_TAIL_BYTES };
    if (!Number.isSafeInteger(value) || value < 0) {
      return { error: { error: 'invalid_tail_bytes', message: `tail_bytes must be an integer between 0 and ${MAX_TAIL_BYTES}.` } };
    }
    return { value: Math.min(value, MAX_TAIL_BYTES) };
  };

  const formatTail = (job, tailBytes) => {
    const read = readLogTail(job.log_path, tailBytes, cleanText);
    if (!read.available && job.last_tail) {
      return { tail: job.last_tail, tail_bytes: Buffer.byteLength(job.last_tail, 'utf8'), log_bytes: Buffer.byteLength(job.last_tail, 'utf8'), tail_truncated: false };
    }
    return { tail: read.tail, tail_bytes: read.bytes, log_bytes: read.total_bytes, tail_truncated: read.truncated };
  };

  const reserveId = () => `bg_${++idSeq}`;

  const acquireSlot = () => {
    reconcileAll();
    const active = [...jobs.values()]
      .filter(job => job.status === 'running')
      .sort((a, b) => b.started_ms - a.started_ms || b.order - a.order);
    const activeCount = active.length + pendingSlots.size;
    if (activeCount >= cap) {
      return {
        error: {
          error: 'background_job_limit_reached',
          limit: cap,
          active_count: activeCount,
          ...(pendingSlots.size ? { starting_count: pendingSlots.size } : {}),
          active_jobs: active.map(summary),
          message: `Background job limit reached (${activeCount}/${cap} active). Wait for or stop an active job with manage_background before starting another.`,
        },
      };
    }
    const slot = `slot_${++slotSeq}`;
    pendingSlots.add(slot);
    return { slot };
  };

  const releaseSlot = slot => {
    if (slot) pendingSlots.delete(slot);
  };

  const checkCapacity = () => {
    reconcileAll();
    const active = [...jobs.values()]
      .filter(job => job.status === 'running')
      .sort((a, b) => b.started_ms - a.started_ms || b.order - a.order);
    const activeCount = active.length + pendingSlots.size;
    if (activeCount < cap) return null;
    return {
      error: 'background_job_limit_reached',
      limit: cap,
      active_count: activeCount,
      ...(pendingSlots.size ? { starting_count: pendingSlots.size } : {}),
      active_jobs: active.map(summary),
      message: `Background job limit reached (${activeCount}/${cap} active). Wait for or stop an active job with manage_background before starting another.`,
    };
  };

  const register = ({ slot, job_id, pid, command, log_path }) => {
    if (slot) pendingSlots.delete(slot);
    if (job_id) pendingSlots.delete(job_id);
    const jobId = job_id || reserveId();
    const startedMs = now();
    const job = {
      order: ++orderSeq,
      job_id: jobId,
      pid,
      proc_started: readProcStartTime(pid),
      command: cleanText(String(command ?? '')).slice(0, 500),
      log_path,
      started_ms: startedMs,
      started_at: new Date(startedMs).toISOString(),
      ended_ms: null,
      ended_at: null,
      status: 'running',
      exit_code: null,
      signal: null,
      timed_out: false,
      stopping: false,
      last_tail: '',
      waiters: new Set(),
    };
    jobs.set(job.job_id, job);
    persist();
    return summary(job);
  };

  const onBackgroundEvent = (jobId, event) => {
    const job = jobs.get(jobId);
    if (!job) return { suppressSteer: false };
    if (typeof event?.tail === 'string' && event.tail) job.last_tail = cleanText(event.tail);
    if (event?.reason === 'exit' || event?.reason === 'timeout') {
      if (job.status === 'running') {
        job.status = job.stopping ? 'stopped' : (event.reason === 'timeout' ? 'timed_out' : 'exited');
        if (event.exit_code !== undefined) job.exit_code = event.exit_code;
        if (event.signal !== undefined) job.signal = event.signal;
        job.timed_out = event.reason === 'timeout' || Boolean(event.timed_out);
        job.ended_ms = now();
        job.ended_at = new Date(job.ended_ms).toISOString();
        wakeWaiters(job);
        pruneFinished();
        persist();
      }
      return { suppressSteer: Boolean(job.stopping) };
    }
    return { suppressSteer: Boolean(job.stopping) };
  };

  const list = () => {
    reconcileAll();
    const all = [...jobs.values()].sort((a, b) => b.started_ms - a.started_ms || b.order - a.order);
    const activeCount = all.filter(job => job.status === 'running').length;
    return {
      limit: cap,
      active_count: activeCount,
      jobs: all.map(summary),
    };
  };

  const status = (jobId, { tailBytes } = {}) => {
    const job = typeof jobId === 'string' ? jobs.get(jobId) : null;
    if (!job) {
      return { error: 'background_job_not_found', job_id: jobId ?? null, message: `Background job "${String(jobId ?? '')}" was not found in this session.` };
    }
    const parsedTail = parseTailBytes(tailBytes);
    if (parsedTail.error) return parsedTail.error;
    reconcile(job);
    return { ...summary(job), ...formatTail(job, parsedTail.value) };
  };

  const wait = async (jobId, { timeoutSeconds, tailBytes, signal } = {}) => {
    const job = typeof jobId === 'string' ? jobs.get(jobId) : null;
    if (!job) {
      return { error: 'background_job_not_found', job_id: jobId ?? null, message: `Background job "${String(jobId ?? '')}" was not found in this session.` };
    }
    const parsedTail = parseTailBytes(tailBytes);
    if (parsedTail.error) return parsedTail.error;
    if (timeoutSeconds !== undefined && (typeof timeoutSeconds !== 'number' || !Number.isFinite(timeoutSeconds) || timeoutSeconds <= 0)) {
      return { error: 'invalid_timeout_seconds', message: `timeout_seconds must be a positive number (maximum ${maxWaitSeconds}).` };
    }
    const requested = timeoutSeconds ?? defaultWaitSeconds;
    const effective = Math.min(requested, maxWaitSeconds);
    const waitMs = Math.max(50, Math.round(effective * 1000));
    reconcile(job);

    let waitTimedOut = false;
    let aborted = false;
    let interruptReason = null;
    if (job.status === 'running') {
      if (signal?.aborted) {
        if (signal.reason === 'maintenance_paused') interruptReason = 'maintenance_paused';
        else aborted = true;
      } else {
        await new Promise(resolve => {
          let settled = false;
          const finish = () => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            clearInterval(liveness);
            job.waiters.delete(finish);
            signal?.removeEventListener('abort', onAbort);
            resolve();
          };
          const onAbort = () => {
            if (signal?.reason === 'maintenance_paused') interruptReason = 'maintenance_paused';
            else aborted = true;
            finish();
          };
          const timer = setTimeout(() => { waitTimedOut = true; finish(); }, waitMs);
          const liveness = setInterval(() => {
            reconcile(job);
            if (job.status !== 'running') finish();
          }, 1000);
          liveness.unref?.();
          job.waiters.add(finish);
          signal?.addEventListener('abort', onAbort, { once: true });
          if (job.status !== 'running') finish();
        });
      }
    }
    reconcile(job);
    return {
      ...summary(job),
      wait_timed_out: Boolean(waitTimedOut && job.status === 'running'),
      ...(interruptReason && job.status === 'running' ? { wait_interrupted: true, interrupt_reason: interruptReason } : {}),
      ...(aborted ? { aborted: true } : {}),
      ...(timeoutSeconds !== undefined && timeoutSeconds > maxWaitSeconds
        ? { timeout_notice: { requested_seconds: timeoutSeconds, effective_seconds: effective, max_seconds: maxWaitSeconds } }
        : {}),
      ...formatTail(job, parsedTail.value),
    };
  };

  const stop = async (jobId, { tailBytes } = {}) => {
    const job = typeof jobId === 'string' ? jobs.get(jobId) : null;
    if (!job) {
      return { error: 'background_job_not_found', job_id: jobId ?? null, message: `Background job "${String(jobId ?? '')}" was not found in this session.` };
    }
    const parsedTail = parseTailBytes(tailBytes);
    if (parsedTail.error) return parsedTail.error;
    reconcile(job);
    if (job.status !== 'running') {
      return { ...summary(job), already_stopped: true, ...formatTail(job, parsedTail.value) };
    }
    job.stopping = true;
    let forced = false;
    const currentStarted = readProcStartTime(job.pid);
    const pidReused = currentStarted !== null && job.proc_started !== null && currentStarted !== job.proc_started;
    if (!pidReused && isProcessGroupAlive(job.pid, job.proc_started)) {
      try { process.kill(-job.pid, 'SIGTERM'); } catch { try { process.kill(job.pid, 'SIGTERM'); } catch {} }
      const deadline = Date.now() + Math.max(50, stopGraceMs);
      while (Date.now() < deadline && isProcessGroupAlive(job.pid, job.proc_started)) {
        await delay(25);
      }
      if (isProcessGroupAlive(job.pid, job.proc_started)) {
        forced = true;
        try { process.kill(-job.pid, 'SIGKILL'); } catch { try { process.kill(job.pid, 'SIGKILL'); } catch {} }
        const killDeadline = Date.now() + 500;
        while (Date.now() < killDeadline && isProcessGroupAlive(job.pid, job.proc_started)) {
          await delay(25);
        }
      }
    }
    job.status = 'stopped';
    job.ended_ms ??= now();
    job.ended_at ??= new Date(job.ended_ms).toISOString();
    if (forced) job.signal = 'SIGKILL';
    else if (!job.signal && job.exit_code === null) job.signal = 'SIGTERM';
    wakeWaiters(job);
    pruneFinished();
    persist();
    return { ...summary(job), stopped: true, forced, ...formatTail(job, parsedTail.value) };
  };

  const handleTool = async (args, signal) => {
    const action = typeof args?.action === 'string' ? args.action : '';
    if (action === 'list') return list();
    if (!['status', 'wait', 'stop'].includes(action)) {
      return { error: 'invalid_action', message: 'action must be one of: list, status, wait, stop.' };
    }
    if (typeof args?.job_id !== 'string' || !args.job_id.trim()) {
      return { error: 'job_id_required', message: `job_id is required for action "${action}".` };
    }
    const jobId = args.job_id.trim();
    if (action === 'status') return status(jobId, { tailBytes: args.tail_bytes });
    if (action === 'wait') return wait(jobId, { timeoutSeconds: args.timeout_seconds, tailBytes: args.tail_bytes, signal });
    return stop(jobId, { tailBytes: args.tail_bytes });
  };

  return {
    maxActive: cap,
    reserveId,
    acquireSlot,
    releaseSlot,
    checkCapacity,
    register,
    onBackgroundEvent,
    list,
    status,
    wait,
    stop,
    handleTool,
  };
}
