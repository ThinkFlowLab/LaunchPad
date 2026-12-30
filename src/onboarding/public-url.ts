import https from 'node:https';
import { isIP } from 'node:net';
import { onboardingObject } from './settings.js';
import { lookup } from 'node:dns/promises';
import { fail, text } from '../core/security.js';
import type { Store } from '../storage/database.js';

// One business listener serves every path below; on the public origin they share a host but are not interchangeable.
export const loginCallbackPath = '/auth/github/callback', setupPath = '/onboarding/github/setup', registrationPath = '/onboarding/github/callback';

/** The public HTTPS origin the wizard verified for this instance, if any. */
export function verifiedOrigin(store: Store): string | undefined {
  const origin = onboardingObject(store, 'public')?.origin;
  return typeof origin === 'string' && origin ? origin : undefined;
}

export interface SavedOriginRecord {
  origin: string;
  checked_at: string | null;
}

/** The independent public board origin saved in global settings, if any. */
export function savedBoardOriginRecord(store: Store): SavedOriginRecord | null {
  const parsed = store.settings.get('public_board.origin') as { origin?: unknown; checked_at?: unknown } | null | undefined;
  if (!parsed || typeof parsed !== 'object') return null;
  try {
    const origin = typeof parsed?.origin === 'string' ? parsed.origin.trim() : '';
    if (!origin) return null;
    const url = new URL(origin);
    const loopback = url.protocol === 'http:' && ['localhost', '127.0.0.1'].includes(url.hostname);
    if ((url.protocol !== 'https:' && !loopback) || url.username || url.password || url.pathname !== '/' || url.search || url.hash) {
      return null;
    }
    return {
      origin: url.origin,
      checked_at: typeof parsed?.checked_at === 'string' && parsed.checked_at ? parsed.checked_at : null,
    };
  } catch {
    return null;
  }
}

/** Normalize a URL origin's hostname for strict cross-host comparison (case-insensitive, without trailing dot). */
export function originHostname(origin: string): string {
  return new URL(origin).hostname.toLowerCase().replace(/\.$/, '');
}

/** True when two origins resolve to the same hostname (cookies and Host routing are hostname-scoped). */
export function sameOriginHostname(a: string | undefined, b: string | undefined): boolean {
  if (!a || !b) return false;
  try {
    return originHostname(a) === originHostname(b);
  } catch {
    return false;
  }
}

/** Parse an HTTP Host header strictly into normalized host and hostname, or null if malformed. */
export function parseHostHeader(raw: string | undefined): { host: string; hostname: string } | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed || /[\s/\\@\x00-\x1f]/.test(trimmed)) return null;
  try {
    const url = new URL(`http://${trimmed}`);
    if (url.username || url.password || url.pathname !== '/' || url.search || url.hash || !url.hostname) return null;
    return {
      host: url.host.toLowerCase(),
      hostname: url.hostname.toLowerCase().replace(/\.$/, ''),
    };
  } catch {
    return null;
  }
}

/** True when an incoming request's Host header targets the same hostname as `origin`. */
export function hostMatchesOrigin(hostHeader: string | undefined, origin: string | undefined): boolean {
  if (!origin) return false;
  const parsed = parseHostHeader(hostHeader);
  if (!parsed) return false;
  try {
    return parsed.hostname === originHostname(origin);
  } catch {
    return false;
  }
}

function parseDeploymentOriginValue(name: string, raw: string | undefined): string | undefined {
  const value = raw?.trim();
  if (!value) return undefined;
  let url: URL;
  try { url = new URL(value); } catch { throw new Error(`${name} must be an origin such as https://bot.example.com`); }
  // The same rule as the GitHub login callback: HTTPS, or plain HTTP only on this machine for local testing.
  const loopback = url.protocol === 'http:' && ['localhost', '127.0.0.1'].includes(url.hostname);
  if (url.protocol !== 'https:' && !loopback || url.username || url.password || url.pathname !== '/' || url.search || url.hash)
    throw new Error(`${name} must be an HTTPS origin such as https://bot.example.com (http only for localhost or 127.0.0.1), without a path, query or credentials`);
  return url.origin;
}

/**
 * The deployment's own origin: BOT_PUBLIC_ORIGIN, or the deprecated BOT_ADMIN_ORIGIN it replaces. A malformed value or two
 * different values stop startup, because this origin anchors the Origin check and the OAuth callback.
 */
export function deploymentOrigin(env: Record<string, string | undefined>, warn: (message: string) => void = () => {}): string | undefined {
  const current = parseDeploymentOriginValue('BOT_PUBLIC_ORIGIN', env.BOT_PUBLIC_ORIGIN);
  const legacy = parseDeploymentOriginValue('BOT_ADMIN_ORIGIN', env.BOT_ADMIN_ORIGIN);
  if (current && legacy && current !== legacy) throw new Error('BOT_PUBLIC_ORIGIN and the deprecated BOT_ADMIN_ORIGIN differ; keep only BOT_PUBLIC_ORIGIN');
  if (legacy) warn('BOT_ADMIN_ORIGIN is deprecated: the console and webhooks now share one origin; set BOT_PUBLIC_ORIGIN instead');
  return current || legacy;
}

/**
 * Optional dedicated public-board origin (BOT_PUBLIC_BOARD_ORIGIN). Must use a distinct hostname from the console
 * origin so browser sessions and cookies are strictly isolated across origins.
 */
export function deploymentBoardOrigin(env: Record<string, string | undefined>, consoleOrigin?: string): string | undefined {
  const boardOrigin = parseDeploymentOriginValue('BOT_PUBLIC_BOARD_ORIGIN', env.BOT_PUBLIC_BOARD_ORIGIN);
  if (boardOrigin && consoleOrigin && sameOriginHostname(boardOrigin, consoleOrigin)) {
    throw new Error('BOT_PUBLIC_BOARD_ORIGIN must use a different hostname from BOT_PUBLIC_ORIGIN');
  }
  return boardOrigin;
}

export function publicAddress(address: string): boolean {
  if (isIP(address) === 4) {
    const [a, b] = address.split('.').map(Number);
    return !(a === 0 || a === 10 || a === 127 || a === 169 && b === 254 || a === 172 && b! >= 16 && b! <= 31
      || a === 192 && (b === 168 || b === 0) || a === 100 && b! >= 64 && b! <= 127 || a! >= 224 || a === 198 && (b === 18 || b === 19));
  }
  // Permit globally routed IPv6 only; mapped/compatible IPv4, loopback and local/link-local ranges are excluded.
  return isIP(address) === 6 && /^[23]/i.test(address) && !/^2001:(?:db8|0:|2:)/i.test(address) && !/^2002:/i.test(address);
}
export function publicOrigin(value: unknown): string {
  try {
    const url = new URL(text(value, 2048));
    if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash || url.pathname !== '/' || !url.hostname.includes('.') || url.hostname.endsWith('.localhost')) throw new Error();
    return url.origin;
  } catch { return fail(400, 'public_https_origin_required'); }
}
// Resolve and pin every connection; a registered address must not be an SSRF route into the control plane.
export async function probeGet(url: string): Promise<{ status: number; body: string }> {
  const target = new URL(url), addresses = await lookup(target.hostname, { all: true });
  if (!addresses.length || addresses.some(row => !publicAddress(row.address))) return fail(400, 'public_address_required');
  return new Promise((resolve, reject) => {
    const req = https.get(target, { timeout: 10000, headers:{'User-Agent':'department-bot-address-check','Cache-Control':'no-cache'}, lookup: ((_host: string, options: any, callback: any) => {
      const row = addresses[0]!; callback(null, options?.all ? [row] : row.address, row.family);
    }) as any }, response => {
      let body = ''; response.on('data', chunk => { body += chunk.toString(); if (body.length > 65536) req.destroy(new Error('probe_response_too_large')); });
      response.on('end', () => resolve({ status: response.statusCode || 502, body })); response.on('error', reject);
    });
    req.on('timeout', () => req.destroy(new Error('probe_timeout'))); req.on('error', reject);
  });
}
