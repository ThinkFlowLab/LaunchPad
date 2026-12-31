import { mkdir, readdir, rename, stat, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

async function writeJsonAtomic(filePath, value) {
  const tmpPath = `${filePath}.tmp`;
  await writeFile(tmpPath, JSON.stringify(value, null, 2) + '\n', { mode: 0o600 });
  await rename(tmpPath, filePath);
}

/**
 * Prepares the Antigravity CLI home directory inside the project computer container:
 * - Writes a zero-secret placeholder `antigravity-oauth-token` carrying only the short-lived `BOT_RUN_TOKEN`
 *   (no real OAuth tokens ever enter the container; omitting `unified: true` avoids local refresh-token validation).
 * - Writes `settings.json` mapping LaunchPad's `execution_access` and `egress` policy to `trustedWorkspaces`
 *   and `permissions.allow` / `permissions.deny`. Untrusted checkouts (`trustedCheckout === false`) NEVER add
 *   the repository root to `trustedWorkspaces`, keeping `agy` in Restricted Mode.
 * - Writes `~/.gemini/config/skills.json` pointing exclusively at the control-plane materialized read-only skill mount.
 */
export async function configureAntigravity(config, env, root) {
  const home = env.HOME;
  const geminiDir = join(home, '.gemini');
  const cliDir = join(geminiDir, 'antigravity-cli');
  const configDir = join(geminiDir, 'config');
  await Promise.all([
    mkdir(cliDir, { recursive: true, mode: 0o700 }),
    mkdir(configDir, { recursive: true, mode: 0o700 }),
  ]);

  // Remove any stale unified session/token files so `agy` exclusively reads the placeholder consumer token.
  await Promise.all([
    unlink(join(cliDir, 'antigravity-oauth-token-unified')).catch(() => {}),
    unlink(join(geminiDir, 'antigravity-unified-session')).catch(() => {}),
  ]);

  const acct = config.antigravity_account && typeof config.antigravity_account === 'object'
    ? config.antigravity_account
    : {};
  const placeholderToken = {
    token: {
      access_token: String(env.BOT_RUN_TOKEN || ''),
      token_type: 'Bearer',
      refresh_token: '',
      expiry: '2099-01-01T00:00:00Z',
    },
    auth_method: typeof acct.auth_method === 'string' && acct.auth_method.trim() ? acct.auth_method.trim() : 'consumer',
    ...(typeof acct.email === 'string' && acct.email.trim() ? { id_token_email: acct.email.trim() } : {}),
    ...(typeof acct.project_id === 'string' && acct.project_id.trim() ? { project_id: acct.project_id.trim() } : {}),
    ...(typeof acct.region === 'string' && acct.region.trim() ? { region: acct.region.trim() } : {}),
    ...(typeof acct.user_tier === 'string' && acct.user_tier.trim() ? { user_tier: acct.user_tier.trim() } : {}),
  };
  await writeJsonAtomic(join(cliDir, 'antigravity-oauth-token'), placeholderToken);

  const access = config.execution_access;
  const files = access?.fileTools ?? access?.workspace ?? 'write';
  const commands = access?.commands ?? true;
  const trusted = access?.trustedCheckout !== false;
  const egress = Boolean(config.egress);

  const allow = ['mcp(bot/*)'];
  const deny = [];
  if (files === 'none') {
    deny.push('read_file(*)', 'write_file(*)');
  } else if (files === 'read') {
    allow.push('read_file(*)');
    deny.push('write_file(*)');
  } else {
    allow.push('read_file(*)', 'write_file(*)');
  }
  if (commands) {
    allow.push('command(*)');
  } else {
    deny.push('command(*)');
  }
  if (egress) {
    allow.push('read_url(*)', 'execute_url(*)');
  } else {
    deny.push('read_url(*)', 'execute_url(*)');
  }

  const settings = {
    trustedWorkspaces: trusted && root ? [root] : [],
    toolPermission: 'always-proceed',
    artifactReviewPolicy: 'always-proceed',
    enableTerminalSandbox: false,
    allowNonWorkspaceAccess: false,
    autoRunCommands: commands,
    enableTelemetry: false,
    permissions: { allow, deny },
  };
  await writeJsonAtomic(join(cliDir, 'settings.json'), settings);

  const skillDir = typeof env.BOT_MOUNTED_SKILLS_DIR === 'string' && env.BOT_MOUNTED_SKILLS_DIR.trim()
    ? env.BOT_MOUNTED_SKILLS_DIR.trim()
    : null;
  const appliedSkillPaths = skillDir && files !== 'none' ? [skillDir] : [];
  await writeJsonAtomic(join(configDir, 'skills.json'), {
    entries: appliedSkillPaths.map(path => ({ path })),
  });

  // Disable D-Bus keyring lookup so `agy` always reads the file-backed placeholder token.
  env.DBUS_SESSION_BUS_ADDRESS = '';

  const skills = [];
  for (const dir of appliedSkillPaths) {
    const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const skillFile = await stat(join(dir, entry.name, 'SKILL.md')).catch(() => null);
      if (skillFile?.isFile()) skills.push(entry.name);
    }
  }
  skills.sort();
  return { skill_paths: appliedSkillPaths, skills };
}

/** Removes the placeholder run-token file after an Antigravity CLI run completes or fails. */
export async function cleanupAntigravityToken(homeDir) {
  if (!homeDir || typeof homeDir !== 'string') return;
  const geminiDir = join(homeDir, '.gemini');
  const cliDir = join(geminiDir, 'antigravity-cli');
  await Promise.all([
    unlink(join(cliDir, 'antigravity-oauth-token')).catch(() => {}),
    unlink(join(cliDir, 'antigravity-oauth-token.tmp')).catch(() => {}),
    unlink(join(cliDir, 'antigravity-oauth-token-unified')).catch(() => {}),
    unlink(join(geminiDir, 'antigravity-unified-session')).catch(() => {}),
  ]);
}
