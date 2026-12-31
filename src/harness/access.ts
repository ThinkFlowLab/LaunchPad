import {stop} from '../agent/common.js';
import type { RolePermissions } from '../roles/permissions.js';
import { githubReadScopes, permissionTools } from '../roles/permissions.js';

/** Effective execution access, prepared once by the trusted caller. MCP authorization stays at its own endpoints. */
export interface HarnessAccess {
  workspace: 'none' | 'read' | 'write';
  /** File-tool switches are distinct from filesystem writes already possible through an allowed shell. */
  fileTools?: 'none' | 'read' | 'write';
  commands: boolean;
  network: boolean;
  github: { repository: string | null; scopes: string[] };
  /** Whether the workspace checkout commit is the repository's trusted base branch (never an external PR head or untrusted ref). */
  trustedCheckout?: boolean;
  /** Trusted base-branch root `AGENTS.md` content supplied when `trustedCheckout` is false so untrusted checkout `AGENTS.md` is ignored. */
  trustedAgentsMd?: string | null;
  /** Trusted base-branch root `CLAUDE.md` content supplied when `trustedCheckout` is false so untrusted checkout `CLAUDE.md` is ignored. */
  trustedClaudeMd?: string | null;
}
export function harnessAccess(
  permissions: RolePermissions,
  network: boolean,
  repository: string | null,
  ceiling?: { read: boolean; write: boolean; commands: boolean; trustedCheckout?: boolean; trustedAgentsMd?: string | null; trustedClaudeMd?: string | null },
): HarnessAccess {
  const tools = new Set(permissionTools(permissions));
  const fileTools=tools.has('write_file') && ceiling?.write!==false ? 'write' : tools.has('read_file') && ceiling?.read!==false ? 'read' : 'none';
  const commands=tools.has('run_command') && ceiling?.commands!==false;
  return {
    workspace: commands ? 'write' : fileTools, fileTools, commands, network,
    github: { repository, scopes: githubReadScopes(permissions) },
    ...(ceiling?.trustedCheckout !== undefined ? { trustedCheckout: ceiling.trustedCheckout } : {}),
    ...(ceiling?.trustedAgentsMd ? { trustedAgentsMd: ceiling.trustedAgentsMd } : {}),
    ...(ceiling?.trustedClaudeMd ? { trustedClaudeMd: ceiling.trustedClaudeMd } : {}),
  };
}

/** Pi/Claude/Antigravity tool switches alone cannot make an arbitrary shell read-only. Refuse this unsupported combination explicitly. */
export function checkHarnessAccess(backend:string,access:HarnessAccess|undefined):void {
  if(access && ['pi','claude_code','antigravity_cli'].includes(backend) && access.commands && access.workspace!=='write')
    stop('harness_permission_mismatch','waiting_configuration',`${backend}: this runner cannot enforce read-only files with arbitrary shell commands. Use a read-only execution environment or disable commands; no session was started.`);
}

/** Native Pi tools registered inside `runner/pi-entry.mjs` for a given `HarnessAccess` capability set. */
export function piNativeToolNames(access: HarnessAccess | undefined): string[] {
  if (!access) return [];
  const fileAccess = access.fileTools ?? access.workspace;
  return [
    ...(fileAccess !== 'none' ? ['read', 'grep', 'find', 'ls'] : []),
    ...(fileAccess === 'write' ? ['edit', 'write'] : []),
    ...(access.commands ? ['bash', 'manage_background'] : []),
  ];
}

/**
 * Low-level tools replaced by Pi's native tools and credential helpers when `native_access` is enabled.
 * Mirrors `NATIVE_CLI_REPLACED_TOOLS` per capability bit so each legacy tool is suppressed only when the
 * corresponding native capability is enabled (preserving `start_agent`, finishing tools, snapshot tools
 * `read_version_file`/`compare_versions`, and platform/GitHub tools).
 */
export function piReplacedTools(access: HarnessAccess | undefined): Set<string> {
  const replaced = new Set<string>();
  if (!access) return replaced;
  const fileAccess = access.fileTools ?? access.workspace;
  if (fileAccess !== 'none') replaced.add('read_file');
  if (fileAccess === 'write') replaced.add('write_file');
  if (access.commands) {
    replaced.add('run_command');
    replaced.add('github_read_token');
  }
  return replaced;
}
