// Unified Delivery Progress list rows, 5-stage mainline track, PR gate/review/queue cards,
// and dedicated fixed mainline detail page (#/projects/:id/delivery/:type/:number) (#608 Step 2).

const DELIVERY_BUCKET_GROUPS = [
  ['all', '全部'],
  ['needs_human', '需要人处理'],
  ['bot_working', 'bot 处理中'],
  ['waiting_ci_or_queue', '等 CI 或排队'],
  ['done', '已完成'],
];

const DELIVERY_STAGE_ICONS = {
  done: '✓',
  active: '●',
  blocked: '!',
  failed: '✕',
  waiting: '◷',
  skipped: '–',
  unknown: '?',
};

const DELIVERY_STAGE_STATE_LABELS = {
  done: '已完成',
  active: '进行中',
  blocked: '受阻',
  failed: '失败',
  waiting: '等待中',
  skipped: '已跳过',
  unknown: '未知',
};

const DELIVERY_ACTOR_META = {
  human: ['轮到你', 'warning'],
  bot: ['bot 处理中', 'info'],
  ci: ['等 CI', 'info'],
  github: ['等合并队列', 'info'],
  none: ['已结束', ''],
};

const GATE_OUTCOME_META = {
  passed: ['通过', 'success'],
  failed: ['失败', 'danger'],
  running: ['运行中', 'info'],
  skipped: ['跳过', ''],
  missing: ['未上报', 'warning'],
};

const CHECK_KIND_LABELS = {
  status: 'Status',
  check: 'Check',
  workflow: 'Workflow',
  other: 'Check',
};

function deliveryQueueReasonText(reason) {
  const raw = String(reason ?? '').trim();
  if (!raw) return '';
  const up = raw.toUpperCase();
  if (up.includes('CONFLICT') || up === 'DIRTY') return '存在合并冲突';
  if (up.includes('CHECK') || up.includes('CI_FAILURE') || up.includes('STATUS')) return '队列必需检查未通过';
  if (up.includes('TIMEOUT') || up.includes('TIMED_OUT')) return '队列验证超时';
  if (up === 'INVALID_MERGE_COMMIT') return '变基结果与三方合并存在差异';
  if (up === 'HEAD_UPDATED') return 'PR 推送了新提交，需重新入队';
  if (up === 'MANUAL') return '人工移出队列';
  if (up === 'MERGE_GROUP_DESTROYED') return '合并队列验证组已结束';
  return raw;
}

function deliveryWaitText(iso) {
  if (!iso) return '';
  if (typeof waitedFor === 'function') {
    const rel = waitedFor(iso);
    if (rel) return `已等 ${rel}`;
  }
  return '';
}

function renderDeliveryStageTrack(stages, { compact = false } = {}) {
  const list = element('ol', '', compact ? 'dm-stage-track is-compact' : 'dm-stage-track is-full');
  list.setAttribute('aria-label', '五阶段交付主线');
  const arr = Array.isArray(stages) ? stages : [];
  for (const st of arr) {
    const state = DELIVERY_STAGE_ICONS[st.state] ? st.state : 'waiting';
    const li = element('li', '', `dm-stage-pill is-${state}`);
    li.dataset.stageKey = st.key;
    li.dataset.stageState = state;
    const tipParts = [`${st.title}：${st.label}`];
    if (st.detail) tipParts.push(st.detail);
    li.title = tipParts.join(' · ');

    if (compact) {
      const head = element('span', '', 'dm-stage-compact-head');
      head.append(
        element('span', DELIVERY_STAGE_ICONS[state], 'dm-stage-icon'),
        element('span', st.title, 'dm-stage-title'),
      );
      const sub = element('span', st.label, 'dm-stage-compact-label');
      li.append(head, sub);
    } else {
      const top = element('div', '', 'dm-stage-full-top');
      top.append(
        element('span', DELIVERY_STAGE_ICONS[state], 'dm-stage-icon'),
        element('strong', st.title, 'dm-stage-title'),
        badge(DELIVERY_STAGE_STATE_LABELS[state] || state, state === 'done' ? 'success' : state === 'active' ? 'info' : (state === 'failed' || state === 'blocked') ? 'danger' : state === 'waiting' ? 'warning' : ''),
      );
      if (st.stale) top.append(badge('旧版本结论', 'neutral'));
      li.append(top);
      li.append(element('p', st.label || '—', 'dm-stage-label'));
      if (st.detail) li.append(element('p', st.detail, 'muted dm-stage-detail'));
      if (st.updated_at) li.append(element('span', timestamp(st.updated_at) || st.updated_at, 'muted dm-stage-time'));
    }
    list.append(li);
  }
  return list;
}

function renderGateCheckRow(item) {
  const row = element('li', '', `dm-check-item is-${item.outcome}`);
  const [outLabel, outTone] = GATE_OUTCOME_META[item.outcome] || [item.outcome, ''];
  row.append(
    badge(outLabel, outTone),
    element('span', CHECK_KIND_LABELS[item.kind] || 'Check', 'dm-check-kind'),
  );
  if (item.details_url) {
    const a = link(item.details_url, item.name, 'dm-check-name');
    row.append(a);
  } else {
    row.append(element('span', item.name, 'dm-check-name'));
  }
  if (item.updated_at) {
    row.append(element('span', timestamp(item.updated_at) || '', 'muted dm-check-time'));
  }
  return row;
}

function renderDeliveryPrCard(pr, repoId) {
  const card = element('section', '', 'dm-pr-card');
  card.dataset.deliveryPrNumber = String(pr.number);

  const head = element('div', '', 'dm-pr-card-head');
  const titleWrap = element('div', '', 'dm-pr-card-title');
  const prTag = element('strong', `PR #${pr.number}`, 'issue-num-tag');
  const prTitle = element('span', pr.title || `PR #${pr.number}`, 'dm-pr-title-text');
  titleWrap.append(prTag, prTitle);
  if (pr.url) {
    const gh = link(pr.url, 'GitHub ↗', 'issue-pr-link');
    titleWrap.append(gh);
  }
  if (pr.detail_url) {
    const detailA = element('a', '独立主线页', 'dm-inline-detail-link');
    detailA.href = pr.detail_url;
    titleWrap.append(detailA);
  }
  head.append(titleWrap);

  const badges = element('div', '', 'dm-pr-card-badges');
  if (pr.merged) badges.append(badge('已合入', 'success'));
  else if (pr.github_state === 'closed') badges.append(badge('已关闭，未合入', ''));
  else if (pr.draft) badges.append(badge('草稿', ''));
  else badges.append(badge('开放中', 'info'));
  if (pr.is_bot_pr) badges.append(badge('Bot PR', 'info'));
  if (pr.linked_by === 'closing_keyword') badges.append(badge('关单关联', ''));
  else if (pr.linked_by === 'bot_source_issue') badges.append(badge('来源 Issue', 'info'));
  if (pr.workflows_touched) badges.append(badge('含 CI 改动 · 须人工合入', 'warning'));
  if (pr.has_conflict) badges.append(badge('有合并冲突', 'danger'));
  if (pr.high_risk_stale) badges.append(badge(`高风险滞留 >${pr.high_risk_sla_hours || 24}h`, 'danger'));
  else if (pr.is_high_risk) badges.append(badge('高风险', 'warning'));
  if (Number.isSafeInteger(pr.diff_files_count)) badges.append(badge(`改 ${pr.diff_files_count} 文件`, ''));
  if (pr.head_sha) badges.append(element('span', `提交 ${String(pr.head_sha).slice(0, 7)}`, 'muted issue-chain-sha'));
  if (Array.isArray(pr.shared_with_issues) && pr.shared_with_issues.length) {
    badges.append(badge(`同时关联 ${pr.shared_with_issues.map(n => '#' + n).join('、')}`, 'neutral'));
  }
  head.append(badges);
  card.append(head);

  const grid = element('div', '', 'dm-pr-columns');

  // Column 1: 门禁检查（必需检查 vs 其他检查，严格拆出 skipped）
  const gateCol = element('div', '', 'dm-pr-subcard');
  gateCol.dataset.testid = 'dm-pr-gate';
  const gateHead = element('div', '', 'dm-subcard-head');
  gateHead.append(element('h4', '门禁检查', 'dm-subcard-title'));
  const g = pr.gate || { configured: false, config_source: 'unconfigured', required: { total: 0, passed: 0, failed: 0, running: 0, skipped: 0, missing: 0, items: [] }, other: { total: 0, passed: 0, failed: 0, running: 0, skipped: 0, items: [] }, all_passed: 0, all_failed: 0, all_running: 0, all_skipped: 0 };
  const sourceLabels = {
    github_ruleset: 'GitHub 规则集',
    github_protection: '分支保护',
    manual: '项目手工配置',
    unconfigured: '未配置必需检查',
  };
  gateHead.append(badge(sourceLabels[g.config_source] || g.config_source, g.configured ? 'info' : 'warning'));
  gateCol.append(gateHead);

  if (g.configured) {
    const r = g.required;
    const summaryBits = [`通过 ${r.passed}/${r.total}`];
    if (r.failed) summaryBits.push(`失败 ${r.failed}`);
    if (r.running) summaryBits.push(`运行中 ${r.running}`);
    if (r.missing) summaryBits.push(`未上报 ${r.missing}`);
    if (r.skipped) summaryBits.push(`跳过 ${r.skipped}`);
    gateCol.append(element('p', `必需检查（${g.base_branch}）：${summaryBits.join(' · ')}`, 'dm-subcard-summary'));
    const reqList = element('ul', '', 'dm-check-list');
    for (const item of r.items || []) reqList.append(renderGateCheckRow(item));
    gateCol.append(reqList);
  } else {
    const warn = element('p', '', 'muted dm-unconfigured-note');
    warn.append(document.createTextNode('未配置必需检查，无法确认是否已满足仓库合入门禁。'));
    const cfgLink = element('a', '前往配置必需检查 →', 'dm-inline-detail-link');
    cfgLink.href = `#/projects/${repoId}/basic?focus=required-checks`;
    warn.append(document.createTextNode(' '), cfgLink);
    gateCol.append(warn);
  }

  const otherItems = g.other?.items || [];
  if (otherItems.length) {
    const fold = element('details', '', 'dm-other-checks-fold');
    if (!g.configured && g.all_failed > 0) fold.open = true;
    const o = g.other;
    const parts = [`${g.configured ? '其他检查' : '当前全部检查'}（${o.total} 项`];
    const counts = [];
    if (o.passed) counts.push(`${o.passed} 通过`);
    if (o.failed) counts.push(`${o.failed} 失败`);
    if (o.running) counts.push(`${o.running} 运行中`);
    if (o.skipped) counts.push(`${o.skipped} 跳过`);
    fold.append(element('summary', `${parts[0]}${counts.length ? '：' + counts.join(' · ') : ''}）`));
    const otherList = element('ul', '', 'dm-check-list');
    for (const item of otherItems) otherList.append(renderGateCheckRow(item));
    fold.append(otherList);
    gateCol.append(fold);
  } else if (!g.configured) {
    gateCol.append(element('p', '当前提交暂无检查记录。', 'muted dm-subcard-note'));
  }
  grid.append(gateCol);

  // Column 2: 检视（AI 检视 + 人工批准双分栏，严格尊重 shadow vs enforced）
  const revCol = element('div', '', 'dm-pr-subcard');
  revCol.dataset.testid = 'dm-pr-review';
  revCol.append(element('h4', '检视与批准', 'dm-subcard-title'));

  const ai = pr.review?.ai || null;
  const aiBox = element('div', '', 'dm-review-subblock' + (ai?.stale ? ' is-stale' : ''));
  const aiTop = element('div', '', 'dm-review-subblock-head');
  aiTop.append(element('strong', 'AI 检视'));
  if (ai) {
    const aiTone = ai.state === 'done' ? 'success' : ai.state === 'active' ? 'info' : ai.state === 'blocked' ? 'danger' : '';
    aiTop.append(badge(ai.label, aiTone));
    if (ai.stale) {
      const staleLabel = typeof reviewStaleBadgeLabel === 'function' ? reviewStaleBadgeLabel(ai, pr) : '旧版本结论';
      if (!String(ai.label || '').includes(staleLabel)) aiTop.append(badge(staleLabel, 'neutral'));
    }
  }
  aiBox.append(aiTop);
  if (ai?.human_action) {
    aiBox.append(element('p', ai.stale ? `当时指出：${ai.human_action}` : `需人工处理：${ai.human_action}`, ai.stale ? 'muted dm-subcard-note' : 'issue-chain-highlight'));
  }
  const aiDetailIsShaDup = Boolean(ai?.head_sha && ai?.detail && /^对应(?:旧)?提交\s+[0-9a-f]{7}/i.test(String(ai.detail).trim()));
  if (ai?.detail && !aiDetailIsShaDup) aiBox.append(element('p', ai.detail, 'muted dm-subcard-note'));
  if (ai?.head_sha) {
    const shaInfo = ai.current_head_sha && ai.head_sha.toLowerCase() !== ai.current_head_sha.toLowerCase()
      ? `对应旧提交 ${ai.head_sha.slice(0, 7)}（当前 ${ai.current_head_sha.slice(0, 7)}）`
      : `对应提交 ${ai.head_sha.slice(0, 7)}`;
    aiBox.append(element('p', [shaInfo, ai.updated_at ? timestamp(ai.updated_at) : ''].filter(Boolean).join(' · '), 'muted dm-subcard-meta'));
  }
  if (ai?.task_id) {
    const openBtn = button('打开检视任务', () => openTask(ai.task_id).catch(error), 'btn-text linkish issue-chain-link');
    aiBox.append(openBtn);
  }
  revCol.append(aiBox);

  const human = pr.review?.human || null;
  const humanBox = element('div', '', 'dm-review-subblock');
  const humanTop = element('div', '', 'dm-review-subblock-head');
  humanTop.append(element('strong', '人工批准'));
  if (human) {
    const hTone = human.state === 'done' ? 'success' : human.state === 'blocked' ? 'danger' : human.state === 'waiting' ? 'warning' : '';
    humanTop.append(badge(human.label, hTone));
    if (human.approval_policy_mode === 'enforced') humanTop.append(badge('强制策略', 'info'));
    else if (human.approval_policy_mode === 'shadow') humanTop.append(badge('影子模式 · 仅供参考', ''));
  }
  humanBox.append(humanTop);
  if (human?.detail) humanBox.append(element('p', human.detail, 'muted dm-subcard-note'));
  revCol.append(humanBox);

  // Merge queue status inside the review/merge column when present
  const mq = pr.merge_queue || null;
  if (mq || pr.merged || pr.github_state === 'closed') {
    const mqBox = element('div', '', 'dm-review-subblock');
    const mqTop = element('div', '', 'dm-review-subblock-head');
    mqTop.append(element('strong', '合入与队列'));
    if (pr.merged) {
      mqTop.append(badge('已合入', 'success'));
      mqBox.append(mqTop);
      if (pr.merged_at) mqBox.append(element('p', `合入于 ${timestamp(pr.merged_at) || pr.merged_at}`, 'muted dm-subcard-note'));
    } else if (pr.github_state === 'closed') {
      mqTop.append(badge('已关闭，未合入', ''));
      mqBox.append(mqTop);
      if (pr.closed_at) mqBox.append(element('p', `关闭于 ${timestamp(pr.closed_at) || pr.closed_at}`, 'muted dm-subcard-note'));
    } else if (mq) {
      const mqSrc = mq.source === 'launchpad' ? '平台合并队列' : 'GitHub 合并队列';
      const mqStale = Boolean(
        mq.locked_head_sha && pr.head_sha
        && String(mq.locked_head_sha).toLowerCase() !== String(pr.head_sha).toLowerCase()
        && (mq.state === 'removed' || mq.state === 'cancelled'),
      );
      const mqTone = mqStale ? 'neutral'
        : ['queued', 'preparing', 'verifying', 'merging'].includes(mq.state) ? 'info'
          : (mq.state === 'removed' || mq.state === 'paused') ? 'danger'
            : mq.state === 'merged' ? 'success' : '';
      const mqLabel = mq.state === 'queued' ? (mq.position ? `排队第 ${mq.position} 位` : '排队中')
        : mq.state === 'verifying' ? '验证中'
          : mq.state === 'preparing' ? '准备中'
            : mq.state === 'merging' ? '合入中'
              : mq.state === 'removed' ? (mqStale ? '旧提交曾移出队列' : '已移出队列')
                : mq.state === 'paused' ? '已暂停'
                  : mq.state === 'merged' ? '已合入' : (mqStale ? '旧提交已取消' : '已取消');
      mqTop.append(badge(mqSrc, ''), badge(mqLabel, mqTone));
      mqBox.append(mqTop);
      const mqMeta = [
        mq.base_branch ? `目标分支 ${mq.base_branch}` : '',
        mq.locked_head_sha ? `锁定提交 ${mq.locked_head_sha.slice(0, 7)}` : '',
        mq.updated_at ? timestamp(mq.updated_at) : '',
      ].filter(Boolean).join(' · ');
      if (mqMeta) mqBox.append(element('p', mqMeta, 'muted dm-subcard-meta'));
      const reasonText = deliveryQueueReasonText(mq.reason);
      if (reasonText) mqBox.append(element('p', `原因：${reasonText}`, 'muted dm-subcard-note'));
    }
    revCol.append(mqBox);
  }

  grid.append(revCol);
  card.append(grid);
  return card;
}

function renderDeliveryChainPanel(detail, repoId) {
  const item = detail.item;
  const panel = element('div', '', 'dm-chain-panel');
  panel.dataset.deliveryChain = `${item.object_type}:${item.number}`;

  // Full 5-stage track
  const trackSection = element('div', '', 'dm-chain-section');
  trackSection.append(element('h3', '五阶段交付进展', 'issue-chain-heading'), renderDeliveryStageTrack(item.stages, { compact: false }));
  panel.append(trackSection);

  // Partial delivery / missing closing keyword summary (Issue)
  if (item.object_type === 'issue' && item.delivery && (item.delivery.status === 'partial' || item.delivery.closing_keyword === false)) {
    const delBox = element('div', '', 'dm-chain-section dm-delivery-callout');
    delBox.append(element('h3', item.delivery.closing_keyword === false ? '待补齐关单关键词' : (item.delivery.declared ? '部分交付进展' : '交付完整度待确认'), 'issue-chain-heading'));
    if (item.delivery.remaining_items?.length) {
      delBox.append(element('p', `剩余项：${item.delivery.remaining_items.join('；')}`, 'dm-subcard-note'));
    }
    if (item.delivery.blocked_by?.length) {
      delBox.append(element('p', `阻塞依赖：${item.delivery.blocked_by.join('、')}`, 'dm-subcard-note'));
    }
    if (item.delivery.closing_keyword === false) {
      delBox.append(element('p', `请在对应 PR 正文补充 Closes #${item.number}，合入后即可自动关单。`, 'dm-subcard-note'));
    } else if (!item.delivery.declared) {
      delBox.append(element('p', `请确认当前 PR 是否完整解决 #${item.number}（完整交付请在 PR 正文写 Closes #${item.number}，分步交付请说明剩余事项）。`, 'dm-subcard-note'));
    }
    panel.append(delBox);
  }

  // PR cards (Issue may have 0, 1 or multiple PRs; standalone PR has itself)
  if (item.object_type === 'issue') {
    const prsSec = element('div', '', 'dm-chain-section');
    const prs = item.pull_requests || [];
    prsSec.append(element('h3', `关联 PR（${prs.length}）`, 'issue-chain-heading'));
    if (!prs.length) {
      prsSec.append(element('p', '暂无关联 PR。仅展示通过 GitHub closing keyword（如 Closes #123）或由 bot 为本 Issue 开出的 PR，不按分支名或标题猜测。', 'muted issue-chain-text'));
    } else {
      const prStack = element('div', '', 'dm-pr-stack');
      for (const pr of prs) prStack.append(renderDeliveryPrCard(pr, repoId));
      prsSec.append(prStack);
    }
    panel.append(prsSec);
  } else {
    const prObj = item.pull_requests?.[0];
    if (prObj) {
      const prSec = element('div', '', 'dm-chain-section');
      prSec.append(element('h3', '门禁、检视与队列详情', 'issue-chain-heading'), renderDeliveryPrCard(prObj, repoId));
      panel.append(prSec);
    }
    if (Array.isArray(item.linked_issues) && item.linked_issues.length) {
      const issSec = element('div', '', 'dm-chain-section');
      issSec.append(element('h3', `关联 Issue（${item.linked_issues.length}）`, 'issue-chain-heading'));
      const list = element('div', '', 'issue-chain-list');
      for (const li of item.linked_issues) {
        const row = element('div', '', 'issue-chain-item linked-issue-item');
        const meta = element('div', '', 'issue-chain-meta');
        meta.append(badge(li.linked_by === 'bot_source_issue' ? '来源 Issue' : '关单关联', 'info'));
        const label = `#${li.number}${li.title ? ' ' + li.title : ''}`;
        meta.append(li.url ? link(li.url, label, 'issue-pr-link') : element('span', label, 'issue-pr-link'));
        const dl = element('a', '打开 Issue 主线', 'dm-inline-detail-link');
        dl.href = `#/projects/${repoId}/delivery/issue/${li.number}`;
        meta.append(dl);
        row.append(meta);
        list.append(row);
      }
      issSec.append(list);
      panel.append(issSec);
    }
  }

  // Process rounds collapsed by stage
  const stageGroups = Array.isArray(detail.stage_history) ? detail.stage_history : [];
  const nonEmptyGroups = stageGroups.filter(g => (g.tasks?.length || 0) + (g.dispatch_events?.length || 0) > 0);
  const roundsSec = element('div', '', 'dm-chain-section');
  roundsSec.append(element('h3', `过程轮次与记录（按阶段折叠 · 共 ${Number(detail.tasks_total ?? 0)} 条任务 / ${Number(detail.dispatch_events_total ?? 0)} 条分派）`, 'issue-chain-heading'));
  if (!nonEmptyGroups.length) {
    roundsSec.append(element('p', '暂无过程任务或分派记录。', 'muted issue-chain-text'));
  } else {
    const foldWrap = element('div', '', 'dm-stage-history-folds');
    for (const grp of nonEmptyGroups) {
      const fold = element('details', '', 'dm-stage-fold');
      fold.dataset.stageHistory = grp.key;
      const tCount = grp.tasks?.length || 0;
      const eCount = grp.dispatch_events?.length || 0;
      const sumParts = [];
      if (tCount) sumParts.push(`${tCount} 条任务`);
      if (eCount) sumParts.push(`${eCount} 条分派`);
      fold.append(element('summary', `${grp.title}（${sumParts.join(' · ')}）`));
      const body = element('div', '', 'dm-stage-fold-body');
      for (const tk of grp.tasks || []) {
        const row = element('div', '', 'issue-chain-item');
        const meta = element('div', '', 'issue-chain-meta');
        const roleCaption = tk.role_kind === 'development' ? '开发' : tk.role_kind === 'review' ? '检视' : '通用';
        meta.append(badge(roleCaption, tk.role_kind === 'development' ? 'info' : ''), state(tk.status));
        if (tk.head_sha) meta.append(element('span', `提交 ${String(tk.head_sha).slice(0, 7)}`, 'muted issue-chain-sha'));
        if (tk.updated_at) meta.append(element('span', timestamp(tk.updated_at) || tk.updated_at, 'muted issue-chain-time'));
        const titleText = typeof humanTaskTitle === 'function' ? humanTaskTitle(tk) : (tk.summary || `任务 ${shortId(tk.id)}`);
        const openBtn = button(titleText, () => openTask(tk.id).catch(error), 'btn-text linkish issue-chain-link');
        openBtn.dataset.attentionTask = tk.id;
        row.append(meta, openBtn);
        if (tk.error_cause?.label || tk.error_cause?.action) {
          row.append(element('p', [tk.error_cause.label, tk.error_cause.action].filter(Boolean).join('：'), 'muted issue-chain-text'));
        }
        body.append(row);
      }
      for (const ev of (grp.dispatch_events || []).slice(0, 12)) {
        const row = element('div', '', 'issue-chain-item');
        const meta = element('div', '', 'issue-chain-meta');
        const [decLabel, decTone] = ev.state === 'filtered'
          ? ['已过滤', '']
          : (dispatchDecisionMeta[ev.decision] || [ev.state === 'pending' || ev.state === 'dispatching' ? '等待分派' : (ev.decision || ev.state), '']);
        const evTitle = ev.summary || own(dispatchEventTypeLabels, ev.type) || ev.type;
        meta.append(badge(decLabel, decTone), element('span', evTitle, 'issue-chain-ev-title'));
        if (ev.decided_at || ev.created_at) meta.append(element('span', timestamp(ev.decided_at || ev.created_at) || '', 'muted issue-chain-time'));
        row.append(meta);
        if (ev.reason) row.append(element('p', ev.reason, 'muted issue-chain-text'));
        body.append(row);
      }
      fold.append(body);
      foldWrap.append(fold);
    }
    roundsSec.append(foldWrap);
  }
  panel.append(roundsSec);
  return panel;
}

function renderDeliveryActionLink(action, className = 'button-link btn-secondary dm-primary-action') {
  if (!action) return null;
  if (action.kind === 'github') {
    const a = link(action.href, action.label, className);
    return a;
  }
  const a = element('a', action.label, className);
  a.href = action.href;
  return a;
}

function renderDeliveryProgressRow(item, { expanded, detail, loading, err, onToggle }) {
  const key = `${item.object_type}:${item.number}`;
  const row = element('article', '', `dm-row is-bucket-${item.bucket}${expanded ? ' is-expanded' : ''}`);
  row.dataset.deliveryRow = key;
  row.dataset.deliveryBucket = item.bucket;
  row.dataset.objectType = item.object_type;
  row.dataset.objectNumber = String(item.number);
  if (item.object_type === 'pr') row.dataset.prNumber = String(item.number);
  else row.dataset.issueNumber = String(item.number);

  const mainGrid = element('div', '', 'dm-row-main');

  // Zone 1: Object identity & compact badges
  const infoCol = element('div', '', 'dm-col dm-col-info');
  const titleLine = element('div', '', 'dm-title-line');
  const kindPrefix = item.object_type === 'pr' ? 'PR' : 'Issue';
  titleLine.append(element('span', kindPrefix, `dm-kind-chip is-${item.object_type}`));
  titleLine.append(element('strong', `#${item.number}`, 'issue-num-tag'));
  const titleLink = element('a', item.title || `${kindPrefix} #${item.number}`, 'dm-title-link');
  titleLink.href = item.detail_url;
  titleLink.title = item.title || `${kindPrefix} #${item.number}`;
  titleLine.append(titleLink);
  if (item.url) {
    const gh = link(item.url, '↗', 'issue-gh-link');
    gh.setAttribute('aria-label', `在 GitHub 打开 ${kindPrefix} #${item.number}`);
    gh.title = '在 GitHub 打开';
    titleLine.append(gh);
  }
  infoCol.append(titleLine);

  const chips = element('div', '', 'dm-row-chips');
  if (item.object_type === 'issue' && Array.isArray(item.pull_requests) && item.pull_requests.length) {
    const shownPrs = item.pull_requests.slice(0, 3);
    for (const p of shownPrs) {
      const prLabel = p.merged ? `PR #${p.number} 已合入` : p.github_state === 'closed' ? `PR #${p.number} 已关闭` : `PR #${p.number}`;
      const prChip = element('a', prLabel, 'issue-pr-link');
      prChip.href = p.detail_url;
      chips.append(prChip);
      if (Array.isArray(p.shared_with_issues) && p.shared_with_issues.length) {
        chips.append(badge(`同 PR 关联 ${p.shared_with_issues.map(n => '#' + n).join('、')}`, 'neutral'));
      }
    }
    if (item.pull_requests.length > 3) {
      chips.append(badge(`+${item.pull_requests.length - 3} 个 PR`, ''));
    }
  }
  if (item.object_type === 'issue' && item.delivery?.status === 'partial') {
    chips.append(badge(item.delivery.declared ? '部分交付' : '完整度待确认', item.delivery.declared ? 'info' : 'warning'));
  }
  if (item.is_bot_pr) chips.append(badge('Bot PR', 'info'));
  if (item.workflows_touched) chips.append(badge('含 CI 改动', 'warning'));
  if (item.high_risk_stale) chips.append(badge('高风险滞留', 'danger'));
  else if (item.is_high_risk) chips.append(badge('高风险', 'warning'));
  if (item.has_conflict) chips.append(badge('有合并冲突', 'danger'));
  if (item.merged) chips.append(badge('已合入', 'success'));
  else if (item.bucket === 'done' && item.github_state === 'closed') chips.append(badge(item.object_type === 'pr' ? '已关闭，未合入' : '已关闭', ''));
  if (chips.childElementCount) infoCol.append(chips);

  // Zone 2: 5-stage horizontal mainline pill track
  const stageCol = element('div', '', 'dm-col dm-col-stages');
  stageCol.append(renderDeliveryStageTrack(item.stages, { compact: true }));

  // Zone 3: 3-question headline (now / blocked_on / waiting_on + duration)
  const statusCol = element('div', '', 'dm-col dm-col-headline');
  statusCol.append(element('p', item.headline?.now || '—', 'dm-now-text'));
  if (item.headline?.blocked_on) {
    statusCol.append(element('p', `卡点：${item.headline.blocked_on}`, 'dm-blocked-text'));
  }
  const waitLine = element('div', '', 'dm-wait-line');
  const actor = item.headline?.waiting_on?.actor || 'none';
  const [actorFallback, actorTone] = DELIVERY_ACTOR_META[actor] || ['—', ''];
  waitLine.append(badge(item.headline?.waiting_on?.label || actorFallback, actorTone));
  const waited = deliveryWaitText(item.headline?.waiting_on?.since);
  if (waited) {
    const wt = element('span', waited, 'muted dm-wait-duration');
    wt.dataset.updatedAt = item.headline.waiting_on.since;
    wt.title = timestamp(item.headline.waiting_on.since) || '';
    waitLine.append(wt);
  } else if (item.merged && item.merged_at) {
    waitLine.append(element('span', `合入于 ${timestamp(item.merged_at) || item.merged_at}`, 'muted dm-wait-duration'));
  } else if (item.closed_at && item.bucket === 'done') {
    waitLine.append(element('span', `关闭于 ${timestamp(item.closed_at) || item.closed_at}`, 'muted dm-wait-duration'));
  }
  statusCol.append(waitLine);

  // Zone 4: One primary action + expand / dedicated link
  const actionCol = element('div', '', 'dm-col dm-col-actions');
  const primary = renderDeliveryActionLink(item.headline?.primary_action, 'button-link btn-secondary dm-primary-action');
  if (primary) actionCol.append(primary);
  const subActions = element('div', '', 'dm-sub-actions');
  const toggleBtn = button(expanded ? '收起详情' : '展开详情', () => onToggle(key, item), 'quiet issue-chain-toggle');
  toggleBtn.setAttribute('aria-expanded', String(!!expanded));
  toggleBtn.setAttribute('aria-label', `${expanded ? '收起' : '展开'} ${kindPrefix} #${item.number} 的交付主线详情`);
  toggleBtn.dataset.deliveryToggle = key;
  subActions.append(toggleBtn);
  actionCol.append(subActions);

  mainGrid.append(infoCol, stageCol, statusCol, actionCol);
  row.append(mainGrid);

  if (expanded) {
    if (loading) {
      const box = element('div', '', 'dm-chain-panel');
      box.append(element('p', '正在读取完整交付主线、检查明细与过程轮次…', 'muted'));
      row.append(box);
    } else if (err) {
      const box = element('div', '', 'dm-chain-panel');
      const alertP = element('p', `主线读取失败：${readErrorText(err)}`, 'view-error');
      alertP.setAttribute('role', 'alert');
      box.append(alertP);
      row.append(box);
    } else if (detail) {
      row.append(renderDeliveryChainPanel(detail, item.repository_id));
    }
  }
  return row;
}

/** Fixed mainline detail page: `#/projects/:id/delivery/:type/:number` (#608 Step 2). */
function deliveryDetailSection() {
  const id = current.id, owner = me.id;
  const itemSpec = String(current.item || '');
  const m = /^(issue|pr)\/([1-9]\d*)$/.exec(itemSpec);
  if (!m) return [pageNotFoundState(id)];
  const objType = m[1], objNum = Number(m[2]);
  const routeKey = location.hash;

  const root = element('section', '', 'dm-detail-page');
  root.dataset.testid = 'delivery-mainline-detail';
  const alive = () => root.isConnected && me?.id === owner && current?.id === id && current.section === 'delivery' && location.hash === routeKey;

  const navBar = element('div', '', 'dm-detail-topbar');
  const backLink = element('a', '← 返回交付进展', 'wb-drill-back');
  backLink.href = `#/projects/${id}/overview/delivery-progress`;
  const rightActions = element('div', '', 'dm-detail-top-actions');
  const refreshBtn = button('刷新主线', () => void load(), 'quiet');
  rightActions.append(refreshBtn);
  navBar.append(backLink, rightActions);

  const statusLine = note('正在读取交付主线详情…');
  statusLine.setAttribute('role', 'status');
  const heroHost = element('div', '', 'dm-detail-hero-host');
  const bodyHost = element('div', '', 'dm-detail-body-host');
  root.append(navBar, statusLine, heroHost, bodyHost);

  let loading = false;
  let lastBucket = null;

  async function load() {
    if (!alive() || loading) return;
    loading = true;
    refreshBtn.disabled = true;
    try {
      const detail = await api(`/api/board/delivery-progress/${encodeURIComponent(id)}/${objType}/${objNum}`);
      if (!alive()) return;
      const item = detail.item;
      lastBucket = item.bucket;
      statusLine.classList.remove('view-error');
      statusLine.textContent = `${objType === 'pr' ? 'PR' : 'Issue'} #${objNum} · 更新于 ${timestamp(item.last_activity || new Date().toISOString())}`;

      // Hero 3-question answer card
      const hero = element('section', '', `dm-hero-card is-bucket-${item.bucket}`);
      const heroTitleRow = element('div', '', 'dm-hero-head');
      const heroLeft = element('div', '', 'dm-hero-title-wrap');
      heroLeft.append(
        element('span', objType === 'pr' ? 'PR' : 'Issue', `dm-kind-chip is-${objType}`),
        element('h2', `#${item.number} ${item.title || ''}`.trim(), 'dm-hero-title'),
      );
      const heroActions = element('div', '', 'dm-hero-actions');
      const primary = renderDeliveryActionLink(item.headline?.primary_action, 'button-link btn-primary');
      if (primary && item.headline?.primary_action?.href !== item.detail_url) heroActions.append(primary);
      if (item.url) heroActions.append(link(item.url, '在 GitHub 打开 ↗', 'button-link btn-secondary'));
      heroTitleRow.append(heroLeft, heroActions);

      const qGrid = element('div', '', 'dm-hero-questions');
      const makeQ = (label, value, tone = '') => {
        const box = element('div', '', 'dm-hero-q' + (tone ? ' is-' + tone : ''));
        box.append(element('span', label, 'dm-hero-q-label'), element('strong', value || '—', 'dm-hero-q-value'));
        return box;
      };
      const waitActorLabel = item.headline?.waiting_on?.label || '无需等待';
      const waitDuration = deliveryWaitText(item.headline?.waiting_on?.since);
      qGrid.append(
        makeQ('现在在做什么', item.headline?.now || '—'),
        makeQ('卡在哪', item.headline?.blocked_on || '当前无阻塞卡点', item.headline?.blocked_on ? 'danger' : 'ok'),
        makeQ('轮到谁', waitDuration ? `${waitActorLabel}（${waitDuration}）` : waitActorLabel, item.headline?.waiting_on?.actor === 'human' ? 'warning' : ''),
      );
      hero.append(heroTitleRow, qGrid);
      heroHost.replaceChildren(hero);
      bodyHost.replaceChildren(renderDeliveryChainPanel(detail, id));
    } catch (err) {
      if (!alive()) return;
      if (err?.status === 404) {
        statusLine.textContent = '';
        heroHost.replaceChildren();
        bodyHost.replaceChildren(consoleState('找不到这条交付主线', '该 Issue 或 PR 尚未同步到本项目的交付记录，或链接编号有误。', { tone: 'error' }));
        return;
      }
      statusLine.classList.add('view-error');
      statusLine.setAttribute('role', 'alert');
      statusLine.textContent = `主线读取失败：${readErrorText(err)}`;
    } finally {
      loading = false;
      refreshBtn.disabled = false;
    }
  }

  const poll = async () => {
    if (!alive()) return;
    if (!document.hidden) await load();
    if (alive() && lastBucket !== 'done') setTimeout(poll, 5000);
  };
  queueMicrotask(() => void poll());
  return [root];
}
