import { createHash, randomBytes } from 'node:crypto';
import { isIP } from 'node:net';
import { isValidNodeId } from '../../runner/node-protocol.mjs';
import { repository, superAdmin, type Actor } from '../app/auth.js';
import { fail, fields, randomId, type Json } from '../core/security.js';
import { requireProjectConfigWrite } from './service.js';
import type { Row, Store } from '../storage/database.js';
import { clusterSql } from '../cluster/repo.js';
import { clusterView } from '../cluster/view.js';
import { sshTargetView } from './ssh-view.js';
import { probeSshConnection, testSshTarget } from './ssh-target-test.js';
import {
  checkRelayNodeAvailability,
  formatAuthorizedKeyLine,
  generateSshEd25519KeyPair,
  getStoreClusterHub,
  parseSshPrivateKeyInput,
  sshAccess,
  sshPublicKey,
} from './ssh-access.js';

const columns = 'id,owner_project,alias,host,port,username,host_key_sha256,auth,route,jump_id,relay_node,allowed_roles,allow_untrusted_pr,public_key,jump_host,jump_port,jump_username,jump_host_key_sha256,verified,verified_at';
const probeParameters = ['target_id', 'address', 'private_key', 'private_key_passphrase', 'jump_address', 'jump_private_key', 'jump_private_key_passphrase', 'reuse_target_key_for_jump', 'relay_node', 'draft_key_token'];
const saveParameters = ['alias', 'address', 'private_key', 'private_key_passphrase', 'jump_address', 'jump_private_key', 'jump_private_key_passphrase', 'reuse_target_key_for_jump', 'allow_untrusted_pr', 'probe_token', 'relay_node', 'regenerate_key', 'draft_key_token'];

const aliasPattern = /^[a-z0-9][a-z0-9.-]*$/;
const hostnamePattern = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)*[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i;
const usernamePattern = /^[a-z0-9_][a-z0-9_.@\\-]*$/i;
const portPattern = /^[1-9]\d{0,4}$/;
const idPattern = /^[a-f0-9]{48}$/;
const probeTokenPattern = /^spt_[A-Za-z0-9_-]{43}$/;
const draftKeyTokenPattern = /^skd_[A-Za-z0-9_-]{43}$/;

export interface ParsedSshAddress {
  username: string;
  host: string;
  port: number;
}

const digest = (value: string) => createHash('sha256').update(value).digest('hex');

/** Formats an SSH address as `username@host:port`, bracketing IPv6 literals. */
export function formatSshAddress(username: string, host: string, port: number): string {
  return `${username}@${host.includes(':') ? `[${host}]` : host}:${port}`;
}

/**
 * Parses a unified SSH address in `username@host[:port]` form (default port 22).
 * Supports IPv4, DNS hostnames, `[IPv6]` bracketed literals, and usernames containing `@` (splits on the last `@`).
 */
export function parseSshAddress(value: unknown, field: string): ParsedSshAddress {
  if (typeof value !== 'string') return fail(400, 'invalid_ssh_target', field);
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > 400 || /[\s\0]/.test(trimmed)) return fail(400, 'invalid_ssh_target', field);
  const at = trimmed.lastIndexOf('@');
  if (at <= 0 || at >= trimmed.length - 1) return fail(400, 'invalid_ssh_target', field);
  const username = trimmed.slice(0, at);
  if (username.length > 128 || !usernamePattern.test(username)) return fail(400, 'invalid_ssh_target', field);
  const hostPort = trimmed.slice(at + 1);
  let host: string;
  let port = 22;
  if (hostPort.startsWith('[')) {
    const close = hostPort.indexOf(']');
    if (close < 2) return fail(400, 'invalid_ssh_target', field);
    host = hostPort.slice(1, close);
    if (isIP(host) !== 6) return fail(400, 'invalid_ssh_target', field);
    const rest = hostPort.slice(close + 1);
    if (rest.length > 0) {
      if (!rest.startsWith(':')) return fail(400, 'invalid_ssh_target', field);
      const portText = rest.slice(1);
      if (!portPattern.test(portText)) return fail(400, 'invalid_ssh_target', field);
      port = Number(portText);
      if (!Number.isSafeInteger(port) || port < 1 || port > 65535) return fail(400, 'invalid_ssh_target', field);
    }
  } else {
    if (hostPort.includes('[') || hostPort.includes(']')) return fail(400, 'invalid_ssh_target', field);
    const parts = hostPort.split(':');
    if (parts.length > 2) return fail(400, 'invalid_ssh_target', field);
    host = parts[0]!;
    if (parts.length === 2) {
      const portText = parts[1]!;
      if (!portPattern.test(portText)) return fail(400, 'invalid_ssh_target', field);
      port = Number(portText);
      if (!Number.isSafeInteger(port) || port < 1 || port > 65535) return fail(400, 'invalid_ssh_target', field);
    }
    if (isIP(host) !== 4 && (host.length > 253 || !hostnamePattern.test(host))) {
      return fail(400, 'invalid_ssh_target', field);
    }
  }
  return { username, host, port };
}

function checkedAlias(value: unknown): string {
  if (typeof value !== 'string' || !value.length || value.length > 120 || !aliasPattern.test(value) || value.includes('..') || value.endsWith('.')) {
    return fail(400, 'invalid_ssh_target', 'alias');
  }
  return value;
}

function validatePassphrase(value: unknown, field: string): string | undefined {
  if (value === undefined || value === null || value === '') return undefined;
  if (typeof value !== 'string' || value.length > 4096 || value.includes('\0')) {
    return fail(400, 'invalid_ssh_target', field);
  }
  return value;
}

function validatePrivateKey(value: unknown, passphrase?: string, detail = 'private_key'): { privateKey: string; publicKey: string } {
  if (typeof value !== 'string') {
    return fail(400, 'invalid_ssh_credential', detail);
  }
  const parsed = parseSshPrivateKeyInput(value, passphrase);
  if (!parsed.ok) return fail(400, parsed.error, detail);
  return { privateKey: parsed.privateKey, publicKey: parsed.publicKey };
}

function openSealedSafely(store: Store, row: Row): { private_key?: string; jump_private_key?: string; key_source?: 'generated' | 'custom' } | null {
  try {
    const opened = store.secrets.open(String(row.sealed), 'ssh-target:' + row.id);
    return opened && typeof opened === 'object' ? opened : null;
  } catch {
    return null;
  }
}

function validateRelayNode(store: Store, value: unknown): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string') return fail(400, 'invalid_ssh_target', 'relay_node');
  const nodeId = value.trim();
  if (!nodeId) return null;
  if (!isValidNodeId(nodeId) || nodeId === 'local') {
    return fail(400, 'invalid_ssh_target', 'relay_node');
  }
  const node = clusterView(store).node(nodeId);
  if (!node) return fail(400, 'ssh_relay_not_found', 'relay_node');
  if (String(node.status) === 'revoked') return fail(400, 'ssh_relay_revoked', 'relay_node');
  return nodeId;
}

interface ProbeBinding {
  actorId: string;
  scope: string;
  targetId: string | null;
  host: string;
  port: number;
  username: string;
  publicKeyHash: string;
  jumpHost: string | null;
  jumpPort: number | null;
  jumpUsername: string | null;
  jumpPublicKeyHash: string | null;
  relayNode: string | null;
}

interface ProbeTicket extends ProbeBinding {
  hostKeySha256: string;
  hostKeyAlgorithm: string;
  jumpHostKeySha256: string | null;
  jumpHostKeyAlgorithm: string | null;
  expiresAt: number;
}

class ProbeTokenStore {
  ttlMs = 5 * 60_000;
  private readonly maxEntries = 512;
  private readonly tickets = new Map<string, ProbeTicket>();

  private sweep(now = Date.now()) {
    for (const [key, ticket] of this.tickets) {
      if (ticket.expiresAt <= now) this.tickets.delete(key);
    }
  }

  issue(ticket: Omit<ProbeTicket, 'expiresAt'>): string {
    const now = Date.now();
    this.sweep(now);
    while (this.tickets.size >= this.maxEntries) {
      const oldest = this.tickets.keys().next().value;
      if (!oldest) break;
      this.tickets.delete(oldest);
    }
    const token = 'spt_' + randomBytes(32).toString('base64url');
    this.tickets.set(digest(token), { ...ticket, expiresAt: now + this.ttlMs });
    return token;
  }

  verify(token: unknown, expected: ProbeBinding, consume: boolean): { ok: true; ticket: ProbeTicket } | { ok: false; error: 'ssh_probe_invalid' | 'ssh_probe_mismatch' } {
    if (typeof token !== 'string' || !probeTokenPattern.test(token)) return { ok: false, error: 'ssh_probe_invalid' };
    const key = digest(token);
    const ticket = this.tickets.get(key);
    if (!ticket) return { ok: false, error: 'ssh_probe_invalid' };
    if (ticket.expiresAt <= Date.now()) {
      this.tickets.delete(key);
      return { ok: false, error: 'ssh_probe_invalid' };
    }
    if (ticket.actorId !== expected.actorId || ticket.scope !== expected.scope) {
      return { ok: false, error: 'ssh_probe_invalid' };
    }
    const matches = ticket.targetId === expected.targetId
      && ticket.host === expected.host
      && ticket.port === expected.port
      && ticket.username === expected.username
      && ticket.publicKeyHash === expected.publicKeyHash
      && ticket.jumpHost === expected.jumpHost
      && ticket.jumpPort === expected.jumpPort
      && ticket.jumpUsername === expected.jumpUsername
      && ticket.jumpPublicKeyHash === expected.jumpPublicKeyHash
      && ticket.relayNode === expected.relayNode;
    if (!matches) return { ok: false, error: 'ssh_probe_mismatch' };
    if (consume) this.tickets.delete(key);
    return { ok: true, ticket };
  }

  clear() {
    this.tickets.clear();
  }
}

/** Short-lived single-use confirmation tickets issued by /probe and consumed by POST/PUT save. */
export const sshProbeTokens = new ProbeTokenStore();

interface SshKeyDraft {
  actorId: string;
  scope: string;
  privateKey: string;
  publicKey: string;
  expiresAt: number;
}

class SshKeyDraftStore {
  ttlMs = 60 * 60_000;
  private readonly maxEntries = 512;
  private readonly drafts = new Map<string, SshKeyDraft>();

  private sweep(now = Date.now()) {
    for (const [key, draft] of this.drafts) {
      if (draft.expiresAt <= now) this.drafts.delete(key);
    }
  }

  issue(actorId: string, scope: string): { token: string; privateKey: string; publicKey: string; expiresInSeconds: number } {
    const now = Date.now();
    this.sweep(now);
    while (this.drafts.size >= this.maxEntries) {
      const oldest = this.drafts.keys().next().value;
      if (!oldest) break;
      this.drafts.delete(oldest);
    }
    const pair = generateSshEd25519KeyPair();
    const token = 'skd_' + randomBytes(32).toString('base64url');
    this.drafts.set(digest(token), {
      actorId,
      scope,
      privateKey: pair.privateKey,
      publicKey: pair.publicKey,
      expiresAt: now + this.ttlMs,
    });
    return {
      token,
      privateKey: pair.privateKey,
      publicKey: pair.publicKey,
      expiresInSeconds: Math.max(1, Math.round(this.ttlMs / 1000)),
    };
  }

  verify(
    token: unknown,
    actorId: string,
    scope: string,
    consume: boolean,
  ): { ok: true; draft: SshKeyDraft } | { ok: false; error: 'ssh_draft_key_expired' } {
    if (typeof token !== 'string' || !draftKeyTokenPattern.test(token)) {
      return { ok: false, error: 'ssh_draft_key_expired' };
    }
    const key = digest(token);
    const draft = this.drafts.get(key);
    if (!draft) return { ok: false, error: 'ssh_draft_key_expired' };
    if (draft.expiresAt <= Date.now()) {
      this.drafts.delete(key);
      return { ok: false, error: 'ssh_draft_key_expired' };
    }
    if (draft.actorId !== actorId || draft.scope !== scope) {
      return { ok: false, error: 'ssh_draft_key_expired' };
    }
    if (consume) this.drafts.delete(key);
    return { ok: true, draft };
  }

  clear() {
    this.drafts.clear();
  }
}

/** Control-plane ephemeral draft Ed25519 keys shown during host creation so admins can install public keys before saving. */
export const sshKeyDrafts = new SshKeyDraftStore();

// The console's checks before a write read the in-memory view (src/projects/ssh-view.ts); the write checks again in
// PostgreSQL inside its transaction.
function rawTargets(store: Store, project: string | null): Row[] {
  const targets = sshTargetView(store);
  return targets.all().filter(row => project ? row.owner_project === project || targets.linked(String(row.id), project) : row.owner_project == null);
}
/** A target as the project (or, for null, the deployment) owns it. */
function ownedTarget(store: Store, id: string, project: string | null): Row | null {
  const row = sshTargetView(store).target(id);
  return row && (row.owner_project ?? null) === project ? row : null;
}

function projectTargetRow(store: Store, row: Row, isSuper: boolean): Record<string, unknown> {
  const verified = row.verified === 1 && row.auth === 'key';
  const legacyPassword = row.auth !== 'key';
  const hasJump = Boolean(row.jump_host);
  const relayId = typeof row.relay_node === 'string' && row.relay_node.trim() ? row.relay_node.trim() : null;
  const hasRelay = Boolean(relayId);
  if (!isSuper) {
    // Non-super-admin project views never expose real host IP/domain, port, username, jump topology or relay node IDs.
    return {
      id: row.id,
      owner_project: row.owner_project ?? null,
      alias: row.alias,
      has_jump: hasJump,
      has_relay: hasRelay,
      verified,
      verified_at: verified ? (row.verified_at ?? null) : null,
      legacy_password: legacyPassword,
      allow_untrusted_pr: Boolean(row.allow_untrusted_pr),
    };
  }
  const cred = row.auth === 'key' ? openSealedSafely(store, row) : null;
  let relayNodeName: string | null = null;
  let relayNodeStatus: string | null = null;
  let relayNodeConnected = false;
  let relayNodeDriver: string | null = null;
  if (relayId) {
    const node = clusterView(store).node(relayId);
    if (node) {
      const hub = getStoreClusterHub(store);
      const rawStatus = String(node.status || 'offline');
      relayNodeName = String(node.name || relayId);
      relayNodeDriver = String(node.driver || 'relay');
      relayNodeConnected = rawStatus !== 'revoked' && (hub ? hub.isNodeWsConnected(relayId) : rawStatus === 'online');
      relayNodeStatus = rawStatus === 'online' && hub && !relayNodeConnected ? 'offline' : rawStatus;
    } else {
      relayNodeName = relayId;
      relayNodeStatus = 'missing';
    }
  }
  const authorizedKey = row.auth === 'key' && typeof row.public_key === 'string' && row.public_key
    ? formatAuthorizedKeyLine(String(row.public_key), 'launchpad-' + String(row.alias))
    : null;
  const hostKeySha256 = typeof row.host_key_sha256 === 'string' && row.host_key_sha256.trim()
    ? String(row.host_key_sha256)
    : null;
  return {
    id: row.id,
    owner_project: row.owner_project ?? null,
    alias: row.alias,
    address: formatSshAddress(String(row.username), String(row.host), Number(row.port)),
    host: row.host,
    port: row.port,
    username: row.username,
    host_key_sha256: hostKeySha256,
    authorized_key: authorizedKey,
    jump_address: hasJump ? formatSshAddress(String(row.jump_username), String(row.jump_host), Number(row.jump_port)) : null,
    jump_host: row.jump_host ?? null,
    jump_port: row.jump_port ?? null,
    jump_username: row.jump_username ?? null,
    jump_host_key_sha256: row.jump_host_key_sha256 ?? null,
    has_jump: hasJump,
    has_jump_private_key: Boolean(hasJump && typeof cred?.jump_private_key === 'string' && cred.jump_private_key.length > 0),
    key_source: row.auth === 'key' ? (cred?.key_source === 'custom' ? 'custom' : 'generated') : null,
    auth: row.auth,
    verified,
    verified_at: verified ? (row.verified_at ?? null) : null,
    legacy_password: legacyPassword,
    allow_untrusted_pr: Boolean(row.allow_untrusted_pr),
    relay_node: relayId,
    has_relay: hasRelay,
    relay_node_name: relayNodeName,
    relay_node_status: relayNodeStatus,
    relay_node_connected: relayNodeConnected,
    relay_node_driver: relayNodeDriver,
  };
}

async function globalTargetBindings(store: Store): Promise<Map<string, Array<{ id: string; full_name: string }>>> {
  // By name without (ASCII) case, as SQLite's NOCASE ordered it.
  const rows = await store.pg.sql`SELECT * FROM (SELECT b.target_id, b.repository_id AS id,
      coalesce(r.full_name,
        (SELECT ir.full_name FROM installed_repositories ir WHERE ir.repository_id=b.repository_id ORDER BY ir.installed DESC, ir.synced_at DESC LIMIT 1),
        b.repository_id) AS full_name
    FROM ssh_target_projects b
    JOIN ssh_targets t ON t.id=b.target_id
    LEFT JOIN repositories r ON r.id=b.repository_id
    WHERE t.owner_project IS NULL) bound
    ORDER BY lower(full_name) COLLATE "C", id COLLATE "C"`;
  const map = new Map<string, Array<{ id: string; full_name: string }>>();
  for (const row of rows) {
    let list = map.get(row.target_id);
    if (!list) { list = []; map.set(row.target_id, list); }
    list.push({ id: String(row.id), full_name: String(row.full_name) });
  }
  return map;
}

function rejectPasswordInput(input: Json) {
  if ('password' in input || (input.auth !== undefined && input.auth !== 'key')) {
    return fail(400, 'ssh_password_not_supported');
  }
}

function resolveKeys(
  store: Store,
  input: Json,
  previous: Row | null,
  hasJump: boolean,
  allowAutoGenerate = false,
  draftKey: { privateKey: string; publicKey: string } | null = null,
) {
  if ('reuse_target_key_for_jump' in input && typeof input.reuse_target_key_for_jump !== 'boolean') {
    return fail(400, 'invalid_ssh_target', 'reuse_target_key_for_jump');
  }
  if ('regenerate_key' in input && typeof input.regenerate_key !== 'boolean') {
    return fail(400, 'invalid_ssh_target', 'regenerate_key');
  }
  const regenerateKey = input.regenerate_key === true;
  const reuseTargetForJump = input.reuse_target_key_for_jump === true || regenerateKey;
  const prevCred = previous && previous.auth === 'key' ? openSealedSafely(store, previous) : null;
  const prevHadSeparateJumpKey = Boolean(typeof prevCred?.jump_private_key === 'string' && prevCred.jump_private_key.length > 0);

  const hasNewTargetKey = typeof input.private_key === 'string' && input.private_key.length > 0;
  if ('private_key' in input && input.private_key !== undefined && input.private_key !== '' && typeof input.private_key !== 'string') {
    return fail(400, 'invalid_ssh_credential', 'private_key');
  }
  const targetPassphrase = validatePassphrase(input.private_key_passphrase, 'private_key_passphrase');
  const hasNewJumpKey = typeof input.jump_private_key === 'string' && input.jump_private_key.length > 0;
  if ('jump_private_key' in input && input.jump_private_key !== undefined && input.jump_private_key !== null && input.jump_private_key !== '' && typeof input.jump_private_key !== 'string') {
    return fail(400, 'invalid_ssh_credential', 'jump_private_key');
  }
  const jumpPassphrase = validatePassphrase(input.jump_private_key_passphrase, 'jump_private_key_passphrase');
  if (targetPassphrase && !hasNewTargetKey) {
    return fail(400, 'invalid_ssh_credential', 'private_key');
  }
  if (jumpPassphrase && !hasNewJumpKey) {
    return fail(400, 'invalid_ssh_credential', 'jump_private_key');
  }
  if (regenerateKey && (hasNewTargetKey || hasNewJumpKey || draftKey || targetPassphrase || jumpPassphrase)) {
    return fail(400, 'invalid_ssh_credential', 'private_key');
  }
  if (draftKey && (hasNewTargetKey || targetPassphrase)) {
    return fail(400, 'invalid_ssh_credential', 'private_key');
  }

  let targetKey: { privateKey: string; publicKey: string };
  let generatedKey = false;
  let keySource: 'generated' | 'custom';
  if (hasNewTargetKey) {
    targetKey = validatePrivateKey(input.private_key, targetPassphrase, 'private_key');
    keySource = 'custom';
  } else if (draftKey) {
    targetKey = draftKey;
    generatedKey = true;
    keySource = 'generated';
  } else if (regenerateKey) {
    targetKey = generateSshEd25519KeyPair();
    generatedKey = true;
    keySource = 'generated';
  } else if (previous && previous.auth === 'key' && typeof prevCred?.private_key === 'string' && prevCred.private_key.length > 0) {
    targetKey = validatePrivateKey(prevCred.private_key, undefined, 'private_key');
    keySource = prevCred.key_source === 'custom' ? 'custom' : 'generated';
  } else if (allowAutoGenerate) {
    targetKey = generateSshEd25519KeyPair();
    generatedKey = true;
    keySource = 'generated';
  } else {
    return fail(400, 'ssh_credential_required');
  }

  const targetKeyReplaced = hasNewTargetKey || generatedKey;
  if (!hasJump) {
    if (hasNewJumpKey) return fail(400, 'invalid_ssh_target', 'jump_private_key');
    return {
      targetKey,
      newTargetKey: targetKeyReplaced,
      generatedKey,
      keySource,
      jumpKey: null as { privateKey: string; publicKey: string } | null,
      separateJumpKey: null as string | null,
      jumpKeyChanged: prevHadSeparateJumpKey,
      prevHadSeparateJumpKey,
    };
  }
  if (hasNewJumpKey && reuseTargetForJump) {
    return fail(400, 'invalid_ssh_credential', 'jump_private_key');
  }
  if (hasNewJumpKey) {
    const validated = validatePrivateKey(input.jump_private_key, jumpPassphrase, 'jump_private_key');
    return {
      targetKey,
      newTargetKey: targetKeyReplaced,
      generatedKey,
      keySource,
      jumpKey: validated,
      separateJumpKey: validated.privateKey,
      jumpKeyChanged: true,
      prevHadSeparateJumpKey,
    };
  }
  if (reuseTargetForJump) {
    return {
      targetKey,
      newTargetKey: targetKeyReplaced,
      generatedKey,
      keySource,
      jumpKey: targetKey,
      separateJumpKey: null,
      jumpKeyChanged: prevHadSeparateJumpKey,
      prevHadSeparateJumpKey,
    };
  }
  if (prevHadSeparateJumpKey) {
    const validated = validatePrivateKey(prevCred!.jump_private_key, undefined, 'jump_private_key');
    return {
      targetKey,
      newTargetKey: targetKeyReplaced,
      generatedKey,
      keySource,
      jumpKey: validated,
      separateJumpKey: validated.privateKey,
      jumpKeyChanged: false,
      prevHadSeparateJumpKey,
    };
  }
  return {
    targetKey,
    newTargetKey: targetKeyReplaced,
    generatedKey,
    keySource,
    jumpKey: targetKey,
    separateJumpKey: null,
    jumpKeyChanged: false,
    prevHadSeparateJumpKey,
  };
}

/** Host and network policy are managed by platform administrators, as for the project egress setting. */
export function sshTargetsApi(store: Store, user: Actor, method: string, url: URL, input: Json): Json | Promise<Json> | undefined {
  const match = /^\/api\/(?:repositories\/([1-9]\d{0,19})\/)?ssh-targets(?:\/(probe|key-draft)|\/([a-f0-9]{48})(?:\/(binding|test))?)?$/.exec(url.pathname);
  if (!match) return undefined;
  const [, projectId, topAction, id, action] = match;
  const project = projectId ?? null;
  if (project) {
    repository(store, user, project);
    requireProjectConfigWrite(user, project);
  }
  if (!project || method !== 'GET') superAdmin(user);

  if (!topAction && !id && method === 'GET') {
    const isSuper = user.role === 'super_admin';
    const list = rawTargets(store, project).map(row => projectTargetRow(store, row, isSuper));
    if (project) return { targets: list };
    return globalTargetBindings(store).then(bindings => ({ targets: list.map(row => ({ ...row, bound_projects: bindings.get(String(row.id)) ?? [] })) }));
  }

  if (topAction === 'key-draft') {
    if (method !== 'POST') return fail(405, 'method_not_allowed');
    fields(input, ['alias']);
    if ('alias' in input && input.alias !== undefined && input.alias !== null && typeof input.alias !== 'string') {
      return fail(400, 'invalid_ssh_target', 'alias');
    }
    const rawAlias = typeof input.alias === 'string' ? input.alias.trim().slice(0, 120) : '';
    const issued = sshKeyDrafts.issue(user.id, project ?? '');
    const comment = rawAlias ? 'launchpad-' + rawAlias : 'launchpad';
    const authorizedKey = formatAuthorizedKeyLine(issued.publicKey, comment);
    store.audit(user.id, 'ssh_target.key_draft.created', 'draft', project);
    return {
      draft_key_token: issued.token,
      public_key: issued.publicKey,
      authorized_key: authorizedKey,
      expires_in_seconds: issued.expiresInSeconds,
    };
  }

  if (topAction === 'probe') {
    if (method !== 'POST') return fail(405, 'method_not_allowed');
    rejectPasswordInput(input);
    fields(input, probeParameters);
    let targetId: string | null = null;
    let previous: Row | null = null;
    if (input.target_id !== undefined && input.target_id !== null && input.target_id !== '') {
      if (typeof input.target_id !== 'string' || !idPattern.test(input.target_id)) {
        return fail(400, 'invalid_ssh_target', 'target_id');
      }
      targetId = input.target_id;
      previous = ownedTarget(store, targetId, project);
      if (!previous) return fail(404, 'ssh_target_not_found');
    }
    const hasDraftKeyToken = input.draft_key_token !== undefined && input.draft_key_token !== null && input.draft_key_token !== '';
    let draftKey: { privateKey: string; publicKey: string } | null = null;
    if (hasDraftKeyToken) {
      if (typeof input.draft_key_token !== 'string' || targetId !== null) {
        return fail(400, 'invalid_ssh_target', 'draft_key_token');
      }
      const checked = sshKeyDrafts.verify(input.draft_key_token, user.id, project ?? '', false);
      if (!checked.ok) return fail(400, checked.error);
      draftKey = { privateKey: checked.draft.privateKey, publicKey: checked.draft.publicKey };
    }
    const targetAddr = parseSshAddress(input.address, 'address');
    const jumpAddr = input.jump_address === undefined || input.jump_address === null || (typeof input.jump_address === 'string' && !input.jump_address.trim())
      ? null
      : parseSshAddress(input.jump_address, 'jump_address');
    const relayNode = 'relay_node' in input
      ? validateRelayNode(store, input.relay_node)
      : (previous?.relay_node ? validateRelayNode(store, previous.relay_node) : null);
    const resolved = resolveKeys(store, input, previous, Boolean(jumpAddr), false, draftKey);
    if (sshTargetView(store).all().some(row => row.public_key === resolved.targetKey.publicKey && row.id !== targetId)) {
      return fail(409, 'ssh_key_reused');
    }
    return (async () => {
      let relayOption: { nodeId: string; openTunnel: (host: string, port: number, timeoutMs: number) => Promise<import('node:stream').Duplex> } | null = null;
      if (relayNode) {
        const relayCheck = checkRelayNodeAvailability(store, relayNode);
        if (!relayCheck.ok) {
          store.audit(user.id, 'ssh_target.probe.' + relayCheck.error, targetId ?? 'new', project);
          return { ok: false, error: relayCheck.error };
        }
        const hub = relayCheck.hub;
        relayOption = {
          nodeId: relayNode,
          openTunnel: (host, port, timeoutMs) => hub.openTcpTunnel(relayNode, { host, port, timeoutMs }),
        };
      }
      const checkAuth = () => {
        try { store.checkAuthorization(); return null; } catch { return 'ssh_target_denied' as const; }
      };
      const result = await probeSshConnection({
        host: targetAddr.host,
        port: targetAddr.port,
        username: targetAddr.username,
        privateKey: resolved.targetKey.privateKey,
        jump: jumpAddr && resolved.jumpKey ? {
          host: jumpAddr.host,
          port: jumpAddr.port,
          username: jumpAddr.username,
          privateKey: resolved.jumpKey.privateKey,
        } : null,
        relay: relayOption,
        checkAuth,
      });
      store.audit(user.id, 'ssh_target.probe.' + (result.ok ? 'ok' : result.error), targetId ?? 'new', project);
      if (!result.ok) return { ok: false, error: result.error };
      const probeToken = sshProbeTokens.issue({
        actorId: user.id,
        scope: project ?? '',
        targetId,
        host: targetAddr.host,
        port: targetAddr.port,
        username: targetAddr.username,
        publicKeyHash: digest(resolved.targetKey.publicKey),
        jumpHost: jumpAddr?.host ?? null,
        jumpPort: jumpAddr?.port ?? null,
        jumpUsername: jumpAddr?.username ?? null,
        jumpPublicKeyHash: resolved.jumpKey ? digest(resolved.jumpKey.publicKey) : null,
        relayNode,
        hostKeySha256: result.host_key_sha256,
        hostKeyAlgorithm: result.host_key_algorithm,
        jumpHostKeySha256: result.jump_host_key_sha256 ?? null,
        jumpHostKeyAlgorithm: result.jump_host_key_algorithm ?? null,
      });
      return {
        ok: true,
        probe_token: probeToken,
        expires_in_seconds: Math.round(sshProbeTokens.ttlMs / 1000),
        relay_node: relayNode,
        target: {
          address: formatSshAddress(targetAddr.username, targetAddr.host, targetAddr.port),
          host: targetAddr.host,
          port: targetAddr.port,
          username: targetAddr.username,
          host_key_sha256: result.host_key_sha256,
          host_key_algorithm: result.host_key_algorithm,
        },
        jump: jumpAddr ? {
          address: formatSshAddress(jumpAddr.username, jumpAddr.host, jumpAddr.port),
          host: jumpAddr.host,
          port: jumpAddr.port,
          username: jumpAddr.username,
          host_key_sha256: result.jump_host_key_sha256!,
          host_key_algorithm: result.jump_host_key_algorithm!,
        } : null,
      };
    })();
  }

  if (action === 'test' && id && method === 'POST') {
    fields(input, ['probe_token']);
    const hasConfirmToken = input.probe_token !== undefined && input.probe_token !== null && input.probe_token !== '';
    if (hasConfirmToken) {
      // The target is read and locked in PostgreSQL, so an edit committed meanwhile is seen and one sent now waits.
      return store.pg.transaction(async () => {
        const row = await clusterSql.get(store, `SELECT ${columns},sealed FROM ssh_targets WHERE id=? AND owner_project IS ? FOR UPDATE`, id, project);
        if (!row) return fail(404, 'ssh_target_not_found');
        if (row.auth !== 'key' || typeof row.public_key !== 'string' || !row.public_key) {
          return fail(400, 'ssh_password_not_supported');
        }
        const cred = openSealedSafely(store, row);
        const jumpPub = row.jump_host
          ? (typeof cred?.jump_private_key === 'string' && cred.jump_private_key
            ? sshPublicKey(cred.jump_private_key) ?? String(row.public_key)
            : String(row.public_key))
          : null;
        const binding: ProbeBinding = {
          actorId: user.id,
          scope: project ?? '',
          targetId: id,
          host: String(row.host),
          port: Number(row.port),
          username: String(row.username),
          publicKeyHash: digest(String(row.public_key)),
          jumpHost: row.jump_host ? String(row.jump_host) : null,
          jumpPort: row.jump_host ? Number(row.jump_port) : null,
          jumpUsername: row.jump_host ? String(row.jump_username) : null,
          jumpPublicKeyHash: jumpPub ? digest(jumpPub) : null,
          relayNode: typeof row.relay_node === 'string' && row.relay_node.trim() ? row.relay_node.trim() : null,
        };
        const consumed = sshProbeTokens.verify(input.probe_token, binding, true);
        if (!consumed.ok) return fail(400, consumed.error);
        const verifiedAt = new Date().toISOString();
        await clusterSql.run(store,
          'UPDATE ssh_targets SET host_key_sha256=?,jump_host_key_sha256=?,verified=1,verified_at=? WHERE id=?',
          consumed.ticket.hostKeySha256,
          consumed.ticket.jumpHostKeySha256,
          verifiedAt,
          id,
        );
        store.audit(user.id, 'ssh_target.test.verified', id, project);
        return {
          ok: true,
          verified: true,
          verified_at: verifiedAt,
          host_key_sha256: consumed.ticket.hostKeySha256,
          host_key_algorithm: consumed.ticket.hostKeyAlgorithm,
          ...(consumed.ticket.jumpHostKeySha256 ? {
            jump_host_key_sha256: consumed.ticket.jumpHostKeySha256,
            jump_host_key_algorithm: consumed.ticket.jumpHostKeyAlgorithm,
          } : {}),
        };
      });
    }
    return testSshTarget(store, user.id, id, project, {
      issueProbeToken: info => ({
        token: sshProbeTokens.issue({
          actorId: user.id,
          scope: project ?? '',
          targetId: info.targetId,
          host: info.host,
          port: info.port,
          username: info.username,
          publicKeyHash: digest(info.publicKey),
          jumpHost: info.jumpHost,
          jumpPort: info.jumpPort,
          jumpUsername: info.jumpUsername,
          jumpPublicKeyHash: info.jumpPublicKey ? digest(info.jumpPublicKey) : null,
          relayNode: info.relayNode,
          hostKeySha256: info.hostKeySha256,
          hostKeyAlgorithm: info.hostKeyAlgorithm,
          jumpHostKeySha256: info.jumpHostKeySha256,
          jumpHostKeyAlgorithm: info.jumpHostKeyAlgorithm,
        }),
        expiresInSeconds: Math.round(sshProbeTokens.ttlMs / 1000),
      }),
    });
  }

  if (action === 'binding' && id && project && (method === 'PUT' || method === 'DELETE')) {
    fields(input, []);
    const global = ownedTarget(store, id, null);
    if (!global) return fail(404, 'ssh_target_not_found');
    if (method === 'PUT' && (global.auth !== 'key' || global.verified !== 1)) {
      return fail(400, 'ssh_target_unverified');
    }
    return (async () => {
      await store.pg.transaction(async () => {
        if (method === 'PUT') {
          // Aliases compare without case, as the unique index on lower(alias) does.
          if (await clusterSql.get(store, 'SELECT 1 FROM ssh_targets WHERE owner_project=? AND lower(alias)=lower(?)', project, global.alias)) fail(409, 'ssh_alias_in_use');
          await clusterSql.run(store, 'INSERT OR IGNORE INTO ssh_target_projects(repository_id,target_id) VALUES(?,?)', project, id);
        } else {
          await clusterSql.run(store, 'DELETE FROM ssh_target_projects WHERE repository_id=? AND target_id=?', project, id);
        }
      });
      store.audit(user.id, method === 'PUT' ? 'ssh_target.bound' : 'ssh_target.unbound', id, project);
      if (method === 'DELETE') sshAccess.reconcile();
      return { id };
    })();
  }

  if (action || (id ? !['PUT', 'DELETE'].includes(method) : method !== 'POST')) return fail(405, 'method_not_allowed');
  const previous = id ? ownedTarget(store, id, project) : null;
  if (id && !previous) return fail(404, 'ssh_target_not_found');

  if (id && method === 'DELETE') {
    fields(input, []);
    if (sshTargetView(store).all().some(row => row.jump_id === id)) return fail(409, 'ssh_target_in_use');
    return (async () => {
      await store.pg.transaction(async () => {
        // The bindings go by name (a cascade would not tell the copies), then the target; a jump host still in use is refused.
        await clusterSql.run(store, 'DELETE FROM ssh_target_projects WHERE target_id=?', id);
        await clusterSql.run(store, 'DELETE FROM ssh_targets WHERE id=?', id);
      });
      store.audit(user.id, 'ssh_target.deleted', id, project);
      sshAccess.reconcile();
      return { id };
    })();
  }

  rejectPasswordInput(input);
  fields(input, saveParameters);
  const targetId = id ?? randomId();
  const alias = checkedAlias('alias' in input ? input.alias : previous?.alias);
  const targetAddr = 'address' in input
    ? parseSshAddress(input.address, 'address')
    : previous
      ? { username: String(previous.username), host: String(previous.host), port: Number(previous.port) }
      : fail(400, 'invalid_ssh_target', 'address');
  const jumpAddr = 'jump_address' in input
    ? (input.jump_address === null || (typeof input.jump_address === 'string' && !input.jump_address.trim())
      ? null
      : parseSshAddress(input.jump_address, 'jump_address'))
    : previous?.jump_host
      ? { username: String(previous.jump_username), host: String(previous.jump_host), port: Number(previous.jump_port) }
      : null;

  if ('allow_untrusted_pr' in input && typeof input.allow_untrusted_pr !== 'boolean') {
    return fail(400, 'invalid_ssh_target', 'allow_untrusted_pr');
  }
  const allowUntrusted = 'allow_untrusted_pr' in input ? Boolean(input.allow_untrusted_pr) : Boolean(previous?.allow_untrusted_pr);

  const relay = 'relay_node' in input
    ? validateRelayNode(store, input.relay_node)
    : (previous?.relay_node ? validateRelayNode(store, previous.relay_node) : null);

  const hasDraftKeyToken = input.draft_key_token !== undefined && input.draft_key_token !== null && input.draft_key_token !== '';
  let draftKey: { privateKey: string; publicKey: string } | null = null;
  if (hasDraftKeyToken) {
    if (typeof input.draft_key_token !== 'string' || id !== undefined) {
      return fail(400, 'invalid_ssh_target', 'draft_key_token');
    }
    const checked = sshKeyDrafts.verify(input.draft_key_token, user.id, project ?? '', false);
    if (!checked.ok) return fail(400, checked.error);
    draftKey = { privateKey: checked.draft.privateKey, publicKey: checked.draft.publicKey };
  }

  const resolved = resolveKeys(store, input, previous, Boolean(jumpAddr), true, draftKey);
  const endpointChanged = !previous
    || previous.auth !== 'key'
    || previous.host !== targetAddr.host
    || previous.port !== targetAddr.port
    || previous.username !== targetAddr.username
    || (previous.jump_host ?? null) !== (jumpAddr?.host ?? null)
    || (previous.jump_port ?? null) !== (jumpAddr?.port ?? null)
    || (previous.jump_username ?? null) !== (jumpAddr?.username ?? null)
    || (previous.relay_node ?? null) !== relay;
  const connectionChanged = endpointChanged
    || previous.verified !== 1
    || resolved.newTargetKey
    || resolved.jumpKeyChanged
    || Boolean(jumpAddr && !previous.jump_host_key_sha256);

  const probeBinding: ProbeBinding = {
    actorId: user.id,
    scope: project ?? '',
    targetId: id ?? null,
    host: targetAddr.host,
    port: targetAddr.port,
    username: targetAddr.username,
    publicKeyHash: digest(resolved.targetKey.publicKey),
    jumpHost: jumpAddr?.host ?? null,
    jumpPort: jumpAddr?.port ?? null,
    jumpUsername: jumpAddr?.username ?? null,
    jumpPublicKeyHash: resolved.jumpKey ? digest(resolved.jumpKey.publicKey) : null,
    relayNode: relay,
  };

  const hasProbeToken = input.probe_token !== undefined && input.probe_token !== null && input.probe_token !== '';
  let previewTicket: ProbeTicket | null = null;
  if (hasProbeToken) {
    const check = sshProbeTokens.verify(input.probe_token, probeBinding, false);
    if (!check.ok) return fail(400, check.error);
    previewTicket = check.ticket;
  }

  let nextVerified: 0 | 1;
  let nextVerifiedAt: string | null;
  let hostKeySha256: string;
  let jumpHostKeySha256: string | null;
  if (previewTicket) {
    nextVerified = 1;
    nextVerifiedAt = new Date().toISOString();
    hostKeySha256 = previewTicket.hostKeySha256;
    jumpHostKeySha256 = previewTicket.jumpHostKeySha256;
  } else if (!connectionChanged && previous) {
    nextVerified = 1;
    nextVerifiedAt = previous.verified_at ? String(previous.verified_at) : new Date().toISOString();
    hostKeySha256 = String(previous.host_key_sha256 ?? '');
    jumpHostKeySha256 = jumpAddr ? (previous.jump_host_key_sha256 ? String(previous.jump_host_key_sha256) : null) : null;
  } else {
    // Save decoupled from testing: store immediately as unverified (verified=0) until live test + fingerprint confirmation.
    nextVerified = 0;
    nextVerifiedAt = null;
    hostKeySha256 = endpointChanged ? '' : String(previous?.host_key_sha256 ?? '');
    jumpHostKeySha256 = !jumpAddr ? null : (endpointChanged ? null : (previous?.jump_host_key_sha256 ? String(previous.jump_host_key_sha256) : null));
  }

  const needsReseal = !previous
    || previous.auth !== 'key'
    || resolved.newTargetKey
    || resolved.jumpKeyChanged
    || (!jumpAddr && resolved.prevHadSeparateJumpKey);
  const sealed = needsReseal
    ? store.secrets.seal({
      private_key: resolved.targetKey.privateKey,
      ...(resolved.separateJumpKey ? { jump_private_key: resolved.separateJumpKey } : {}),
      key_source: resolved.keySource,
    }, 'ssh-target:' + targetId)
    : null;

  const authorizedKey = formatAuthorizedKeyLine(resolved.targetKey.publicKey, 'launchpad-' + alias);
  return (async () => {
  const saved = await store.pg.transaction(async () => {
    const visible = project
      ? await clusterSql.get(store, `SELECT 1 FROM ssh_targets WHERE (owner_project=? OR id IN (SELECT target_id FROM ssh_target_projects WHERE repository_id=?))
          AND id<>? AND lower(alias)=lower(?)`, project, project, targetId, alias)
      : await clusterSql.get(store, 'SELECT 1 FROM ssh_targets WHERE owner_project IS NULL AND id<>? AND lower(alias)=lower(?)', targetId, alias);
    if (visible) fail(409, 'ssh_alias_in_use');
    if (!project && id && await clusterSql.get(store, `SELECT 1 FROM ssh_target_projects b JOIN ssh_targets t ON t.owner_project=b.repository_id
        WHERE b.target_id=? AND lower(t.alias)=lower(?)`, id, alias)) fail(409, 'ssh_alias_in_use');
    if (await clusterSql.get(store, 'SELECT 1 FROM ssh_targets WHERE public_key=? AND id<>?', resolved.targetKey.publicKey, targetId)) {
      fail(409, 'ssh_key_reused');
    }
    if (hasDraftKeyToken && !sshKeyDrafts.verify(input.draft_key_token, user.id, project ?? '', false).ok) {
      fail(400, 'ssh_draft_key_expired');
    }
    if (hasProbeToken) {
      const check = sshProbeTokens.verify(input.probe_token, probeBinding, false);
      if (!check.ok) fail(400, check.error);
    }
    const values = [
      alias, targetAddr.host, targetAddr.port, targetAddr.username, hostKeySha256,
      'key', 'tunnel', null, relay, '[]', allowUntrusted ? 1 : 0, resolved.targetKey.publicKey,
      jumpAddr?.host ?? null, jumpAddr?.port ?? null, jumpAddr?.username ?? null, jumpHostKeySha256,
      nextVerified, nextVerifiedAt,
    ];
    if (id) {
      await clusterSql.run(store, `UPDATE ssh_targets SET alias=?,host=?,port=?,username=?,host_key_sha256=?,auth=?,route=?,jump_id=?,relay_node=?,
        allowed_roles=?,allow_untrusted_pr=?,public_key=?,jump_host=?,jump_port=?,jump_username=?,jump_host_key_sha256=?,
        verified=?,verified_at=?,sealed=COALESCE(?,sealed) WHERE id=?`, ...values, sealed, id);
    } else {
      await clusterSql.run(store, `INSERT INTO ssh_targets(alias,host,port,username,host_key_sha256,auth,route,jump_id,relay_node,allowed_roles,
        allow_untrusted_pr,public_key,jump_host,jump_port,jump_username,jump_host_key_sha256,verified,verified_at,
        sealed,id,owner_project) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`, ...values, sealed, targetId, project);
    }
    if (hasDraftKeyToken) sshKeyDrafts.verify(input.draft_key_token, user.id, project ?? '', true);
    if (hasProbeToken) sshProbeTokens.verify(input.probe_token, probeBinding, true);
    const auditAction = id ? (input.regenerate_key === true ? 'ssh_target.key_rotated' : 'ssh_target.updated') : 'ssh_target.created';
    store.audit(user.id, auditAction, targetId, project);
    return {
      id: targetId,
      alias,
      address: formatSshAddress(targetAddr.username, targetAddr.host, targetAddr.port),
      authorized_key: authorizedKey,
      key_source: resolved.keySource,
      verified: nextVerified === 1,
      verified_at: nextVerifiedAt,
      host_key_sha256: hostKeySha256 || null,
      jump_host_key_sha256: jumpHostKeySha256,
      relay_node: relay,
    };
  });
  if (id) sshAccess.reconcile();
  return saved;
  })();
}
