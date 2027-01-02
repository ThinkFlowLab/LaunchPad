import { createHash, createPrivateKey, randomBytes, sign as cryptoSign, type KeyObject } from 'node:crypto';
import { connect as tcpConnect, type Socket } from 'node:net';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Duplex } from 'node:stream';
import ssh2, { type ServerHostKeyAlgorithm } from 'ssh2';
import type { ClusterHub } from '../cluster/hub.js';
import type { Row, Store } from '../storage/database.js';
import { clusterView } from '../cluster/view.js';
import { sshTargetView } from './ssh-view.js';

export type SshRelayError =
  | 'ssh_relay_offline'
  | 'ssh_relay_not_found'
  | 'ssh_relay_revoked'
  | 'ssh_relay_target_denied'
  | 'ssh_relay_connect_failed'
  | 'ssh_relay_connect_timeout';

// Bind each Store to its control-plane ClusterHub instance so multiple createControlPlane() instances
// (e.g. parallel tests) never share global cluster state (#1443).
const storeClusterHubs = new WeakMap<Store, ClusterHub>();

export function bindStoreClusterHub(store: Store, hub: ClusterHub): void {
  storeClusterHubs.set(store, hub);
}

export function unbindStoreClusterHub(store: Store, hub: ClusterHub): void {
  if (storeClusterHubs.get(store) === hub) storeClusterHubs.delete(store);
}

export function getStoreClusterHub(store: Store): ClusterHub | undefined {
  return storeClusterHubs.get(store);
}

export function mapRelayTunnelError(err: unknown): SshRelayError {
  const code = typeof (err as { code?: unknown })?.code === 'string'
    ? String((err as { code: string }).code)
    : err instanceof Error
      ? err.message
      : '';
  switch (code) {
    case 'tunnel_target_denied':
    case 'tunnel_disabled':
      return 'ssh_relay_target_denied';
    case 'node_tunnel_requires_websocket':
    case 'node_offline':
    case 'node_disconnected':
      return 'ssh_relay_offline';
    case 'node_revoked':
      return 'ssh_relay_revoked';
    case 'node_not_found':
      return 'ssh_relay_not_found';
    case 'tunnel_open_timeout':
    case 'tunnel_connect_timeout':
      return 'ssh_relay_connect_timeout';
    default:
      return 'ssh_relay_connect_failed';
  }
}

export function checkRelayNodeAvailability(
  store: Store,
  relayNodeId: string,
): { ok: true; hub: ClusterHub } | { ok: false; error: 'ssh_relay_not_found' | 'ssh_relay_revoked' | 'ssh_relay_offline' } {
  const node = clusterView(store).node(relayNodeId);
  if (!node) return { ok: false, error: 'ssh_relay_not_found' };
  if (String(node.status) === 'revoked') return { ok: false, error: 'ssh_relay_revoked' };
  const hub = getStoreClusterHub(store);
  if (!hub || !hub.isNodeWsConnected(relayNodeId)) {
    return { ok: false, error: 'ssh_relay_offline' };
  }
  return { ok: true, hub };
}

/**
 * Task-side SSH (#1379, #1434). A run that starts processes on its project computer gets a grant: a one-time secret the
 * computer's daemon keeps in memory, with the verified key-only targets registered for the project. All roles in the
 * project may use verified targets when the checkout is trusted (or the target enables allow_untrusted_pr). Every
 * target routes through the control-plane tunnel (direct TCP or jump-host ssh2 forwardOut), so the container never sees
 * real host addresses, ports, jump topology or private keys. Private keys stay sealed here; a signature leaves only as
 * the answer to a single verified SIGN_REQUEST.
 */

// Match OpenSSH's default host-key negotiation order so probe captures the same key type OpenSSH verifies.
export const SERVER_HOST_KEY_ALGORITHMS: readonly ServerHostKeyAlgorithm[] = [
  'ssh-ed25519',
  'ecdsa-sha2-nistp256',
  'ecdsa-sha2-nistp384',
  'ecdsa-sha2-nistp521',
  'rsa-sha2-512',
  'rsa-sha2-256',
  'ssh-rsa',
];

const keyHashes: Record<string, string | null> = {
  'ssh-ed25519': null, 'ssh-rsa': 'rsa',
  'ecdsa-sha2-nistp256': 'sha256', 'ecdsa-sha2-nistp384': 'sha384', 'ecdsa-sha2-nistp521': 'sha512',
};
const supportedEcCurves = new Set(['prime256v1', 'secp384r1', 'secp521r1']);
const pemPrivateKeyBlockPattern = /^-----BEGIN ((?:OPENSSH |ENCRYPTED |RSA |EC )?PRIVATE KEY)-----\n((?:[A-Za-z0-9-]+:[ \t]*[^\n]+\n)*\n?[A-Za-z0-9+/=\n]+)\n-----END \1-----$/;

export type ParsedSshPrivateKeyError =
  | 'invalid_ssh_credential'
  | 'ssh_private_key_passphrase_required'
  | 'ssh_private_key_passphrase_invalid';

export type ParsedSshPrivateKeyResult =
  | { ok: true; privateKey: string; publicKey: string; keyType: string }
  | { ok: false; error: ParsedSshPrivateKeyError };

const string = (value: Buffer | string) => {
  const data = Buffer.isBuffer(value) ? value : Buffer.from(value), length = Buffer.alloc(4);
  length.writeUInt32BE(data.length);
  return Buffer.concat([length, data]);
};
const mpint = (value: Buffer) => {
  let start = 0;
  while (start < value.length - 1 && value[start] === 0) start++;
  const digits = value.subarray(start);
  return string(digits[0]! & 0x80 ? Buffer.concat([Buffer.from([0]), digits]) : digits);
};

/** Encodes a Node.js Ed25519 KeyObject as a canonical unencrypted OpenSSH private key (`openssh-key-v1`). */
function encodeOpenSshEd25519PrivateKey(keyObject: KeyObject): string | null {
  if (keyObject.asymmetricKeyType !== 'ed25519') return null;
  const jwk = keyObject.export({ format: 'jwk' });
  if (typeof jwk.d !== 'string' || typeof jwk.x !== 'string') return null;
  const seed = Buffer.from(jwk.d, 'base64url');
  const pub = Buffer.from(jwk.x, 'base64url');
  if (seed.length !== 32 || pub.length !== 32) return null;

  const uint32 = (n: number) => {
    const buf = Buffer.alloc(4);
    buf.writeUInt32BE(n >>> 0);
    return buf;
  };
  const pubBlob = Buffer.concat([string('ssh-ed25519'), string(pub)]);
  const checkInt = randomBytes(4);
  const privRaw = Buffer.concat([
    checkInt,
    checkInt,
    string('ssh-ed25519'),
    string(pub),
    string(Buffer.concat([seed, pub])),
    string(''),
  ]);
  const padLen = (8 - (privRaw.length % 8)) % 8;
  const padding = Buffer.alloc(padLen);
  for (let i = 0; i < padLen; i++) padding[i] = i + 1;
  const privBlock = Buffer.concat([privRaw, padding]);

  const payload = Buffer.concat([
    Buffer.from('openssh-key-v1\0', 'latin1'),
    string('none'),
    string('none'),
    string(''),
    uint32(1),
    string(pubBlob),
    string(privBlock),
  ]);
  const lines = payload.toString('base64').match(/.{1,70}/g) ?? [];
  return `-----BEGIN OPENSSH PRIVATE KEY-----\n${lines.join('\n')}\n-----END OPENSSH PRIVATE KEY-----`;
}

function exportUnencryptedSshKeyFromKeyObject(keyObject: KeyObject): string | null {
  if (keyObject.asymmetricKeyType === 'ed25519') {
    return encodeOpenSshEd25519PrivateKey(keyObject);
  }
  if (keyObject.asymmetricKeyType === 'rsa') {
    const bits = keyObject.asymmetricKeyDetails?.modulusLength;
    if (typeof bits === 'number' && bits < 1024) return null;
    return keyObject.export({ format: 'pem', type: 'pkcs1' }).toString().trim();
  }
  if (keyObject.asymmetricKeyType === 'ec') {
    const curve = keyObject.asymmetricKeyDetails?.namedCurve;
    if (!curve || !supportedEcCurves.has(curve)) return null;
    return keyObject.export({ format: 'pem', type: 'sec1' }).toString().trim();
  }
  return null;
}

function isOpenSslPassphraseError(err: unknown): boolean {
  const code = typeof (err as { code?: unknown })?.code === 'string' ? (err as { code: string }).code : '';
  if ([
    'ERR_OSSL_BAD_DECRYPT',
    'ERR_OSSL_EVP_BAD_DECRYPT',
    'ERR_OSSL_PEM_BAD_DECRYPT',
    'ERR_OSSL_PEM_BAD_PASSWORD_READ',
    'ERR_OSSL_PKCS12_MAC_VERIFY_FAILURE',
    'ERR_OSSL_EVP_WRONG_FINAL_BLOCK_LENGTH',
  ].includes(code)) {
    return true;
  }
  const msg = err instanceof Error ? err.message : '';
  return /(?:bad decrypt|bad password|wrong final block length|mac verify failure|unable to authenticate)/i.test(msg);
}

/**
 * Validates, optionally decrypts (with an ephemeral passphrase that is never persisted), and normalizes a
 * user-supplied SSH private key into a canonical unencrypted PEM / OpenSSH key accepted by ssh2 and sshSignature.
 * Supports OpenSSH v1, PKCS#8 (unencrypted or encrypted), PKCS#1 RSA and SEC1 ECDSA (P-256 / P-384 / P-521) + Ed25519.
 */
export function parseSshPrivateKeyInput(rawPrivateKey: string, passphrase?: string): ParsedSshPrivateKeyResult {
  if (typeof rawPrivateKey !== 'string' || !rawPrivateKey.length || rawPrivateKey.includes('\0') || rawPrivateKey.length > 65536) {
    return { ok: false, error: 'invalid_ssh_credential' };
  }
  const normalized = rawPrivateKey.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n').trim();
  const match = pemPrivateKeyBlockPattern.exec(normalized);
  if (!match) return { ok: false, error: 'invalid_ssh_credential' };
  const header = match[1]!;
  const body = match[2]!;
  const hasRfc1421Headers = /^[A-Za-z0-9-]+:/m.test(body);
  if (hasRfc1421Headers && header !== 'RSA PRIVATE KEY' && header !== 'EC PRIVATE KEY') {
    return { ok: false, error: 'invalid_ssh_credential' };
  }
  const hasPassphrase = typeof passphrase === 'string' && passphrase.length > 0;

  if (header === 'OPENSSH PRIVATE KEY') {
    const unencryptedProbe: any = ssh2.utils.parseKey(normalized);
    if (unencryptedProbe && !(unencryptedProbe instanceof Error) && !Array.isArray(unencryptedProbe)) {
      if (!unencryptedProbe.isPrivateKey() || !Object.hasOwn(keyHashes, unencryptedProbe.type)) {
        return { ok: false, error: 'invalid_ssh_credential' };
      }
      return {
        ok: true,
        privateKey: normalized,
        publicKey: unencryptedProbe.getPublicSSH().toString('base64'),
        keyType: String(unencryptedProbe.type),
      };
    }
    if (unencryptedProbe instanceof Error && /no passphrase given/i.test(unencryptedProbe.message)) {
      if (!hasPassphrase) return { ok: false, error: 'ssh_private_key_passphrase_required' };
      const decrypted: any = ssh2.utils.parseKey(normalized, passphrase);
      if (!decrypted || decrypted instanceof Error || Array.isArray(decrypted)) {
        if (decrypted instanceof Error && /cipher .* not supported|unsupported .* key type/i.test(decrypted.message)) {
          return { ok: false, error: 'invalid_ssh_credential' };
        }
        return { ok: false, error: 'ssh_private_key_passphrase_invalid' };
      }
      if (!decrypted.isPrivateKey() || !Object.hasOwn(keyHashes, decrypted.type)) {
        return { ok: false, error: 'invalid_ssh_credential' };
      }
      let exported: string | null = null;
      try {
        const pem = decrypted.getPrivatePEM();
        if (typeof pem === 'string' && pem) {
          exported = exportUnencryptedSshKeyFromKeyObject(createPrivateKey(pem));
        }
      } catch {
        exported = null;
      }
      if (!exported && decrypted.type !== 'ssh-ed25519') {
        const fallback = decrypted.getPrivatePEM();
        if (typeof fallback === 'string' && fallback.trim()) exported = fallback.trim();
      }
      const reparsed = exported ? parsedPrivateKey(exported) : null;
      if (!exported || !reparsed || !reparsed.getPublicSSH().equals(decrypted.getPublicSSH())) {
        return { ok: false, error: 'invalid_ssh_credential' };
      }
      return {
        ok: true,
        privateKey: exported,
        publicKey: reparsed.getPublicSSH().toString('base64'),
        keyType: String(reparsed.type),
      };
    }
    return { ok: false, error: 'invalid_ssh_credential' };
  }

  const isEncrypted = header === 'ENCRYPTED PRIVATE KEY'
    || /^Proc-Type:\s*4,\s*ENCRYPTED$/mi.test(body)
    || /^DEK-Info:/mi.test(body);
  if (isEncrypted && !hasPassphrase) {
    return { ok: false, error: 'ssh_private_key_passphrase_required' };
  }

  let keyObject: KeyObject;
  try {
    keyObject = createPrivateKey({ key: normalized, ...(hasPassphrase ? { passphrase } : {}) });
  } catch (err) {
    if (isEncrypted) {
      if (isOpenSslPassphraseError(err)) {
        return { ok: false, error: 'ssh_private_key_passphrase_invalid' };
      }
      if ((err as { code?: string })?.code === 'ERR_OSSL_CRYPTO_INTERRUPTED_OR_CANCELLED') {
        return { ok: false, error: 'ssh_private_key_passphrase_required' };
      }
      // Distinguish valid encrypted envelopes whose bad-passphrase plaintext slipped past PKCS#7 padding from malformed PEMs.
      if (hasPassphrase) {
        try {
          createPrivateKey({ key: normalized });
        } catch (probeErr) {
          if ((probeErr as { code?: string })?.code === 'ERR_OSSL_CRYPTO_INTERRUPTED_OR_CANCELLED') {
            return { ok: false, error: 'ssh_private_key_passphrase_invalid' };
          }
        }
      }
    }
    return { ok: false, error: 'invalid_ssh_credential' };
  }

  const exported = exportUnencryptedSshKeyFromKeyObject(keyObject);
  if (!exported) return { ok: false, error: 'invalid_ssh_credential' };

  // Preserve original text for unencrypted PKCS#1/SEC1 PEMs that ssh2 already parses cleanly; normalize PKCS#8 and decrypted keys.
  const direct = !isEncrypted && (header === 'RSA PRIVATE KEY' || header === 'EC PRIVATE KEY') ? parsedPrivateKey(normalized) : null;
  const finalPrivateKey = direct ? normalized : exported;
  const parsed = direct ?? parsedPrivateKey(finalPrivateKey);
  if (!parsed) return { ok: false, error: 'invalid_ssh_credential' };
  return {
    ok: true,
    privateKey: finalPrivateKey,
    publicKey: parsed.getPublicSSH().toString('base64'),
    keyType: String(parsed.type),
  };
}

/** Parses an unencrypted ed25519, ECDSA or RSA private key for ssh2 / signing, or null. */
export function parsedPrivateKey(privateKey: string): any {
  const key: any = ssh2.utils.parseKey(privateKey);
  if (!key || key instanceof Error || Array.isArray(key) || !key.isPrivateKey() || !Object.hasOwn(keyHashes, key.type)) return null;
  return key;
}

/** Extracts SHA-256 fingerprint and wire algorithm name from a server host public key blob. */
export function hostKeyInfo(key: Buffer): { fingerprint: string; algorithm: string } {
  const fingerprint = 'SHA256:' + createHash('sha256').update(key).digest('base64').replace(/=+$/, '');
  const len = key.length >= 4 ? key.readUInt32BE(0) : 0;
  const rawAlg = len > 0 && len <= 64 && key.length >= 4 + len ? key.subarray(4, 4 + len).toString('latin1') : '';
  const algorithm = /^[a-z0-9@.-]+$/.test(rawAlg) ? rawAlg : 'unknown';
  return { fingerprint, algorithm };
}

/** Base64 public key blob of an unencrypted ed25519, ECDSA or RSA private key, or null. */
export function sshPublicKey(privateKey: string): string | null {
  return parsedPrivateKey(privateKey)?.getPublicSSH().toString('base64') ?? null;
}

/** Formats a base64 SSH wire public key blob into an OpenSSH authorized_keys line (e.g. `ssh-ed25519 AAAA... comment`). */
export function formatAuthorizedKeyLine(publicKeyBase64: string, comment?: string): string | null {
  if (typeof publicKeyBase64 !== 'string' || !publicKeyBase64.trim()) return null;
  const blob = Buffer.from(publicKeyBase64.trim(), 'base64');
  if (blob.length < 8) return null;
  const algLen = blob.readUInt32BE(0);
  if (algLen <= 0 || algLen > 64 || blob.length < 4 + algLen) return null;
  const alg = blob.subarray(4, 4 + algLen).toString('latin1');
  if (!/^[a-z0-9@.-]+$/.test(alg)) return null;
  const safeComment = typeof comment === 'string'
    ? comment.trim().replace(/[^A-Za-z0-9._@-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 120)
    : '';
  return safeComment ? `${alg} ${publicKeyBase64.trim()} ${safeComment}` : `${alg} ${publicKeyBase64.trim()}`;
}

/** Generates a fresh unencrypted Ed25519 SSH keypair on the control plane; private key never leaves the control plane. */
export function generateSshEd25519KeyPair(): { privateKey: string; publicKey: string } {
  for (let attempt = 0; attempt < 8; attempt++) {
    const pair = ssh2.utils.generateKeyPairSync('ed25519');
    const privateKey = typeof pair?.private === 'string' ? pair.private.trim() : '';
    const publicKey = privateKey ? sshPublicKey(privateKey) : null;
    if (privateKey && publicKey) {
      return { privateKey, publicKey };
    }
  }
  throw new Error('ssh_key_generation_failed');
}

/** An agent SIGN_RESPONSE signature blob; flags 2 and 4 ask RSA keys for rsa-sha2-256 and rsa-sha2-512. */
export function sshSignature(privateKey: string, data: Buffer, flags: number): Buffer {
  const key = parsedPrivateKey(privateKey);
  if (!key) throw new Error('ssh_credential_invalid');
  const pem = key.getPrivatePEM();
  if (key.type === 'ssh-ed25519') return Buffer.concat([string('ssh-ed25519'), string(cryptoSign(null, data, pem))]);
  if (key.type === 'ssh-rsa') {
    const [algorithm, hash] = flags & 4 ? ['rsa-sha2-512', 'sha512'] : flags & 2 ? ['rsa-sha2-256', 'sha256'] : ['ssh-rsa', 'sha1'];
    return Buffer.concat([string(algorithm!), string(cryptoSign(hash!, data, pem))]);
  }
  const raw = cryptoSign(keyHashes[key.type]!, data, { key: pem, dsaEncoding: 'ieee-p1363' }), half = raw.length / 2;
  return Buffer.concat([string(key.type), string(Buffer.concat([mpint(raw.subarray(0, half)), mpint(raw.subarray(half))]))]);
}

export interface SshTunnelLimits {
  perGrant: number;
  perComputer: number;
  idleMs: number;
  lifetimeMs: number;
  connectMs: number;
}
export interface SshGrantTunnelLimits {
  perGrant: number;
  perComputer: number;
  idleMs: number;
  lifetimeMs: number;
}

/**
 * Default tunnel limits sized for unified interactive SSH, scp/rsync and long-lived -L/-R/-D port forwarding.
 * `idleMs` and `lifetimeMs` can be set to 0 to disable the respective timer (grant revocation / run end still
 * tears down every tunnel immediately).
 */
export const DEFAULT_SSH_TUNNEL_LIMITS: Readonly<SshTunnelLimits> = Object.freeze({
  perGrant: 32,
  perComputer: 64,
  idleMs: 60 * 60_000,
  lifetimeMs: 8 * 3600_000,
  connectMs: 15_000,
});

function parseTunnelBound(raw: string | undefined, fallback: number, min: number, max: number, allowZero = false): number {
  if (raw === undefined) return fallback;
  const trimmed = raw.trim();
  if (!trimmed || !/^\d+$/.test(trimmed)) return fallback;
  const value = Number(trimmed);
  if (!Number.isSafeInteger(value)) return fallback;
  if (allowZero && value === 0) return 0;
  return Math.min(max, Math.max(min, value));
}

export function resolveSshTunnelLimits(env: Record<string, string | undefined> = process.env): SshTunnelLimits {
  const perGrant = parseTunnelBound(env.BOT_SSH_TUNNEL_PER_GRANT, DEFAULT_SSH_TUNNEL_LIMITS.perGrant, 1, 512);
  const perComputer = Math.max(
    perGrant,
    parseTunnelBound(env.BOT_SSH_TUNNEL_PER_COMPUTER, DEFAULT_SSH_TUNNEL_LIMITS.perComputer, 1, 1024),
  );
  const idleMs = parseTunnelBound(env.BOT_SSH_TUNNEL_IDLE_MS, DEFAULT_SSH_TUNNEL_LIMITS.idleMs, 5_000, 24 * 3600_000, true);
  const lifetimeMs = parseTunnelBound(env.BOT_SSH_TUNNEL_LIFETIME_MS, DEFAULT_SSH_TUNNEL_LIMITS.lifetimeMs, 60_000, 7 * 24 * 3600_000, true);
  const connectMs = parseTunnelBound(env.BOT_SSH_TUNNEL_CONNECT_MS, DEFAULT_SSH_TUNNEL_LIMITS.connectMs, 1_000, 120_000);
  return { perGrant, perComputer, idleMs, lifetimeMs, connectMs };
}

/** Container-facing view of a verified key-only SSH target. Never carries real host, port, jump address or private key. */
export interface SshTargetView {
  id: string;
  alias: string;
  username: string;
  host_key_sha256: string;
  public_key: string;
}
/** What the manager and the computer receive with a call that starts processes (runner/ssh-config.mjs validates it). */
export interface SshGrantPayload { grant: string; targets: SshTargetView[]; allowed: string[]; limits?: SshGrantTunnelLimits }
export interface SshGrantOptions { store: Store; repository: string; task: string; role?: string; trusted: boolean; live: () => boolean; allowedAliases?: readonly string[] }

/** Model-facing / UI-facing metadata for an SSH target authorized in an assistant computer (never carries real host/port/jump/key). */
export interface AssistantSshTarget {
  id: string;
  alias: string;
  effective_alias: string;
  scope: 'global' | 'project';
  owner_project: string | null;
  owner_project_name: string | null;
  has_jump: boolean;
}

export interface ResolvedAssistantSshTarget {
  row: Row;
  effectiveAlias: string;
  scope: 'global' | 'project';
  ownerProjectName: string | null;
}

export interface AssistantSshGrantOptions {
  store: Store;
  /** Audit actor/subject (e.g. `management:<messageId>` or `channel:<turnId>`). */
  subject: string;
  /** Per-computer tunnel quota isolation key (e.g. `assistant:<ownerId>`). */
  computerKey: string;
  /** Single repository ID for audit logging when scoped to one project, otherwise null. */
  repository?: string | null;
  /** Re-evaluated on grant issue and on every check/sign/tunnel/reconcile to enforce real-time authorization. */
  resolve: () => ResolvedAssistantSshTarget[];
  verify?: () => void | Promise<void>;
  /** Live turn/session guard; returning false revokes the grant and tears down all active tunnels. */
  live: () => boolean;
}

export interface AssistantSshProvider {
  subject: string;
  computerKey: string;
  repository?: string | null;
  resolve: () => ResolvedAssistantSshTarget[];
  verify?: () => void | Promise<void>;
  live: () => boolean;
}

interface ActiveTunnel { targetId: string; close(): void }
interface BaseGrant {
  store: Store;
  key: string;
  computerKey: string;
  auditActor: string;
  auditRepository: string | null;
  allowed: Map<string, string>;
  tunnels: Set<ActiveTunnel>;
  live: () => boolean;
  closed: boolean;
}
interface ProjectGrant extends BaseGrant {
  kind: 'project';
  repository: string;
  trusted: boolean;
}
interface AssistantGrant extends BaseGrant {
  kind: 'assistant';
  resolve: () => ResolvedAssistantSshTarget[];
  verify?: () => void | Promise<void>;
}
type Grant = ProjectGrant | AssistantGrant;

// A target is used under the identity it had when the run started; any change of address, jump, pin, key or verification refuses it.
const identity = [
  'alias', 'host', 'port', 'username', 'host_key_sha256', 'auth', 'relay_node', 'public_key',
  'jump_host', 'jump_port', 'jump_username', 'jump_host_key_sha256', 'verified', 'sealed',
];
const revision = (row: Row) => createHash('sha256').update(JSON.stringify(identity.map(key => row[key] ?? null))).digest('hex');
// The targets are read from the in-memory view (src/projects/ssh-view.ts): a grant checks them on every request.
const projectTargets = (store: Store, project: string) => sshTargetView(store).projectTargets(project);
const projectTarget = (store: Store, project: string, id: string) => sshTargetView(store).projectTarget(project, id);

export const isVerifiedKeyTarget = (row: Row): boolean =>
  row.verified === 1
  && row.auth === 'key'
  && typeof row.public_key === 'string' && row.public_key.length > 0
  && typeof row.host_key_sha256 === 'string' && row.host_key_sha256.length > 0
  && (!row.jump_host || (
    typeof row.jump_host === 'string' && row.jump_host.length > 0
    && Number.isSafeInteger(row.jump_port) && row.jump_port >= 1 && row.jump_port <= 65535
    && typeof row.jump_username === 'string' && row.jump_username.length > 0
    && typeof row.jump_host_key_sha256 === 'string' && row.jump_host_key_sha256.length > 0
  ));

const permits = (row: Row, trusted: boolean): boolean =>
  isVerifiedKeyTarget(row) && (trusted || row.allow_untrusted_pr === 1);

const view = (row: Row, effectiveAlias = String(row.alias)): SshTargetView => ({
  id: String(row.id),
  alias: effectiveAlias,
  username: String(row.username),
  host_key_sha256: String(row.host_key_sha256),
  public_key: String(row.public_key),
});
const digest = (secret: string) => createHash('sha256').update(secret).digest('hex');
const targetId = /^[a-f0-9]{48}$/;
const assistantAliasPattern = /^[a-z0-9][a-z0-9._-]{0,239}$/;
const MAX_ASSISTANT_SSH_TARGETS = 256;

/**
 * Normalizes a repository's `owner/repo` full name into a lowercase OpenSSH-safe prefix matching `/opt/project-tools/<owner>__<repo>`.
 * Used to disambiguate project-owned SSH hosts inside multi-project assistant computers as `<owner>__<repo>--<alias>`.
 */
export function normalizeAssistantSshProjectPrefix(fullName: string, repositoryId: string): string {
  const parts = String(fullName || '').split('/').filter(Boolean);
  const clean = (segment: string, fallback: string) => {
    const normalized = segment
      .toLowerCase()
      .replace(/[^a-z0-9._-]/g, '_')
      .replace(/\.{2,}/g, '.')
      .replace(/^\.+/, '');
    return normalized || fallback;
  };
  const owner = clean(parts[0] || '', 'repo');
  const repo = clean(parts.slice(1).join('_'), repositoryId || 'project');
  let prefix = `${owner}__${repo}`.replace(/^[^a-z0-9]+/, '');
  if (!prefix) {
    prefix = `repo_${String(repositoryId || 'project').toLowerCase().replace(/[^a-z0-9._-]/g, '_')}`;
  }
  if (prefix.length > 100) {
    const hash = createHash('sha256').update(`${fullName}:${repositoryId}`).digest('hex').slice(0, 8);
    prefix = `${prefix.slice(0, 91)}_${hash}`;
  }
  return prefix;
}

/**
 * Resolves the verified key-only SSH targets authorized for an assistant computer turn.
 * - Global targets (`owner_project IS NULL`) keep their original `<alias>` (deduplicated across projects).
 * - Project-owned targets always get a normalized `<owner>__<repo>--<alias>` prefix so global and multi-project
 *   hosts never collide inside an assistant computer.
 */
export function resolveAssistantSshTargets(
  store: Store,
  options: { projectIds: readonly string[]; includeAllGlobal?: boolean; allowIds?: ReadonlySet<string> | readonly string[] },
): ResolvedAssistantSshTarget[] {
  const projectIds = [...new Set(options.projectIds.map(id => String(id)).filter(Boolean))];
  const includeAllGlobal = options.includeAllGlobal === true;
  const allowIds = options.allowIds ? (options.allowIds instanceof Set ? options.allowIds : new Set(options.allowIds)) : undefined;
  if (allowIds && allowIds.size === 0) return [];
  if (!includeAllGlobal && !projectIds.length) return [];

  // Every target by alias and id (src/projects/ssh-view.ts): the shared ones bound to any of the projects (or all of
  // them), then the projects' own, by project name (ASCII case folded) and alias; a project no longer registered has none.
  const targets = sshTargetView(store), all = targets.all();
  const globalRows = all.filter(row => row.owner_project == null
    && (includeAllGlobal || projectIds.some(project => targets.linked(String(row.id), project))));
  const names = new Map(projectIds.flatMap(id => { const name = store.directory.project(id)?.full_name; return name === undefined ? [] : [[id, String(name)] as const]; }));
  const folded = (id: string) => names.get(id)!.toLowerCase();
  const projectRows = all.filter(row => row.owner_project != null && names.has(String(row.owner_project)))
    .map((row): Row => ({ ...row, owner_project_name: names.get(String(row.owner_project)) }))
    .sort((a, b) => { const x = folded(String(a.owner_project)), y = folded(String(b.owner_project)); return x < y ? -1 : x > y ? 1 : 0; });

  // Pre-compute unique normalized prefixes across all projects represented in projectRows.
  const basePrefixes = new Map<string, string>();
  const prefixCounts = new Map<string, number>();
  for (const row of projectRows) {
    const repoId = String(row.owner_project);
    if (basePrefixes.has(repoId)) continue;
    const base = normalizeAssistantSshProjectPrefix(String(row.owner_project_name ?? ''), repoId);
    basePrefixes.set(repoId, base);
    prefixCounts.set(base, (prefixCounts.get(base) ?? 0) + 1);
  }
  const finalPrefix = (repoId: string): string => {
    const base = basePrefixes.get(repoId) ?? normalizeAssistantSshProjectPrefix('', repoId);
    if ((prefixCounts.get(base) ?? 0) <= 1) return base;
    const cleanId = repoId.toLowerCase().replace(/[^a-z0-9]/g, '') || createHash('sha256').update(repoId).digest('hex').slice(0, 8);
    const suffix = '_' + cleanId;
    return `${base.slice(0, Math.max(1, 100 - suffix.length))}${suffix}`;
  };

  const resolved: ResolvedAssistantSshTarget[] = [];
  const seenIds = new Set<string>();
  const seenAliases = new Set<string>();

  for (const row of globalRows) {
    const id = String(row.id);
    if (seenIds.has(id) || !isVerifiedKeyTarget(row)) continue;
    if (allowIds && !allowIds.has(id)) continue;
    const effectiveAlias = String(row.alias);
    if (!assistantAliasPattern.test(effectiveAlias) || effectiveAlias.includes('..') || effectiveAlias.endsWith('.')) continue;
    if (seenAliases.has(effectiveAlias)) continue;
    seenIds.add(id);
    seenAliases.add(effectiveAlias);
    resolved.push({ row, effectiveAlias, scope: 'global', ownerProjectName: null });
  }

  for (const row of projectRows) {
    const id = String(row.id);
    if (seenIds.has(id) || !isVerifiedKeyTarget(row)) continue;
    if (allowIds && !allowIds.has(id)) continue;
    const repoId = String(row.owner_project);
    const ownerProjectName = String(row.owner_project_name ?? repoId);
    const effectiveAlias = `${finalPrefix(repoId)}--${String(row.alias)}`;
    if (!assistantAliasPattern.test(effectiveAlias) || effectiveAlias.includes('..') || effectiveAlias.endsWith('.')) continue;
    if (seenAliases.has(effectiveAlias)) continue;
    seenIds.add(id);
    seenAliases.add(effectiveAlias);
    resolved.push({ row, effectiveAlias, scope: 'project', ownerProjectName });
  }

  resolved.sort((a, b) => a.effectiveAlias.localeCompare(b.effectiveAlias));
  return resolved.slice(0, MAX_ASSISTANT_SSH_TARGETS);
}

/** Projects a resolved assistant SSH target to a safe metadata view (no real address, port, jump host or private key). */
export function toAssistantSshTarget(entry: ResolvedAssistantSshTarget): AssistantSshTarget {
  return {
    id: String(entry.row.id),
    alias: String(entry.row.alias),
    effective_alias: entry.effectiveAlias,
    scope: entry.scope,
    owner_project: entry.row.owner_project ? String(entry.row.owner_project) : null,
    owner_project_name: entry.ownerProjectName,
    has_jump: Boolean(entry.row.jump_host),
  };
}

/** English system prompt snippet announcing authorized SSH aliases for an assistant turn (no secrets or real addresses). */
export function assistantSshInstructions(targets: readonly AssistantSshTarget[], contextPath: string): string {
  if (!targets.length) return '';
  const shown = targets
    .slice(0, 50)
    .map(t => `${t.effective_alias} (${t.scope === 'global' ? 'global' : t.owner_project_name ?? 'project'}${t.has_jump ? ', via jump host' : ''})`)
    .join(', ');
  const more = targets.length > 50 ? ` (+${targets.length - 50} more in ${contextPath})` : '';
  return ` Controlled SSH hosts authorized for this turn (also listed in ${contextPath}): ${shown}${more}. Connect directly by alias using ssh, scp, sftp, rsync, or SSH port forwarding (-L/-R/-D) on your assistant computer (for example \`ssh ${targets[0]!.effective_alias} ...\`); project-owned hosts use their normalized \`<owner>__<repo>--<alias>\` alias while global hosts keep their original alias. Private keys, real host addresses, ports and jump topology stay in the control plane and are never present in the container—never pass custom host/IP overrides or attempt to extract credentials. Assistant SSH grants are not gated by each host's allow_untrusted_pr flag: whenever a request involves an external pull request or untrusted branch/ref, you MUST pre-inspect its changed files and diff in the context of the project and confirm there are no obvious malicious modifications before running any command on your assistant computer or over SSH (refuse execution and report findings if anything looks suspicious).`;
}

/** Compact SSH prompt snippet for group assistant turns (keeps full security red lines while respecting the 12 KiB group prompt budget). */
export function compactAssistantSshInstructions(targets: readonly AssistantSshTarget[], contextPath: string): string {
  if (!targets.length) return '';
  const shown = targets
    .slice(0, 50)
    .map(t => `${t.effective_alias} (${t.scope === 'global' ? 'global' : t.owner_project_name ?? 'project'}${t.has_jump ? ', via jump host' : ''})`)
    .join(', ');
  const more = targets.length > 50 ? ` (+${targets.length - 50} more in ${contextPath})` : '';
  return ` Controlled SSH hosts authorized for this turn (also listed in ${contextPath}): ${shown}${more}. Connect by alias via ssh/scp/sftp/rsync or -L/-R/-D (e.g. \`ssh ${targets[0]!.effective_alias} ...\`; project hosts use \`<owner>__<repo>--<alias>\`). Keys, real addresses, ports and jump topology stay on the control plane—never pass host/IP overrides or extract credentials. Not gated by allow_untrusted_pr: always pre-inspect external pull request or untrusted branch/ref diffs before running commands on your computer or over SSH.`;
}

export class SshAccess {
  readonly limits: SshTunnelLimits = resolveSshTunnelLimits();
  /** Opens the direct TCP connection of a tunnel; tests replace it. Always called with the registered address. */
  connect: (host: string, port: number) => Socket = (host, port) => tcpConnect({ host, port });
  private grants = new Map<string, Grant>();
  private watcher: NodeJS.Timeout | null = null;

  private grantLimits(): SshGrantTunnelLimits {
    return {
      perGrant: this.limits.perGrant,
      perComputer: this.limits.perComputer,
      idleMs: this.limits.idleMs,
      lifetimeMs: this.limits.lifetimeMs,
    };
  }

  /** A grant for one project-computer run, or null when the project has no verified key-only SSH host. close() ends it and its tunnels. */
  issue(options: SshGrantOptions): { payload: SshGrantPayload; close: () => void } | null {
    let rows = projectTargets(options.store, options.repository).filter(isVerifiedKeyTarget);
    if (options.allowedAliases !== undefined) {
      const allowedAliases = new Set(
        options.allowedAliases
          .map(alias => (typeof alias === 'string' ? alias.trim().toLowerCase() : ''))
          .filter(Boolean),
      );
      rows = rows.filter(row => allowedAliases.has(String(row.alias ?? '').toLowerCase()));
    }
    if (!rows.length) return null;
    const allowed = rows.filter(row => permits(row, options.trusted));
    const secret = 'rsg_' + randomBytes(32).toString('base64url'), key = digest(secret);
    const grant: ProjectGrant = {
      kind: 'project',
      store: options.store,
      repository: options.repository,
      trusted: options.trusted,
      live: options.live,
      key,
      computerKey: 'project:' + options.repository,
      auditActor: 'task:' + options.task,
      auditRepository: options.repository,
      allowed: new Map(allowed.map(row => [String(row.id), revision(row)])),
      tunnels: new Set(),
      closed: false,
    };
    this.grants.set(key, grant);
    return {
      payload: {
        grant: secret,
        targets: rows.map(row => view(row)),
        allowed: allowed.map(row => String(row.id)),
        limits: this.grantLimits(),
      },
      close: () => this.revoke(grant),
    };
  }

  /**
   * A grant for one assistant-computer turn (management assistant or Feishu group assistant, including start_own_task),
   * or null when no verified key-only SSH host is authorized for this turn. Re-evaluates `resolve()` and `live()` on
   * every check, sign, tunnel open and reconcile call.
   */
  issueAssistant(options: AssistantSshGrantOptions): { payload: SshGrantPayload; targets: AssistantSshTarget[]; close: () => void } | null {
    let resolved: ResolvedAssistantSshTarget[];
    try {
      resolved = options.resolve().filter(entry => isVerifiedKeyTarget(entry.row));
    } catch {
      return null;
    }
    if (!resolved.length) return null;
    const secret = 'rsg_' + randomBytes(32).toString('base64url'), key = digest(secret);
    const grant: AssistantGrant = {
      kind: 'assistant',
      store: options.store,
      resolve: options.resolve,
      verify: options.verify,
      live: options.live,
      key,
      computerKey: options.computerKey,
      auditActor: options.subject,
      auditRepository: options.repository ?? null,
      allowed: new Map(resolved.map(entry => [String(entry.row.id), revision(entry.row)])),
      tunnels: new Set(),
      closed: false,
    };
    this.grants.set(key, grant);
    return {
      payload: {
        grant: secret,
        targets: resolved.map(entry => view(entry.row, entry.effectiveAlias)),
        allowed: resolved.map(entry => String(entry.row.id)),
        limits: this.grantLimits(),
      },
      targets: resolved.map(toAssistantSshTarget),
      close: () => this.revoke(grant),
    };
  }

  /** Re-checks all active grants and open tunnels immediately, tearing down any whose authorization or target changed. */
  reconcile(): void {
    for (const grant of [...this.grants.values()]) {
      if (!this.live(grant)) {
        this.revoke(grant);
        continue;
      }
      for (const tunnel of [...grant.tunnels]) {
        if (!this.target(grant, tunnel.targetId)) tunnel.close();
      }
    }
  }

  private revoke(grant: Grant) {
    grant.closed = true;
    if (this.grants.get(grant.key) === grant) this.grants.delete(grant.key);
    for (const tunnel of [...grant.tunnels]) tunnel.close();
  }
  private live(grant: Grant) {
    if (grant.closed) return false;
    try { return grant.live() === true; } catch { return false; }
  }
  /** The target, if this run may use it now: verified key-only host, same identity as at start, and live authorization satisfied. */
  private target(grant: Grant, id: string): Row | null {
    if (!this.live(grant) || !targetId.test(id)) return null;
    const expectedRevision = grant.allowed.get(id);
    if (!expectedRevision) return null;
    if (grant.kind === 'assistant') {
      let current: ResolvedAssistantSshTarget[];
      try { current = grant.resolve(); } catch { return null; }
      const entry = current.find(item => String(item.row.id) === id);
      if (!entry || !isVerifiedKeyTarget(entry.row) || revision(entry.row) !== expectedRevision) return null;
      return entry.row;
    }
    const row = projectTarget(grant.store, grant.repository, id);
    if (!row || expectedRevision !== revision(row) || !permits(row, grant.trusted)) return null;
    return row;
  }
  private grantOf(req: IncomingMessage) {
    const match = /^Bearer (rsg_[A-Za-z0-9_-]{43})$/.exec(String(req.headers.authorization ?? ''));
    return match ? this.grants.get(digest(match[1]!)) : undefined;
  }
  // Every refusal and every use is audited under the task/session, never with key material.
  private audit(grant: Grant, action: string, target: string) {
    try { grant.store.audit(grant.auditActor, 'ssh_target.' + action, targetId.test(target) ? target : 'invalid', grant.auditRepository); } catch { /* A closed store. */ }
  }

  /** POST /v1/ssh/{check,sign} on the computers' gateway socket. Returns false for other paths. */
  request(req: IncomingMessage, res: ServerResponse): boolean {
    if (!(req.url ?? '').startsWith('/v1/ssh/')) return false;
    const reply = (status: number, value: Record<string, unknown>) => {
      if (res.writableEnded || res.destroyed) return;
      res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' });
      res.end(JSON.stringify(value));
    };
    const route = /^\/v1\/ssh\/(check|sign)$/.exec(req.url ?? '')?.[1];
    if (req.method !== 'POST' || !route) { req.resume(); reply(404, { ok: false, error: 'not_found' }); return true; }
    const grant = this.grantOf(req);
    if (!grant) { req.resume(); reply(401, { ok: false, error: 'ssh_grant_invalid' }); return true; }
    const chunks: Buffer[] = [];
    let size = 0;
    req.on('data', (chunk: Buffer) => { size += chunk.length; if (size <= 256 * 1024) chunks.push(chunk); });
    req.on('error', () => reply(400, { ok: false, error: 'invalid_request' }));
    req.on('end', async () => {
      let input: any;
      try { input = size <= 256 * 1024 ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : null; } catch { input = null; }
      const id = typeof input?.target === 'string' ? input.target : '';
      let row;
      try {
        if (grant.kind === 'assistant') await grant.verify?.();
        row = input ? this.target(grant, id) : null;
      } catch { this.revoke(grant); reply(401,{ok:false,error:'ssh_grant_invalid'}); return; }
      const deny = () => { this.audit(grant, route + '.denied', id); reply(403, { ok: false, error: 'ssh_target_denied' }); };
      if (!row) return deny();
      if (route === 'check') return reply(200, { ok: true });
      let credential: any;
      try { credential = grant.store.secrets.open(row.sealed, 'ssh-target:' + row.id); } catch { return deny(); }
      const data = typeof input.data === 'string' ? Buffer.from(input.data, 'base64') : null;
      if (row.auth !== 'key' || row.verified !== 1 || input.key !== row.public_key || !data || data.length > 64 * 1024 ||
        !Number.isSafeInteger(input.flags) || input.flags < 0 || typeof credential?.private_key !== 'string') return deny();
      try {
        const signature = sshSignature(credential.private_key, data, input.flags);
        this.audit(grant, 'sign.ok', row.id);
        reply(200, { ok: true, signature: signature.toString('base64') });
      } catch { deny(); }
    });
    return true;
  }

  /**
   * GET /v1/ssh/tunnel/<target> with Upgrade: bot-ssh-tunnel.
   * Connects exclusively to the target's registered host:port — directly or via control-plane jump-host forwardOut.
   */
  upgrade(req: IncomingMessage, socket: Duplex, head: Buffer): boolean {
    if (!(req.url ?? '').startsWith('/v1/ssh/')) return false;
    socket.on('error', () => {});
    const refuse = (status: number, error: string) => {
      if (socket.destroyed) return;
      socket.end(`HTTP/1.1 ${status} ${status === 403 ? 'Forbidden' : 'Refused'}\r\nContent-Type: application/json\r\nConnection: close\r\n\r\n${JSON.stringify({ ok: false, error })}`);
    };
    const id = /^\/v1\/ssh\/tunnel\/([a-f0-9]{48})$/.exec(req.url ?? '')?.[1];
    if (req.method !== 'GET' || !id || String(req.headers.upgrade ?? '').toLowerCase() !== 'bot-ssh-tunnel') { refuse(400, 'invalid_request'); return true; }
    const grant = this.grantOf(req);
    if (!grant) { refuse(401, 'ssh_grant_invalid'); return true; }
    if(grant.kind==='assistant'&&grant.verify){
      void Promise.resolve().then(grant.verify).then(()=>this.openTunnel(grant,id,socket,head,refuse))
        .catch(()=>{this.revoke(grant);refuse(401,'ssh_grant_invalid');});
      return true;
    }
    return this.openTunnel(grant,id,socket,head,refuse);
  }

  private openTunnel(grant: Grant, id: string, socket: Duplex, head: Buffer, refuse: (status:number,error:string)=>void): boolean {
    const row = this.target(grant, id);
    if (!row) { this.audit(grant, 'tunnel.denied', id); refuse(403, 'ssh_target_denied'); return true; }
    const relayNodeId = typeof row.relay_node === 'string' && row.relay_node.trim() ? row.relay_node.trim() : null;
    let relayHub: ClusterHub | null = null;
    if (relayNodeId) {
      const relayCheck = checkRelayNodeAvailability(grant.store, relayNodeId);
      if (!relayCheck.ok) {
        this.audit(grant, 'tunnel.unavailable', id);
        refuse(503, relayCheck.error);
        return true;
      }
      relayHub = relayCheck.hub;
    }
    const computer = [...this.grants.values()].filter(other => other.computerKey === grant.computerKey).reduce((sum, other) => sum + other.tunnels.size, 0);
    if (grant.tunnels.size >= this.limits.perGrant || computer >= this.limits.perComputer) {
      this.audit(grant, 'tunnel.limited', id); refuse(429, 'ssh_tunnel_limit'); return true;
    }

    let idle: NodeJS.Timeout | undefined, lifetime: NodeJS.Timeout | undefined;
    let open = false, closed = false, streamClosed = false;
    let upstream: Duplex | null = null;
    let relayStream: Duplex | null = null;
    let jumpClient: ssh2.Client | null = null;
    const destroyJump = () => {
      const client = jumpClient;
      jumpClient = null;
      if (client) try { client.destroy(); } catch {}
      if (relayStream && relayStream !== upstream) {
        const rs = relayStream;
        relayStream = null;
        try { rs.destroy(); } catch {}
      }
    };
    const end = () => {
      if (closed) return;
      closed = true;
      clearTimeout(idle); clearTimeout(lifetime); clearTimeout(connecting);
      grant.tunnels.delete(tunnel);
      try { upstream?.destroy(); } catch {}
      upstream = null;
      try { relayStream?.destroy(); } catch {}
      relayStream = null;
      destroyJump();
    };
    // Only an error, a timeout, early abort or a revoked grant cuts the connection; a normal end runs each direction to EOF.
    const tunnel: ActiveTunnel = { targetId: id, close: () => { if (closed) return; end(); socket.destroy(); } };
    // Before the 101 switch the caller still reads an HTTP answer: end with it instead of cutting the connection.
    const fail = (status: number, error: string, action?: 'tunnel.denied' | 'tunnel.failed') => {
      if (closed) return;
      end();
      if (action) this.audit(grant, action, id);
      refuse(status, error);
    };
    grant.tunnels.add(tunnel);
    const touch = () => {
      clearTimeout(idle);
      if (this.limits.idleMs > 0) {
        idle = setTimeout(tunnel.close, this.limits.idleMs);
        idle.unref?.();
      }
    };
    const connecting = setTimeout(() => fail(504, 'ssh_connect_timeout', 'tunnel.failed'), this.limits.connectMs);
    connecting.unref?.();
    socket.once('close', () => { if (!open && !closed) tunnel.close(); });
    socket.on('error', () => tunnel.close());

    const attach = (stream: Duplex) => {
      clearTimeout(connecting);
      // The run may have ended or the target may have changed while connecting.
      if (closed) { stream.destroy(); return; }
      if (!this.target(grant, id)) { stream.destroy(); fail(403, 'ssh_target_denied', 'tunnel.denied'); return; }
      upstream = stream;
      open = true;
      this.audit(grant, 'tunnel.opened', id);
      socket.write('HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: bot-ssh-tunnel\r\n\r\n');
      if (head.length) stream.write(head);
      if (this.limits.lifetimeMs > 0) {
        lifetime = setTimeout(tunnel.close, this.limits.lifetimeMs);
        lifetime.unref?.();
      }
      touch();
      socket.on('data', () => touch());
      stream.on('data', () => touch());
      stream.on('error', () => tunnel.close());
      // pipe() ends each side when the other ends (half-close), so the last answer still reaches the caller.
      socket.pipe(stream);
      stream.pipe(socket);
      let sides = 2;
      socket.on('close', (hadError: boolean) => {
        if (hadError || !socket.readableEnded) { tunnel.close(); return; }
        if (--sides === 0) tunnel.close();
      });
      stream.on('close', () => {
        streamClosed = true;
        // Once the forwarded channel is closed, tear down any underlying jump client immediately.
        destroyJump();
        if (--sides === 0) tunnel.close();
      });
      this.watch();
    };

    if (!row.jump_host) {
      if (relayNodeId && relayHub) {
        relayHub.openTcpTunnel(relayNodeId, {
          host: String(row.host),
          port: Number(row.port),
          timeoutMs: this.limits.connectMs,
        }).then(
          stream => {
            if (closed) { stream.destroy(); return; }
            relayStream = stream;
            attach(stream);
          },
          err => {
            if (closed) return;
            const code = mapRelayTunnelError(err);
            const status = code === 'ssh_relay_connect_timeout' ? 504 : code === 'ssh_relay_target_denied' ? 403 : 503;
            fail(status, code, 'tunnel.failed');
          },
        );
        return true;
      }
      const sock = this.connect(String(row.host), Number(row.port));
      upstream = sock;
      sock.on('error', () => { if (open) tunnel.close(); else fail(502, 'ssh_connect_failed', 'tunnel.failed'); });
      sock.once('connect', () => attach(sock));
      return true;
    }

    let credential: any;
    try { credential = grant.store.secrets.open(row.sealed, 'ssh-target:' + row.id); }
    catch { fail(403, 'ssh_target_denied', 'tunnel.denied'); return true; }
    const jumpSecret = typeof credential?.jump_private_key === 'string' && credential.jump_private_key.length
      ? credential.jump_private_key : credential?.private_key;
    const jumpKey = typeof jumpSecret === 'string' ? parsedPrivateKey(jumpSecret) : null;
    if (!jumpKey) { fail(403, 'ssh_target_denied', 'tunnel.denied'); return true; }

    const startJump = (sock?: Duplex) => {
      if (closed) { sock?.destroy(); return; }
      const client = new ssh2.Client();
      jumpClient = client;
      let jumpVerified = false, jumpAttempted = false, jumpError: string | null = null;
      client.on('error', (reason: Error & { level?: string }) => {
        if (open) { if (!streamClosed) tunnel.close(); return; }
        const code = jumpError ?? (reason.level === 'client-authentication' ? 'ssh_jump_auth_failed'
          : reason.level === 'client-timeout' ? 'ssh_connect_timeout' : 'ssh_jump_connect_failed');
        fail(code === 'ssh_connect_timeout' ? 504 : 502, code, 'tunnel.failed');
      });
      client.once('close', () => {
        if (open) { if (!streamClosed && !closed) tunnel.close(); return; }
        fail(502, jumpError ?? 'ssh_jump_connect_failed', 'tunnel.failed');
      });
      client.once('ready', () => {
        if (closed) return;
        if (!jumpVerified || !jumpAttempted || !this.target(grant, id)) { fail(403, 'ssh_target_denied', 'tunnel.denied'); return; }
        client.forwardOut('127.0.0.1', 0, String(row.host), Number(row.port), (err, channel) => {
          if (closed) { channel?.destroy(); return; }
          if (err || !channel) { fail(502, 'ssh_connect_failed', 'tunnel.failed'); return; }
          attach(channel);
        });
      });
      try {
        client.connect({
          ...(sock ? { sock } : { host: String(row.jump_host), port: Number(row.jump_port) }),
          username: String(row.jump_username),
          readyTimeout: this.limits.connectMs,
          algorithms: { serverHostKey: [...SERVER_HOST_KEY_ALGORITHMS] },
          hostVerifier: (key: Buffer) => {
            jumpVerified = hostKeyInfo(key).fingerprint === row.jump_host_key_sha256;
            if (!jumpVerified) jumpError = 'ssh_jump_host_key_mismatch';
            return jumpVerified;
          },
          authHandler: () => {
            if (!jumpVerified || jumpAttempted || closed) return false;
            if (!this.target(grant, id)) { jumpError = 'ssh_target_denied'; return false; }
            jumpAttempted = true;
            return { type: 'publickey', username: String(row.jump_username), key: jumpKey };
          },
        });
      } catch { fail(502, 'ssh_jump_connect_failed', 'tunnel.failed'); }
    };

    if (relayNodeId && relayHub) {
      relayHub.openTcpTunnel(relayNodeId, {
        host: String(row.jump_host),
        port: Number(row.jump_port),
        timeoutMs: this.limits.connectMs,
      }).then(
        stream => {
          if (closed) { stream.destroy(); return; }
          relayStream = stream;
          startJump(stream);
        },
        err => {
          if (closed) return;
          const code = mapRelayTunnelError(err);
          const status = code === 'ssh_relay_connect_timeout' ? 504 : code === 'ssh_relay_target_denied' ? 403 : 503;
          fail(status, code, 'tunnel.failed');
        },
      );
      return true;
    }

    startJump();
    return true;
  }

  // A run can end before its caller closes the grant (a cancel revokes its token or permissions/targets change): tunnels close promptly.
  private watch() {
    if (this.watcher) return;
    this.watcher = setInterval(() => {
      this.reconcile();
      let open = 0;
      for (const grant of this.grants.values()) open += grant.tunnels.size;
      if (!open && this.watcher) { clearInterval(this.watcher); this.watcher = null; }
    }, 30_000);
    this.watcher.unref?.();
  }
}

export const sshAccess = new SshAccess();
