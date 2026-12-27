import type { ApprovalEvaluationResult, ApprovalIgnoredApproval, ApprovalMode, ApprovalSignalId } from '../types.js';
import { GATE_SIGNAL_CHECK_PREFIXES } from './signals.js';
import {
  gatePublishedConclusion,
  type GateCheckRunView,
  type GateClassifierErrorCategory,
  GateErrorCategory,
  GateSignalState,
  GateSignalView,
  GateTriggerSource,
} from './types.js';

/**
 * Turns one evaluation into the text of the `launchpad/approval-gate` Check Run. Everything here is built from enums,
 * counts, identifiers and repository-relative paths: no credential, no control-plane path and no raw error text can
 * reach the check run, because none is accepted as input.
 */

const TRIGGER_LABEL: Record<GateTriggerSource, string> = {
  pr_opened: 'PR 新建',
  pr_synchronize: 'PR 新提交',
  review_changed: '评审状态变化',
  checks_completed: '检查完成',
};

const MODE_LABEL: Record<ApprovalMode, string> = {
  shadow: 'shadow（只评估和展示，不阻断合入，也不自动入队）',
  enforced: 'enforced（检查不通过时阻断合入；策略和项目设置都允许时自动入队）',
};

const SIGNAL_LABEL: Record<ApprovalSignalId, string> = {
  ci_green: '全部检查通过',
  unit_green: '单元测试',
  e2e_green: '端到端测试',
  review_clean: '代码检视',
  security_clean: '安全检查',
  ai_review_clean: 'AI 检视',
};

const STATE_LABEL: Record<GateSignalState, string> = {
  satisfied: '通过',
  failed: '未通过',
  pending: '进行中',
  absent: '未运行',
  no_source: '暂无信号来源',
};

const CLASSIFIER_LABEL: Record<GateClassifierErrorCategory, string> = {
  model_not_configured: '项目没有可用的模型',
  timeout: '模型调用超时',
  failed: '模型调用失败',
  invalid_output: '模型输出不是有效的结构化结果',
  unknown_risk_type: '模型给出了策略中没有的风险类型',
};

const ERROR_LABEL: Record<GateErrorCategory, string> = {
  github_api: '读取 GitHub 数据失败',
  check_run_write: '写入检查结果失败',
  policy_unreadable: '策略不可读',
  not_evaluated: '尚无评估记录',
  storage: '写入评估记录失败',
  internal: '评估过程发生内部错误',
};

const IGNORED_LABEL: Record<ApprovalIgnoredApproval['reason'], string> = {
  self_approval_not_counted: '作者自审不计入',
  ai_approval_not_allowed: '策略不允许 AI 审批计入',
  not_maintainer: '不是仓库维护者',
  bot: '机器人审批不计入',
  not_approved: '未批准',
  duplicate: '重复审批',
  invalidated_by_push: '推送新提交后已失效',
  approval_expired: '批准已超过有效期',
};

export const GATE_MAX_SUMMARY_CHARS = 60_000;
const MAX_LISTED_FILES = 10;
const MAX_LISTED_ITEMS = 10;
const MAX_CELL_CHARS = 200;

/**
 * One Markdown table cell or list item: a single line of at most `MAX_CELL_CHARS` characters, with every backslash
 * and the table delimiter escaped. Backslashes are escaped first, so an escaped delimiter cannot be unfolded.
 */
const cell = (value: string) => value.replace(/[\r\n\t]+/g, ' ').trim().slice(0, MAX_CELL_CHARS).replace(/\\/g, '\\\\').replace(/\|/g, '\\|');

const clip = (text: string) => (text.length > GATE_MAX_SUMMARY_CHARS ? `${text.slice(0, GATE_MAX_SUMMARY_CHARS)}\n\n（内容过长，已截断）` : text);

/** `satisfied` only when a human may merge. */
export const gateOutcome = (evaluation: Pick<ApprovalEvaluationResult, 'would_allow_merge'>): 'satisfied' | 'pending' =>
  evaluation.would_allow_merge ? 'satisfied' : 'pending';

/**
 * The advisory conclusion stored in `approval_gate_evaluations.conclusion`: it ignores the policy mode. The conclusion
 * actually published is derived from the stored mode, outcome and `block_merge` by `gatePublishedConclusion`.
 */
export const gateConclusion = (evaluation: Pick<ApprovalEvaluationResult, 'would_allow_merge'>): 'success' | 'neutral' =>
  evaluation.would_allow_merge ? 'success' : 'neutral';

export interface GateCheckViewInput {
  trigger: GateTriggerSource;
  policy_revision: number;
  evaluation: ApprovalEvaluationResult;
  signals: readonly GateSignalView[];
  /** Null when the classifier ran without error or was not needed; a category when it failed. */
  classifier_error_category: GateClassifierErrorCategory | null;
  /** True when the policy configures no risk type, so the classifier was not run. */
  classifier_not_configured: boolean;
  /** The merge queue's temporary commit the check is published on, for an evaluation made inside the merge queue. */
  queue_commit_sha?: string | null;
}

const approvalsLine = (evaluation: ApprovalEvaluationResult) => evaluation.required_approvals === 0
  ? '按当前策略不需要人工审批。'
  : `需要 ${evaluation.required_approvals} 项人工审批，已满足 ${evaluation.qualifying_approvals} 项，还差 ${evaluation.missing_approvals} 项。`;

const signalSource = (view: GateSignalView) => {
  if (view.signal === 'ci_green') return 'head 上的全部检查（不含本检查）';
  const prefix = GATE_SIGNAL_CHECK_PREFIXES[view.signal as ApprovalSignalId];
  if (prefix) return `以 \`${cell(prefix)}\` 开头的全部检查`;
  return view.check_name ? `\`${cell(view.check_name)}\`` : '—';
};

const signalName = (id: string) => `${SIGNAL_LABEL[id as ApprovalSignalId] ?? id}（${id}）`;

function missingItems(evaluation: ApprovalEvaluationResult): string[] {
  const items: string[] = [];
  if (evaluation.missing_approvals > 0) items.push(`还差 ${evaluation.missing_approvals} 项审批`);
  if (evaluation.missing_signals.length) items.push(`还差 ${evaluation.missing_signals.length} 个信号（${evaluation.missing_signals.map(signalName).join('、')}）`);
  if (evaluation.floor_triggered) items.push('平台红线已触发，不能自动入队');
  if (evaluation.classifier_error) items.push('风险分类器异常，不能自动入队');
  if (!evaluation.auto_enqueue_when_green) items.push('当前命中的风险类型不允许自动入队');
  return items;
}

export function buildGateCheckView(input: GateCheckViewInput): GateCheckRunView {
  const e = input.evaluation;
  const outcome = gateOutcome(e);
  const conclusion = gatePublishedConclusion({ mode: e.mode, outcome, block_merge: e.block_merge });
  // `shadow` only advises; `enforced` is the merge decision, and its check fails until the policy allows the merge.
  const enforced = e.mode === 'enforced';
  const title = `${enforced ? '审批检查' : '审批建议'}：${outcome === 'satisfied' ? '人工审批已满足' : `还差 ${e.missing_approvals} 项人工审批`} · 策略 r${input.policy_revision} · ${e.mode}`;
  const required = new Set(e.required_signals);
  const floorFiles = [...new Set(e.floor_hits.flatMap(hit => hit.files))];
  const floorFileCount = e.floor_hits.reduce((count, hit) => count + hit.files.length, 0);
  const ignored = e.ignored_approvals.slice(0, MAX_LISTED_ITEMS);
  const classifier = input.classifier_not_configured
    ? '未运行（策略没有配置风险类型）'
    : input.classifier_error_category
      ? `异常：${CLASSIFIER_LABEL[input.classifier_error_category]}，本次按平台红线处理`
      : '正常';
  const lines: string[] = [
    enforced ? '## 审批策略评估（已启用阻断）' : '## 审批策略评估（仅供参考）',
    '',
    `- 策略版本：r${input.policy_revision}（定义版本 ${cell(e.definitions_version)}）`,
    `- 当前模式：${MODE_LABEL[e.mode]}`,
    `- 触发来源：${TRIGGER_LABEL[input.trigger]}`,
    ...(input.queue_commit_sha
      ? [`- 评估位置：合并队列的临时提交 \`${cell(input.queue_commit_sha.slice(0, 12))}\`，只判断人工审批，不等待队列里的其他检查`]
      : []),
    `- 平台红线：${e.floor_triggered
      ? `已触发：${e.floor_hits.map(hit => `${cell(hit.risk_type_id)}（${hit.codes.map(cell).join(', ')}）`).join('；')}`
      : '未触发'}`,
    `- 命中的风险类型：${e.matched_risk_types.map(type => `${cell(type.id)}（${type.source === 'platform' ? '平台' : '策略'}）`).join('、') || '无'}`,
    `- 语义分类器：${classifier}`,
    '',
    '### 审批',
    '',
    approvalsLine(e),
  ];
  if (ignored.length) {
    const rest = e.ignored_approvals.length - ignored.length;
    lines.push(`- 不计入的审批：${ignored.map(item => `${cell(item.actor)}（${IGNORED_LABEL[item.reason]}）`).join('、')}${rest > 0 ? `，另有 ${rest} 项` : ''}`);
  }
  if (floorFiles.length) {
    const listed = floorFiles.slice(0, MAX_LISTED_FILES);
    lines.push(`- 触发平台红线的文件：${listed.map(path => `\`${cell(path)}\``).join('、')}${floorFileCount > listed.length ? ' 等' : ''}`);
  }
  lines.push('', '### 信号', '', '| 信号 | 来源检查 | 状态 | 本 PR 必需 |', '| --- | --- | --- | --- |');
  for (const view of input.signals) {
    lines.push(`| ${signalName(view.signal)} | ${signalSource(view)} | ${STATE_LABEL[view.state]} | ${required.has(view.signal) ? '是' : '否'} |`);
  }
  const items = missingItems(e);
  lines.push(
    '',
    '### 结论',
    '',
    enforced
      ? `- 合入结论：${conclusion === 'success' ? '人工审批已满足，允许合入' : `还差 ${e.missing_approvals} 项人工审批，本检查未通过，合入被阻断`}`
      : `- 合入建议：${outcome === 'satisfied' ? '人工审批已满足，可以合入' : `还差 ${e.missing_approvals} 项人工审批`}`,
    enforced
      ? `- 自动入队条件：${items.length ? `尚未满足：${items.join('；')}` : '已满足'}（还需项目设置允许自动合入；已在合并队列中的 PR 不会重复入队）`
      : `- 自动入队条件：${items.length ? `尚未满足：${items.join('；')}` : '已满足'}（本检查不会自动入队）`,
  );
  return { conclusion, title, summary: clip(lines.join('\n')) };
}

export interface GateFailureViewInput {
  trigger: GateTriggerSource;
  error_category: GateErrorCategory;
  policy_revision: number | null;
  mode: ApprovalMode | null;
}

/**
 * A failed evaluation says so. Its conclusion is `neutral`, never `success`, in `shadow` mode; with any other or an
 * unknown mode it is `failure`, because an evaluation without a result cannot allow a merge. Whether the view is
 * published at all is the evaluator's decision.
 */
export function buildGateFailureView(input: GateFailureViewInput): GateCheckRunView {
  const conclusion = gatePublishedConclusion({ mode: input.mode, outcome: 'evaluation_failed', block_merge: null });
  const title = `评估失败：${ERROR_LABEL[input.error_category]}`;
  const summary = [
    '## 审批策略评估失败',
    '',
    conclusion === 'failure'
      ? '本次评估没有得到结果，不能视为通过。当前策略为 enforced 模式，本检查未通过，合入被阻断。下一次 PR 事件会重新评估。'
      : '本次评估没有得到结果，不能视为通过。下一次 PR 事件会重新评估。',
    '',
    `- 策略版本：${input.policy_revision === null ? '未能读取' : `r${input.policy_revision}`}`,
    `- 当前模式：${input.mode ? MODE_LABEL[input.mode] : '未能读取'}`,
    `- 触发来源：${TRIGGER_LABEL[input.trigger]}`,
    `- 失败类别：${ERROR_LABEL[input.error_category]}（${input.error_category}）`,
  ].join('\n');
  return { conclusion, title, summary };
}