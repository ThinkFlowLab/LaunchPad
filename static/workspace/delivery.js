// One delivery in full: PR gate/review/queue cards and process rounds (the opened row on 任务 shows the same panel),
// and the dedicated fixed mainline detail page (#/projects/:id/delivery/:type/:number) (#608).
// Shared stage track, actor badges, and queue reason helpers live in static/views/delivery-mainline-strip.js.

const dispatchDecisionMeta = {
  create: ['创建任务', 'info'],
  continue: ['续接任务', 'info'],
  ignore: ['跳过 / 忽略', ''],
};

const dispatchEventTypeLabels = {
  'pull_request.opened': 'PR 已创建',
  'pull_request.reopened': 'PR 已重新打开',
  'pull_request.ready_for_review': 'PR 转为可检视',
  'pull_request.synchronize': 'PR 推送新提交',
  'pull_request.closed': 'PR 已关闭',
  'pull_request.edited': 'PR 内容已编辑',
  'review.published': '检视结果已发布',
  'issue.opened': 'Issue 已创建',
  'issue.reopened': 'Issue 已重新打开',
  'issue.labeled': 'Issue 添加标签',
  'issue.commented': 'Issue 新评论',
  'check_suite.completed': 'CI 检查完成',
};

function reviewStaleBadgeLabel(review, obj) {
  if (!review?.stale) return '';
  const commitMismatch = Boolean(
    review.head_sha && review.current_head_sha
    && String(review.head_sha).toLowerCase() !== String(review.current_head_sha).toLowerCase(),
  );
  if (review.stale_reason === 'pr_closed' && !commitMismatch) {
    return (obj?.status === 'merged' || obj?.merged) ? '合入前结论' : '关闭前结论';
  }
  if (review.stale_reason === 'issue_closed') return '关闭前结论';
  return '旧版本结论';
}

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

function bindDeliveryFold(fold, foldKey, foldState, defaultOpen = false) {
  fold.dataset.dmFold = foldKey;
  if (defaultOpen) fold.dataset.dmFoldDefaultOpen = '1';
  const initialOpen = foldState?.has(foldKey) ? Boolean(foldState.get(foldKey)) : Boolean(defaultOpen);
  if (initialOpen) fold.open = true;
  if (foldState) {
    fold.addEventListener('toggle', () => {
      const isOpen = Boolean(fold.open);
      if (!foldState.has(foldKey) && isOpen === Boolean(defaultOpen)) return;
      foldState.set(foldKey, isOpen);
    });
  }
  return fold;
}

function snapshotDeliveryFoldState(container, foldState) {
  if (!container?.querySelectorAll || !foldState) return;
  for (const el of container.querySelectorAll('details[data-dm-fold]')) {
    const key = el.dataset?.dmFold;
    if (!key) continue;
    const isOpen = Boolean(el.open);
    const defaultOpen = el.dataset?.dmFoldDefaultOpen === '1';
    if (foldState.has(key) || isOpen !== defaultOpen) {
      foldState.set(key, isOpen);
    }
  }
}

function captureDeliveryFocus(container) {
  const active = typeof document !== 'undefined' ? document.activeElement : null;
  if (!active || !container?.contains?.(active)) return null;
  if (active.dataset?.attentionTask) return { kind: 'task', value: active.dataset.attentionTask };
  const fold = active.tagName === 'SUMMARY' ? active.parentElement : active.closest?.('details[data-dm-fold]');
  if (fold?.dataset?.dmFold) {
    return { kind: 'fold', value: fold.dataset.dmFold };
  }
  return null;
}

function restoreDeliveryFocus(container, saved) {
  if (!saved || !container?.querySelectorAll) return;
  let target = null;
  if (saved.kind === 'task') {
    target = [...container.querySelectorAll('[data-attention-task]')].find(el => el.dataset?.attentionTask === saved.value) || null;
  } else if (saved.kind === 'fold') {
    const fold = [...container.querySelectorAll('details[data-dm-fold]')].find(el => el.dataset?.dmFold === saved.value) || null;
    target = fold?.querySelector?.('summary') || fold;
  }
  target?.focus?.({ preventScroll: true });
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

function renderDeliveryPrCard(pr, repoId, { showMiniTrack = false, isGoverning = false, foldState = null } = {}) {
  const card = element('section', '', `dm-pr-card${isGoverning ? ' is-governing' : ''}`);
  card.dataset.deliveryPrNumber = String(pr.number);

  const head = element('div', '', 'dm-pr-card-head');
  const titleWrap = element('div', '', 'dm-pr-card-title');
  titleWrap.append(renderDeliveryKindChip('pr'));
  const prTag = element('strong', `#${pr.number}`, 'issue-num-tag');
  const prTitle = element('span', cardText(pr.title) || `PR #${pr.number}`, 'dm-pr-title-text');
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
  const prIsExtBot = isExternalBotPr(pr);
  const prOriginBadge = renderDeliveryOriginBadge((pr.is_bot_pr || prIsExtBot) ? 'bot' : 'human', {
    authorLogin: pr.author_login,
    externalBot: prIsExtBot,
  });
  if (prOriginBadge) badges.append(prOriginBadge);
  if (isGoverning) badges.append(badge('当前主线主导', 'info'));
  if (pr.linked_by === 'closing_keyword') badges.append(badge('关单关联', ''));
  else if (pr.linked_by === 'bot_source_issue') badges.append(badge('来源 Issue', 'info'));
  if (pr.workflows_touched) badges.append(badge('含 CI 改动 · 须人工合入', 'warning'));
  if (pr.has_conflict) badges.append(badge('有合并冲突', 'danger'));
  if (pr.high_risk_stale) badges.append(highRiskStaleBadge(pr));
  else if (pr.is_high_risk) badges.append(badge('高风险', 'warning'));
  if (Number.isSafeInteger(pr.diff_files_count)) badges.append(badge(`改 ${pr.diff_files_count} 文件`, ''));
  if (pr.head_sha) badges.append(element('span', `提交 ${String(pr.head_sha).slice(0, 7)}`, 'muted issue-chain-sha'));
  if (Array.isArray(pr.shared_with_issues) && pr.shared_with_issues.length) {
    badges.append(badge(`同时关联 ${pr.shared_with_issues.map(n => '#' + n).join('、')}`, 'neutral'));
  }
  head.append(badges);
  card.append(head);
  if (pr.is_high_risk && pr.high_risk_reasons?.length) card.append(element('p', `高风险范围：${pr.high_risk_reasons.map(cardText).join('；')}`, 'dm-subcard-note'));

  if (showMiniTrack && Array.isArray(pr.stages) && pr.stages.length) {
    const miniWrap = element('div', '', 'dm-pr-card-track');
    miniWrap.dataset.testid = 'dm-pr-mini-track';
    miniWrap.append(renderDeliveryStageTrack(pr.stages, { compact: true }));
    card.append(miniWrap);
  }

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
    const fold = bindDeliveryFold(
      element('details', '', 'dm-other-checks-fold'),
      `other-checks:${pr.number}`,
      foldState,
      !g.configured && g.all_failed > 0,
    );
    fold.dataset.otherChecksFold = String(pr.number);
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
    aiBox.append(element('p', `${ai.stale ? '当时指出' : '需人工处理'}：${cardText(ai.human_action)}`, ai.stale ? 'muted dm-subcard-note' : 'issue-chain-highlight'));
  }
  const aiDetailIsShaDup = Boolean(ai?.head_sha && ai?.detail && /^对应(?:旧)?提交\s+[0-9a-f]{7}/i.test(String(ai.detail).trim()));
  if (ai?.detail && !aiDetailIsShaDup) aiBox.append(element('p', cardText(ai.detail), 'muted dm-subcard-note'));
  // The label names the findings to act on; the rest are said here.
  if (ai?.findings_count > (ai?.actionable_findings_count || 0)) {
    aiBox.append(element('p', `共 ${ai.findings_count} 条意见，其中 ${ai.actionable_findings_count || 0} 条待处理`, 'muted dm-subcard-note'));
  }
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
  if (human?.detail) humanBox.append(element('p', cardText(human.detail), 'muted dm-subcard-note'));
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

function renderDeliveryChainPanel(detail, repoId, { foldState = null } = {}) {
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
      delBox.append(element('p', `剩余项：${item.delivery.remaining_items.map(cardText).join('；')}`, 'dm-subcard-note'));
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
      const multiPr = prs.length > 1;
      const govNum = item.governing_pr_number ?? prs[0]?.number ?? null;
      for (const pr of prs) {
        prStack.append(renderDeliveryPrCard(pr, repoId, {
          showMiniTrack: multiPr,
          isGoverning: multiPr && pr.number === govNum,
          foldState,
        }));
      }
      prsSec.append(prStack);
    }
    panel.append(prsSec);
  } else {
    const prObj = item.pull_requests?.[0];
    if (prObj) {
      const prSec = element('div', '', 'dm-chain-section');
      prSec.append(element('h3', '门禁、检视与队列详情', 'issue-chain-heading'), renderDeliveryPrCard(prObj, repoId, { foldState }));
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
        const label = `#${li.number} ${cardText(li.title)}`.trim();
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
      const fold = bindDeliveryFold(
        element('details', '', 'dm-stage-fold'),
        `stage:${grp.key}`,
        foldState,
        false,
      );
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
        const evTitle = cardText(ev.summary) || own(dispatchEventTypeLabels, ev.type) || ev.type;
        meta.append(badge(decLabel, decTone), element('span', evTitle, 'issue-chain-ev-title'));
        if (ev.decided_at || ev.created_at) meta.append(element('span', timestamp(ev.decided_at || ev.created_at) || '', 'muted issue-chain-time'));
        row.append(meta);
        if (ev.reason) row.append(element('p', cardText(ev.reason), 'muted issue-chain-text'));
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
  const backLink = element('a', t('work.back'), 'wb-drill-back');
  backLink.href = `#/projects/${id}/tasks`;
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
  let lastDetailSig = '';
  const foldState = new Map();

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
      statusLine.setAttribute('role', 'status');
      statusLine.textContent = `${objType === 'pr' ? 'PR' : 'Issue'} #${objNum} · 更新于 ${timestamp(item.last_activity || new Date().toISOString())}`;

      const nextSig = JSON.stringify(detail);
      if (nextSig === lastDetailSig && bodyHost.childElementCount) {
        const waitNode = heroHost.querySelector?.('[data-delivery-wait-since]');
        if (waitNode) {
          const waitLabel = waitNode.dataset?.deliveryWaitActor || '无需等待';
          const waitDur = deliveryWaitText(waitNode.dataset?.deliveryWaitSince);
          waitNode.textContent = waitDur ? `${waitLabel}（${waitDur}）` : waitLabel;
        }
        if (typeof refreshWorkbenchTimes === 'function') refreshWorkbenchTimes(root);
        return;
      }

      snapshotDeliveryFoldState(bodyHost, foldState);
      const savedFocus = captureDeliveryFocus(bodyHost);
      lastDetailSig = nextSig;

      // Hero 3-question answer card
      const hero = element('section', '', `dm-hero-card is-bucket-${item.bucket}`);
      const heroTitleRow = element('div', '', 'dm-hero-head');
      const heroLeft = element('div', '', 'dm-hero-title-wrap');
      const heroOrigin = deriveDeliveryPrOrigin(item);
      const heroPrs = Array.isArray(item.pull_requests) ? item.pull_requests : [];
      const heroExternalBot = heroOrigin === 'bot' && (
        item.is_external_bot === true
        || (!item.is_bot_pr && heroPrs.some(p => isExternalBotPr(p)))
      );
      const heroAuthor = heroOrigin === 'human'
        ? (heroPrs.find(p => !p.is_bot_pr && !isExternalBotPr(p) && p.author_login)?.author_login || null)
        : heroExternalBot
          ? (heroPrs.find(p => isExternalBotPr(p) && p.author_login)?.author_login || null)
          : null;
      const heroOriginChip = renderDeliveryOriginBadge(heroOrigin, { authorLogin: heroAuthor, externalBot: heroExternalBot });
      heroLeft.append(
        renderDeliveryKindChip(objType),
        ...(heroOriginChip ? [heroOriginChip] : []),
        element('h2', `#${item.number} ${cardText(item.title)}`.trim(), 'dm-hero-title'),
      );
      const heroActions = element('div', '', 'dm-hero-actions');
      const primary = renderDeliveryActionLink(item.headline?.primary_action, 'button-link btn-primary');
      if (primary && item.headline?.primary_action?.href !== item.detail_url) heroActions.append(primary);
      if (item.url) heroActions.append(link(item.url, '在 GitHub 打开 ↗', 'button-link btn-secondary'));
      heroTitleRow.append(heroLeft, heroActions);

      const qGrid = element('div', '', 'dm-hero-questions');
      const makeQ = (label, value, tone = '', extra = null) => {
        const box = element('div', '', 'dm-hero-q' + (tone ? ' is-' + tone : ''));
        const valNode = element('strong', value || '—', 'dm-hero-q-value');
        if (extra?.waitSince) {
          valNode.dataset.deliveryWaitActor = extra.waitActor || '无需等待';
          valNode.dataset.deliveryWaitSince = extra.waitSince;
        }
        box.append(element('span', label, 'dm-hero-q-label'), valNode);
        return box;
      };
      const waitActorLabel = item.headline?.waiting_on?.label || '无需等待';
      const waitSince = item.headline?.waiting_on?.since || '';
      const waitDuration = deliveryWaitText(waitSince);
      qGrid.append(
        makeQ('现在在做什么', cardText(item.headline?.now) || '—'),
        makeQ('卡在哪', cardText(item.headline?.blocked_on) || '当前无阻塞卡点', item.headline?.blocked_on ? 'danger' : 'ok'),
        makeQ('轮到谁', waitDuration ? `${waitActorLabel}（${waitDuration}）` : waitActorLabel, item.headline?.waiting_on?.actor === 'human' ? 'warning' : '', waitSince ? { waitActor: waitActorLabel, waitSince } : null),
      );
      hero.append(heroTitleRow, qGrid);
      heroHost.replaceChildren(hero);
      bodyHost.replaceChildren(renderDeliveryChainPanel(detail, id, { foldState }));
      restoreDeliveryFocus(bodyHost, savedFocus);
    } catch (err) {
      if (!alive()) return;
      if (err?.status === 404) {
        lastDetailSig = '';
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
