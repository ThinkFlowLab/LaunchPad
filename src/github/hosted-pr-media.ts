import { randomBytes } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { digest, fail } from '../core/security.js';
import { installationExecutionDenied } from '../installations/archive.js';
import { deploymentOrigin, publicOrigin, verifiedOrigin } from '../onboarding/public-url.js';
import type { Store } from '../storage/database.js';

const prefix = '/pr-media/';
const tokenPattern = /^[a-f0-9]{64}$/;
const mimeTypes = new Map([
  ['png', 'image/png'], ['jpg', 'image/jpeg'], ['gif', 'image/gif'], ['webp', 'image/webp'],
  ['mp4', 'video/mp4'], ['webm', 'video/webm'],
]);

export const hostedMediaType = (format: string) => mimeTypes.get(format);
export const invokesHostedMedia = (target: string) => /^\/pr-media(?:[/?]|$)/.test(target);

export type HostedPullRequestMedia = { origin: string; tokens: Record<string, string> };

export function hostedMediaOrigin(store: Store): string | undefined {
  try { return publicOrigin(verifiedOrigin(store) || deploymentOrigin(process.env)); } catch { return undefined; }
}

/** Store a hash of the bearer token and reuse the immutable byte snapshot. No HTTP input can select its path. */
export async function registerHostedMedia(
  store: Store,
  repositoryId: string,
  blobHash: string,
  format: string,
  bytes: number,
  uploader?: { userId: string; tokenId: string; uploadedAt?: Date },
): Promise<string> {
  const token = randomBytes(32).toString('hex');
  if (uploader) {
    await store.pg.sql`INSERT INTO hosted_pr_media
      (token_hash, repository_id, blob_hash, format, bytes, uploader_user_id, uploader_token_id, uploaded_at)
      VALUES (${digest(token)}, ${repositoryId}, ${blobHash}, ${format}, ${bytes}, ${uploader.userId}, ${uploader.tokenId}, ${uploader.uploadedAt ?? new Date()})`;
  } else {
    await store.pg.sql`INSERT INTO hosted_pr_media (token_hash, repository_id, blob_hash, format, bytes)
      VALUES (${digest(token)}, ${repositoryId}, ${blobHash}, ${format}, ${bytes})`;
  }
  return token;
}

export function hostedMediaUrl(hosted: HostedPullRequestMedia | undefined, asset: string): string | undefined {
  const token = hosted?.tokens?.[asset];
  return hosted && typeof token === 'string' && tokenPattern.test(token) ? hosted.origin + prefix + token : undefined;
}

export interface HostedMediaRecord {
  bytes: Buffer;
  mime: string;
  format: string;
  size: number;
  repository_id: string;
}

async function loadHostedMedia(store: Store, token: string, repositoryId?: string): Promise<HostedMediaRecord | null> {
  if (!tokenPattern.test(token)) return null;
  const sql = store.pg.sql;
  const [row] = await sql`SELECT m.*, r.account_id FROM hosted_pr_media m
    JOIN repositories r ON r.id=m.repository_id
    JOIN trajectory_blobs b ON b.repository_id=m.repository_id AND b.sha256=m.blob_hash
    WHERE m.token_hash=${digest(token)} ${repositoryId === undefined ? sql`` : sql`AND m.repository_id=${repositoryId}`}`;
  const mime = row && hostedMediaType(String(row.format));
  if (!row || !mime || await installationExecutionDenied(store, String(row.account_id), String(row.repository_id))) return null;
  let bytes: Buffer;
  try {
    const saved = store.trajectories.getBlob(String(row.blob_hash));
    if (typeof saved !== 'string') return null;
    bytes = Buffer.from(saved, 'base64');
  } catch { return null; }
  if (bytes.length !== row.bytes) return null;
  return { bytes, mime, format: String(row.format), size: bytes.length, repository_id: String(row.repository_id) };
}

/** Matches a relative /pr-media/<token> path or an absolute URL on this deployment's configured public origin. */
export function parseHostedMediaUrl(store: Store, rawUrl: string): { matched: false } | { matched: true; token: string } | { matched: true; invalid: true } {
  if (typeof rawUrl !== 'string' || !rawUrl) return { matched: false };
  if (rawUrl === '/pr-media' || rawUrl.startsWith('/pr-media/') || rawUrl.startsWith('/pr-media?')) {
    const token = rawUrl.startsWith(prefix) ? rawUrl.slice(prefix.length) : '';
    return tokenPattern.test(token) ? { matched: true, token } : { matched: true, invalid: true };
  }
  const origin = hostedMediaOrigin(store);
  if (!origin) return { matched: false };
  let parsed: URL;
  try { parsed = new URL(rawUrl); } catch { return { matched: false }; }
  if (parsed.origin !== origin) return { matched: false };
  if (rawUrl.startsWith(origin + prefix)) {
    const token = rawUrl.slice((origin + prefix).length);
    return tokenPattern.test(token) ? { matched: true, token } : { matched: true, invalid: true };
  }
  if (parsed.pathname === '/pr-media' || parsed.pathname.startsWith(prefix)) {
    return { matched: true, invalid: true };
  }
  return { matched: false };
}

/** Control-plane local direct lookup scoped strictly to the current task's repository. */
export async function readHostedMediaForRepository(store: Store, repositoryId: string, token: string): Promise<HostedMediaRecord | null> {
  return await loadHostedMedia(store, token, repositoryId);
}

export async function serveHostedMedia(store: Store, req: IncomingMessage, res: ServerResponse): Promise<void> {
  // Match the raw request before URL normalization so alternate spellings and dot segments never reach lookup.
  const token = req.url?.slice(prefix.length) ?? '';
  if (!['GET', 'HEAD'].includes(req.method ?? '') || !req.url?.startsWith(prefix) || !tokenPattern.test(token))
    return fail(404, 'hosted_media_not_found');
  const record = await loadHostedMedia(store, token);
  if (!record) return fail(404, 'hosted_media_not_found');
  res.writeHead(200, {
    'Content-Type': record.mime,
    'Content-Length': record.bytes.length,
    'Cache-Control': 'private, no-store',
    'Referrer-Policy': 'no-referrer',
    'X-Content-Type-Options': 'nosniff',
    ...(record.mime.startsWith('video/') ? { 'Content-Disposition': `attachment; filename="recording.${record.format}"` } : {}),
  });
  res.end(req.method === 'HEAD' ? undefined : record.bytes);
}
