import { createHash, randomBytes } from 'node:crypto';
import { closeSync, constants, existsSync, fdatasyncSync, fstatSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, rmdirSync, rmSync, writeSync } from 'node:fs';
import { dirname, join, resolve, sep } from 'node:path';
import type { Store, Row } from '../storage/database.js';
import { digest, fail, fields, HttpError, randomId, text, type Json } from '../core/security.js';
import type { StoredMessage } from './types.js';
import { channelAll, channelGet, channelRun, channelTransaction } from './repo.js';
import type { ChannelLedger } from './ledger.js';
import type { FeishuAdapter } from './feishu.js';
import { marked } from 'marked';
import type { ToolImageBlock } from '../agent/runtime.js';
import { imageRequestLimit } from '../agent/tool-context.js';
// #56 section 3.3, for channels: the console's own voice rules and its deployment-level transcription service, reused
// as they are. Both modules are leaves (audio.ts imports nothing, transcription.ts only node:fs and a bounded reader).
import { audioDuration, audioDurationLimit, audioIsWhole, audioMimes, audioResourceBytes, detectedAudioMime } from '../management/audio.js';
import { beginTranscription, endTranscription, speechTranscriptionService, transcribeAudio } from '../management/transcription.js';
// The turn's own assistant computer (#457): HOME paths (~/...) or temporary ones (/tmp/...).
export interface MediaComputer { readonly defaultCwd?: string; importFile(path: string, data: Buffer): Promise<Json>; exportFile(path: string, maxBytes: number): Promise<{ data: Buffer; name: string }> }

export const inboundBytes = 100 * 1024 * 1024;
export const artifactBytes = 30 * 1024 * 1024;
const maxPendingImages = 8;
export const safeFilename = (name: string) => name.replace(/[\x00-\x1f\x7f/\\<>:"|?*\u202a-\u202e\u2066-\u2069]/g, '_').replace(/^\.+/, '_').slice(0, 180).trim() || 'attachment';
const hash = (data: Buffer) => createHash('sha256').update(data).digest('hex');
const resourceIdPattern = /^[a-zA-Z0-9_-]{2,120}$/;
const resourceKeyPattern = /^(?=[\w-]*[A-Za-z0-9])[\w.-]{1,512}$/;
/** A name that says an attachment may be a recording, before its bytes are known. The bytes decide what it is; this
 * only decides which attachments of a message are worth downloading to find out. */
const audioName = /\.(opus|ogg|oga|mp3|m4a|wav|amr)$/i;
/** One recording may be sent to the transcription service this often — the first ask and one retry — so a service that
 * keeps refusing cannot be paid for again on every later listing of the message. */
const transcriptAttemptLimit = 2;

function writeAll(fd: number, data: Buffer): void {
  for (let offset = 0; offset < data.length;) offset += writeSync(fd, data, offset, data.length - offset);
}

/** Sealed attachment file path under the control-plane data directory, sharded by the first two ID characters. */
export function channelResourcePath(store: Store, id: string): string {
  if (!resourceIdPattern.test(id)) return fail(400, 'channel_resource_invalid');
  const root = resolve(store.channelResourcesDir);
  const target = resolve(root, id.slice(0, 2), id + '.enc');
  if (!target.startsWith(root + sep)) return fail(400, 'channel_resource_invalid');
  return target;
}

function writeEncryptedResource(store: Store, id: string, data: Buffer): string {
  const target = channelResourcePath(store, id);
  mkdirSync(dirname(target), { recursive: true, mode: 0o700 });
  const sealed = store.secrets.sealBytes(data, 'channel-resource-data:' + id);
  const temporary = `${target}.${randomBytes(6).toString('hex')}.tmp`;
  const fd = openSync(temporary, 'wx', 0o600);
  try { writeAll(fd, sealed); fdatasyncSync(fd); }
  catch (error) { closeSync(fd); rmSync(temporary, { force: true }); throw error; }
  closeSync(fd);
  renameSync(temporary, target);
  return target;
}

function readEncryptedResource(store: Store, id: string): Buffer | null {
  const target = channelResourcePath(store, id);
  let fd: number;
  try { fd = openSync(target, constants.O_RDONLY | constants.O_NOFOLLOW); }
  catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') return null;
    if (code === 'ELOOP') return fail(409, 'channel_resource_integrity');
    throw error;
  }
  let sealed: Buffer;
  try {
    if (!fstatSync(fd).isFile()) return fail(409, 'channel_resource_integrity');
    sealed = readFileSync(fd);
  } finally { closeSync(fd); }
  try { return store.secrets.openBytes(sealed, 'channel-resource-data:' + id); }
  catch { return fail(409, 'channel_resource_integrity'); }
}

export function removeResourceFile(store: Store, id: string): void {
  const target = channelResourcePath(store, id);
  rmSync(target, { force: true });
  try { rmdirSync(dirname(target)); } catch { /* Shard directory is still non-empty or already removed. */ }
}

export function removeResourceFiles(store: Store, ids: Iterable<string>): { removed: number; failed: number } {
  let removed = 0, failed = 0;
  for (const id of new Set(ids)) {
    try { removeResourceFile(store, id); removed++; }
    catch (error) { failed++; console.error('[channel-media] removing resource file failed for ' + id + ':', error); }
  }
  return { removed, failed };
}

/** Sweeps unreferenced encrypted files and stale temp files left by a crash; skips fresh files to avoid racing active writes. */
export async function sweepOrphanChannelResources(store: Store, now = Date.now(), graceMs = 3600_000): Promise<{ count: number; bytes: number; failed: number }> {
  const result = { count: 0, bytes: 0, failed: 0 };
  const root = resolve(store.channelResourcesDir);
  if (!existsSync(root)) return result;
  let shards;
  try { shards = readdirSync(root, { withFileTypes: true }); }
  catch (error) { result.failed++; console.error('[channel-media] orphan sweep failed reading root:', error); return result; }
  const cutoff = now - graceMs;
  // Old files of every shard first, then one query for the ids that still have a row, then the removals.
  const candidates: { path: string; id?: string; size: number }[] = [], shardDirs: string[] = [];
  for (const shard of shards) {
    if (!shard.isDirectory() || !/^[a-zA-Z0-9_-]{2}$/.test(shard.name)) continue;
    const shardDir = join(root, shard.name);
    shardDirs.push(shardDir);
    let entries;
    try { entries = readdirSync(shardDir, { withFileTypes: true }); }
    catch (error) { result.failed++; console.error('[channel-media] orphan sweep failed reading shard ' + shard.name + ':', error); continue; }
    for (const entry of entries) {
      const path = join(shardDir, entry.name);
      const encMatch = /^([a-zA-Z0-9_-]{2,120})\.enc$/.exec(entry.name);
      const isTmp = /^[a-zA-Z0-9_-]{2,120}\.enc\.[a-f0-9]{12}\.tmp$/.test(entry.name);
      if (!encMatch && !isTmp) continue;
      let st;
      try { st = lstatSync(path); } catch (error) { result.failed++; console.error('[channel-media] orphan sweep stat failed:', error); continue; }
      if (!st.isFile() || st.mtimeMs >= cutoff) continue;
      candidates.push({ path, ...(encMatch ? { id: encMatch[1]! } : {}), size: st.size });
    }
  }
  const ids = candidates.flatMap(candidate => candidate.id ? [candidate.id] : []);
  const kept = new Set(ids.length ? (await channelAll(store, 'SELECT id FROM channel_resources WHERE id=ANY(?::text[])', ids)).map(row => String(row.id)) : []);
  for (const { path, id, size } of candidates) {
    if (id && kept.has(id)) continue;
    try { rmSync(path, { force: true }); result.count++; result.bytes += size; }
    catch (error) { result.failed++; console.error('[channel-media] orphan sweep remove failed:', error); }
  }
  for (const shardDir of shardDirs) try { rmdirSync(shardDir); } catch { /* Non-empty shard stays. */ }
  return result;
}


/** Extract only resource keys carried by the authenticated message, never model-provided keys or URLs. */
export function incomingFiles(type: string, raw: string): { key: string; type: 'image' | 'file'; name: string; audio?: boolean }[] {
  let data: any; try { data = JSON.parse(raw); } catch { return []; }
  if (!data || typeof data !== 'object') return [];
  const files: { key: string; type: 'image' | 'file'; name: string; audio?: boolean }[] = [];
  const add = (key: unknown, kind: 'image' | 'file', name: string, audio = false) => {
    if (files.length >= 100) return;
    if (typeof key === 'string' && resourceKeyPattern.test(key) && !files.some(f => f.key === key && f.type === kind)) files.push({ key, type: kind, name: safeFilename(name), ...(audio ? { audio: true } : {}) });
  };
  const addMarkdownImages = (value: unknown, prefix = 'image-') => {
    if (typeof value !== 'string' || !value.includes('img_')) return;
    try {
      marked.walkTokens(marked.lexer(value), token => {
        if (token.type === 'image' && /^img_[\w.-]+$/.test(token.href)) add(token.href, 'image', token.text || prefix + (files.length + 1));
      });
    } catch { /* Ignore malformed markdown when scanning for embedded image keys. */ }
  };
  if (type === 'image') add(data?.image_key, 'image', 'image');
  if (type === 'file') add(data?.file_key, 'file', String(data?.file_name ?? 'attachment'));
  // A voice message is a file the platform itself calls audio: that fact is kept, because before the bytes are
  // downloaded nothing else tells a recording from any other file.
  if (type === 'audio') add(data?.file_key, 'file', String(data?.file_name ?? 'audio.opus'), true);
  if (type === 'media') {
    add(data?.file_key, 'file', String(data?.file_name ?? 'video.mp4'));
    if (data?.image_key) add(data.image_key, 'image', 'video-cover');
  }
  if (type === 'post') {
    const post = Array.isArray(data?.content) ? data
      : Array.isArray(data?.zh_cn?.content) ? data.zh_cn
      : Object.values(data ?? {}).find((p: any) => Array.isArray(p?.content)) as any;
    for (const line of post?.content ?? []) for (const el of Array.isArray(line) ? line : []) {
      if (el?.tag === 'img') add(el.image_key, 'image', 'image-' + (files.length + 1));
      if (el?.tag === 'media') {
        add(el.file_key, 'file', String(el.file_name || ('video-' + (files.length + 1) + '.mp4')));
        if (el.image_key) add(el.image_key, 'image', 'media-cover-' + (files.length + 1));
      }
      if (el?.tag === 'md' && typeof el.text === 'string') addMarkdownImages(el.text);
    }
  }
  if (type === 'interactive') {
    const walkCard = (node: any, depth: number): void => {
      if (!node || typeof node !== 'object' || depth > 20 || files.length >= 100) return;
      if (Array.isArray(node)) { for (const item of node) walkCard(item, depth + 1); return; }
      const tag = typeof node.tag === 'string' ? node.tag : '';
      if (tag === 'img') {
        const caption = typeof node.alt?.content === 'string' ? node.alt.content : typeof node.title?.content === 'string' ? node.title.content : '';
        add(node.img_key ?? node.image_key, 'image', caption || ('card-image-' + (files.length + 1)));
      } else if (tag === 'img_combination' && Array.isArray(node.img_list)) {
        for (const item of node.img_list) add(item?.img_key ?? item?.image_key, 'image', 'card-image-' + (files.length + 1));
      } else if (tag === 'media') {
        add(node.file_key, 'file', String(node.file_name || ('card-video-' + (files.length + 1) + '.mp4')));
        if (node.image_key) add(node.image_key, 'image', 'card-media-cover-' + (files.length + 1));
      } else if (tag === 'markdown' || tag === 'lark_md' || tag === 'md') {
        addMarkdownImages(node.content ?? node.text, 'card-image-');
      } else if (tag === 'div') {
        if (node.text?.tag === 'lark_md' || node.text?.tag === 'markdown') addMarkdownImages(node.text.content, 'card-image-');
        if (Array.isArray(node.fields)) for (const field of node.fields) if (field?.text?.tag === 'lark_md' || field?.text?.tag === 'markdown') addMarkdownImages(field.text.content, 'card-image-');
        if (node.extra) walkCard(node.extra, depth + 1);
      } else if (tag === 'column_set' && Array.isArray(node.columns)) {
        for (const column of node.columns) walkCard(column?.elements, depth + 1);
      } else if (tag === 'table' && Array.isArray(node.rows)) {
        for (const row of node.rows) if (row && typeof row === 'object') for (const cell of Object.values(row)) {
          if (typeof cell === 'string') addMarkdownImages(cell, 'card-image-');
          else walkCard(cell, depth + 1);
        }
      }
      if (tag === 'collapsible_panel' && (node.header?.title?.tag === 'markdown' || node.header?.title?.tag === 'lark_md')) {
        addMarkdownImages(node.header.title.content, 'card-image-');
      }
      if (node.card && typeof node.card === 'object') walkCard(node.card, depth + 1);
      if (node.body && typeof node.body === 'object') walkCard(node.body, depth + 1);
      if (Array.isArray(node.elements)) walkCard(node.elements, depth + 1);
      if (node.i18n_elements && typeof node.i18n_elements === 'object') {
        const chosen = Array.isArray(node.i18n_elements.zh_cn) ? node.i18n_elements.zh_cn : Object.values(node.i18n_elements).find(Array.isArray);
        if (chosen) walkCard(chosen, depth + 1);
      }
      if (Array.isArray(node.actions)) walkCard(node.actions, depth + 1);
    };
    let root = data?.card && typeof data.card === 'object' && !Array.isArray(data.card) ? data.card : data;
    if (!root.header && !root.elements && !root.body && !root.title && !root.i18n_elements && !root.i18n_header) {
      const localized = root.zh_cn && typeof root.zh_cn === 'object' ? root.zh_cn : Object.values(root).find((v: any) => v && typeof v === 'object' && (v.elements || v.body || v.header || v.title));
      if (localized) root = localized;
    }
    walkCard(root, 0);
  }
  const knownNoDownload = new Set(['text', 'post', 'image', 'file', 'audio', 'media', 'interactive', 'sticker', 'share_chat', 'share_user', 'location', 'system', 'merge_forward', 'hongbao', 'calendar', 'general_calendar', 'share_calendar_event', 'video_chat', 'todo', 'vote']);
  if (!knownNoDownload.has(type)) {
    const scanUnknown = (node: any, depth: number): void => {
      if (!node || typeof node !== 'object' || depth > 10 || files.length >= 50) return;
      if (Array.isArray(node)) { for (const item of node) scanUnknown(item, depth + 1); return; }
      if (typeof node.image_key === 'string') add(node.image_key, 'image', 'image-' + (files.length + 1));
      if (typeof node.img_key === 'string') add(node.img_key, 'image', 'image-' + (files.length + 1));
      if (typeof node.file_key === 'string') add(node.file_key, 'file', String(node.file_name || ('attachment-' + (files.length + 1))));
      for (const value of Object.values(node)) if (value && typeof value === 'object') scanUnknown(value, depth + 1);
    };
    scanUnknown(data, 0);
  }
  return files;
}

/** The incoming resources a message's raw content references, with their stable ids. */
export function incomingResources(chatId: string, message: Pick<StoredMessage, 'message_id' | 'message_type' | 'raw_content'>): { id: string; ref: ReturnType<typeof incomingFiles>[number] }[] {
  return incomingFiles(message.message_type, message.raw_content)
    .map(ref => ({ id: digest(JSON.stringify([chatId, message.message_id, ref.type, ref.key])).slice(0, 48), ref }));
}

export async function mergeResources(store: Store, chat: Row, message: StoredMessage, hidden: boolean): Promise<void> {
  if (message.deleted || hidden) {
    const removed = (await channelRun(store, 'DELETE FROM channel_resources WHERE chat_id=? AND message_id=? RETURNING id', chat.id, message.message_id)).rows.map(r => String(r.id));
    if (removed.length) await store.pg.afterCommit(() => { removeResourceFiles(store, removed); });
    return;
  }
  const ids = new Set<string>();
  for (const { id, ref } of incomingResources(chat.id, message)) {
    ids.add(id);
    await channelRun(store, 'INSERT INTO channel_resources(id,chat_id,message_id,kind,payload) VALUES(?,?,?,?,?) ON CONFLICT(id) DO NOTHING', id, chat.id, message.message_id, 'incoming',
      store.secrets.seal({ ...ref, size: null, mime: '', state: 'pending' }, 'channel-resource:' + id));
  }
  const stale: string[] = [];
  for (const row of await channelAll(store, "SELECT id FROM channel_resources WHERE chat_id=? AND message_id=? AND kind='incoming'", chat.id, message.message_id)) {
    if (!ids.has(row.id)) {
      await channelRun(store, 'DELETE FROM channel_resources WHERE id=?', row.id);
      stale.push(String(row.id));
    }
  }
  if (stale.length) await store.pg.afterCommit(() => { removeResourceFiles(store, stale); });
}

/** Whether a sealed payload may hold a recording: what the platform called the message, what the bytes were detected
 * as, or what the name says. Only the bytes decide whether it is transcribed; this only decides what is worth asking. */
const audioPayload = (p: Json): boolean => p.audio === true || audioMimes.has(String(p.mime ?? '')) || audioName.test(String(p.name ?? '')) || typeof p.transcript_state === 'string';

export function resourceMetadata(store: Store, row: Row): Json {
  const p = store.secrets.open(row.payload, 'channel-resource:' + row.id);
  const state = String(p.transcript_state ?? 'none');
  return { resource_id: row.id, message_id: row.message_id, name: p.name, mime: p.mime || null, size: p.size, state: p.state,
    kind: row.kind, ...(p.error ? { error: p.error } : {}),
    // #56: a recording's words travel with the attachment, sealed inside its own payload, and only once they are ready.
    ...(audioPayload(p) ? { audio: true, transcript_state: state,
      ...(state === 'ready' && typeof p.transcript === 'string' ? { transcript: p.transcript } : {}),
      ...(p.transcript_error ? { transcript_error: String(p.transcript_error).slice(0, 200) } : {}) } : {}) };
}

/** Bytes stay sealed in dedicated files under channel-resources/ (falling back to legacy SQLite rows). Every use must pass the live guard. */
export class ChannelMedia {
  constructor(readonly store: Store, readonly ledger: ChannelLedger, readonly adapter: (chat: Row, guard: () => void) => FeishuAdapter) {}
  /**
   * `guard` is synchronous (the download checks it between requests); `recheck`, when given, reads the database again
   * (the resource may have been recalled meanwhile) after the download and before the bytes are returned.
   */
  async bytes(row: Row, guard: () => void, recheck?: () => Promise<void>): Promise<{ data: Buffer; mime: string; name: string; image: boolean }> {
    guard(); await recheck?.(); let payload = this.store.secrets.open(row.payload, 'channel-resource:' + row.id);
    let data = readEncryptedResource(this.store, row.id);
    if (!data) {
      const legacy = (await channelGet(this.store, 'SELECT payload FROM channel_resource_data WHERE resource_id=?', row.id));
      if (legacy) {
        try { data = Buffer.from(String(this.store.secrets.open(legacy.payload, 'channel-resource-data:' + row.id).data), 'base64'); }
        catch { return fail(409, 'channel_resource_integrity'); }
      }
    }
    if (!data) {
      if (row.kind !== 'incoming') return fail(404, 'channel_resource_unavailable');
      let wroteFile = false;
      try {
        const chat = (await channelGet(this.store, 'SELECT * FROM channel_chats WHERE id=?', row.chat_id))!;
        const file = await this.adapter(chat, guard).download(row.message_id, String(payload.key), payload.type as 'image' | 'file', inboundBytes);
        guard(); await recheck?.();
        const mime = detectedMime(file.data, file.mime, String(payload.name));
        payload = { ...payload, mime, size: file.data.length, sha256: hash(file.data), state: 'ready', error: null };
        writeEncryptedResource(this.store, row.id, file.data);
        wroteFile = true;
        const updated = await channelTransaction(this.store, async () => {
          const result = await channelRun(this.store, 'UPDATE channel_resources SET payload=? WHERE id=?', this.store.secrets.seal(payload, 'channel-resource:' + row.id), row.id);
          if (result.changes) await channelRun(this.store, 'DELETE FROM channel_resource_data WHERE resource_id=?', row.id);
          return result.changes;
        });
        if (!updated) {
          removeResourceFile(this.store, row.id);
          return fail(404, 'channel_resource_unavailable');
        }
        data = file.data;
      } catch (error) {
        if (wroteFile) try { removeResourceFile(this.store, row.id); } catch { /* Best-effort cleanup of uncommitted file. */ }
        // A recall/cleanup racing the download must not recreate the source or its bytes.
        const current = (await channelGet(this.store, 'SELECT * FROM channel_resources WHERE id=?', row.id));
        if (current) await channelRun(this.store, 'UPDATE channel_resources SET payload=? WHERE id=?', this.store.secrets.seal({ ...payload, state: 'failed', error: error instanceof HttpError ? error.code : 'channel_resource_unavailable' }, 'channel-resource:' + row.id), row.id);
        throw error;
      }
    }
    guard(); await recheck?.();
    if (hash(data) !== payload.sha256) return fail(409, 'channel_resource_integrity');
    const storedMime = String(payload.mime || ''), name = String(payload.name);
    const mime = !storedMime || storedMime === 'application/octet-stream' ? detectedMime(data, storedMime, name) : storedMime;
    return { data, mime, name, image: /^image\/(png|jpeg|gif|webp|bmp|tiff|x-icon)$/.test(mime) && data.length <= 10 * 1024 * 1024 };
  }

  /**
   * A voice attachment's words (#56 section 3.3, for channels). The transcript is sealed inside the resource's own
   * payload — no column, no migration — and dies with the row: a recall, history cleanup and the orphan sweep take it
   * with the attachment. Audio bytes never reach a model and never reach the assistant computer; only the text does,
   * and only to a turn that may already read the message. Every refusal is a value, never a throw: an inbound message
   * cannot be refused, so a recording that cannot be transcribed simply stays a recording the assistant must say it
   * cannot hear.
   */
  async transcribe(row: Row, guard: () => void, recheck?: () => Promise<void>): Promise<Json> {
    guard(); await recheck?.();
    const payload = this.store.secrets.open(row.payload, 'channel-resource:' + row.id);
    const state = String(payload.transcript_state ?? 'none');
    if (state === 'ready') return { transcript_state: 'ready' };
    if (Number(payload.transcript_attempts ?? 0) >= transcriptAttemptLimit) return { transcript_state: state, error: String(payload.transcript_error ?? 'channel_audio_transcript_attempts') };
    const service = speechTranscriptionService();
    if (!service) return { transcript_state: state, error: 'transcription_unavailable' };
    const slot = 'channel:' + row.chat_id;
    if (!beginTranscription(slot)) return { transcript_state: state, error: 'transcription_in_progress' };
    try {
      const file = await this.bytes(row, guard, recheck);
      guard(); await recheck?.();
      // The bytes decide: an attachment that only looked like a recording is left exactly as it was.
      if (!audioMimes.has(file.mime)) return { transcript_state: state, error: 'channel_audio_format_unsupported' };
      const duration = audioDuration(file.data, file.mime);
      const refusal = file.data.length > audioResourceBytes ? 'channel_audio_too_large'
        : !audioIsWhole(file.data, file.mime) ? 'channel_audio_incomplete'
        : duration === null ? 'channel_audio_duration_unreadable'
        : duration > audioDurationLimit ? 'channel_audio_too_long' : '';
      if (refusal) return await this.settleTranscript(row.id, { transcript_state: 'failed', transcript: null, transcript_error: refusal });
      const answer = await transcribeAudio(service, { data: file.data, mime: file.mime, filename: file.name });
      return await this.settleTranscript(row.id, 'text' in answer
        ? { transcript_state: 'ready', transcript: answer.text, transcript_error: null }
        : { transcript_state: 'failed', transcript: null, transcript_error: answer.error + ': ' + answer.detail });
    } catch (error) {
      try { return await this.settleTranscript(row.id, { transcript_state: 'failed', transcript: null, transcript_error: error instanceof HttpError ? error.code : 'channel_audio_unavailable' }); }
      catch { return { transcript_state: 'failed', error: 'channel_audio_unavailable' }; }
    } finally { endTranscription(slot); }
  }

  /** Writes one attempt's outcome onto the row that still exists and counts the attempt; a row recalled meanwhile keeps nothing. */
  private async settleTranscript(id: string, patch: Json): Promise<Json> {
    const current = await channelGet(this.store, 'SELECT * FROM channel_resources WHERE id=?', id);
    if (!current) return { transcript_state: 'none', error: 'channel_resource_unavailable' };
    const base = this.store.secrets.open(current.payload, 'channel-resource:' + id);
    const payload: Json = { ...base, ...patch, transcript_attempts: Number(base.transcript_attempts ?? 0) + 1 };
    const updated = await channelRun(this.store, 'UPDATE channel_resources SET payload=? WHERE id=?', this.store.secrets.seal(payload, 'channel-resource:' + id), id);
    if (!updated.changes) return { transcript_state: 'none', error: 'channel_resource_unavailable' };
    return { transcript_state: String(payload.transcript_state), ...(payload.transcript_error ? { error: String(payload.transcript_error) } : {}) };
  }
}

const mp4MajorBrands = new Set(['isom', 'iso2', 'iso3', 'iso4', 'iso5', 'iso6', 'mp41', 'mp42', 'avc1', 'dash', 'm4v ', 'mmp4', 'msnv']);
const webmDocType = Buffer.from([0x42, 0x82, 0x84, 0x77, 0x65, 0x62, 0x6d]);

/** Prefer magic bytes over extension/server MIME, especially before handing an image to a model or Feishu. */
export function detectedMime(data: Buffer, claimed = '', name = ''): string {
  // A recording is decided by its own bytes before any container that could also carry a picture: an audio-only MP4 or
  // WebM is a recording, and one with a picture track stays a video.
  const audio = detectedAudioMime(data);
  if (audio) return audio;
  if (data.subarray(0, 8).equals(Buffer.from([137,80,78,71,13,10,26,10]))) return 'image/png';
  if (data[0] === 255 && data[1] === 216 && data[2] === 255) return 'image/jpeg';
  if (/^GIF8[79]a/.test(data.subarray(0, 6).toString())) return 'image/gif';
  if (data.subarray(0, 4).toString() === 'RIFF' && data.subarray(8, 12).toString() === 'WEBP') return 'image/webp';
  if (data.subarray(0, 2).toString() === 'BM') return 'image/bmp';
  if (data.subarray(0, 4).equals(Buffer.from([73,73,42,0])) || data.subarray(0,4).equals(Buffer.from([77,77,0,42]))) return 'image/tiff';
  if (data.subarray(0, 4).equals(Buffer.from([0,0,1,0]))) return 'image/x-icon';
  if (data.length >= 16 && data.subarray(4, 8).toString('latin1') === 'ftyp' && mp4MajorBrands.has(data.subarray(8, 12).toString('latin1').toLowerCase())) return 'video/mp4';
  if (data.subarray(0, 4).equals(Buffer.from([0x1a, 0x45, 0xdf, 0xa3])) && data.subarray(4, 256).includes(webmDocType)) return 'video/webm';
  if (data.subarray(0, 5).toString() === '%PDF-') return 'application/pdf';
  if (!data.includes(0) && Buffer.from(data.toString('utf8')).equals(data) && (claimed.startsWith('text/') || /\.(txt|md|csv|json|xml|ya?ml|log|py|js|ts|html|css)$/i.test(name))) return 'text/plain';
  return 'application/octet-stream';
}

const fn = (name: string, description: string, properties: Json, required: string[] = []) => ({ type: 'function', function: { name, description, parameters: { type: 'object', properties, required, additionalProperties: false } } });
const resource_id = { type: 'string', description: 'Opaque resource_id from list_message_resources; never a Feishu key, URL or host path.' };
export const mediaTools = [
  fn('list_message_resources', 'List image/file attachments of a visible local message (the current message by default). This does not download bytes, except a voice recording of that message, which is transcribed once here: its words come back as transcript when transcript_state is ready, and audio bytes never reach you.', { message_id: { type: 'string' } }),
  fn('read_message_text', 'Read the full text of a visible local message in chunks (the current message by default). Use this for long or quoted messages.', { message_id: { type: 'string' }, offset: { type: 'integer', minimum: 0 }, limit: { type: 'integer', minimum: 1, maximum: 8000 } }),
  fn('read_message_resource', 'Read an attachment as UTF-8 text in chunks. Binary formats need import_message_resource and your computer. A voice recording is never read this way: its words are in list_message_resources.', { resource_id, offset: { type: 'integer', minimum: 0 }, limit: { type: 'integer', minimum: 1, maximum: 8000 } }, ['resource_id']),
  fn('view_message_image', 'Send a PNG/JPEG/GIF/WebP attachment image directly to this turn’s model. Requires a model that supports image input; never claim to see it if the model does not support images or the request is rejected. If an image is too large, too high-resolution, or in another format, import it with import_message_resource, process it on your computer (Python Pillow or ImageMagick), and inspect the result with view_workspace_image.', { resource_id }, ['resource_id']),
  fn('view_workspace_image', 'Send a PNG/JPEG/GIF/WebP image file from your assistant computer (~/..., /tmp/..., /workspace/..., or relative to your session working directory under /workspace) to this turn’s model, for example after resizing, compressing, cropping or converting an image with Python Pillow or ImageMagick. Never accepts host paths or URLs. Requires a model that supports image input and computer read permission.', { path: { type: 'string', description: 'Image path on your assistant computer (~/..., /tmp/..., /workspace/..., or relative to your session working directory under /workspace). Never a host path or URL.' } }, ['path']),
  fn('import_message_resource', 'Copy an authorized attachment into your computer for actual processing: /tmp/... for temporary work, ~/... only to keep it in HOME for later turns. Computer write permission is required.', { resource_id, path: { type: 'string' } }, ['resource_id', 'path']),
  fn('attach_message_resource', 'Select an authorized attachment for the final reply as a real Feishu image/file. Selection is not a delivery receipt. Up to 20 attachments per reply.', { resource_id }, ['resource_id']),
  fn('attach_workspace_file', 'Snapshot a regular file of your computer (~/..., /tmp/... or relative to the working directory) and select it for the final Feishu reply (up to 30 MiB). Never accepts host paths or URLs. Computer read permission is required.', { path: { type: 'string' } }, ['path']),
  fn('create_reply_file', 'Create a UTF-8 text attachment for the final reply, up to 48,000 characters. Selection is not a delivery receipt.', { name: { type: 'string' }, content: { type: 'string' } }, ['name', 'content']),
];
export const computerMediaTools = new Set(['import_message_resource', 'attach_workspace_file', 'view_workspace_image']);
export const mediaPermission = (name: string) => name === 'import_message_resource' ? 'write_file' : (name === 'attach_workspace_file' || name === 'view_workspace_image') ? 'read_file' : undefined;

interface PendingImage {
  source: 'resource' | 'workspace';
  resource?: string;
  path?: string;
  name: string;
  mime: string;
  size: number;
  url: string;
}

export class MediaTurn {
  readonly attachments: string[] = [];
  private readonly images: PendingImage[] = [];
  constructor(readonly media: ChannelMedia, readonly chat: string, readonly source: string, readonly guard: () => void | Promise<void>,
    readonly computers: MediaComputer | undefined, readonly project: (id: string) => void, readonly scopes?: string[], readonly fence = '',
    readonly imageInput: boolean | (() => boolean) = true) {}
  /** The guard's synchronous part, for slots that cannot wait (a download between requests); the next awaited guard reruns all of it. */
  private readonly syncGuard = (): void => { const pending = this.guard(); if (pending) pending.catch(() => {}); };
  private supportsImageInput(): boolean { return typeof this.imageInput === 'function' ? this.imageInput() : this.imageInput; }
  private recoveryGuidance(image: Pick<PendingImage, 'source' | 'resource' | 'path'>): string {
    if (!this.computers) {
      return 'No assistant computer is available in this conversation to resize or convert images. Tell the user clearly that the image could not be sent to the model (never claim to have inspected it) and ask for a smaller image or for an administrator to enable an image-capable model or assistant computer.';
    }
    if (image.source === 'resource') {
      return `Use import_message_resource with resource_id="${image.resource}" (e.g., to /tmp/image-input), process it on your assistant computer using Python Pillow (PIL.Image) or ImageMagick (convert/identify) to resize, compress, crop or convert it to PNG/JPEG/WebP, and then call view_workspace_image on the processed file. If the provider error says this model does not accept image input at all, do not retry sending images; explain this clearly to the user instead.`;
    }
    return `Process "${image.path}" on your assistant computer using Python Pillow (PIL.Image) or ImageMagick (convert/identify) to further reduce dimensions, lower quality, crop a target region or convert format, and then call view_workspace_image on the processed file. If the provider error says this model does not accept image input at all, do not retry sending images; explain this clearly to the user instead.`;
  }
  private unsupportedImageResult(ref: { resource_id?: string; path?: string; name?: string; mime?: string; size?: number | null }): Json {
    const hasComputer = !!this.computers;
    return {
      error: 'model_image_input_unsupported',
      ...(ref.resource_id ? { resource_id: ref.resource_id } : {}),
      ...(ref.path ? { path: ref.path } : {}),
      ...(ref.name ? { name: ref.name } : {}),
      ...(ref.mime ? { mime: ref.mime } : {}),
      ...(typeof ref.size === 'number' ? { size: ref.size } : {}),
      detail: hasComputer
        ? 'The configured model is marked as not supporting image input (image_input=false). Do not claim to have inspected this image. Tell the user that the current model cannot view images directly (an administrator can switch to an image-capable model or update image_input in model capabilities), or use your assistant computer (import_message_resource + Python Pillow / ImageMagick) to inspect non-visual metadata.'
        : 'The configured model is marked as not supporting image input (image_input=false). Do not claim to have inspected this image. Tell the user that the current model cannot view images directly and an administrator can switch to an image-capable model or update image_input in model capabilities.',
      ...(hasComputer && ref.resource_id ? { next_step: 'import_message_resource' } : {}),
    };
  }
  /** What every tool that would hand a recording to a model or to the shared assistant computer answers instead. */
  private audioResult(ref: { resource_id: string; name: string; mime: string; size: number }): Json {
    return {
      resource_id: ref.resource_id,
      name: ref.name,
      mime: ref.mime,
      size: ref.size,
      error: 'model_audio_input_unsupported',
      detail: 'Audio is never sent to a model and never copied into your assistant computer. list_message_resources carries the words of a voice recording as transcript when its transcript_state is ready: read them there. When it is not ready, say so in plain Chinese instead of guessing what was said.',
    };
  }
  private queueImage(input: { source: 'resource' | 'workspace'; resource?: string; path?: string; name: string; mime: string; data: Buffer }): Json {
    const maxRawForSingleImage = Math.floor((imageRequestLimit - 64 * 1024) * 3 / 4);
    if (input.data.length > maxRawForSingleImage) {
      const meta = { source: input.source, resource: input.resource, path: input.path, name: input.name, mime: input.mime, size: input.data.length };
      const reason = `Raw image size (${input.data.length} bytes) exceeds the single-request image payload limit (${imageRequestLimit} bytes after base64 encoding).`;
      return {
        error: 'image_input_too_large',
        ...(input.resource ? { resource_id: input.resource } : { path: input.path }),
        name: input.name,
        mime: input.mime,
        size: input.data.length,
        reason,
        recovery: this.recoveryGuidance(meta),
      };
    }
    if (this.images.length >= maxPendingImages) {
      return {
        error: 'channel_image_batch_limit',
        ...(input.resource ? { resource_id: input.resource } : { path: input.path }),
        name: input.name,
        mime: input.mime,
        size: input.data.length,
        detail: `At most ${maxPendingImages} images can be queued for a single model request. Inspect the already queued images first, then inspect the remaining image(s) in the next step.`,
      };
    }
    this.images.push({
      source: input.source,
      resource: input.resource,
      path: input.path,
      name: input.name,
      mime: input.mime,
      size: input.data.length,
      url: 'data:' + input.mime + ';base64,' + input.data.toString('base64'),
    });
    return {
      ...(input.resource ? { resource_id: input.resource } : { path: input.path }),
      name: input.name,
      mime: input.mime,
      size: input.data.length,
      image_input: 'next_model_request',
    };
  }
  async row(id: string): Promise<Row> {
    await this.guard();
    const row = (await channelGet(this.media.store, 'SELECT * FROM channel_resources WHERE id=? AND chat_id=?', id, this.chat));
    if (!row || !((await this.media.ledger.query(this.chat, { message_id: row.message_id, limit: 1 }, this.scopes, this.fence || undefined)).messages as Json[]).some(m => !m.deleted && !m.sensitive)) return fail(404, 'channel_resource_unavailable');
    await this.guard();
    if (row.project_id) this.project(row.project_id);
    if (row.kind === 'artifact' && row.fence !== this.fence) fail(403, 'channel_resource_scope_changed');
    return row;
  }
  async bytes(id: string) { const row = await this.row(id); return this.media.bytes(row, this.syncGuard, async () => { await this.row(id); }); }
  private async select(id: string): Promise<Json> {
    await this.row(id); if (!this.attachments.includes(id)) { if (this.attachments.length >= 20) fail(400, 'channel_attachment_limit'); this.attachments.push(id); }
    return { resource_id: id, selected_for_reply: true, delivery: 'pending' };
  }
  private async artifact(data: Buffer, name: string, project = ''): Promise<Json> {
    await this.guard(); if (!data.length || data.length > artifactBytes) fail(413, 'channel_resource_too_large');
    if(this.attachments.length>=20)fail(400,'channel_attachment_limit');
    if (!((await this.media.ledger.query(this.chat, { message_id: this.source, limit: 1 }, this.scopes, this.fence || undefined)).messages as Json[]).some(m => !m.deleted && !m.sensitive)) fail(403, 'channel_resource_source_required');
    await this.guard();
    const id = randomId(), mime = detectedMime(data, 'text/plain', name);
    writeEncryptedResource(this.media.store, id, data);
    try {
      await channelTransaction(this.media.store, async () => {
        await channelRun(this.media.store, 'INSERT INTO channel_resources VALUES(?,?,?,?,?,?,?)', id, this.chat, this.source, 'artifact', project, this.fence,
          this.media.store.secrets.seal({ name: safeFilename(name), mime, size: data.length, state: 'ready', sha256: hash(data) }, 'channel-resource:' + id));
      });
    } catch (error) {
      try { removeResourceFile(this.media.store, id); } catch { /* Best-effort cleanup of uncommitted file. */ }
      throw error;
    }
    return this.select(id);
  }
  /** Extracts queued image bytes for a harness tool call without putting base64 into tool receipts or trace events. */
  takeToolImages(name: string, observation: unknown): ToolImageBlock[] {
    if (name !== 'view_message_image' && name !== 'view_workspace_image') return [];
    if (!observation || typeof observation !== 'object' || (observation as any).image_input !== 'next_model_request') return [];
    const obs = observation as Record<string, unknown>;
    const idx = this.images.findIndex(image =>
      name === 'view_message_image'
        ? image.source === 'resource' && image.resource === obs.resource_id
        : image.source === 'workspace' && image.path === obs.path,
    );
    if (idx < 0) return [];
    this.syncGuard();
    // The tool call that queued the image checked the resource (row) moments ago, within this same call: synchronous here.
    const candidate = this.images[idx]!;
    this.images.splice(idx, 1);
    const match = /^data:([^;,]+);base64,(.+)$/s.exec(candidate.url);
    if (!match) return [];
    return [{
      type: 'image',
      mimeType: match[1]!,
      data: match[2]!,
      bytes: candidate.size,
      ...(candidate.resource ? { resource_id: candidate.resource } : { path: candidate.path }),
      name: candidate.name,
    }];
  }
  async execute(name: string, args: Json): Promise<Json> {
    await this.guard();
    const allowed = mediaTools.find(t => t.function.name === name); if (!allowed) return fail(403, 'tool_not_allowed');
    fields(args, Object.keys(allowed.function.parameters.properties));
    if(name==='read_message_text'){
      const message=text(args.message_id??this.source),found=((await this.media.ledger.query(this.chat,{message_id:message,limit:1},this.scopes,this.fence||undefined)).messages as Json[])[0];
      await this.guard();
      if(!found||found.deleted||found.sensitive)return {error:'channel_message_unavailable'};
      return this.chunk(String(found.content??''),args,{message_id:message});
    }
    if (name === 'list_message_resources') {
      const message = text(args.message_id ?? this.source), visible = (await this.media.ledger.query(this.chat, { message_id: message, limit: 1 }, this.scopes, this.fence || undefined)).messages as Json[];
      if (!visible.some(m => !m.deleted && !m.sensitive)) return { message_id: message, resources: [] };
      const rows = async () => (await channelAll(this.media.store, 'SELECT * FROM channel_resources WHERE chat_id=? AND message_id=? ORDER BY id', this.chat, message)).filter(row => row.kind === 'incoming' || row.fence === this.fence);
      let listed = await rows();
      // #56: a voice attachment of this message is transcribed here, once, and nowhere else in a turn. A refusal never
      // fails the listing: the attachment simply keeps its transcript_state and its reason.
      const recordings = listed.filter(row => row.kind === 'incoming' && audioPayload(this.media.store.secrets.open(row.payload, 'channel-resource:' + row.id)));
      for (const row of recordings) {
        try { await this.media.transcribe(await this.row(String(row.id)), this.syncGuard, async () => { await this.row(String(row.id)); }); }
        catch { /* A recording that cannot be transcribed stays a recording; its own metadata says so. */ }
      }
      if (recordings.length) listed = await rows();
      return { message_id: message, resources: listed.map(row => resourceMetadata(this.media.store, row)) };
    }
    if (name === 'create_reply_file') return this.artifact(Buffer.from(text(args.content, 48000)), text(args.name, 180));
    if (name === 'attach_workspace_file') {
      if (!this.computers) return { error: 'computer_not_configured' };
      const file = await this.computers.exportFile(text(args.path, 4096), artifactBytes); await this.guard(); return this.artifact(file.data, file.name);
    }
    if (name === 'view_workspace_image') {
      if (!this.computers) return { error: 'computer_not_configured' };
      const requestedPath = text(args.path, 4096);
      if (!this.supportsImageInput()) return this.unsupportedImageResult({ path: requestedPath });
      const file = await this.computers.exportFile(requestedPath, artifactBytes);
      await this.guard();
      const mime = detectedMime(file.data, '', file.name);
      if (!/^image\/(png|jpeg|gif|webp)$/.test(mime)) fail(415, 'channel_image_format_unsupported');
      return this.queueImage({ source: 'workspace', path: requestedPath, name: file.name, mime, data: file.data });
    }
    const id = text(args.resource_id, 100);
    if (name === 'attach_message_resource') return this.select(id);
    const current = await this.row(id);
    const hint = audioPayload(this.media.store.secrets.open(current.payload, 'channel-resource:' + id));
    if (name === 'view_message_image' && !hint && !this.supportsImageInput()) {
      const meta = resourceMetadata(this.media.store, current);
      return this.unsupportedImageResult({ resource_id: id, name: String(meta.name ?? ''), mime: meta.mime ? String(meta.mime) : undefined, size: typeof meta.size === 'number' ? meta.size : null });
    }
    const file = await this.bytes(id);
    // #56: a recording never reaches a model and never reaches the shared assistant computer; its words are in list_message_resources.
    if (audioMimes.has(file.mime)) return this.audioResult({ resource_id: id, name: file.name, mime: file.mime, size: file.data.length });
    if (name === 'view_message_image' && !this.supportsImageInput()) return this.unsupportedImageResult({ resource_id: id, name: file.name, mime: file.mime, size: file.data.length });
    if (name === 'import_message_resource') {
      if (!this.computers) return { error: 'computer_not_configured' };
      const result = await this.computers.importFile(text(args.path, 4096), file.data); await this.row(id); return result;
    }
    if (name === 'view_message_image') {
      if (!/^image\/(png|jpeg|gif|webp)$/.test(file.mime)) fail(415, 'channel_image_format_unsupported');
      return this.queueImage({ source: 'resource', resource: id, name: file.name, mime: file.mime, data: file.data });
    }
    if (file.mime !== 'text/plain') return { error: 'channel_binary_requires_computer', mime: file.mime, next_step: 'import_message_resource' };
    return this.chunk(file.data.toString('utf8'),args,{resource_id:id,name:file.name,mime:file.mime});
  }
  private chunk(value:string,args:Json,metadata:Json):Json{
    if(args.offset!==undefined&&typeof args.offset!=='number'||args.limit!==undefined&&typeof args.limit!=='number')fail(400,'invalid_pagination');
    const offset=Number(args.offset??0),limit=Number(args.limit??4000);
    if(!Number.isSafeInteger(offset)||offset<0||!Number.isSafeInteger(limit)||limit<1||limit>8000)fail(400,'invalid_pagination');
    return {...metadata,text:value.slice(offset,offset+limit),next_offset:offset+limit<value.length?offset+limit:null,total_characters:value.length};
  }
}
