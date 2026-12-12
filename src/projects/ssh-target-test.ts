import ssh2 from 'ssh2';
import { clusterSql } from '../cluster/repo.js';
import type { Duplex } from 'node:stream';
import { fail } from '../core/security.js';
import type { Row, Store } from '../storage/database.js';
import { sshTargetView } from './ssh-view.js';
import {
  SERVER_HOST_KEY_ALGORITHMS,
  checkRelayNodeAvailability,
  hostKeyInfo,
  mapRelayTunnelError,
  parsedPrivateKey,
  type SshRelayError,
} from './ssh-access.js';

export type SshTestError =
  | SshRelayError
  | 'ssh_target_changed'
  | 'ssh_target_denied'
  | 'ssh_password_not_supported'
  | 'ssh_host_key_mismatch'
  | 'ssh_jump_host_key_mismatch'
  | 'ssh_auth_failed'
  | 'ssh_jump_auth_failed'
  | 'ssh_credential_invalid'
  | 'ssh_connect_failed'
  | 'ssh_connect_timeout'
  | 'ssh_jump_connect_failed'
  | 'ssh_jump_connect_timeout'
  | 'ssh_jump_forward_failed';

export interface SshProbeOptions {
  host: string;
  port: number;
  username: string;
  privateKey: string;
  expectedHostKeySha256?: string | null;
  jump?: {
    host: string;
    port: number;
    username: string;
    privateKey: string;
    expectedHostKeySha256?: string | null;
  } | null;
  relay?: {
    nodeId: string;
    openTunnel: (host: string, port: number, timeoutMs: number) => Promise<Duplex>;
  } | null;
  checkAuth?: () => SshTestError | null;
  timeoutMs?: number;
}

export type SshProbeResult =
  | {
    ok: true;
    host_key_sha256: string;
    host_key_algorithm: string;
    jump_host_key_sha256?: string;
    jump_host_key_algorithm?: string;
  }
  | { ok: false; error: SshTestError };

/**
 * Single public-key authentication probe from the control plane (direct or via jump-host forwardOut).
 * Captures target (and optional jump) host key SHA-256 fingerprint + algorithm, optionally verifies pinned fingerprints,
 * authenticates with the private key(s), and disconnects immediately without opening a shell channel.
 */
export async function probeSshConnection(options: SshProbeOptions): Promise<SshProbeResult> {
  const targetKey = parsedPrivateKey(options.privateKey);
  if (!targetKey) return { ok: false, error: 'ssh_credential_invalid' };
  const jumpKey = options.jump ? parsedPrivateKey(options.jump.privateKey) : null;
  if (options.jump && !jumpKey) return { ok: false, error: 'ssh_credential_invalid' };

  const timeoutMs = options.timeoutMs ?? 15_000;
  const hopTimeoutMs = Math.min(10_000, timeoutMs);

  return new Promise<SshProbeResult>(resolve => {
    let settled = false;
    let jumpClient: ssh2.Client | null = null;
    let targetClient: ssh2.Client | null = null;
    let forwardStream: Duplex | null = null;
    let relayStream: Duplex | null = null;
    let jumpInfo: { fingerprint: string; algorithm: string } | null = null;
    let targetInfo: { fingerprint: string; algorithm: string } | null = null;

    const cleanup = () => {
      clearTimeout(overallTimer);
      try { targetClient?.destroy(); } catch {}
      targetClient = null;
      try { forwardStream?.destroy(); } catch {}
      forwardStream = null;
      try { jumpClient?.destroy(); } catch {}
      jumpClient = null;
      try { relayStream?.destroy(); } catch {}
      relayStream = null;
    };
    const finish = (result: SshProbeResult) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(result);
    };
    const overallTimer = setTimeout(() => {
      finish({
        ok: false,
        error: options.relay && !relayStream
          ? 'ssh_relay_connect_timeout'
          : options.jump && !forwardStream
            ? 'ssh_jump_connect_timeout'
            : 'ssh_connect_timeout',
      });
    }, timeoutMs);
    overallTimer.unref?.();

    const connectTarget = (sock?: Duplex) => {
      const client = new ssh2.Client();
      targetClient = client;
      let verified = false, attempted = false, stopped: SshTestError | null = null;
      client.on('error', (reason: Error & { level?: string }) => {
        const code: SshTestError = reason.level === 'client-authentication' ? 'ssh_auth_failed'
          : reason.level === 'client-timeout' ? 'ssh_connect_timeout' : 'ssh_connect_failed';
        finish({ ok: false, error: stopped ?? code });
      });
      client.once('close', () => finish({ ok: false, error: stopped ?? 'ssh_connect_failed' }));
      client.once('ready', () => {
        if (!verified || !attempted || !targetInfo) { finish({ ok: false, error: stopped ?? 'ssh_auth_failed' }); return; }
        const authErr = options.checkAuth?.() ?? null;
        if (authErr) { finish({ ok: false, error: authErr }); return; }
        finish({
          ok: true,
          host_key_sha256: targetInfo.fingerprint,
          host_key_algorithm: targetInfo.algorithm,
          ...(jumpInfo ? { jump_host_key_sha256: jumpInfo.fingerprint, jump_host_key_algorithm: jumpInfo.algorithm } : {}),
        });
      });
      try {
        client.connect({
          ...(sock ? { sock } : { host: options.host, port: options.port }),
          username: options.username,
          readyTimeout: hopTimeoutMs,
          algorithms: { serverHostKey: [...SERVER_HOST_KEY_ALGORITHMS] },
          hostVerifier: (key: Buffer) => {
            targetInfo = hostKeyInfo(key);
            if (options.expectedHostKeySha256) {
              verified = targetInfo.fingerprint === options.expectedHostKeySha256;
              if (!verified) stopped = 'ssh_host_key_mismatch';
            } else {
              verified = true;
            }
            return verified;
          },
          authHandler: () => {
            if (!verified || attempted) return false;
            stopped = options.checkAuth?.() ?? null;
            if (stopped) return false;
            attempted = true;
            return { type: 'publickey', username: options.username, key: targetKey };
          },
        });
      } catch {
        finish({ ok: false, error: 'ssh_connect_failed' });
      }
    };

    const startJump = (sock?: Duplex) => {
      const jump = options.jump!;
      const jClient = new ssh2.Client();
      jumpClient = jClient;
      let jumpVerified = false, jumpAttempted = false, jumpStopped: SshTestError | null = null;
      jClient.on('error', (reason: Error & { level?: string }) => {
        const code: SshTestError = reason.level === 'client-authentication' ? 'ssh_jump_auth_failed'
          : reason.level === 'client-timeout' ? 'ssh_jump_connect_timeout' : 'ssh_jump_connect_failed';
        finish({ ok: false, error: jumpStopped ?? code });
      });
      jClient.once('close', () => finish({ ok: false, error: jumpStopped ?? 'ssh_jump_connect_failed' }));
      jClient.once('ready', () => {
        if (!jumpVerified || !jumpAttempted || !jumpInfo) { finish({ ok: false, error: jumpStopped ?? 'ssh_jump_auth_failed' }); return; }
        const authErr = options.checkAuth?.() ?? null;
        if (authErr) { finish({ ok: false, error: authErr }); return; }
        jClient.forwardOut('127.0.0.1', 0, options.host, options.port, (err, stream) => {
          if (settled) { stream?.destroy(); return; }
          if (err || !stream) { finish({ ok: false, error: 'ssh_jump_forward_failed' }); return; }
          forwardStream = stream;
          connectTarget(stream);
        });
      });
      try {
        jClient.connect({
          ...(sock ? { sock } : { host: jump.host, port: jump.port }),
          username: jump.username,
          readyTimeout: hopTimeoutMs,
          algorithms: { serverHostKey: [...SERVER_HOST_KEY_ALGORITHMS] },
          hostVerifier: (key: Buffer) => {
            jumpInfo = hostKeyInfo(key);
            if (jump.expectedHostKeySha256) {
              jumpVerified = jumpInfo.fingerprint === jump.expectedHostKeySha256;
              if (!jumpVerified) jumpStopped = 'ssh_jump_host_key_mismatch';
            } else {
              jumpVerified = true;
            }
            return jumpVerified;
          },
          authHandler: () => {
            if (!jumpVerified || jumpAttempted) return false;
            jumpStopped = options.checkAuth?.() ?? null;
            if (jumpStopped) return false;
            jumpAttempted = true;
            return { type: 'publickey', username: jump.username, key: jumpKey };
          },
        });
      } catch {
        finish({ ok: false, error: 'ssh_jump_connect_failed' });
      }
    };

    if (options.relay) {
      const firstHopHost = options.jump ? options.jump.host : options.host;
      const firstHopPort = options.jump ? options.jump.port : options.port;
      options.relay.openTunnel(firstHopHost, firstHopPort, hopTimeoutMs).then(
        stream => {
          if (settled) { stream.destroy(); return; }
          relayStream = stream;
          if (options.jump) startJump(stream);
          else connectTarget(stream);
        },
        err => finish({ ok: false, error: mapRelayTunnelError(err) }),
      );
      return;
    }

    if (!options.jump) {
      connectTarget();
      return;
    }
    startJump();
  });
}

export interface TestSshTargetOptions {
  /**
   * Called when testing an unpinned saved target succeeds and requires admin TOFU fingerprint confirmation
   * before persisting `host_key_sha256` and enabling `verified = 1`.
   */
  issueProbeToken?: (info: {
    targetId: string;
    host: string;
    port: number;
    username: string;
    publicKey: string;
    jumpHost: string | null;
    jumpPort: number | null;
    jumpUsername: string | null;
    jumpPublicKey: string | null;
    relayNode: string | null;
    hostKeySha256: string;
    hostKeyAlgorithm: string;
    jumpHostKeySha256: string | null;
    jumpHostKeyAlgorithm: string | null;
  }) => { token: string; expiresInSeconds: number };
}

const lookupColumns = ['alias', 'host', 'port', 'host_key_sha256', 'username', 'auth', 'relay_node', 'public_key', 'sealed',
  'jump_host', 'jump_port', 'jump_username', 'jump_host_key_sha256', 'verified'];

/**
 * Tests an already saved SSH target from the control plane.
 * - If host key fingerprint(s) are already pinned, strictly verifies them (detecting MITM) and marks `verified = 1`.
 * - If host key fingerprint(s) are not yet pinned (saved before first test), authenticates with the sealed key,
 *   captures fingerprint(s) and returns `needs_fingerprint_confirmation: true` with a single-use `probe_token`.
 */
export async function testSshTarget(
  store: Store,
  actorId: string,
  id: string,
  project: string | null,
  options: TestSshTargetOptions = {},
) {
  const lookupText = `SELECT ${lookupColumns.join(',')}
    FROM ssh_targets
    WHERE id=? AND (owner_project IS ? OR (owner_project IS NULL AND EXISTS
        (SELECT 1 FROM ssh_target_projects WHERE target_id=? AND repository_id=?)))`;
  // The probe checks the target again on every step, synchronously: from the in-memory view, in the columns above.
  const lookup = (): Row | undefined => {
    const targets = sshTargetView(store), row = targets.target(id);
    if (!row || !((row.owner_project ?? null) === project || (row.owner_project == null && project !== null && targets.linked(id, project)))) return undefined;
    return Object.fromEntries(lookupColumns.map(key => [key, row[key]]));
  };
  const target = lookup();
  if (!target) return fail(404, 'ssh_target_not_found');
  if (target.auth !== 'key') {
    store.audit(actorId, 'ssh_target.test.ssh_password_not_supported', id, project);
    return { ok: false, error: 'ssh_password_not_supported' as const };
  }
  if (target.jump_host && (!target.jump_port || !target.jump_username)) {
    store.audit(actorId, 'ssh_target.test.ssh_credential_invalid', id, project);
    return { ok: false, error: 'ssh_credential_invalid' as const };
  }
  const current = (): SshTestError | null => {
    try { store.checkAuthorization(); } catch { return 'ssh_target_denied'; }
    const row = lookup();
    return row && Object.keys(target).every(key => row[key] === target[key]) ? null : 'ssh_target_changed';
  };
  let privateKey: string;
  let jumpPrivateKey: string | null = null;
  try {
    const credential = store.secrets.open(target.sealed, 'ssh-target:' + id);
    if (typeof credential?.private_key !== 'string' || !credential.private_key) throw new Error('missing_key');
    privateKey = credential.private_key;
    if (typeof credential.jump_private_key === 'string' && credential.jump_private_key) {
      jumpPrivateKey = credential.jump_private_key;
    }
  } catch {
    store.audit(actorId, 'ssh_target.test.ssh_credential_invalid', id, project);
    return { ok: false, error: 'ssh_credential_invalid' as const };
  }

  const relayNodeId = typeof target.relay_node === 'string' && target.relay_node.trim() ? target.relay_node.trim() : null;
  let relayOption: SshProbeOptions['relay'] = null;
  if (relayNodeId) {
    const relayCheck = checkRelayNodeAvailability(store, relayNodeId);
    if (!relayCheck.ok) {
      store.audit(actorId, 'ssh_target.test.' + relayCheck.error, id, project);
      return { ok: false, error: relayCheck.error };
    }
    const hub = relayCheck.hub;
    relayOption = {
      nodeId: relayNodeId,
      openTunnel: (host, port, timeoutMs) => hub.openTcpTunnel(relayNodeId, { host, port, timeoutMs }),
    };
  }

  const pinnedTargetFp = typeof target.host_key_sha256 === 'string' && target.host_key_sha256.trim() ? target.host_key_sha256.trim() : null;
  const pinnedJumpFp = target.jump_host
    ? (typeof target.jump_host_key_sha256 === 'string' && target.jump_host_key_sha256.trim() ? target.jump_host_key_sha256.trim() : null)
    : null;
  const needsFingerprintPin = !pinnedTargetFp || (Boolean(target.jump_host) && !pinnedJumpFp);

  const result = await probeSshConnection({
    host: String(target.host),
    port: Number(target.port),
    username: String(target.username),
    privateKey,
    expectedHostKeySha256: pinnedTargetFp,
    jump: target.jump_host ? {
      host: String(target.jump_host),
      port: Number(target.jump_port),
      username: String(target.jump_username),
      privateKey: jumpPrivateKey ?? privateKey,
      expectedHostKeySha256: pinnedJumpFp,
    } : null,
    relay: relayOption,
    checkAuth: current,
  });

  if (!result.ok) {
    store.audit(actorId, 'ssh_target.test.' + result.error, id, project);
    return result;
  }

  if (needsFingerprintPin) {
    const changedErr = current();
    if (changedErr) {
      store.audit(actorId, 'ssh_target.test.' + changedErr, id, project);
      return { ok: false, error: changedErr };
    }
    if (!options.issueProbeToken) {
      store.audit(actorId, 'ssh_target.test.ssh_credential_invalid', id, project);
      return { ok: false, error: 'ssh_credential_invalid' as const };
    }
    const targetPublicKey = typeof target.public_key === 'string' ? target.public_key : '';
    const jumpPublicKey = target.jump_host
      ? (jumpPrivateKey ? (parsedPrivateKey(jumpPrivateKey)?.getPublicSSH().toString('base64') ?? targetPublicKey) : targetPublicKey)
      : null;
    const issued = options.issueProbeToken({
      targetId: id,
      host: String(target.host),
      port: Number(target.port),
      username: String(target.username),
      publicKey: targetPublicKey,
      jumpHost: target.jump_host ? String(target.jump_host) : null,
      jumpPort: target.jump_host ? Number(target.jump_port) : null,
      jumpUsername: target.jump_host ? String(target.jump_username) : null,
      jumpPublicKey,
      relayNode: relayNodeId,
      hostKeySha256: result.host_key_sha256,
      hostKeyAlgorithm: result.host_key_algorithm,
      jumpHostKeySha256: result.jump_host_key_sha256 ?? null,
      jumpHostKeyAlgorithm: result.jump_host_key_algorithm ?? null,
    });
    store.audit(actorId, 'ssh_target.test.probed', id, project);
    const fmtAddr = (u: string, h: string, p: number) => `${u}@${h.includes(':') ? `[${h}]` : h}:${p}`;
    return {
      ok: true,
      verified: false,
      needs_fingerprint_confirmation: true,
      probe_token: issued.token,
      expires_in_seconds: issued.expiresInSeconds,
      relay_node: relayNodeId,
      target: {
        address: fmtAddr(String(target.username), String(target.host), Number(target.port)),
        host: String(target.host),
        port: Number(target.port),
        username: String(target.username),
        host_key_sha256: result.host_key_sha256,
        host_key_algorithm: result.host_key_algorithm,
      },
      jump: target.jump_host ? {
        address: fmtAddr(String(target.jump_username), String(target.jump_host), Number(target.jump_port)),
        host: String(target.jump_host),
        port: Number(target.jump_port),
        username: String(target.jump_username),
        host_key_sha256: result.jump_host_key_sha256!,
        host_key_algorithm: result.jump_host_key_algorithm!,
      } : null,
    };
  }

  const verifiedAt = new Date().toISOString();
  // Checked again in PostgreSQL with the target locked: an edit committed during the probe is seen, one sent now waits.
  const commitError = await store.pg.transaction(async (): Promise<SshTestError | null> => {
    try { store.checkAuthorization(); } catch { return 'ssh_target_denied'; }
    const row = await clusterSql.get(store, `${lookupText} FOR UPDATE OF ssh_targets`, id, project, id, project);
    if (!row || !Object.keys(target).every(key => row[key] === target[key])) return 'ssh_target_changed';
    await clusterSql.run(store, 'UPDATE ssh_targets SET verified=1,verified_at=? WHERE id=?', verifiedAt, id);
    return null;
  });
  if (!commitError) store.audit(actorId, 'ssh_target.test.ok', id, project);
  if (commitError) {
    store.audit(actorId, 'ssh_target.test.' + commitError, id, project);
    return { ok: false, error: commitError };
  }
  return {
    ok: true,
    verified: true,
    verified_at: verifiedAt,
    host_key_sha256: result.host_key_sha256,
    host_key_algorithm: result.host_key_algorithm,
    ...(result.jump_host_key_sha256 ? {
      jump_host_key_sha256: result.jump_host_key_sha256,
      jump_host_key_algorithm: result.jump_host_key_algorithm,
    } : {}),
  };
}
