// Web console image attachments of the management assistant (#56, sections 3.1 and 3.2).
//
// An upload is accepted, checked and sealed before it is a row; sending a message binds the ids it names to that message
// in the message's own transaction (src/management/agent.ts). The bytes live in sealed files under management-resources/
// named by the server-generated id alone, so no file name and no byte ever reaches a path, a log or a trajectory: what
// travels is the id, the detected type, the size and the sanitized display name.
import { createHash } from 'node:crypto';
import { closeSync, constants, existsSync, fdatasyncSync, fstatSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, rmdirSync, rmSync, writeSync } from 'node:fs';
import { dirname, join, resolve, sep } from 'node:path';
import type { IncomingMessage } from 'node:http';
import type { Store, Row } from '../storage/database.js';
import type { Queryable } from '../db/database.js';
import { fail, fields, HttpError, randomId, text, type Json } from '../core/security.js';
import { imageRequestLimit } from '../agent/tool-context.js';
import type { ToolImageBlock } from '../agent/runtime.js';

/** One image, whatever the request says it is: 10 MiB of bytes. */
export const resourceBytes = 10 * 1024 * 1024;
/** One message: at most 8 images, 30 MiB in all. */
export const messageImageLimit = 8;
export const messageBytesLimit = 30 * 1024 * 1024;
/** An upload that is never sent is swept after a day. */
export const unboundLifetimeMs = 24 * 3600_000;
/** One image, as the design of #56 decided: at most 40 megapixels, and no side longer than 12000 pixels. */
export const imagePixelLimit = 40_000_000;
export const imageSideLimit = 12_000;
/** What may be stored: 100 MiB not yet sent a conversation, 200 MiB not yet sent a person, 1 GiB in all. */
export const conversationUnboundLimit = 100 * 1024 * 1024;
export const principalUnboundLimit = 200 * 1024 * 1024;
export const storedLimit = 1024 * 1024 * 1024;
/** The formats this slice accepts, decided by the bytes alone. */
export const imageMimes = new Set(['image/png', 'image/jpeg', 'image/webp']);
/** Images queued for one model request, as in a Feishu turn. */
const maxPendingImages = 8;
/** An upload that is still being written when a sweep runs is younger than this. */
const orphanGraceMs = 24 * 3600_000;

const resourceIdPattern = /^[a-zA-Z0-9_-]{2,120}$/;
const sha256 = (data: Buffer) => createHash('sha256').update(data).digest('hex');
const fn = (name: string, description: string, properties: Json, required: string[] = []) =>
  ({ type: 'function', function: { name, description, parameters: { type: 'object', properties, required, additionalProperties: false } } });

function writeAll(fd: number, data: Buffer): void {
  for (let offset = 0; offset < data.length;) offset += writeSync(fd, data, offset, data.length - offset);
}

/** Sealed attachment file path under the control-plane data directory, sharded by the first two id characters. */
export function managementResourcePath(store: Store, id: string): string {
  if (!resourceIdPattern.test(id)) return fail(400, 'attachment_invalid_id');
  const root = resolve(store.managementResourcesDir);
  const target = resolve(root, id.slice(0, 2), id + '.enc');
  if (!target.startsWith(root + sep)) return fail(400, 'attachment_invalid_id');
  return target;
}

/** Seals the bytes under the id and moves them into place; the temporary file is removed when anything fails. */
function writeResource(store: Store, id: string, data: Buffer): void {
  const target = managementResourcePath(store, id);
  mkdirSync(dirname(target), { recursive: true, mode: 0o700 });
  const sealed = store.secrets.sealBytes(data, 'management-resource-data:' + id);
  const temporary = `${target}.${randomId().slice(0, 12)}.tmp`;
  const fd = openSync(temporary, 'wx', 0o600);
  try { writeAll(fd, sealed); fdatasyncSync(fd); }
  catch (error) { closeSync(fd); rmSync(temporary, { force: true }); throw error; }
  closeSync(fd);
  renameSync(temporary, target);
}

/** The unsealed bytes of a resource, or null when its file is gone. */
function readResource(store: Store, id: string): Buffer | null {
  const target = managementResourcePath(store, id);
  let fd: number;
  try { fd = openSync(target, constants.O_RDONLY | constants.O_NOFOLLOW); }
  catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') return null;
    if (code === 'ELOOP') return fail(409, 'attachment_integrity');
    throw error;
  }
  let sealed: Buffer;
  try {
    if (!fstatSync(fd).isFile()) return fail(409, 'attachment_integrity');
    sealed = readFileSync(fd);
  } finally { closeSync(fd); }
  try { return store.secrets.openBytes(sealed, 'management-resource-data:' + id); }
  catch { return fail(409, 'attachment_integrity'); }
}

export function removeResourceFile(store: Store, id: string): void {
  const target = managementResourcePath(store, id);
  rmSync(target, { force: true });
  try { rmdirSync(dirname(target)); } catch { /* Shard directory is still non-empty or already removed. */ }
}

/** Removes the files of the given ids; a file it cannot remove is counted and named by id, never by content. */
export function removeResourceFiles(store: Store, ids: Iterable<string>): { removed: number; failed: number } {
  let removed = 0, failed = 0;
  for (const id of new Set(ids)) {
    try { removeResourceFile(store, id); removed++; }
    catch (error) { failed++; console.error('[management-resources] removing resource file failed for ' + id + ':', error); }
  }
  return { removed, failed };
}

const pngSignature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
const pngEnd = Buffer.from([0x49, 0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82]);

/** What the bytes say the image is, or null when they are none of the three accepted formats. */
export function detectedImageMime(data: Buffer): string | null {
  if (data.subarray(0, 8).equals(pngSignature)) return 'image/png';
  if (data[0] === 255 && data[1] === 216 && data[2] === 255) return 'image/jpeg';
  if (data.subarray(0, 4).toString('latin1') === 'RIFF' && data.subarray(8, 12).toString('latin1') === 'WEBP') return 'image/webp';
  return null;
}

/**
 * Whether an image of the detected type is whole: a header alone is not one. A PNG needs its IHDR (with a real size) and
 * its IEND, a JPEG its end marker, a WebP the length its RIFF header announces.
 */
function imageIsWhole(data: Buffer, mime: string): boolean {
  if (mime === 'image/png') {
    if (data.length < 45 || data.subarray(12, 16).toString('latin1') !== 'IHDR' || data.readUInt32BE(8) !== 13) return false;
    if (data.readUInt32BE(16) === 0 || data.readUInt32BE(20) === 0) return false;
    return data.subarray(Math.max(0, data.length - 128)).includes(pngEnd);
  }
  if (mime === 'image/jpeg') return data.length >= 4 && data[data.length - 2] === 255 && data[data.length - 1] === 217;
  // WebP: the RIFF length covers everything after the first eight bytes, and a chunk type follows it.
  if (data.length < 16) return false;
  const announced = data.readUInt32LE(4) + 8;
  return announced <= data.length && announced >= 16 && /^(VP8 |VP8L|VP8X)$/.test(data.subarray(12, 16).toString('latin1'));
}

/**
 * The pixel size an image's header announces, or null when the header does not say. Nothing is decoded: the numbers a
 * decoder would trust are read from the same bytes the decoder would read them from.
 */
export function imageDimensions(data: Buffer, mime: string): { width: number; height: number } | null {
  if (mime === 'image/png') {
    if (data.length < 24) return null;
    return { width: data.readUInt32BE(16), height: data.readUInt32BE(20) };
  }
  if (mime === 'image/webp') {
    const kind = data.subarray(12, 16).toString('latin1');
    // VP8X: four flag bytes, then the canvas size minus one, three little-endian bytes each.
    if (kind === 'VP8X' && data.length >= 30) return { width: 1 + data.readUIntLE(24, 3), height: 1 + data.readUIntLE(27, 3) };
    // VP8: three frame-tag bytes, the start code, then 14 bits of width and 14 bits of height.
    if (kind === 'VP8 ' && data.length >= 30 && data[23] === 0x9d && data[24] === 0x01 && data[25] === 0x2a) {
      return { width: data.readUInt16LE(26) & 0x3fff, height: data.readUInt16LE(28) & 0x3fff };
    }
    // VP8L: the signature byte, then 14 bits of width minus one and 14 bits of height minus one.
    if (kind === 'VP8L' && data.length >= 25 && data[20] === 0x2f) {
      const bits = data.readUInt32LE(21);
      return { width: 1 + (bits & 0x3fff), height: 1 + ((bits >>> 14) & 0x3fff) };
    }
    return null;
  }
  // JPEG: the size is in the first frame header (SOF0 to SOF15, without the tables and the arithmetic-coded variants),
  // behind whatever segments come before it.
  for (let offset = 2; offset + 4 <= data.length;) {
    if (data[offset] !== 0xff) return null;
    let marker = data[offset + 1]!;
    // Any number of fill bytes may precede a marker.
    while (marker === 0xff) {
      offset++;
      if (offset + 4 > data.length) return null;
      marker = data[offset + 1]!;
    }
    // Markers that stand alone carry no length; the end of the image and the start of a scan both mean that no frame
    // header came before them, and a stuffed byte is not a marker at all.
    if (marker === 0xd8 || marker === 0x01 || marker >= 0xd0 && marker <= 0xd7) { offset += 2; continue; }
    if (marker === 0xd9 || marker === 0xda || marker === 0x00) return null;
    const length = data.readUInt16BE(offset + 2);
    if (length < 2 || offset + 2 + length > data.length) return null;
    if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
      if (length < 7) return null;
      return { height: data.readUInt16BE(offset + 5), width: data.readUInt16BE(offset + 7) };
    }
    offset += 2 + length;
  }
  return null;
}

/** The display name of an upload: NFC, no path or control characters, at most 120 code points. Never used for a path. */
export function displayName(name: string): string {
  const cleaned = String(name ?? '').normalize('NFC').replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}/\\]/gu, '_').replace(/^\.+/, '_').trim();
  const chars = Array.from(cleaned).slice(0, 120).join('').trim();
  return chars || 'image';
}

/**
 * Reads a request body up to `cap`; null when the body passes it. Nothing beyond the cap is ever kept, and the request is
 * left paused so the caller can answer 413 and drop what the client still sends.
 */
export function readCapped(req: IncomingMessage, cap: number): Promise<Buffer | null> {
  return new Promise<Buffer | null>((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0, settled = false;
    const off = () => { req.off('data', onData); req.off('end', onEnd); req.off('error', onError); req.off('aborted', onError); };
    const finish = (value: Buffer | null) => { if (settled) return; settled = true; off(); resolve(value); };
    const onData = (raw: Buffer | string) => {
      const chunk = Buffer.isBuffer(raw) ? raw : Buffer.from(raw);
      const room = cap - size;
      if (chunk.length > room) {
        if (room > 0) { chunks.push(chunk.subarray(0, room)); size = cap; }
        req.pause(); finish(null); return;
      }
      chunks.push(chunk); size += chunk.length;
    };
    const onEnd = () => finish(Buffer.concat(chunks));
    const onError = () => { if (settled) return; settled = true; off(); reject(new HttpError(400, 'attachment_upload_aborted')); };
    req.on('data', onData); req.once('end', onEnd); req.once('error', onError); req.once('aborted', onError);
  });
}

/** The type the request declared, without parameters; '' when it declared none or a generic one. */
function declaredMime(req: IncomingMessage): string {
  const raw = String(req.headers['content-type'] ?? '').split(';')[0]!.trim().toLowerCase();
  return raw === 'application/octet-stream' ? '' : raw;
}

/**
 * Accepts one image for a conversation: the body is read up to the cap, its type is decided by its bytes, and the sealed
 * file is written before the row is inserted in a transaction that checks the conversation is still the person's and live.
 * A refusal removes the file it wrote; nothing of the bytes or of the file name is logged.
 */
export async function createResource(store: Store, principal: string, conversation: string,
  options: { req: IncomingMessage; filename: string }): Promise<Json> {
  const { req } = options;
  const declaredLength = Number(req.headers['content-length']);
  if (Number.isFinite(declaredLength) && declaredLength > resourceBytes) return fail(413, 'attachment_too_large');
  const data = await readCapped(req, resourceBytes);
  if (!data) return fail(413, 'attachment_too_large');
  if (!data.length) return fail(400, 'attachment_invalid', undefined, { reason: 'empty' });
  const mime = detectedImageMime(data);
  if (!mime) return fail(415, 'attachment_unsupported_type');
  if (!imageIsWhole(data, mime)) return fail(400, 'attachment_invalid', undefined, { reason: 'incomplete' });
  const size = imageDimensions(data, mime);
  if (!size || !size.width || !size.height) return fail(400, 'attachment_invalid', undefined, { reason: 'unreadable_dimensions' });
  if (size.width > imageSideLimit || size.height > imageSideLimit || size.width * size.height > imagePixelLimit) {
    return fail(413, 'attachment_too_large', undefined, { reason: 'dimensions', width: size.width, height: size.height });
  }
  const declared = declaredMime(req);
  if (declared && declared !== mime) return fail(400, 'attachment_invalid', undefined, { reason: 'declared_mismatch' });
  const filename = displayName(options.filename), id = randomId();
  writeResource(store, id, data);
  try {
    await store.pg.transaction(async sql => {
      // A deletion takes the conversation row before it purges: the insert waits for it and then finds nothing to write to.
      const [conversationRow] = await sql`SELECT tenant_id FROM management_conversations
        WHERE id=${conversation} AND principal_id=${principal} AND deleted_at IS NULL FOR SHARE`;
      if (!conversationRow) return fail(404, 'conversation_not_found');
      // What is stored is counted under one lock, so uploads that arrive together cannot pass the limits together.
      await sql`SELECT pg_advisory_xact_lock(hashtextextended(${'management-resources'}, 0))`;
      const [stored] = await sql`SELECT
        COALESCE((SELECT sum(bytes) FROM management_resources WHERE conversation_id=${conversation} AND message_id IS NULL),0)::bigint AS conversation,
        COALESCE((SELECT sum(bytes) FROM management_resources WHERE principal_id=${principal} AND message_id IS NULL),0)::bigint AS principal,
        COALESCE((SELECT sum(bytes) FROM management_resources),0)::bigint AS total`;
      const over = Number(stored?.conversation ?? 0) + data.length > conversationUnboundLimit ? 'conversation'
        : Number(stored?.principal ?? 0) + data.length > principalUnboundLimit ? 'principal'
        : Number(stored?.total ?? 0) + data.length > storedLimit ? 'stored' : null;
      if (over) return fail(413, 'attachment_quota_exceeded', undefined, { reason: over });
      await sql`INSERT INTO management_resources(id,conversation_id,principal_id,tenant_id,origin,kind,filename,mime,bytes,sha256,state,metadata,expires_at)
        VALUES(${id},${conversation},${principal},${String(conversationRow.tenant_id ?? '')},'user_upload','image',${filename},${mime},${data.length},${sha256(data)},'ready','{}'::jsonb,now()+interval '24 hours')`;
    });
  } catch (error) {
    try { removeResourceFile(store, id); } catch { /* Best-effort cleanup of the file no row points at. */ }
    throw error;
  }
  return { resource_id: id, kind: 'image', mime, filename, bytes: data.length, state: 'ready' };
}

/** The resource row a person may read: theirs, in a conversation that is not deleted, and not an expired upload. */
async function ownedResource(sql: Queryable, principal: string, id: string, lock = ''): Promise<Row | undefined> {
  // The expiry is judged by the clock that wrote it, the database's.
  const [row] = await sql`SELECT r.* FROM management_resources r JOIN management_conversations c ON c.id=r.conversation_id
    WHERE r.id=${id} AND r.principal_id=${principal} AND c.deleted_at IS NULL
      AND (r.message_id IS NOT NULL OR r.expires_at > now())${lock ? sql.unsafe(lock) : sql``}`;
  return row;
}

/** The bytes of a resource its owner may read, with the type its bytes carry. */
export async function readResourceBytes(store: Store, principal: string, id: string): Promise<{ data: Buffer; mime: string; name: string; inline: boolean }> {
  const row = await ownedResource(store.pg.sql, principal, id);
  if (!row) return fail(404, 'attachment_not_found');
  const data = readResource(store, id);
  if (!data || sha256(data) !== String(row.sha256)) return fail(409, 'attachment_integrity');
  const mime = detectedImageMime(data) ?? String(row.mime);
  return { data, mime, name: String(row.filename), inline: imageMimes.has(mime) };
}

/** Removes an upload that was never sent; a bound resource goes with its message and its conversation. */
export async function deleteResource(store: Store, principal: string, id: string): Promise<void> {
  const removed = await store.pg.transaction(async sql => {
    const row = await ownedResource(sql, principal, id, ' FOR UPDATE OF r');
    if (!row) return fail(404, 'attachment_not_found');
    if (row.message_id) return fail(409, 'attachment_bound');
    return (await sql`DELETE FROM management_resources WHERE id=${id} AND message_id IS NULL RETURNING id`).map(row => String(row.id));
  });
  if (removed.length) removeResourceFiles(store, removed);
}

/**
 * Binds the resources a message names to that message, in the message's own transaction: only what the person uploaded
 * for this conversation, only what no message bound yet, and at most 8 images and 30 MiB in all. A refusal rolls the
 * message back with it.
 */
export async function bindResources(sql: Queryable, principal: string, conversation: string, message: string, ids: readonly string[]): Promise<void> {
  const unique = [...new Set(ids)];
  if (!unique.length) return;
  if (unique.length > messageImageLimit) return fail(400, 'attachment_too_many');
  // Locked in id order, so two messages binding overlapping sets cannot deadlock.
  const rows = await sql`SELECT id,principal_id,conversation_id,message_id,state,bytes,(message_id IS NULL AND expires_at<=now()) AS expired
    FROM management_resources WHERE id=ANY(${unique}::text[]) ORDER BY id FOR UPDATE`;
  if (rows.length !== unique.length) return fail(404, 'attachment_not_found');
  let bytes = 0;
  for (const row of rows) {
    // An upload the sweep has not reached yet but whose time is over is gone as far as a reader is concerned.
    if (String(row.principal_id) !== principal || String(row.conversation_id) !== conversation || row.state !== 'ready' || row.expired) return fail(404, 'attachment_not_found');
    if (row.message_id) return fail(409, 'attachment_already_bound');
    bytes += Number(row.bytes);
  }
  if (bytes > messageBytesLimit) return fail(400, 'attachment_too_many');
  await sql`UPDATE management_resources SET message_id=${message},updated_at=now() WHERE id=ANY(${unique}::text[]) AND message_id IS NULL`;
}

/** Whether the conversation holds an image a turn may show its model. */
export async function hasBoundResources(sql: Queryable, conversation: string, principal: string): Promise<boolean> {
  return (await sql`SELECT 1 FROM management_resources WHERE conversation_id=${conversation} AND principal_id=${principal} AND message_id IS NOT NULL LIMIT 1`).length > 0;
}

/** What a message binds, for the console and for the model: the id, the display name, the type and the size. */
export async function attachmentsOf(sql: Queryable, messageIds: readonly string[]): Promise<Map<string, Json[]>> {
  const result = new Map<string, Json[]>();
  if (!messageIds.length) return result;
  const rows = await sql`SELECT id,message_id,filename,mime,bytes FROM management_resources WHERE message_id=ANY(${[...messageIds]}::text[]) ORDER BY created_at,id`;
  for (const row of rows) {
    const key = String(row.message_id), list = result.get(key) ?? [];
    list.push({ resource_id: String(row.id), name: String(row.filename), mime: String(row.mime), bytes: Number(row.bytes) });
    result.set(key, list);
  }
  return result;
}

/** A message of a history read with its parsed input and, when it has any, the images it binds. */
export function withAttachments(message: Row, attachments: Map<string, Json[]>): Row {
  const list = attachments.get(String(message.id));
  return { ...message, input: JSON.parse(String(message.input)), ...(list?.length ? { attachments: list } : {}) };
}

/**
 * Sweeps what the console leaves behind: uploads that were never sent and are past their expiry (rows and sealed files),
 * and files no row points at any more. A file it cannot remove is counted, never raised to the caller.
 */
export async function sweepExpiredManagementResources(store: Store, now?: number): Promise<{ count: number; bytes: number; failed: number }> {
  const result = { count: 0, bytes: 0, failed: 0 };
  if (store.isClosed) return result;
  // A row is due by the clock that wrote its expiry, the database's; a caller that passes a time is taken at its word.
  const due = now === undefined ? store.pg.sql`now()` : store.pg.sql`${new Date(now)}`;
  for (let batch = 0; batch < 50; batch++) {
    // The delete takes only what is still unbound, so an upload bound between the read and the delete stays with its message.
    const removed = await store.pg.sql`DELETE FROM management_resources WHERE id IN (
        SELECT id FROM management_resources WHERE message_id IS NULL AND expires_at<=${due} ORDER BY expires_at LIMIT 200)
      AND message_id IS NULL RETURNING id,bytes`;
    if (!removed.length) break;
    const files = removeResourceFiles(store, removed.map(row => String(row.id)));
    result.count += removed.length; result.bytes += removed.reduce((sum, row) => sum + Number(row.bytes), 0); result.failed += files.failed;
    if (removed.length < 200) break;
  }
  // Files of uploads whose row never landed, and temporary files of a write that died: older than the grace, so no write in
  // flight is touched.
  const root = resolve(store.managementResourcesDir);
  if (!existsSync(root)) return result;
  let shards;
  try { shards = readdirSync(root, { withFileTypes: true }); }
  catch (error) { result.failed++; console.error('[management-resources] orphan sweep failed reading root:', error); return result; }
  const cutoff = (now ?? Date.now()) - orphanGraceMs, candidates: { path: string; id?: string; size: number }[] = [], shardDirs: string[] = [];
  for (const shard of shards) {
    if (!shard.isDirectory() || !/^[a-zA-Z0-9_-]{2}$/.test(shard.name)) continue;
    const shardDir = join(root, shard.name);
    shardDirs.push(shardDir);
    let entries;
    try { entries = readdirSync(shardDir, { withFileTypes: true }); }
    catch (error) { result.failed++; console.error('[management-resources] orphan sweep failed reading shard ' + shard.name + ':', error); continue; }
    for (const entry of entries) {
      const path = join(shardDir, entry.name);
      const match = /^([a-zA-Z0-9_-]{2,120})\.enc$/.exec(entry.name), temporary = /^[a-zA-Z0-9_-]{2,120}\.enc\.[a-f0-9]{12}\.tmp$/.test(entry.name);
      if (!match && !temporary) continue;
      let stat;
      try { stat = lstatSync(path); } catch (error) { result.failed++; console.error('[management-resources] orphan sweep stat failed:', error); continue; }
      if (!stat.isFile() || stat.mtimeMs >= cutoff) continue;
      candidates.push({ path, ...(match ? { id: match[1]! } : {}), size: stat.size });
    }
  }
  const ids = candidates.flatMap(candidate => candidate.id ? [candidate.id] : []);
  const kept = new Set(ids.length ? (await store.pg.sql`SELECT id FROM management_resources WHERE id=ANY(${ids}::text[])`).map(row => String(row.id)) : []);
  for (const { path, id, size } of candidates) {
    if (id && kept.has(id)) continue;
    try { rmSync(path, { force: true }); result.count++; result.bytes += size; }
    catch (error) { result.failed++; console.error('[management-resources] orphan sweep remove failed:', error); }
  }
  for (const shardDir of shardDirs) try { rmdirSync(shardDir); } catch { /* Non-empty shard stays. */ }
  return result;
}

export const attachmentTools = [
  fn('view_management_image', 'Send an image the person attached to a message of this conversation to this turn\'s model. The request context\'s attachments list gives each image\'s resource_id and name; a history round\'s attachments list gives the ones of an earlier message. Requires a model that supports image input: never claim to have seen the image when the model does not support images or the request is rejected. Never invent a resource_id and never accept a path or a URL.',
    { resource_id: { type: 'string', description: 'Opaque resource_id from the request context\'s attachments; never a path, a URL or a host file.' } }, ['resource_id']),
];
export const attachmentToolNames = new Set(attachmentTools.map(tool => tool.function.name));

/**
 * The images a console turn may send to its model: one tool, whose result carries the image the way view_workspace_image
 * does. Only what the person bound to a message of this conversation can be read, and the bytes never enter a tool
 * receipt, an event or a trajectory.
 */
export class ManagementAttachmentTurn {
  private readonly images: { resource: string; name: string; mime: string; size: number; data: Buffer }[] = [];
  constructor(private readonly store: Store, private readonly conversation: string, private readonly principal: string,
    private readonly guard: () => void | Promise<void>, private readonly imageInput: () => boolean) {}

  async execute(name: string, args: Json): Promise<Json> {
    const tool = attachmentTools.find(entry => entry.function.name === name);
    if (!tool) return fail(403, 'tool_not_allowed');
    fields(args, Object.keys(tool.function.parameters.properties));
    await this.guard();
    const id = text(args.resource_id, 120);
    const [row] = await this.store.pg.sql`SELECT * FROM management_resources
      WHERE id=${id} AND conversation_id=${this.conversation} AND principal_id=${this.principal} AND message_id IS NOT NULL AND state='ready'`;
    await this.guard();
    if (!row) return { error: 'attachment_not_found', resource_id: id };
    const facts = { resource_id: id, name: String(row.filename), mime: String(row.mime), size: Number(row.bytes) };
    if (!this.imageInput()) {
      return { ...facts, error: 'model_image_input_unsupported',
        detail: 'The configured model is marked as not supporting image input (image_input=false). Do not claim to have inspected this image. Tell the user that the current model cannot view images directly and that an administrator can switch to an image-capable model or update image_input in model capabilities.' };
    }
    const data = readResource(this.store, id);
    if (!data || sha256(data) !== String(row.sha256)) return { ...facts, error: 'attachment_integrity' };
    const mime = detectedImageMime(data);
    if (!mime || !imageMimes.has(mime)) return { ...facts, error: 'attachment_unsupported_type' };
    const maxRaw = Math.floor((imageRequestLimit - 64 * 1024) * 3 / 4);
    if (data.length > maxRaw) {
      return { ...facts, error: 'image_input_too_large',
        reason: `Raw image size (${data.length} bytes) exceeds the single-request image payload limit (${imageRequestLimit} bytes after base64 encoding).` };
    }
    if (this.images.length >= maxPendingImages) {
      return { ...facts, error: 'management_image_batch_limit',
        detail: `At most ${maxPendingImages} images can be queued for a single model request. Inspect the already queued images first, then inspect the remaining image(s) in the next step.` };
    }
    this.images.push({ resource: id, name: facts.name, mime, size: data.length, data });
    return { ...facts, mime, size: data.length, image_input: 'next_model_request' };
  }

  /** Extracts a queued image for the harness tool call; the receipt keeps only what the tool returned. */
  takeToolImages(name: string, observation: unknown): ToolImageBlock[] {
    if (name !== 'view_management_image' || !observation || typeof observation !== 'object') return [];
    const queued = observation as Record<string, unknown>;
    if (queued.image_input !== 'next_model_request') return [];
    const index = this.images.findIndex(image => image.resource === queued.resource_id);
    if (index < 0) return [];
    const [image] = this.images.splice(index, 1);
    return [{ type: 'image', mimeType: image!.mime, data: image!.data.toString('base64'), bytes: image!.size, resource_id: image!.resource, name: image!.name }];
  }
}
