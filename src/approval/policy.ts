import { fail, type Json } from '../core/security.js';
import {
  APPROVAL_MODES,
  APPROVAL_POLICY_DEFINITIONS_VERSION,
  APPROVAL_SIGNAL_IDS,
  defaultApprovalPolicy,
  type ApprovalCount,
  type ApprovalInvariant,
  type ApprovalMode,
  type ApprovalRiskType,
  type ApprovalSignalId,
  type ApprovalPolicyDocument,
  type StickyApprovalMode,
  APPROVAL_STICKY_DEFAULTS,
  APPROVAL_STICKY_MODES,
} from './types.js';

export const APPROVAL_POLICY_LIMITS = {
  maxDocumentBytes: 64 * 1024,
  maxRiskTypes: 20,
  maxInvariants: 30,
  maxDecisionTriggers: 30,
  maxBackgroundChars: 8000,
  maxNameChars: 120,
  maxDescriptionChars: 4000,
  maxExamplesPerSide: 10,
  maxExampleChars: 500,
  maxSlaHours: 720,
} as const;

const riskIdPattern = /^[a-z][a-z0-9_-]{1,63}$/;
const invariantIdPattern = /^[a-z][a-z0-9_-]{0,63}$/;

/** Platform deterministic red-line risk types. They are hard-coded and can never be edited, removed or lowered. */
export const PLATFORM_RISK_TYPES: Readonly<Record<string, ApprovalRiskType>> = Object.freeze({
  'platform:workflow_change': Object.freeze({
    id: 'platform:workflow_change',
    name: '平台红线：工作流文件变更',
    description: '修改 .github/workflows/ 下的任何文件；始终需要人类维护者审批，禁止自动合入。',
    positive_examples: ['.github/workflows/ci.yml'],
    negative_examples: ['src/workflow.ts'],
    required_approvals: 1,
    self_approval_counts: false,
    ai_approval_allowed: false,
    required_signals: [],
    auto_enqueue_when_green: false,
    high_risk_sla_hours: 24,
  }),
  'platform:trusted_instructions': Object.freeze({
    id: 'platform:trusted_instructions',
    name: '平台红线：可信指令或技能文件变更',
    description: '修改 AGENTS.md、CLAUDE.md、.agents/skills/ 或 .pi/skills/；始终需要人类维护者审批，禁止自动合入。',
    positive_examples: ['AGENTS.md', '.agents/skills/review/SKILL.md'],
    negative_examples: ['docs/guide.md'],
    required_approvals: 1,
    self_approval_counts: false,
    ai_approval_allowed: false,
    required_signals: [],
    auto_enqueue_when_green: false,
    high_risk_sla_hours: 24,
  }),
  'platform:policy_config': Object.freeze({
    id: 'platform:policy_config',
    name: '平台红线：审批策略配置变更',
    description: '审批策略自身（控制面配置或仓库保留路径）的变更；始终需要人类维护者审批，禁止自动合入。',
    positive_examples: ['.launchpad/approval-policy.json', 'control-plane policy revision'],
    negative_examples: ['src/approval/types.ts'],
    required_approvals: 1,
    self_approval_counts: false,
    ai_approval_allowed: false,
    required_signals: [],
    auto_enqueue_when_green: false,
    high_risk_sla_hours: 24,
  }),
  'platform:classifier_error': Object.freeze({
    id: 'platform:classifier_error',
    name: '平台红线：分类器异常（Fail-Closed）',
    description: '语义分类器调用异常、输出未知风险类型或非法时，强制人类维护者审批并禁止自动合入。',
    positive_examples: ['classifier_timeout', 'unknown risk type id'],
    negative_examples: ['classifier matched a configured low-risk type'],
    required_approvals: 1,
    self_approval_counts: false,
    ai_approval_allowed: false,
    required_signals: [],
    auto_enqueue_when_green: false,
    high_risk_sla_hours: 24,
  }),
  'platform:unclassified': Object.freeze({
    id: 'platform:unclassified',
    name: '平台兜底：未命中任何风险类型',
    description: '分类器未命中任何已配置风险类型时的默认安全兜底：需要 1 名人类维护者审批，不自动入队。',
    positive_examples: ['classifier returned no risk type'],
    negative_examples: ['classifier matched a configured risk type'],
    required_approvals: 1,
    self_approval_counts: false,
    ai_approval_allowed: false,
    required_signals: [],
    auto_enqueue_when_green: false,
    high_risk_sla_hours: 24,
  }),
});

export const PLATFORM_RISK_TYPE_IDS = Object.freeze(Object.keys(PLATFORM_RISK_TYPES));
export const PLATFORM_FLOOR_RISK_TYPE_IDS = Object.freeze(PLATFORM_RISK_TYPE_IDS.filter(id => id !== 'platform:unclassified'));

function invalid(errors: string[]): never {
  return fail(400, 'approval_policy_invalid', undefined, { errors: errors.slice(0, 20) } as unknown as Json);
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value) && Object.getPrototypeOf(value) === Object.prototype;
}

function checkKeys(value: Record<string, unknown>, allowed: readonly string[], where: string, errors: string[]): void {
  for (const key of Object.keys(value)) {
    if (!allowed.includes(key)) errors.push(`${where}.${key} is not a supported field`);
  }
}

function stringField(value: unknown, where: string, errors: string[], { min = 0, max }: { min?: number; max: number }): string {
  if (typeof value !== 'string') { errors.push(`${where} must be a string`); return ''; }
  if (value.length < min) errors.push(`${where} must be at least ${min} characters`);
  if (value.length > max) errors.push(`${where} must be at most ${max} characters`);
  if (value.includes('\0')) errors.push(`${where} must not contain NUL bytes`);
  return value;
}

function stringArray(value: unknown, where: string, errors: string[], { maxItems, maxChars, minChars = 1 }: { maxItems: number; maxChars: number; minChars?: number }): string[] {
  if (!Array.isArray(value)) { errors.push(`${where} must be an array`); return []; }
  if (value.length > maxItems) errors.push(`${where} must have at most ${maxItems} items`);
  const result: string[] = [];
  for (const [index, item] of value.slice(0, maxItems + 1).entries()) {
    if (typeof item !== 'string') { errors.push(`${where}[${index}] must be a string`); continue; }
    const text = stringField(item, `${where}[${index}]`, errors, { min: minChars, max: maxChars });
    if (text.trim() !== text && text.trim().length === 0) errors.push(`${where}[${index}] must not be blank`);
    result.push(text);
  }
  return result;
}

function parseRiskType(raw: unknown, index: number, errors: string[]): ApprovalRiskType | null {
  const where = `risk_types[${index}]`;
  if (!isPlainObject(raw)) { errors.push(`${where} must be an object`); return null; }
  checkKeys(raw, [
    'id', 'name', 'description', 'positive_examples', 'negative_examples',
    'required_approvals', 'self_approval_counts', 'ai_approval_allowed',
    'required_signals', 'auto_enqueue_when_green', 'high_risk_sla_hours',
  ], where, errors);
  const id = stringField(raw.id, `${where}.id`, errors, { min: 2, max: 64 });
  if (id && (!riskIdPattern.test(id) || id.startsWith('platform'))) {
    errors.push(`${where}.id must match ${riskIdPattern} and must not start with "platform"`);
  }
  const name = stringField(raw.name, `${where}.name`, errors, { min: 1, max: APPROVAL_POLICY_LIMITS.maxNameChars });
  const description = stringField(raw.description, `${where}.description`, errors, { min: 1, max: APPROVAL_POLICY_LIMITS.maxDescriptionChars });
  const examples = (field: 'positive_examples' | 'negative_examples') => {
    const value = raw[field];
    if (value === undefined) return [];
    return stringArray(value, `${where}.${field}`, errors, {
      maxItems: APPROVAL_POLICY_LIMITS.maxExamplesPerSide,
      maxChars: APPROVAL_POLICY_LIMITS.maxExampleChars,
    });
  };
  const positiveExamples = examples('positive_examples');
  const negativeExamples = examples('negative_examples');
  const required = raw.required_approvals;
  if (required !== 0 && required !== 1 && required !== 2) errors.push(`${where}.required_approvals must be 0, 1 or 2`);
  const bool = (field: 'self_approval_counts' | 'ai_approval_allowed' | 'auto_enqueue_when_green', fallback: boolean) => {
    const value = raw[field];
    if (value === undefined) return fallback;
    if (typeof value !== 'boolean') { errors.push(`${where}.${field} must be a boolean`); return fallback; }
    return value;
  };
  const selfApprovalCounts = bool('self_approval_counts', false);
  const aiApprovalAllowed = bool('ai_approval_allowed', false);
  const autoEnqueue = bool('auto_enqueue_when_green', false);
  const signalsRaw = raw.required_signals;
  const signals: ApprovalSignalId[] = [];
  if (signalsRaw !== undefined) {
    if (!Array.isArray(signalsRaw)) errors.push(`${where}.required_signals must be an array`);
    else {
      if (signalsRaw.length > APPROVAL_SIGNAL_IDS.length) errors.push(`${where}.required_signals has too many items`);
      const seen = new Set<string>();
      for (const [i, signal] of signalsRaw.entries()) {
        if (typeof signal !== 'string' || !(APPROVAL_SIGNAL_IDS as readonly string[]).includes(signal)) {
          errors.push(`${where}.required_signals[${i}] must be one of ${APPROVAL_SIGNAL_IDS.join(', ')}`);
          continue;
        }
        if (seen.has(signal)) { errors.push(`${where}.required_signals[${i}] is duplicated`); continue; }
        seen.add(signal);
        signals.push(signal as ApprovalSignalId);
      }
    }
  }
  const slaRaw = raw.high_risk_sla_hours;
  let sla = 24;
  if (slaRaw !== undefined) {
    if (typeof slaRaw !== 'number' || !Number.isInteger(slaRaw) || slaRaw < 1 || slaRaw > APPROVAL_POLICY_LIMITS.maxSlaHours) {
      errors.push(`${where}.high_risk_sla_hours must be an integer between 1 and ${APPROVAL_POLICY_LIMITS.maxSlaHours}`);
    } else sla = slaRaw;
  }
  return {
    id, name, description, positive_examples: positiveExamples, negative_examples: negativeExamples,
    required_approvals: required as ApprovalCount,
    self_approval_counts: selfApprovalCounts,
    ai_approval_allowed: aiApprovalAllowed,
    required_signals: signals,
    auto_enqueue_when_green: autoEnqueue,
    high_risk_sla_hours: sla,
  };
}

/** Validates and normalizes a policy document. Any schema error is rejected with `approval_policy_invalid`. */
export function parseApprovalPolicy(input: unknown): ApprovalPolicyDocument {
  const errors: string[] = [];
  if (!isPlainObject(input)) invalid(['policy must be an object']);
  const doc = input as Record<string, unknown>;
  checkKeys(doc, ['definitions_version', 'mode', 'background', 'risk_types', 'invariants', 'human_decision_triggers', 'sticky_approvals', 'approval_ttl_days'], 'policy', errors);
  const version = doc.definitions_version ?? APPROVAL_POLICY_DEFINITIONS_VERSION;
  if (version !== APPROVAL_POLICY_DEFINITIONS_VERSION) {
    errors.push(`definitions_version must be ${APPROVAL_POLICY_DEFINITIONS_VERSION}`);
  }
  const modeRaw = doc.mode ?? 'shadow';
  let mode: ApprovalMode = 'shadow';
  if (typeof modeRaw !== 'string' || !(APPROVAL_MODES as readonly string[]).includes(modeRaw)) {
    errors.push(`mode must be one of ${APPROVAL_MODES.join(', ')}`);
  } else mode = modeRaw as ApprovalMode;
  const background = doc.background === undefined ? '' : stringField(doc.background, 'background', errors, { max: APPROVAL_POLICY_LIMITS.maxBackgroundChars });

  const riskTypes: ApprovalRiskType[] = [];
  if (!Array.isArray(doc.risk_types)) errors.push('risk_types must be an array');
  else {
    if (doc.risk_types.length > APPROVAL_POLICY_LIMITS.maxRiskTypes) errors.push(`risk_types must have at most ${APPROVAL_POLICY_LIMITS.maxRiskTypes} items`);
    const ids = new Set<string>();
    for (const [index, raw] of doc.risk_types.slice(0, APPROVAL_POLICY_LIMITS.maxRiskTypes + 1).entries()) {
      const parsed = parseRiskType(raw, index, errors);
      if (!parsed) continue;
      if (parsed.id) {
        if (ids.has(parsed.id)) errors.push(`risk_types[${index}].id "${parsed.id}" is duplicated`);
        ids.add(parsed.id);
      }
      riskTypes.push(parsed);
    }
  }

  const invariants: ApprovalInvariant[] = [];
  if (doc.invariants !== undefined) {
    if (!Array.isArray(doc.invariants)) errors.push('invariants must be an array');
    else {
      if (doc.invariants.length > APPROVAL_POLICY_LIMITS.maxInvariants) errors.push(`invariants must have at most ${APPROVAL_POLICY_LIMITS.maxInvariants} items`);
      const ids = new Set<string>();
      for (const [index, raw] of doc.invariants.slice(0, APPROVAL_POLICY_LIMITS.maxInvariants + 1).entries()) {
        const where = `invariants[${index}]`;
        if (!isPlainObject(raw)) { errors.push(`${where} must be an object`); continue; }
        checkKeys(raw, ['id', 'description'], where, errors);
        const id = stringField(raw.id, `${where}.id`, errors, { min: 1, max: 64 });
        if (id && !invariantIdPattern.test(id)) errors.push(`${where}.id must match ${invariantIdPattern}`);
        if (id && ids.has(id)) errors.push(`${where}.id "${id}" is duplicated`);
        if (id) ids.add(id);
        const description = stringField(raw.description, `${where}.description`, errors, { min: 1, max: 1000 });
        invariants.push({ id, description });
      }
    }
  }

  let triggers: string[] = [];
  if (doc.human_decision_triggers !== undefined) {
    triggers = stringArray(doc.human_decision_triggers, 'human_decision_triggers', errors, {
      maxItems: APPROVAL_POLICY_LIMITS.maxDecisionTriggers,
      maxChars: 1000,
    });
  }

  const stickyRaw = doc.sticky_approvals ?? APPROVAL_STICKY_DEFAULTS.sticky_approvals;
  let stickyApprovals: StickyApprovalMode = APPROVAL_STICKY_DEFAULTS.sticky_approvals;
  if (typeof stickyRaw !== 'string' || !(APPROVAL_STICKY_MODES as readonly string[]).includes(stickyRaw)) {
    errors.push(`sticky_approvals must be one of ${APPROVAL_STICKY_MODES.join(', ')}`);
  } else stickyApprovals = stickyRaw as StickyApprovalMode;
  const ttlRaw = doc.approval_ttl_days ?? APPROVAL_STICKY_DEFAULTS.approval_ttl_days;
  let approvalTtlDays: number = APPROVAL_STICKY_DEFAULTS.approval_ttl_days;
  if (typeof ttlRaw !== 'number' || !Number.isInteger(ttlRaw) || ttlRaw < 1 || ttlRaw > APPROVAL_STICKY_DEFAULTS.max_approval_ttl_days) {
    errors.push(`approval_ttl_days must be an integer between 1 and ${APPROVAL_STICKY_DEFAULTS.max_approval_ttl_days}`);
  } else approvalTtlDays = ttlRaw;

  if (errors.length) invalid(errors);
  const normalized: ApprovalPolicyDocument = {
    definitions_version: APPROVAL_POLICY_DEFINITIONS_VERSION,
    mode,
    background,
    risk_types: riskTypes,
    invariants,
    human_decision_triggers: triggers,
    // Both fields are optional in a document, so one saved before they existed keeps validating; it gets the defaults.
    sticky_approvals: stickyApprovals,
    approval_ttl_days: approvalTtlDays,
  };
  if (Buffer.byteLength(JSON.stringify(normalized), 'utf8') > APPROVAL_POLICY_LIMITS.maxDocumentBytes) {
    invalid([`policy document exceeds ${APPROVAL_POLICY_LIMITS.maxDocumentBytes} bytes`]);
  }
  return normalized;
}

/** A policy is usable for evaluation even when no revision was ever saved: the safe default is shadow mode. */
export function effectiveApprovalPolicy(document: ApprovalPolicyDocument | undefined): ApprovalPolicyDocument {
  return document ?? defaultApprovalPolicy();
}
