import { spawn } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import type {
  AntigravityAccountContainerMetadata,
  SealedSubscriptionCredentials,
  SubscriptionModelOption,
  UsageBucket,
  UsageCredits,
  UsageGroup,
  UsageSnapshot,
} from './types.js';
import { ANTIGRAVITY_EFFORT_LEVELS } from './types.js';

export const ANTIGRAVITY_TOKEN_REL_PATH = 'antigravity-cli/antigravity-oauth-token';
export const ANTIGRAVITY_UNIFIED_TOKEN_REL_PATH = 'antigravity-cli/antigravity-oauth-token-unified';
export const ANTIGRAVITY_UNIFIED_SESSION_REL_PATH = 'antigravity-unified-session';

const ALLOWED_STORED_FILES = new Set([
  ANTIGRAVITY_TOKEN_REL_PATH,
  ANTIGRAVITY_UNIFIED_TOKEN_REL_PATH,
  ANTIGRAVITY_UNIFIED_SESSION_REL_PATH,
]);

const EFFORT_SET = new Set<string>(ANTIGRAVITY_EFFORT_LEVELS);

/** Extracts the Google OAuth authorization URL printed by `agy --no-server login --no-browser`. */
export function extractOAuthUrl(text: string): string | null {
  const clean = text.replace(/\x1b\[[0-9;]*[A-Za-z]/g, '');
  const googleMatch = clean.match(/https:\/\/accounts\.google\.com\/[^\s"'<>]+/i);
  if (googleMatch) return googleMatch[0].replace(/[),.;]+$/, '');
  const genericMatch = clean.match(/https:\/\/[^\s"'<>]*(?:oauth|authorize|auth)[^\s"'<>]*/i);
  if (genericMatch) return genericMatch[0].replace(/[),.;]+$/, '');
  return null;
}

/** Validates and normalizes the authorization code or full callback URL pasted by an administrator. */
export function normalizeAuthCodeInput(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 4096) return null;
  if (/[\x00-\x1f\x7f]/.test(trimmed)) return null;
  return trimmed;
}

function parseIsoTime(value: unknown): string | null {
  if (typeof value !== 'string' || !value.trim()) return null;
  const ts = Date.parse(value.trim());
  if (!Number.isFinite(ts) || ts <= 0) return null;
  return new Date(ts).toISOString();
}

function parseEmailFromJwt(idToken: string | undefined): string | null {
  if (!idToken || typeof idToken !== 'string') return null;
  const parts = idToken.split('.');
  if (parts.length < 2) return null;
  try {
    const payload = JSON.parse(Buffer.from(parts[1]!, 'base64url').toString('utf8'));
    if (typeof payload?.email === 'string' && payload.email.includes('@')) {
      return payload.email.trim();
    }
  } catch {}
  return null;
}

function extractTokenFields(parsed: any): {
  access_token: string;
  refresh_token: string;
  token_type: string;
  expiry: string | null;
  auth_method: string;
  id_token?: string;
  id_token_email?: string;
  project_id?: string;
  region?: string;
  user_tier?: string;
  unified?: boolean;
} {
  const nested = parsed?.token && typeof parsed.token === 'object' ? parsed.token : null;
  const accessToken = typeof nested?.access_token === 'string' && nested.access_token
    ? nested.access_token
    : typeof parsed?.access_token === 'string'
      ? parsed.access_token
      : '';
  const refreshToken = typeof nested?.refresh_token === 'string' && nested.refresh_token
    ? nested.refresh_token
    : typeof parsed?.refresh_token === 'string'
      ? parsed.refresh_token
      : '';
  const tokenType = typeof nested?.token_type === 'string' && nested.token_type
    ? nested.token_type
    : typeof parsed?.token_type === 'string' && parsed.token_type
      ? parsed.token_type
      : 'Bearer';
  const expiry = parseIsoTime(nested?.expiry ?? parsed?.expiry);
  const authMethod = typeof parsed?.auth_method === 'string' && parsed.auth_method.trim()
    ? parsed.auth_method.trim()
    : 'consumer';
  const idToken = typeof parsed?.id_token === 'string' && parsed.id_token ? parsed.id_token : undefined;
  const idTokenEmail = typeof parsed?.id_token_email === 'string' && parsed.id_token_email.trim()
    ? parsed.id_token_email.trim()
    : parseEmailFromJwt(idToken) ?? undefined;
  const projectId = typeof parsed?.project_id === 'string' && parsed.project_id.trim()
    ? parsed.project_id.trim()
    : undefined;
  const region = typeof parsed?.region === 'string' && parsed.region.trim()
    ? parsed.region.trim()
    : undefined;
  const userTier = typeof parsed?.user_tier === 'string' && parsed.user_tier.trim()
    ? parsed.user_tier.trim()
    : undefined;
  const unified = typeof parsed?.unified === 'boolean' ? parsed.unified : undefined;
  return {
    access_token: accessToken,
    refresh_token: refreshToken,
    token_type: tokenType,
    expiry,
    auth_method: authMethod,
    ...(idToken ? { id_token: idToken } : {}),
    ...(idTokenEmail ? { id_token_email: idTokenEmail } : {}),
    ...(projectId ? { project_id: projectId } : {}),
    ...(region ? { region } : {}),
    ...(userTier ? { user_tier: userTier } : {}),
    ...(unified !== undefined ? { unified } : {}),
  };
}

/**
 * Reads Antigravity CLI OAuth token files from an isolated temporary `HOME` directory
 * (`.gemini/antigravity-cli/antigravity-oauth-token`, unified variants) into our sealed credential structure.
 */
export function parseAntigravityTokenDir(homeDir: string): SealedSubscriptionCredentials | null {
  const geminiDir = join(homeDir, '.gemini');
  const files: Record<string, string> = {};
  for (const rel of ALLOWED_STORED_FILES) {
    const full = join(geminiDir, rel);
    if (!existsSync(full)) continue;
    try {
      files[rel] = readFileSync(full, 'utf8');
    } catch {}
  }

  const preferUnified = Object.hasOwn(files, ANTIGRAVITY_UNIFIED_SESSION_REL_PATH)
    && Object.hasOwn(files, ANTIGRAVITY_UNIFIED_TOKEN_REL_PATH);
  const candidates = preferUnified
    ? [ANTIGRAVITY_UNIFIED_TOKEN_REL_PATH, ANTIGRAVITY_TOKEN_REL_PATH]
    : [ANTIGRAVITY_TOKEN_REL_PATH, ANTIGRAVITY_UNIFIED_TOKEN_REL_PATH];

  let chosen: ReturnType<typeof extractTokenFields> | null = null;
  for (const rel of candidates) {
    const raw = files[rel];
    if (!raw) continue;
    try {
      const parsed = JSON.parse(raw);
      const fields = extractTokenFields(parsed);
      if (fields.access_token || fields.refresh_token) {
        chosen = fields;
        break;
      }
    } catch {}
  }
  if (!chosen) return null;
  return {
    version: 1,
    ...chosen,
    files,
  };
}

/**
 * Materializes sealed Antigravity CLI credentials into a private `0700` temporary `HOME` directory on the control plane
 * so `agy` can natively execute refresh / `usage --json` / `models`. Always deleted immediately after subprocess exit.
 */
export function writeAntigravityTokenDir(homeDir: string, creds: SealedSubscriptionCredentials): void {
  const geminiDir = join(homeDir, '.gemini');
  mkdirSync(join(geminiDir, 'antigravity-cli'), { recursive: true, mode: 0o700 });
  chmodSync(geminiDir, 0o700);
  chmodSync(join(geminiDir, 'antigravity-cli'), 0o700);

  let wroteTokenFile = false;
  if (creds.files && typeof creds.files === 'object') {
    for (const [rel, content] of Object.entries(creds.files)) {
      if (!ALLOWED_STORED_FILES.has(rel) || typeof content !== 'string') continue;
      const dest = resolve(geminiDir, rel);
      mkdirSync(dirname(dest), { recursive: true, mode: 0o700 });
      writeFileSync(dest, content, { mode: 0o600 });
      chmodSync(dest, 0o600);
      if (rel === ANTIGRAVITY_TOKEN_REL_PATH || rel === ANTIGRAVITY_UNIFIED_TOKEN_REL_PATH) {
        wroteTokenFile = true;
      }
    }
  }

  if (!wroteTokenFile) {
    const synthesized = {
      token: {
        access_token: creds.access_token,
        token_type: creds.token_type || 'Bearer',
        refresh_token: creds.refresh_token || '',
        ...(creds.expiry ? { expiry: creds.expiry } : {}),
      },
      auth_method: creds.auth_method || 'consumer',
      ...(creds.id_token ? { id_token: creds.id_token } : {}),
      ...(creds.id_token_email ? { id_token_email: creds.id_token_email } : {}),
      ...(creds.project_id ? { project_id: creds.project_id } : {}),
      ...(creds.region ? { region: creds.region } : {}),
      ...(creds.user_tier ? { user_tier: creds.user_tier } : {}),
      ...(creds.unified === true ? { unified: true } : {}),
    };
    const dest = join(geminiDir, ANTIGRAVITY_TOKEN_REL_PATH);
    writeFileSync(dest, JSON.stringify(synthesized), { mode: 0o600 });
    chmodSync(dest, 0o600);
  }
}

/**
 * Builds the zero-secret placeholder `antigravity-oauth-token` written inside project computer containers.
 * Real OAuth tokens never enter containers; `access_token` carries the short-lived `rrt_...` run token which
 * the control-plane UDS relay swaps for a live refreshed Google OAuth Bearer token.
 * Note: intentionally omits `unified: true` and keeps `refresh_token: ""` so `agy acp` never attempts local refresh.
 */
export function buildAntigravityPlaceholderToken(
  runToken: string,
  meta?: Partial<AntigravityAccountContainerMetadata> | null,
): Record<string, unknown> {
  return {
    token: {
      access_token: runToken,
      token_type: 'Bearer',
      refresh_token: '',
      expiry: '2099-01-01T00:00:00Z',
    },
    auth_method: meta?.auth_method?.trim() || 'consumer',
    id_token_email: meta?.email?.trim() || 'launchpad@local',
    ...(meta?.project_id?.trim() ? { project_id: meta.project_id.trim() } : {}),
    ...(meta?.region?.trim() ? { region: meta.region.trim() } : {}),
    ...(meta?.user_tier?.trim() ? { user_tier: meta.user_tier.trim() } : {}),
  };
}

function classifyBucketWindow(raw: string): UsageBucket['window'] {
  const lower = raw.toLowerCase();
  if (/5\s*h|5\s*-?\s*hour|five|5小时/.test(lower)) return '5h';
  if (/week|7\s*d|每周|周/.test(lower)) return 'weekly';
  if (/day|24\s*h|daily|每日|天/.test(lower)) return 'daily';
  return 'other';
}

function clampFraction(val: unknown): number | null {
  if (typeof val !== 'number' || !Number.isFinite(val)) return null;
  const clamped = Math.max(0, Math.min(1, val));
  return Math.round(clamped * 10000) / 10000;
}

function normalizeBucket(raw: any, index: number): UsageBucket | null {
  if (!raw || typeof raw !== 'object') return null;
  const rawWindow = String(
    raw.window ?? raw.refresh_window_label ?? raw.refreshWindowLabel ?? raw.name ?? raw.label ?? raw.display_name ?? raw.displayName ?? '',
  ).trim();
  const windowKind = classifyBucketWindow(rawWindow);
  const label = String(
    raw.display_name ?? raw.displayName ?? raw.name ?? raw.label ?? raw.refresh_window_label ?? raw.refreshWindowLabel ?? raw.window ?? `额度桶 ${index + 1}`,
  ).trim();
  const frac = clampFraction(raw.remaining_fraction ?? raw.remainingFraction);
  let remainingPercent: number | null = null;
  if (frac !== null) {
    remainingPercent = Math.round(frac * 1000) / 10;
  } else if (typeof (raw.remaining_percent ?? raw.remainingPercent ?? raw.remaining_percentage) === 'number' && Number.isFinite(raw.remaining_percent ?? raw.remainingPercent ?? raw.remaining_percentage)) {
    const rawPct = Number(raw.remaining_percent ?? raw.remainingPercent ?? raw.remaining_percentage);
    remainingPercent = Math.max(0, Math.min(100, Math.round(rawPct * 10) / 10));
  } else if (typeof raw.used_percentage === 'number' && Number.isFinite(raw.used_percentage)) {
    remainingPercent = Math.max(0, Math.min(100, Math.round((100 - raw.used_percentage) * 10) / 10));
  }
  const rawAmount = raw.remaining_amount ?? raw.remainingAmount;
  const remainingAmount = typeof rawAmount === 'number' && Number.isFinite(rawAmount) ? rawAmount : null;
  const resetTime = parseIsoTime(raw.reset_time ?? raw.resetTime);
  const disabled = raw.disabled === true;
  return {
    ...(typeof raw.id === 'string' && raw.id ? { id: raw.id } : {}),
    label,
    window: windowKind,
    remaining_fraction: frac ?? (remainingPercent !== null ? Math.round((remainingPercent / 100) * 10000) / 10000 : null),
    remaining_percent: remainingPercent,
    remaining_amount: remainingAmount,
    reset_time: resetTime,
    ...(disabled ? { disabled: true } : {}),
  };
}

function normalizeCredits(raw: any): UsageCredits | null {
  if (!raw || typeof raw !== 'object') return null;
  const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : null);
  const balance = num(raw.balance ?? raw.total_remaining ?? raw.totalRemaining ?? raw.remaining);
  const remaining = num(raw.remaining ?? raw.total_remaining ?? raw.totalRemaining ?? raw.balance);
  const unit = typeof raw.unit === 'string' && raw.unit.trim() ? raw.unit.trim()
    : typeof raw.currency === 'string' && raw.currency.trim() ? raw.currency.trim() : null;
  const overageEnabled = typeof raw.overage_enabled === 'boolean' ? raw.overage_enabled
    : typeof raw.overageEnabled === 'boolean' ? raw.overageEnabled : null;
  const summary = typeof raw.summary === 'string' && raw.summary.trim() ? raw.summary.trim()
    : typeof raw.label === 'string' && raw.label.trim() ? raw.label.trim() : null;
  if (balance === null && remaining === null && overageEnabled === null && !summary) return null;
  return { balance, remaining, unit, overage_enabled: overageEnabled, summary };
}

/**
 * Parses JSON output from `agy --no-server usage --json` into a normalized `UsageSnapshot`.
 * Real `agy` 1.6.7 wraps quota data under `command.data` (while top-level `usage` holds session token counters).
 * Unrecognized payloads throw instead of masquerading as "plan has no quota buckets".
 */
export function parseAntigravityUsageJson(stdout: string, checkedAt = new Date().toISOString()): UsageSnapshot {
  const clean = stdout.replace(/\x1b\[[0-9;]*[A-Za-z]/g, '').trim();
  if (!clean) {
    throw new Error('empty_usage_json');
  }
  let parsed: any;
  try {
    parsed = JSON.parse(clean);
  } catch {
    // Handle possible trailing/leading non-JSON lines by extracting the outermost JSON object.
    const first = clean.indexOf('{');
    const last = clean.lastIndexOf('}');
    if (first >= 0 && last > first) {
      parsed = JSON.parse(clean.slice(first, last + 1));
    } else {
      throw new Error('invalid_usage_json');
    }
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('invalid_usage_json');
  }
  if (typeof parsed.status === 'string') {
    const upper = parsed.status.trim().toUpperCase();
    if (upper && upper !== 'SUCCESS' && upper !== 'OK') {
      throw new Error(`usage_command_failed:${upper}`);
    }
  }

  const commandObj = parsed.command && typeof parsed.command === 'object' ? parsed.command : null;
  const commandData = commandObj?.data && typeof commandObj.data === 'object' ? commandObj.data : null;
  const isTokenCounterUsage = parsed.usage && typeof parsed.usage === 'object'
    && !Array.isArray(parsed.usage.groups) && !Array.isArray(parsed.usage.buckets) && !parsed.usage.credits
    && ('input_tokens' in parsed.usage || 'output_tokens' in parsed.usage || 'total_tokens' in parsed.usage);

  const root = commandData
    ?? (parsed.quota && typeof parsed.quota === 'object' ? parsed.quota : null)
    ?? (parsed.usage && typeof parsed.usage === 'object' && !isTokenCounterUsage ? parsed.usage : null)
    ?? parsed;

  const isUsageCommandEnvelope = commandObj?.name === 'usage' && commandData !== null;
  const hasQuotaShape = isUsageCommandEnvelope
    || Array.isArray(root?.groups)
    || Array.isArray(root?.buckets)
    || Boolean(root?.credits && typeof root.credits === 'object')
    || typeof root?.supported === 'boolean';
  if (!hasQuotaShape) {
    throw new Error('unrecognized_usage_payload');
  }

  const rawGroups = Array.isArray(root?.groups) ? root.groups : [];
  const groups: UsageGroup[] = [];
  for (const g of rawGroups) {
    if (!g || typeof g !== 'object') continue;
    const displayName = String(g.display_name ?? g.displayName ?? g.name ?? g.label ?? '').trim();
    const description = typeof g.description === 'string' && g.description.trim() ? g.description.trim() : null;
    const rawBuckets = Array.isArray(g.buckets)
      ? g.buckets
      : Array.isArray(g.quotaBuckets)
        ? g.quotaBuckets
        : Array.isArray(g.quota_buckets)
          ? g.quota_buckets
          : [];
    const buckets: UsageBucket[] = [];
    for (let i = 0; i < rawBuckets.length; i++) {
      const b = normalizeBucket(rawBuckets[i], i);
      if (b) buckets.push(b);
    }
    if (displayName || buckets.length) {
      groups.push({
        display_name: displayName || '默认模型组',
        description,
        buckets,
      });
    }
  }

  // Fallback when an older or flatter schema returns top-level `buckets` without `groups`.
  if (!groups.length && Array.isArray(root?.buckets) && root.buckets.length) {
    const buckets = root.buckets
      .map((b: any, i: number) => normalizeBucket(b, i))
      .filter((b: UsageBucket | null): b is UsageBucket => b !== null);
    if (buckets.length) {
      groups.push({ display_name: '订阅额度', description: null, buckets });
    }
  }

  const planRaw = root?.plan ?? root?.plan_name ?? root?.planName ?? root?.plan_tier ?? root?.planTier ?? root?.tier
    ?? parsed?.plan ?? parsed?.plan_tier ?? parsed?.tier;
  const plan = typeof planRaw === 'string' && planRaw.trim()
    ? planRaw.trim()
    : typeof planRaw?.name === 'string' && planRaw.name.trim()
      ? planRaw.name.trim()
      : null;

  const credits = normalizeCredits(root?.credits ?? parsed?.credits);
  const noteRaw = root?.note ?? root?.message ?? parsed?.note ?? parsed?.message;
  const note = typeof noteRaw === 'string' && noteRaw.trim() ? noteRaw.trim().slice(0, 500) : null;

  return {
    supported: groups.length > 0,
    plan,
    groups,
    credits,
    note: note ?? (groups.length === 0 ? '当前订阅计划未提供按模型组划分的 5 小时/每周额度明细（例如企业版或按量计费账号）。' : null),
    checked_at: checkedAt,
  };
}

function normalizeEfforts(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of raw) {
    const rawVal = typeof item === 'string' ? item : typeof (item as any)?.id === 'string' ? (item as any).id : typeof (item as any)?.value === 'string' ? (item as any).value : '';
    const v = rawVal.trim().toLowerCase();
    const mapped = v === 'extra' ? 'xhigh' : v;
    if (EFFORT_SET.has(mapped) && !seen.has(mapped)) {
      seen.add(mapped);
      out.push(mapped);
    }
  }
  return out;
}

/**
 * Parses output from `agy --no-server models` (tab-separated `<id>\t<display name>` in real `agy` 1.6.7,
 * plus structured JSON if emitted) into a deduplicated list of selectable models.
 */
export function parseAntigravityModelsOutput(stdout: string): SubscriptionModelOption[] {
  const clean = stdout.replace(/\x1b\[[0-9;]*[A-Za-z]/g, '').trim();
  if (!clean) return [];

  // 1. JSON format (if future CLI emits structured JSON)
  if (clean.startsWith('{') || clean.startsWith('[')) {
    try {
      const parsed = JSON.parse(clean);
      const list = Array.isArray(parsed)
        ? parsed
        : Array.isArray(parsed?.models)
          ? parsed.models
          : parsed?.models && typeof parsed.models === 'object'
            ? Object.entries(parsed.models).map(([id, v]: [string, any]) => ({ id, ...(v && typeof v === 'object' ? v : {}) }))
            : [];
      const out: SubscriptionModelOption[] = [];
      const seen = new Set<string>();
      for (const item of list) {
        const id = String(item?.id ?? item?.model ?? item?.name ?? '').trim();
        if (!id || seen.has(id)) continue;
        seen.add(id);
        const displayName = String(item?.display_name ?? item?.displayName ?? item?.label ?? item?.name ?? id).trim();
        const efforts = normalizeEfforts(
          item?.efforts ?? item?.supportedEfforts ?? item?.supported_efforts ?? item?.thinking_levels ?? item?.thought_levels,
        );
        const rawDef = String(item?.default_effort ?? item?.defaultEffort ?? '').trim().toLowerCase();
        const defaultEffort = EFFORT_SET.has(rawDef) ? rawDef : null;
        out.push({
          id,
          display_name: displayName || id,
          efforts,
          default_effort: defaultEffort,
          ...(item?.recommended === true ? { recommended: true } : {}),
        });
      }
      if (out.length) return out;
    } catch {}
  }

  // 2. Plain text output from `agy --no-server models`
  // Real agy 1.6.7 emits `<model-id>\t<Display Name>` (one tab, no effort list).
  const out: SubscriptionModelOption[] = [];
  const seen = new Set<string>();
  const skipHeaderRe = /^(?:available models|fetching available models|third-party models|models|default|usage:|note:|-+|=+)$/i;
  const slugIdRe = /^[a-z0-9][a-z0-9._:/-]{0,120}$/i;
  for (const rawLine of clean.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || skipHeaderRe.test(line.replace(/:$/, ''))) continue;
    // Strip leading bullets / markers (`*`, `-`, `•`, `>`, `✓`).
    const stripped = line.replace(/^[*•\-–—>✓✔●○]+\s*/, '').trim();
    if (!stripped) continue;

    // Split on the first TAB before any heuristics so `<id>\t<Display Name (High)>` never misparses `(High)` as an ID.
    const tabIdx = stripped.indexOf('\t');
    if (tabIdx > 0) {
      const left = stripped.slice(0, tabIdx).trim();
      const rightRaw = stripped.slice(tabIdx + 1).trim();
      if (slugIdRe.test(left)) {
        if (seen.has(left)) continue;
        seen.add(left);
        const recommended = /\b(?:default|recommended)\b/i.test(rightRaw);
        const displayName = rightRaw.replace(/\s*[\[(](?:default|recommended|current)[\])]/gi, '').trim() || left;
        out.push({
          id: left,
          display_name: displayName,
          efforts: [],
          default_effort: null,
          ...(recommended ? { recommended: true } : {}),
        });
        continue;
      }
    }

    // Extract optional efforts parenthetical or tag like `efforts: low, high` or `(low, medium, high)`
    const effortsFound: string[] = [];
    const effortMatch = stripped.match(/(?:efforts?|thinking(?:\s+levels?)?)\s*[:=]\s*([a-z,\s|/]+)/i)
      ?? stripped.match(/\(((?:(?:none|low|medium|high|xhigh|extra|max)(?:\s*[,/|]\s*)?){2,})\)/i);
    if (effortMatch?.[1]) {
      for (const token of effortMatch[1].split(/[,/|\s]+/)) {
        const t = token.trim().toLowerCase();
        const mapped = t === 'extra' ? 'xhigh' : t;
        if (EFFORT_SET.has(mapped) && !effortsFound.includes(mapped)) effortsFound.push(mapped);
      }
    }

    const recommended = /\b(?:default|recommended)\b/i.test(stripped);
    const cleanedLine = stripped
      .replace(/\s*\((?:(?:none|low|medium|high|xhigh|extra|max)(?:\s*[,/|]\s*)?){2,}\)/gi, '')
      .replace(/\s*(?:efforts?|thinking(?:\s+levels?)?)\s*[:=]\s*[a-z,\s|/]+/gi, '')
      .replace(/\s*[\[(](?:default|recommended|current)[\])]/gi, '')
      .trim();

    // Try separating `<id>  <Display Name>`, `<id> - <Display Name>`, `<Display Name> (<slug-with-separator>)`, or single token
    let id = '';
    let displayName = '';
    const multiSpace = cleanedLine.match(/^([a-z0-9][a-z0-9._:/-]{1,120})\s{2,}(.+)$/i);
    const dashSep = cleanedLine.match(/^([a-z0-9][a-z0-9._:/-]{1,120})\s+[—–-]\s+(.+)$/i);
    // Only treat parenthesized text as a model ID when it contains a slug separator (`-`, `_`, `/`, `.`) so `(High)` is never taken as an ID.
    const parenId = cleanedLine.match(/^(.+?)\s+\(([a-z0-9]+(?:[._:/-][a-z0-9]+)+)\)$/i);
    const singleToken = cleanedLine.match(/^([a-z0-9][a-z0-9._:/-]{1,120})$/i);
    if (multiSpace) {
      id = multiSpace[1]!.trim();
      displayName = multiSpace[2]!.trim();
    } else if (dashSep) {
      id = dashSep[1]!.trim();
      displayName = dashSep[2]!.trim();
    } else if (parenId) {
      displayName = parenId[1]!.trim();
      id = parenId[2]!.trim();
    } else if (singleToken) {
      id = singleToken[1]!.trim();
      displayName = id;
    } else {
      continue;
    }
    if (!id || seen.has(id)) continue;
    seen.add(id);
    out.push({
      id,
      display_name: displayName || id,
      efforts: effortsFound,
      default_effort: null,
      ...(recommended ? { recommended: true } : {}),
    });
  }
  return out;
}

/**
 * Extracts selectable models from an ACP `configOptions` array returned by `session/new` or `session/set_config_option`.
 */
export function parseAntigravityAcpModelOptions(configOptions: unknown): {
  models: Array<{ id: string; display_name: string }>;
  currentModelId: string | null;
} {
  if (!Array.isArray(configOptions)) return { models: [], currentModelId: null };
  const modelOpt = configOptions.find(
    (entry: any) => entry && typeof entry === 'object' && (entry.id === 'model' || entry.category === 'model'),
  );
  if (!modelOpt || !Array.isArray(modelOpt.options)) return { models: [], currentModelId: null };
  const models: Array<{ id: string; display_name: string }> = [];
  const seen = new Set<string>();
  for (const opt of modelOpt.options) {
    const id = typeof opt?.value === 'string' ? opt.value.trim() : '';
    if (!id || seen.has(id)) continue;
    seen.add(id);
    const name = typeof opt?.name === 'string' && opt.name.trim() ? opt.name.trim() : id;
    models.push({ id, display_name: name });
  }
  const currentModelId = typeof modelOpt.currentValue === 'string' && modelOpt.currentValue.trim()
    ? modelOpt.currentValue.trim()
    : null;
  return { models, currentModelId };
}

/**
 * Extracts supported reasoning effort (`thought_level`) values and default from an ACP `configOptions` array.
 * Returns empty `efforts` when the active model does not expose a selectable `thought_level` option.
 */
export function parseAntigravityAcpThoughtLevel(configOptions: unknown): {
  efforts: string[];
  defaultEffort: string | null;
} {
  if (!Array.isArray(configOptions)) return { efforts: [], defaultEffort: null };
  const thoughtOpt = configOptions.find(
    (entry: any) => entry && typeof entry === 'object' && (entry.id === 'thought_level' || entry.category === 'thought_level'),
  );
  if (!thoughtOpt || !Array.isArray(thoughtOpt.options)) return { efforts: [], defaultEffort: null };
  const efforts = normalizeEfforts(thoughtOpt.options);
  const rawCurrent = typeof thoughtOpt.currentValue === 'string' ? thoughtOpt.currentValue.trim().toLowerCase() : '';
  const mappedCurrent = rawCurrent === 'extra' ? 'xhigh' : rawCurrent;
  const defaultEffort = EFFORT_SET.has(mappedCurrent) && efforts.includes(mappedCurrent) ? mappedCurrent : null;
  return { efforts, defaultEffort };
}

/**
 * Probes `agy acp --disable-telemetry` in an ephemeral control-plane home directory to obtain the real
 * ACP `configOptions` (`model` list and per-model `thought_level` options) without making any billable model turns.
 */
export async function probeAntigravityAcpModels(
  binary: string,
  homeDir: string,
  env: NodeJS.ProcessEnv,
  timeoutMs = 20_000,
  extraArgs: string[] = [],
): Promise<SubscriptionModelOption[] | null> {
  return new Promise(resolveProbe => {
    let child;
    try {
      child = spawn(binary, ['acp', '--disable-telemetry', ...extraArgs], {
        cwd: homeDir,
        env,
        windowsHide: true,
        stdio: ['pipe', 'pipe', 'pipe'],
      });
    } catch {
      resolveProbe(null);
      return;
    }

    let settled = false;
    let nextId = 1;
    let buffer = '';
    const pending = new Map<number, { resolve: (val: any) => void; reject: (err: Error) => void }>();

    const cleanup = (result: SubscriptionModelOption[] | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      for (const p of pending.values()) p.reject(new Error('acp_probe_closed'));
      pending.clear();
      try { child.kill('SIGTERM'); } catch {}
      setTimeout(() => { try { child.kill('SIGKILL'); } catch {} }, 1000).unref?.();
      resolveProbe(result);
    };

    const timer = setTimeout(() => cleanup(null), timeoutMs);
    timer.unref?.();

    const rpc = (method: string, params: Record<string, unknown>): Promise<any> => {
      const id = nextId++;
      return new Promise((res, rej) => {
        pending.set(id, { resolve: res, reject: rej });
        try {
          child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n', err => {
            if (err && pending.has(id)) {
              pending.delete(id);
              rej(err);
            }
          });
        } catch (err: any) {
          pending.delete(id);
          rej(err instanceof Error ? err : new Error(String(err)));
        }
      });
    };

    child.stdin.on('error', () => cleanup(null));
    child.stdout.on('data', chunk => {
      buffer += chunk.toString('utf8');
      let idx: number;
      while ((idx = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, idx).trim();
        buffer = buffer.slice(idx + 1);
        if (!line) continue;
        let msg: any;
        try { msg = JSON.parse(line); } catch { continue; }
        if (typeof msg?.id === 'number' && pending.has(msg.id)) {
          const entry = pending.get(msg.id)!;
          pending.delete(msg.id);
          if (msg.error) entry.reject(new Error(String(msg.error?.message || 'acp_rpc_error')));
          else entry.resolve(msg.result);
        }
      }
    });
    child.stderr.resume();
    child.once('error', () => cleanup(null));
    child.once('exit', () => cleanup(null));

    void (async () => {
      try {
        const init = await rpc('initialize', { protocolVersion: 1, clientCapabilities: {}, clientInfo: { name: 'launchpad', version: '1' } });
        const created = await rpc('session/new', { cwd: homeDir, mcpServers: [] });
        const sessionId = typeof created?.sessionId === 'string' ? created.sessionId : '';
        if (!sessionId) {
          cleanup(null);
          return;
        }
        const { models, currentModelId } = parseAntigravityAcpModelOptions(created?.configOptions);
        if (!models.length) {
          cleanup(null);
          return;
        }
        const initialThought = parseAntigravityAcpThoughtLevel(created?.configOptions);
        const byId = new Map<string, SubscriptionModelOption>();
        for (const m of models) {
          const isCurrent = currentModelId === m.id;
          byId.set(m.id, {
            id: m.id,
            display_name: m.display_name,
            efforts: isCurrent ? initialThought.efforts : [],
            default_effort: isCurrent ? initialThought.defaultEffort : null,
            ...(isCurrent ? { recommended: true } : {}),
          });
        }
        // Inspect thought_level configOptions for each remaining model (bounded to 25 models).
        for (const m of models.slice(0, 25)) {
          if (m.id === currentModelId) continue;
          try {
            const switched = await rpc('session/set_config_option', { sessionId, configId: 'model', value: m.id });
            const thought = parseAntigravityAcpThoughtLevel(switched?.configOptions);
            const entry = byId.get(m.id);
            if (entry) {
              entry.efforts = thought.efforts;
              entry.default_effort = thought.defaultEffort;
            }
          } catch {
            // Keep empty efforts if switching model fails.
          }
        }
        const supportsClose = Boolean(init?.agentCapabilities?.sessionCapabilities && Object.hasOwn(init.agentCapabilities.sessionCapabilities, 'close'));
        if (supportsClose) {
          await rpc('session/close', { sessionId }).catch(() => {});
        }
        cleanup([...byId.values()]);
      } catch {
        cleanup(null);
      }
    })();
  });
}
