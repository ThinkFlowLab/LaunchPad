import type { IncomingMessage } from 'node:http';
import { fail, object, type Json } from '../core/security.js';

// Drain the stream even after the limit. GitHub webhook ingestion needs the retained prefix and the truncation flag.
export async function readBody(req: IncomingMessage, limit: number): Promise<{ bytes: Buffer; complete: boolean }> {
  const chunks: Buffer[] = []; let size = 0, complete = true;
  for await (const chunk of req) {
    const bytes = Buffer.from(chunk), remaining = limit - size;
    if (bytes.length > remaining) complete = false;
    if (remaining > 0) { chunks.push(bytes.subarray(0, remaining)); size += Math.min(bytes.length, remaining); }
  }
  return { bytes: Buffer.concat(chunks), complete };
}

const MiB = 1024 * 1024;
const profilePath = '/api/me/profile';

export function jsonBodyLimit(method: string, path: string): number {
  if (path === profilePath) return 16 * 1024;

  // Notes and the Manager prompt have no separate JSON size limit.
  if (['PUT', 'POST'].includes(method) && /^\/api\/repositories\/[^/]+\/knowledge-files(?:\/[^/]+)?$/.test(path)) return Infinity;
  if (method === 'PUT' && (/^\/api\/repositories\/[^/]+\/notes\/[^/]+$/.test(path)
      || /^\/api\/repositories\/[^/]+\/manager$/.test(path))) return Infinity;

  if (method === 'PUT' && /^\/api\/repositories\/[^/]+\/board\/data$/.test(path)) return 16 * MiB;

  // An 8 MiB skill library can occupy up to 12 MiB of JSON with base64 assets.
  const skillWrite = (method === 'POST' && (/^\/api\/repositories\/[^/]+\/skills$/.test(path) || path === '/api/me/skills'))
    || (method === 'PUT' && (/^\/api\/repositories\/[^/]+\/skills\/[^/]+$/.test(path) || /^\/api\/me\/skills\/[^/]+$/.test(path)));
  const boardExtensionWrite = (method === 'PUT' && /^\/api\/repositories\/[^/]+\/board\/scripts$/.test(path))
    || (method === 'POST' && /^\/api\/repositories\/[^/]+\/board\/report-assets$/.test(path))
    || (method === 'POST' && /^\/api\/repositories\/[^/]+\/board\/extensions$/.test(path))
    || (method === 'PUT' && /^\/api\/repositories\/[^/]+\/board\/extensions\/[^/]+$/.test(path))
    || (method === 'POST' && /^\/api\/repositories\/[^/]+\/board\/extensions\/[^/]+\/runs$/.test(path))
    || (method === 'POST' && path === '/api/management/commands');
  if (skillWrite || boardExtensionWrite) return 12 * MiB;
  if (/^\/api\/repositories\/[^/]+\/secrets(?:\/.*)?$/.test(path)) return 8 * MiB;
  return MiB;
}

export async function readJsonInput(req: IncomingMessage, method: string, path: string): Promise<Json> {
  const profileRoute = path === profilePath;
  const allowEmptyDelete = method === 'DELETE' && (
    profileRoute
    || path.startsWith('/api/cli-subscriptions/')
    || /^\/api\/repositories\/[^/]+\/merge-queue\/entries\/[^/]+$/.test(path)
  );
  if (!req.headers['content-type']?.startsWith('application/json') && !allowEmptyDelete) fail(415, 'json_required');
  const raw = await readBody(req, jsonBodyLimit(method, path));
  if (!raw.complete) fail(413, profileRoute ? 'profile_payload_too_large' : 'payload_too_large');
  if (allowEmptyDelete && raw.bytes.length === 0) return {};
  let value: unknown;
  try { value = JSON.parse(raw.bytes.toString('utf8')); }
  catch { return fail(400, 'invalid_json'); }
  return object(value);
}
