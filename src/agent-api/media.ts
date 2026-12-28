import { fail, type Json } from '../core/security.js';
import { registeredRedactor } from '../core/redaction.js';
import { authorize } from '../identity/authorization.js';
import { installationExecutionDenied } from '../installations/archive.js';
import { hostedMediaOrigin, registerHostedMedia } from '../github/hosted-pr-media.js';
import { detectHostedMediaFormat, isVideoFormat } from '../github/media-format.js';
import { assertMediaRedacted } from '../github/pull-request-media.js';
import type { Store } from '../storage/database.js';
import type { AuthenticatedAgentToken } from './tokens.js';

export const AGENT_MEDIA_UPLOAD_LIMITS = {
  max_bytes: 5 * 1024 * 1024,
  hourly_images: 180,
  daily_bytes: 1024 * 1024 * 1024,
} as const;

export const AGENT_MEDIA_UPLOAD_FORMATS = ['png', 'jpg', 'gif', 'webp'] as const;

export interface MediaUploadPreflight {
  projectId: string;
  origin: string;
  userId: string;
  tokenId: string;
}

export interface MediaUploadResult {
  url: string;
  markdown: string;
  format: string;
  bytes: number;
}

function requireTasksScope(auth: AuthenticatedAgentToken): void {
  if (!auth.token.scopes.includes('tasks')) {
    return fail(403, 'token_scope_forbidden', 'scopes', {
      required_scope: 'tasks',
      granted_scopes: auth.token.scopes,
    });
  }
}

async function readQuota(store: Store, userId: string): Promise<{ hourlyImages: number; dailyBytes: number }> {
  const [row] = await store.pg.sql`
    SELECT
      (SELECT count(*)::int FROM hosted_pr_media
        WHERE uploader_user_id = ${userId} AND uploaded_at >= now() - interval '1 hour') AS hourly_images,
      (SELECT COALESCE(sum(bytes), 0)::bigint FROM hosted_pr_media
        WHERE uploader_user_id = ${userId} AND uploaded_at >= now() - interval '24 hours') AS daily_bytes`;
  return {
    hourlyImages: Number(row?.hourly_images ?? 0),
    dailyBytes: Number(row?.daily_bytes ?? 0),
  };
}

function enforceQuota(quota: { hourlyImages: number; dailyBytes: number }, additionalBytes = 0): void {
  if (quota.hourlyImages >= AGENT_MEDIA_UPLOAD_LIMITS.hourly_images) {
    return fail(429, 'media_upload_hourly_limit', undefined, {
      window: '1h',
      limit_images: AGENT_MEDIA_UPLOAD_LIMITS.hourly_images,
      used_images: quota.hourlyImages,
    });
  }
  if (
    quota.dailyBytes >= AGENT_MEDIA_UPLOAD_LIMITS.daily_bytes
    || quota.dailyBytes + additionalBytes > AGENT_MEDIA_UPLOAD_LIMITS.daily_bytes
  ) {
    return fail(429, 'media_upload_daily_limit', undefined, {
      window: '24h',
      limit_bytes: AGENT_MEDIA_UPLOAD_LIMITS.daily_bytes,
      used_bytes: quota.dailyBytes,
      requested_bytes: additionalBytes,
    });
  }
}

/**
 * Runs every authorization, project, installation, public-origin and quota check before the HTTP layer reads a raw
 * request body (or before a unified tool decodes content_base64).
 */
export async function prepareMediaUpload(
  store: Store,
  auth: AuthenticatedAgentToken,
  projectId: string,
): Promise<MediaUploadPreflight> {
  requireTasksScope(auth);
  authorize(auth.actor, 'tasks.write', { project_id: projectId });
  const repository = store.directory.project(projectId);
  if (!repository) return fail(404, 'repository_not_found', 'project');
  if (await installationExecutionDenied(store, repository.account_id, projectId)) {
    return fail(403, 'media_upload_installation_unavailable');
  }
  const origin = hostedMediaOrigin(store);
  if (!origin) return fail(409, 'media_upload_origin_missing');
  enforceQuota(await readQuota(store, auth.user.id));
  return { projectId, origin, userId: auth.user.id, tokenId: auth.token.id };
}

export function decodeMediaBase64(value: unknown): Buffer {
  if (typeof value !== 'string' || !value) return fail(400, 'media_upload_invalid_base64');
  if (/\s/.test(value) || !/^[A-Za-z0-9+/]+={0,2}$/.test(value) || value.length % 4 === 1) {
    return fail(400, 'media_upload_invalid_base64');
  }
  if (value.includes('=') && value.length % 4 !== 0) return fail(400, 'media_upload_invalid_base64');
  const padding = value.endsWith('==') ? 2 : value.endsWith('=') ? 1 : 0;
  const decodedLength = Math.floor((value.length * 3) / 4) - padding;
  if (decodedLength > AGENT_MEDIA_UPLOAD_LIMITS.max_bytes) {
    return fail(413, 'payload_too_large', undefined, { max_bytes: AGENT_MEDIA_UPLOAD_LIMITS.max_bytes });
  }
  const bytes = Buffer.from(value, 'base64');
  if (!bytes.length) return fail(400, 'media_upload_invalid_base64');
  return bytes;
}

export async function storeMediaUpload(
  store: Store,
  auth: AuthenticatedAgentToken,
  preflight: MediaUploadPreflight,
  bytes: Buffer,
): Promise<MediaUploadResult & Json> {
  if (!bytes.length) {
    return fail(400, 'media_upload_invalid_format', undefined, {
      supported_formats: [...AGENT_MEDIA_UPLOAD_FORMATS],
    });
  }
  if (bytes.length > AGENT_MEDIA_UPLOAD_LIMITS.max_bytes) {
    return fail(413, 'payload_too_large', undefined, { max_bytes: AGENT_MEDIA_UPLOAD_LIMITS.max_bytes });
  }
  const format = detectHostedMediaFormat(bytes);
  if (!format || isVideoFormat(format)) {
    return fail(400, 'media_upload_invalid_format', undefined, {
      supported_formats: [...AGENT_MEDIA_UPLOAD_FORMATS],
    });
  }
  try {
    assertMediaRedacted(bytes, 'uploaded image', registeredRedactor(store));
  } catch (error) {
    if ((error as { code?: unknown })?.code === 'pull_request_media_invalid') {
      return fail(400, 'media_upload_credential_detected');
    }
    throw error;
  }

  // Re-check live token authority and the byte window after the body has arrived; no lock is needed because a small
  // concurrent overshoot is acceptable.
  authorize(auth.actor, 'tasks.write', { project_id: preflight.projectId });
  enforceQuota(await readQuota(store, preflight.userId), bytes.length);

  const stored = await store.trajectories.putBlob(bytes.toString('base64'), preflight.projectId);
  const token = await store.pg.transaction(async () => {
    const issued = await registerHostedMedia(store, preflight.projectId, stored.$blob, format, bytes.length, {
      userId: preflight.userId,
      tokenId: preflight.tokenId,
    });
    // Audit only the uploader and project; never include the public link or random token.
    store.audit(preflight.userId, 'agent_media.upload', 'media_upload', preflight.projectId);
    return issued;
  });
  const url = `${preflight.origin}/pr-media/${token}`;
  return {
    url,
    markdown: `![image](${url})`,
    format,
    bytes: bytes.length,
  };
}
