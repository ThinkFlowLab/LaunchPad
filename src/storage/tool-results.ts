import { closeSync, constants, fdatasyncSync, fstatSync, mkdirSync, chmodSync, existsSync, lstatSync, readdirSync, openSync, readSync, renameSync, rmdirSync, rmSync, writeSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { join } from 'node:path';
import type { Database } from '../db/database.js';
import { currentResult, deleteOwnerResults, deleteResultsBefore, deleteResultsOf, expiredResults, recentResults, registerResult, resultOf } from './repo/trajectories.js';
import { computerResultOwner } from '../../runner/result-owner.mjs';
import type { TrajectoryScope } from './trajectories.js';

/**
 * Temporary immutable UTF-8 results, separate from the backed-up trajectory archive. The files are on disk under one
 * directory per owner; their rows are in PostgreSQL (tool_result_files, src/storage/repo/trajectories.ts).
 */
export class ToolResultFiles {
  constructor(readonly pg: Database, readonly root: string) {}
  private ownerPath(owner: string) {
    if (!/^[a-zA-Z0-9_-]{1,160}$/.test(owner)) throw new Error('tool_result_owner_invalid');
    return join(this.root,owner);
  }
  directory(owner: string) {
    const path = this.ownerPath(owner); mkdirSync(path,{recursive:true,mode:0o755}); chmodSync(path,0o755); return path;
  }
  path(file: string, owner: string) { return join(this.ownerPath(owner),file+'.utf8'); }

  // The session masks its registered secrets across chunk boundaries before passing the stream here.
  async save(owner: string, scope: TrajectoryScope, source: string, chunks: AsyncIterable<string | Buffer>, guard: () => unknown | Promise<unknown>) {
    await guard();
    const previous = await currentResult(this.pg, owner, source); if (previous) return this.reference(previous);
    this.directory(owner);
    const file = randomBytes(24).toString('hex'), target = this.path(file, owner), temporary = target + '.tmp';
    const fd = openSync(temporary, 'wx', 0o600); let bytes = 0, closed = false;
    try {
      for await (const chunk of chunks) {
        await guard();
        const data = typeof chunk === 'string' ? Buffer.from(chunk) : chunk;
        for (let offset = 0; offset < data.length;) offset += writeSync(fd, data, offset, data.length - offset);
        bytes += data.length;
      }
      await guard(); fdatasyncSync(fd); closeSync(fd); closed = true;
      renameSync(temporary, target); chmodSync(target, 0o444);
      return await this.register(file, owner, scope, source, bytes);
    } catch (error) {
      if (!closed) closeSync(fd); rmSync(temporary, { force: true }); rmSync(target, { force: true }); throw error;
    }
  }
  async saveText(owner: string, scope: TrajectoryScope, source: string, text: string) {
    const previous = await currentResult(this.pg, owner, source); if (previous) return this.reference(previous);
    this.directory(owner);
    const file = randomBytes(24).toString('hex'), target = this.path(file, owner), temporary = target + '.tmp';
    let fd: number | undefined;
    try {
      fd = openSync(temporary, 'wx', 0o600); const data = Buffer.from(text);
      for (let offset = 0; offset < data.length;) offset += writeSync(fd, data, offset, data.length - offset);
      fdatasyncSync(fd); closeSync(fd); fd = undefined; renameSync(temporary, target); chmodSync(target, 0o444);
      return await this.register(file, owner, scope, source, data.length);
    } catch (error) { if (fd !== undefined) closeSync(fd); rmSync(temporary, { force: true }); rmSync(target, { force: true }); throw error; }
  }
  // The file is on disk before its row; a save of the same source that registered first wins and this file goes.
  private async register(file: string, owner: string, scope: TrajectoryScope, source: string, bytes: number) {
    const created = new Date(), expires = new Date(created.getTime() + 86400_000);
    const { inserted, row } = await registerResult(this.pg, { file, owner, source, repository_id: scope.repository_id, task_id: scope.task_id,
      conversation_id: scope.conversation_id, bytes, created_at: created.toISOString(), expires_at: expires.toISOString() });
    if (!inserted) { rmSync(this.path(file, owner), { force: true }); if (!row) throw new Error('tool_result_not_registered'); }
    return this.reference(row!);
  }
  async recent(owner: string) {
    return (await recentResults(this.pg, owner)).map(row => ({ tool: row.source.split(':')[0], file: 'result:' + row.file, bytes: row.bytes, created_at: row.created_at }));
  }
  async sweep(now = Date.now()) {
    // Keep expired metadata for seven days so a stale model handle explains why it stopped working.
    for (const row of await expiredResults(this.pg, new Date(now), new Date(now - 7 * 86400_000))) rmSync(this.path(row.file, row.owner), { force: true });
    // A process interrupted before registration can leave a temporary or orphan file; it has the same maximum lifetime.
    for (const owner of existsSync(this.root) ? readdirSync(this.root,{withFileTypes:true}) : []) {
      if (!owner.isDirectory() || !/^[a-zA-Z0-9_-]{1,160}$/.test(owner.name)) continue;
      for (const entry of readdirSync(join(this.root,owner.name),{withFileTypes:true})) {
        if (!entry.isFile() || !/^[a-f0-9]{48}\.utf8(?:\.tmp|\.migration)?$/.test(entry.name)) continue;
        const path=join(this.root,owner.name,entry.name);
        if (lstatSync(path).mtimeMs < now-86400_000) rmSync(path,{force:true});
      }
    }
  }
  async removeOwner(owner: string) {
    await deleteOwnerResults(this.pg, owner);
    rmSync(join(this.root, owner), { recursive: true, force: true });
  }
  private reference(row: { file: string; bytes: number; expires_at?: string }) {
    return { file: 'result:' + row.file, bytes: row.bytes, encoding: 'utf-8', expires_at: row.expires_at, notice: 'Read this immutable result with read_tool_result(file, position, length). Positions and lengths are UTF-8 bytes; use next_position for the following page. Reading never repeats the original operation.' };
  }
  async read(owner: string, file: unknown, position: unknown = 0, length: unknown = 16384) {
    if (typeof file !== 'string' || !/^result:[a-f0-9]{48}$/.test(file)) return { error: 'tool_result_not_found' };
    const row = await resultOf(this.pg, owner, file.slice(7));
    if (!row) return { error: 'tool_result_not_found' };
    if (row.expires_at <= new Date().toISOString()) { try { rmSync(this.path(row.file, owner),{force:true}); } catch { /* The background sweep retries failed removals. */ } return {error:'tool_result_expired'}; }
    if (!Number.isSafeInteger(position) || Number(position) < 0 || Number(position) > row.bytes || !Number.isSafeInteger(length) || Number(length) < 1 || Number(length) > 65536)
      return { error: 'tool_result_range_invalid' };
    let fd;
    try {
      fd = openSync(this.path(row.file, owner), constants.O_RDONLY | constants.O_NOFOLLOW);
      if (!fstatSync(fd).isFile() || fstatSync(fd).size !== row.bytes) return { error: 'tool_result_unavailable' };
      const data = Buffer.alloc(Math.min(Number(length), row.bytes - Number(position)));
      if (readSync(fd, data, 0, data.length, Number(position)) !== data.length) return { error: 'tool_result_unavailable' };
      if (data.length && (data[0]! & 0xc0) === 0x80) return { error: 'tool_result_range_invalid' };
      let end = data.length;
      if (Number(position) + end < row.bytes) for (let back = 1; back <= 3 && end - back >= 0; back++) {
        const byte = data[end - back]!; if ((byte & 0xc0) === 0x80) continue;
        const need = byte >= 0xf0 ? 4 : byte >= 0xe0 ? 3 : byte >= 0xc0 ? 2 : 1; if (need > back) end -= back; break;
      }
      if (data.length && !end) return { error: 'tool_result_range_invalid', notice: 'The length splits a UTF-8 character; request at least 4 bytes.' };
      return { file, content: data.subarray(0, end).toString('utf8'), position, next_position: Number(position) + end, eof: Number(position) + end === row.bytes, bytes: row.bytes, encoding: 'utf-8' };
    } catch { return { error: 'tool_result_unavailable' }; } finally { if (fd !== undefined) closeSync(fd); }
  }
  async remove(column: 'repository_id' | 'conversation_id', value: string) {
    // Rows first: a failure between the two steps leaves an unreferenced file to sweep, never a row whose content is gone.
    // A file that cannot be removed throws once the rows are gone; the caller (Trajectories) records it through the
    // store's cleanup hook and keeps cleaning the rest, so no post-commit cleanup failure escapes as a request error.
    const { removed, held } = await deleteResultsOf(this.pg, column, value);
    for (const row of removed) rmSync(this.path(row.file, row.owner), { force: true });
    if (column==='repository_id') await this.removeOwner(computerResultOwner('project',value));
    for (const owner of new Set(removed.map(row=>row.owner))) if (!held.has(owner)) rmSync(join(this.root,owner),{recursive:true,force:true});
  }
  /**
   * Removes the results a conversation registered before a cutoff, while the conversation itself stays. Rows first, as
   * in remove(). An owner's directory goes only when it is empty: a result being saved, or another conversation's, keeps
   * it, and an empty directory holds nothing.
   */
  async removeBefore(conversation: string, before: Date) {
    const removed = await deleteResultsBefore(this.pg, conversation, before);
    for (const row of removed) rmSync(this.path(row.file, row.owner), { force: true });
    for (const owner of new Set(removed.map(row => row.owner))) {
      try { rmdirSync(join(this.root, owner)); } catch { /* Not empty, or already gone: nothing to remove. */ }
    }
  }
}
