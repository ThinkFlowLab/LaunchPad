import { fail } from '../core/security.js';
import type { AutoMergePolicy } from '../github/merge-policy.js';
import { ceilingLevels, ceilingTitles, covers, lowestTier, type Ceiling, type WriteTier } from './ceiling.js';

/**
 * Unified GitHub permission grant model (#423): shared across project event triggers, deterministic scripts,
 * generic task write grants (`task_write_grants`), and LLM event dispatch (`task_type` minimum-permission mapping).
 */
export const GITHUB_WRITE_GRANT_TIERS = ['none', 'comment', 'issue', 'develop', 'merge'] as const;
export type GithubWriteGrantTier = (typeof GITHUB_WRITE_GRANT_TIERS)[number];
export const GITHUB_WRITE_GRANT_TIER_SET: ReadonlySet<string> = new Set(GITHUB_WRITE_GRANT_TIERS);

export const GITHUB_GRANT_CAPABILITIES = [
  'review',
  'pull_request',
  'actions_rerun',
  'workflow_dispatch',
  'board_data',
] as const;
export type GithubGrantCapability = (typeof GITHUB_GRANT_CAPABILITIES)[number];
export const GITHUB_GRANT_CAPABILITY_SET: ReadonlySet<string> = new Set(GITHUB_GRANT_CAPABILITIES);

export interface GithubPermissionGrant {
  github_write_tier: GithubWriteGrantTier;
  capabilities: GithubGrantCapability[];
}

export const GITHUB_WRITE_GRANT_TIER_TITLES: Record<GithubWriteGrantTier, string> = {
  none: '只读（无 GitHub 写入）',
  comment: '可评论',
  issue: '可提 Issue',
  develop: '可开 PR',
  merge: '可合并',
};

export const GITHUB_GRANT_CAPABILITY_TITLES: Record<GithubGrantCapability, string> = {
  review: '发布正式检视（review）',
  pull_request: '改代码并开 bot PR（pull_request）',
  actions_rerun: '重跑失败 Actions（actions_rerun）',
  workflow_dispatch: '受控触发指定 Workflow（workflow_dispatch）',
  board_data: '受窄写入公开看板数据（board_data）',
};

const CAPABILITY_MIN_CEILING: Record<GithubGrantCapability, Ceiling> = {
  review: 'comment',
  pull_request: 'develop',
  actions_rerun: 'issue',
  workflow_dispatch: 'issue',
  board_data: 'read',
};

export function isGithubWriteGrantTier(value: unknown): value is GithubWriteGrantTier {
  return typeof value === 'string' && GITHUB_WRITE_GRANT_TIER_SET.has(value);
}

export function isGithubGrantCapability(value: unknown): value is GithubGrantCapability {
  return typeof value === 'string' && GITHUB_GRANT_CAPABILITY_SET.has(value);
}

export function grantTierToCeiling(tier: GithubWriteGrantTier): Ceiling {
  return tier === 'none' ? 'read' : tier;
}

export function ceilingToGrantTier(ceiling: Ceiling): GithubWriteGrantTier {
  return ceiling === 'read' ? 'none' : ceiling;
}

export function grantTierRank(tier: GithubWriteGrantTier): number {
  return ceilingLevels.indexOf(grantTierToCeiling(tier));
}

export function grantTierCovers(holder: GithubWriteGrantTier, needed: GithubWriteGrantTier): boolean {
  return grantTierRank(holder) >= grantTierRank(needed);
}

export function minGrantTier(a: GithubWriteGrantTier, b: GithubWriteGrantTier): GithubWriteGrantTier {
  return ceilingToGrantTier(lowestTier([grantTierToCeiling(a), grantTierToCeiling(b)]));
}

export function capGrantTierByCeiling(tier: GithubWriteGrantTier, ceiling: Ceiling): GithubWriteGrantTier {
  return ceilingToGrantTier(lowestTier([grantTierToCeiling(tier), ceiling]));
}

export function capabilityMinCeiling(capability: GithubGrantCapability): Ceiling {
  return CAPABILITY_MIN_CEILING[capability];
}

/** The highest project/actor write tier required to authorize every part of a `GithubPermissionGrant`. */
export function permissionGrantRequiredCeiling(grant: GithubPermissionGrant): Ceiling {
  let needed: Ceiling = grantTierToCeiling(grant.github_write_tier);
  for (const cap of grant.capabilities) {
    const capLevel = capabilityMinCeiling(cap);
    if (!covers(needed, capLevel)) needed = capLevel;
  }
  return needed;
}

/** Canonical ordered list of legacy `writes` strings synchronized with a `GithubPermissionGrant`. */
export function permissionGrantToWrites(grant: GithubPermissionGrant): string[] {
  const ordered: string[] = [];
  if (grant.capabilities.includes('pull_request')) ordered.push('pull_request');
  if (grant.capabilities.includes('review')) ordered.push('review');
  if (grant.github_write_tier !== 'none') ordered.push('github');
  if (grant.capabilities.includes('actions_rerun')) ordered.push('actions_rerun');
  if (grant.capabilities.includes('workflow_dispatch')) ordered.push('workflow_dispatch');
  if (grant.capabilities.includes('board_data')) ordered.push('board_data');
  return ordered;
}

/** Derives a `GithubPermissionGrant` from a stored/input legacy `writes` array plus optional explicit tier. */
export function permissionGrantFromWrites(
  writes: readonly string[],
  explicitTier?: GithubWriteGrantTier | null,
  defaultGithubTier: GithubWriteGrantTier = 'issue',
): GithubPermissionGrant {
  const capabilities = GITHUB_GRANT_CAPABILITIES.filter(cap => writes.includes(cap));
  const tier: GithubWriteGrantTier = explicitTier && isGithubWriteGrantTier(explicitTier)
    ? explicitTier
    : writes.includes('github')
      ? defaultGithubTier
      : 'none';
  return { github_write_tier: tier, capabilities };
}

/** Strict validator for a user/API-supplied `GithubPermissionGrant` object. */
export function validateGithubPermissionGrant(
  raw: unknown,
  field = 'permissions',
  options: { allowedCapabilities?: readonly GithubGrantCapability[] } = {},
): GithubPermissionGrant {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return fail(400, 'invalid_permission_grant', field);
  }
  const obj = raw as Record<string, unknown>;
  for (const key of Object.keys(obj)) {
    if (key !== 'github_write_tier' && key !== 'capabilities') {
      fail(400, 'invalid_permission_grant', `${field}.${key}`);
    }
  }
  const tierRaw = obj.github_write_tier === undefined ? 'none' : obj.github_write_tier;
  if (!isGithubWriteGrantTier(tierRaw)) {
    return fail(400, 'invalid_permission_grant', `${field}.github_write_tier`, { allowed: [...GITHUB_WRITE_GRANT_TIERS] });
  }
  const allowedCaps = new Set<string>(options.allowedCapabilities ?? GITHUB_GRANT_CAPABILITIES);
  const capabilities: GithubGrantCapability[] = [];
  if (obj.capabilities !== undefined && obj.capabilities !== null) {
    if (!Array.isArray(obj.capabilities) || obj.capabilities.length > GITHUB_GRANT_CAPABILITIES.length) {
      return fail(400, 'invalid_permission_grant', `${field}.capabilities`);
    }
    const seen = new Set<GithubGrantCapability>();
    for (let i = 0; i < obj.capabilities.length; i++) {
      const val = typeof obj.capabilities[i] === 'string' ? obj.capabilities[i].trim() : '';
      if (!isGithubGrantCapability(val) || !allowedCaps.has(val)) {
        return fail(400, 'invalid_permission_grant', `${field}.capabilities[${i}]`, { allowed: [...allowedCaps] });
      }
      if (!seen.has(val)) {
        seen.add(val);
        capabilities.push(val);
      }
    }
  }
  const orderedCaps = GITHUB_GRANT_CAPABILITIES.filter(cap => capabilities.includes(cap));
  return { github_write_tier: tierRaw, capabilities: orderedCaps };
}

export interface PermissionGrantDisplay {
  github_write_tier: GithubWriteGrantTier;
  github_write_tier_title: string;
  effective_github_write_tier: GithubWriteGrantTier;
  effective_github_write_tier_title: string;
  capabilities: GithubGrantCapability[];
  capability_titles: string[];
  constraints: string[];
  summary_zh: string;
}

/** Explicit human-readable permission summary shared by Web Console, Management Assistant, Feishu, and Agent API. */
export function formatPermissionGrantDisplay(
  grant: GithubPermissionGrant,
  options: {
    ceiling?: Ceiling;
    autoMergePolicy?: AutoMergePolicy;
    allowedWorkflows?: readonly string[];
    boardDataRuleIds?: readonly string[];
  } = {},
): PermissionGrantDisplay {
  const effectiveTier = options.ceiling
    ? capGrantTierByCeiling(grant.github_write_tier, options.ceiling)
    : grant.github_write_tier;
  const tierTitle = GITHUB_WRITE_GRANT_TIER_TITLES[grant.github_write_tier];
  const effectiveTitle = GITHUB_WRITE_GRANT_TIER_TITLES[effectiveTier];
  const capTitles = grant.capabilities.map(cap => GITHUB_GRANT_CAPABILITY_TITLES[cap]);
  const constraints: string[] = [];
  if (options.ceiling) {
    constraints.push(`项目权限上限：${ceilingTitles[options.ceiling]} (${options.ceiling})`);
  }
  if (grant.github_write_tier === 'merge' && options.autoMergePolicy) {
    constraints.push(`自动合并策略：${options.autoMergePolicy}`);
  }
  if (grant.capabilities.includes('workflow_dispatch') && options.allowedWorkflows?.length) {
    constraints.push(`Workflow 白名单：${options.allowedWorkflows.join('、')}`);
  }
  if (grant.capabilities.includes('board_data') && options.boardDataRuleIds?.length) {
    constraints.push(`看板数据规则：${options.boardDataRuleIds.join('、')}`);
  }
  if (grant.capabilities.includes('pull_request')) {
    constraints.push('受单活开发锁、非 bot PR 禁写与 .github/workflows/ 红线约束');
  }

  const tierPart = effectiveTier !== grant.github_write_tier
    ? `GitHub 写档位：${tierTitle} (${grant.github_write_tier}，受项目上限实时封顶为 ${effectiveTitle} (${effectiveTier}))`
    : `GitHub 写档位：${tierTitle} (${grant.github_write_tier})`;
  const capPart = capTitles.length ? `专项能力：${capTitles.join('、')}` : '专项能力：无';
  const constraintPart = constraints.length ? `；约束：${constraints.join('；')}` : '';

  return {
    github_write_tier: grant.github_write_tier,
    github_write_tier_title: tierTitle,
    effective_github_write_tier: effectiveTier,
    effective_github_write_tier_title: effectiveTitle,
    capabilities: [...grant.capabilities],
    capability_titles: capTitles,
    constraints,
    summary_zh: `${tierPart}；${capPart}${constraintPart}`,
  };
}

// --- LLM Event Dispatch (`dispatch_ai`) standard task_type -> minimum permission templates --------------------------

export const DISPATCH_TASK_TYPES = [
  'research',
  'test',
  'review',
  'triage',
  'issue_ops',
  'develop',
  'merge',
] as const;
export type DispatchTaskType = (typeof DISPATCH_TASK_TYPES)[number];
export const DISPATCH_TASK_TYPE_SET: ReadonlySet<string> = new Set(DISPATCH_TASK_TYPES);

export interface DispatchTaskTypePolicy {
  task_type: DispatchTaskType;
  default_tier: GithubWriteGrantTier;
  max_tier: GithubWriteGrantTier;
  /** On Issue targets, review tasks may use issue-tier triage labels/assignees. */
  max_tier_on_issue?: GithubWriteGrantTier;
  default_capabilities: readonly GithubGrantCapability[];
  allowed_capabilities: readonly GithubGrantCapability[];
}

export const DISPATCH_TASK_TYPE_POLICIES: Readonly<Record<DispatchTaskType, DispatchTaskTypePolicy>> = {
  research: {
    task_type: 'research',
    default_tier: 'none',
    max_tier: 'comment',
    default_capabilities: [],
    allowed_capabilities: [],
  },
  test: {
    task_type: 'test',
    default_tier: 'none',
    max_tier: 'comment',
    default_capabilities: [],
    allowed_capabilities: [],
  },
  review: {
    task_type: 'review',
    default_tier: 'comment',
    max_tier: 'comment',
    max_tier_on_issue: 'issue',
    default_capabilities: ['review'],
    allowed_capabilities: ['review'],
  },
  triage: {
    task_type: 'triage',
    default_tier: 'issue',
    max_tier: 'issue',
    default_capabilities: [],
    allowed_capabilities: ['actions_rerun'],
  },
  issue_ops: {
    task_type: 'issue_ops',
    default_tier: 'issue',
    max_tier: 'issue',
    default_capabilities: [],
    allowed_capabilities: ['actions_rerun'],
  },
  develop: {
    task_type: 'develop',
    default_tier: 'issue',
    max_tier: 'issue',
    default_capabilities: ['pull_request'],
    allowed_capabilities: ['pull_request', 'actions_rerun'],
  },
  merge: {
    task_type: 'merge',
    default_tier: 'merge',
    max_tier: 'merge',
    default_capabilities: [],
    allowed_capabilities: [],
  },
};

export interface ResolvedDispatchTaskPermission {
  ok: true;
  task_type: DispatchTaskType;
  grant: GithubPermissionGrant;
  writes: string[];
}

export interface RejectedDispatchTaskPermission {
  ok: false;
  code: 'dispatch_task_type_invalid' | 'dispatch_task_type_escalation_forbidden';
  message: string;
}

/**
 * Resolves and validates minimum GitHub permissions for an LLM event-dispatch `create_task` call with `task_type`.
 * Allows equal-or-narrower grants only; strictly forbids escalating tier or adding capabilities outside the class.
 */
export function resolveDispatchTaskTypePermissions(input: {
  task_type: unknown;
  requested_writes?: readonly string[] | null;
  requested_tier?: unknown;
  target_type?: 'issue' | 'pr' | 'branch' | 'commit' | null;
}): ResolvedDispatchTaskPermission | RejectedDispatchTaskPermission {
  if (typeof input.task_type !== 'string' || !DISPATCH_TASK_TYPE_SET.has(input.task_type.trim())) {
    return {
      ok: false,
      code: 'dispatch_task_type_invalid',
      message: `Invalid task_type ${JSON.stringify(input.task_type)}; expected one of ${DISPATCH_TASK_TYPES.join(', ')}.`,
    };
  }
  const taskType = input.task_type.trim() as DispatchTaskType;
  const policy = DISPATCH_TASK_TYPE_POLICIES[taskType];
  const maxTier: GithubWriteGrantTier = input.target_type === 'issue' && policy.max_tier_on_issue
    ? policy.max_tier_on_issue
    : policy.max_tier;

  // Validate requested capabilities (when writes is explicitly passed) against allowed_capabilities of this class.
  const allowedCaps = new Set<GithubGrantCapability>(policy.allowed_capabilities);
  let capabilities: GithubGrantCapability[];
  if (input.requested_writes != null) {
    const requestedCaps: GithubGrantCapability[] = [];
    for (const w of input.requested_writes) {
      if (w === 'github') continue;
      if (!isGithubGrantCapability(w) || !allowedCaps.has(w)) {
        return {
          ok: false,
          code: 'dispatch_task_type_escalation_forbidden',
          message: `task_type="${taskType}" does not permit capability "${w}" (allowed capabilities: ${policy.allowed_capabilities.join(', ') || 'none'}). Narrow permissions or choose the appropriate task_type.`,
        };
      }
      if (!requestedCaps.includes(w)) requestedCaps.push(w);
    }
    capabilities = GITHUB_GRANT_CAPABILITIES.filter(c => requestedCaps.includes(c));
  } else {
    capabilities = [...policy.default_capabilities];
  }

  // Validate requested github_write_tier (must be <= maxTier; never escalate above class cap).
  let tier: GithubWriteGrantTier;
  if (input.requested_tier !== undefined && input.requested_tier !== null) {
    if (!isGithubWriteGrantTier(input.requested_tier)) {
      return {
        ok: false,
        code: 'dispatch_task_type_escalation_forbidden',
        message: `Invalid github_write_tier ${JSON.stringify(input.requested_tier)}; expected one of ${GITHUB_WRITE_GRANT_TIERS.join(', ')}.`,
      };
    }
    if (!grantTierCovers(maxTier, input.requested_tier)) {
      return {
        ok: false,
        code: 'dispatch_task_type_escalation_forbidden',
        message: `task_type="${taskType}" caps github_write_tier at "${maxTier}" (${GITHUB_WRITE_GRANT_TIER_TITLES[maxTier]}); requested "${input.requested_tier}" is forbidden.`,
      };
    }
    tier = input.requested_tier;
  } else if (input.requested_writes != null) {
    if (input.requested_writes.includes('github')) {
      tier = policy.default_tier !== 'none' ? policy.default_tier : maxTier;
    } else {
      // Explicit writes without 'github' narrows github_write_tier to 'none' (except merge where merge needs tier).
      tier = taskType === 'merge' ? 'merge' : 'none';
    }
  } else {
    tier = policy.default_tier;
  }

  const grant: GithubPermissionGrant = {
    github_write_tier: tier,
    capabilities,
  };
  return {
    ok: true,
    task_type: taskType,
    grant,
    writes: permissionGrantToWrites(grant),
  };
}

/** Computes the lower of two WriteTiers (`read < comment < issue < develop < merge`). */
export function capWriteTier(a: WriteTier, b: WriteTier): WriteTier {
  return lowestTier([a, b]);
}

export interface DoubleCapEvaluation {
  allowed: boolean;
  required_tier: Ceiling;
  required_tier_title: string;
  project_ceiling: Ceiling;
  project_ceiling_title: string;
  actor_tier: WriteTier;
  actor_tier_title: string;
  exceeded_project_ceiling: boolean;
  exceeded_actor_tier: boolean;
  reason_zh: string | null;
}

/**
 * Evaluates the double-cap creation boundary (`grant <= projectCeiling` AND `grant <= actorTier`)
 * without throwing, so console cards, management assistant, and Feishu assistant render identical
 * disable states and explanations as server-side enforcement.
 */
export function evaluateDoubleCapPermissions(
  projectCeilingLevel: Ceiling,
  actorTier: WriteTier,
  grant: GithubPermissionGrant,
): DoubleCapEvaluation {
  const needed = permissionGrantRequiredCeiling(grant);
  const exceededProject = !covers(projectCeilingLevel, needed);
  const exceededActor = !covers(actorTier, needed);
  const reasons: string[] = [];
  if (exceededProject) {
    reasons.push(`所需档位「${ceilingTitles[needed]}」（${needed}）超出项目权限上限「${ceilingTitles[projectCeilingLevel]}」（${projectCeilingLevel}）`);
  }
  if (exceededActor) {
    reasons.push(`所需档位「${ceilingTitles[needed]}」（${needed}）超出当前操作人/群绑定的 GitHub 写档位「${ceilingTitles[actorTier]}」（${actorTier}）`);
  }
  return {
    allowed: !exceededProject && !exceededActor,
    required_tier: needed,
    required_tier_title: ceilingTitles[needed],
    project_ceiling: projectCeilingLevel,
    project_ceiling_title: ceilingTitles[projectCeilingLevel],
    actor_tier: actorTier,
    actor_tier_title: ceilingTitles[actorTier],
    exceeded_project_ceiling: exceededProject,
    exceeded_actor_tier: exceededActor,
    reason_zh: reasons.length ? reasons.join('；') + '。' : null,
  };
}
