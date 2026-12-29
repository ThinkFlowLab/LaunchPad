import { lstat, mkdir, realpath } from 'node:fs/promises';
import { isAbsolute, resolve, sep } from 'node:path';

// Local execution is opt-in. Container defaults stay unchanged.
export const local = process.env.BOT_LOCAL_EXECUTION === 'true';
if (local && (!process.env.BOT_LOCAL_WORKSPACE || !isAbsolute(process.env.BOT_LOCAL_WORKSPACE))) throw new Error('local_workspace_required');
export const workspaceRoot = local ? resolve(process.env.BOT_LOCAL_WORKSPACE) : '/workspace';
export const runnerRoot = local ? import.meta.dirname : '/opt/runner';
export const tasksDirectory = workspaceRoot + '/tasks';
// The computer's git worktrees (#769): each is /workspace/worktrees/<id>, a worktree of the store, and a task uses one
// through the link /workspace/tasks/<workspace id>/repo. A worktree can serve several tasks, one after another.
export const worktreesDirectory = workspaceRoot + '/worktrees';
export const localEnvironment = local ? { BOT_LOCAL_EXECUTION: 'true', BOT_LOCAL_WORKSPACE: workspaceRoot } : {};
// An assistant computer (#457, manager/assistant-computers.mjs) keeps HOME on its own persistent mount; /workspace and /tmp
// are temporary. Project computers keep HOME in the work volume.
export const assistant = !local && process.env.BOT_COMPUTER_KIND === 'assistant';
export const homeDirectory = assistant ? '/home/assistant' : workspaceRoot + '/home';

/**
 * Safely resolves an optional `/workspace` (or local `workspaceRoot`) subdirectory, rejecting traversal, reserved runner
 * directories, symlinks, and non-directories, and creating missing directories inside `base`.
 */
export async function resolveWorkspaceCwd(rawCwd, base = workspaceRoot) {
  if (rawCwd === undefined || rawCwd === null || rawCwd === '') return base;
  if (typeof rawCwd !== 'string' || rawCwd.length > 4096 || rawCwd.includes('\0') || rawCwd.includes('\\')) {
    throw new Error('invalid_path');
  }
  let rel = '';
  if (rawCwd === '/workspace' || rawCwd === base) {
    rel = '';
  } else if (rawCwd.startsWith('/workspace/')) {
    rel = rawCwd.slice('/workspace/'.length);
  } else if (base !== '/workspace' && rawCwd.startsWith(base + '/')) {
    rel = rawCwd.slice(base.length + 1);
  } else {
    throw new Error('invalid_path');
  }
  const realBase = await realpath(base);
  if (!rel) return realBase;
  const segments = rel.split('/');
  if (!segments.length || segments.some(seg => !seg || seg === '.' || seg === '..' || seg === '.runner-journal' || seg === '.bot-bg')) {
    throw new Error('invalid_path');
  }
  let current = realBase;
  for (const seg of segments) {
    current = resolve(current, seg);
    let info = await lstat(current).catch(err => (err?.code === 'ENOENT' ? null : Promise.reject(err)));
    if (!info) {
      try {
        await mkdir(current, { mode: 0o700 });
      } catch (err) {
        if (err?.code !== 'EEXIST') throw err;
      }
      info = await lstat(current);
    }
    if (info.isSymbolicLink() || !info.isDirectory()) throw new Error('invalid_path');
  }
  const realTarget = await realpath(current);
  if (realTarget !== realBase && !realTarget.startsWith(realBase + sep)) {
    throw new Error('invalid_path');
  }
  return realTarget;
}
