// Project workbench (#952, #1215, #1222, #1564, Human-AI Collaboration Workbench):
// Five primary tabs under #/projects/:id/overview:
// 1. Default "协作看板" (Collaboration Workbench, overview): human decisions, PRs awaiting human review, live AI activity + steppers, recent outcomes + skip reasons, and collapsed system blockers.
// 2. "角色视图" (Role View, overview/roles): per-role backend/model, concurrency capacity, active runs, and queued tasks, with quick link to the full task list (overview/tasks).
// 3. "Issue 与 PR" (Objects, overview/objects, overview/issues, overview/prs): per-Issue and per-PR lifecycle boards with expandable dispatch/task chains.
// 4. "交付指标" (Delivery Metrics, overview/delivery): real-time objective PR delivery efficiency, quality stability, Nightly/release health, guardrails, formal approval observation, and weekly trend.
// 5. "项目体检" (Project Checkup, formerly AI Evaluation & Roadmap, overview/health, legacy overview/summary): 6-dim native SVG health radar, trend, findings, public board link, and unified roadmap goals.
// Secondary drill-down route overview/tasks remains fully functional with a back-to-roles bar.
// The retired overview/ops route falls back to the delivery tab so saved links keep working.

const workspaceTaskGroups = [
  ['all', '全部'],
  ['active', '执行中'],
  ['queued', '排队中'],
  ['attention', '需关注'],
  ['completed', '已完成'],
];

const workspaceIssueGroups = [
  ['all', '全部'],
  ['pr_opened', '已开 PR'],
  ['developing', '开发中'],
  ['needs_human', '开发不了 · 需人工'],
  ['skipped', '无需 / 暂不开发'],
  ['pending', '待检视'],
];

const workspaceIssueSubGroups = [
  ['needs_information', '需补充信息'],
  ['human_decision_required', '需人工决定'],
  ['blocked', '开发受阻'],
];

const issueStatusMeta = {
  pr_opened: ['已开 PR', 'success'],
  developing: ['开发中', 'info'],
  needs_information: ['需补充信息', 'warning'],
  human_decision_required: ['需人工决定', 'warning'],
  blocked: ['开发受阻', 'danger'],
  skipped: ['无需 / 暂不开发', ''],
  pending: ['待检视', ''],
};

const workspacePrGroups = [
  ['all', '全部'],
  ['ready_for_human_review', '待人工检视'],
  ['needs_attention', '需人工处理'],
  ['revising', '跟进修改中'],
  ['reviewing', '检视中'],
  ['reviewed', '已检视'],
  ['draft', '草稿'],
  ['pending', '待检视'],
];

const prStatusMeta = {
  ready_for_human_review: ['待人工检视', 'warning'],
  needs_attention: ['需人工处理', 'danger'],
  revising: ['跟进修改中', 'info'],
  reviewing: ['检视中', 'info'],
  reviewed: ['已检视', 'success'],
  draft: ['草稿', ''],
  pending: ['待检视', ''],
};

const dispatchDecisionMeta = {
  create: ['创建任务', 'info'],
  continue: ['续接任务', 'info'],
  ignore: ['跳过 / 忽略', ''],
};

const roleDutyLabels = {
  controller: '主控编排',
  writer: '代码与修改',
  observer: '只读检视',
  evaluator: '独立验收',
};

function parseWorkbenchRoute(item) {
  if (!item || item === 'workbench') return { view: 'workbench', subview: null, group: 'all', offset: 0 };
  if (item === 'roles') return { view: 'roles', subview: null, group: 'all', offset: 0 };
  if (item === 'objects') return { view: 'objects', subview: 'issues', group: 'all', offset: 0 };
  if (item === 'delivery' || item === 'ops') return { view: 'delivery', subview: null, group: 'all', offset: 0 };
  if (item === 'health' || item === 'summary') return { view: 'health', subview: null, group: 'all', offset: 0 };
  if (item === 'tasks') return { view: 'tasks', subview: null, group: 'all', offset: 0 };
  if (item === 'issues') return { view: 'objects', subview: 'issues', group: 'all', offset: 0 };
  if (item === 'prs') return { view: 'objects', subview: 'prs', group: 'all', offset: 0 };
  const issueRoute = /^issues\.(all|pr_opened|developing|needs_human|needs_information|human_decision_required|blocked|skipped|pending)(?:\.(\d+))?$/.exec(item);
  if (issueRoute) return { view: 'objects', subview: 'issues', group: issueRoute[1], offset: Number(issueRoute[2] || 0) };
  const prRoute = /^prs\.(all|ready_for_human_review|needs_attention|revising|reviewing|reviewed|draft|pending)(?:\.(\d+))?$/.exec(item);
  if (prRoute) return { view: 'objects', subview: 'prs', group: prRoute[1], offset: Number(prRoute[2] || 0) };
  const prefixed = /^tasks\.(all|active|queued|attention|completed)(?:\.(\d+))?$/.exec(item);
  if (prefixed) return { view: 'tasks', subview: null, group: prefixed[1], offset: Number(prefixed[2] || 0) };
  const legacy = /^(all|active|queued|attention|completed)(?:\.(\d+))?$/.exec(item);
  if (legacy) return { view: 'tasks', subview: null, group: legacy[1], offset: Number(legacy[2] || 0) };
  return null;
}
