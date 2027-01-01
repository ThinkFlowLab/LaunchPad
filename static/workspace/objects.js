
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

function formatReviewFreshnessContext(review, obj) {
  if (!review) return '';
  const sha7 = review.head_sha ? String(review.head_sha).slice(0, 7) : '';
  const curSha7 = review.current_head_sha ? String(review.current_head_sha).slice(0, 7) : '';
  const commitMismatch = Boolean(
    review.head_sha && review.current_head_sha
    && String(review.head_sha).toLowerCase() !== String(review.current_head_sha).toLowerCase(),
  );
  const timeText = review.updated_at ? (timestamp(review.updated_at) || review.updated_at) : '';
  if (review.stale) {
    let reasonText = '已被最新进展替代';
    if (review.stale_reason === 'newer_commit') {
      reasonText = `对应旧提交 ${sha7 || '—'}${curSha7 ? `（当前提交 ${curSha7}）` : ''}，已有新提交推送`;
    } else if (review.stale_reason === 'newer_revision') {
      reasonText = `${sha7 ? `对应旧提交 ${sha7}，` : ''}后续已完成跟进修改`;
    } else if (review.stale_reason === 'revising') {
      reasonText = `${sha7 ? `对应旧提交 ${sha7}，` : ''}bot 正在跟进修改`;
    } else if (review.stale_reason === 'pr_closed') {
      const endLabel = (obj?.status === 'merged' || obj?.merged) ? '该 PR 已合入' : '该 PR 已关闭';
      reasonText = commitMismatch
        ? `对应旧提交 ${sha7}${curSha7 ? `（最终提交 ${curSha7}）` : ''}，${endLabel}`
        : `${sha7 ? `对应提交 ${sha7}，` : ''}${endLabel}`;
    } else if (review.stale_reason === 'developing') {
      reasonText = 'Issue 已进入开发阶段';
    } else if (review.stale_reason === 'pr_opened') {
      reasonText = '已开出关联 PR，以当前交付进展为准';
    } else if (review.stale_reason === 'newer_development') {
      reasonText = '已有更新的开发进展';
    } else if (review.stale_reason === 'issue_closed') {
      reasonText = '该 Issue 已关闭';
    }
    return [reasonText, timeText].filter(Boolean).join(' · ');
  }
  return [sha7 ? `对应提交 ${sha7}` : '', timeText ? `检视于 ${timeText}` : ''].filter(Boolean).join(' · ');
}

function renderIssueChainPanel(detail, repoId, objectNumber) {
  const panel = element('div', '', 'issue-chain-panel');
  const isPrDetail = Boolean(detail.pr && !detail.issue);
  if (isPrDetail) panel.dataset.prChain = String(objectNumber);
  else panel.dataset.issueChain = String(objectNumber);
  const issue = detail.issue || detail.pr || {};
  if (issue.review?.recommendation || issue.review?.human_action) {
    const summaryBox = element('div', '', 'issue-chain-block' + (issue.review.stale ? ' issue-chain-review-stale' : ''));
    const headRow = element('div', '', 'issue-chain-meta issue-chain-review-meta');
    headRow.append(element('h3', '检视结论与建议', 'issue-chain-heading'));
    if (issue.review.stale) headRow.append(badge(reviewStaleBadgeLabel(issue.review, issue), 'neutral'));
    const ctxText = formatReviewFreshnessContext(issue.review, issue);
    if (ctxText) headRow.append(element('span', ctxText, 'muted issue-chain-review-ctx'));
    summaryBox.append(headRow);
    if (issue.review.human_action) {
      if (issue.review.stale) {
        summaryBox.append(element('p', `当时指出：${issue.review.human_action}`, 'muted issue-chain-stale-note'));
      } else {
        summaryBox.append(element('p', `需人工处理：${issue.review.human_action}`, 'issue-chain-highlight'));
      }
    }
    if (issue.review.recommendation) summaryBox.append(element('p', issue.review.recommendation, 'muted issue-chain-text'));
    panel.append(summaryBox);
  }

  if (isPrDetail) {
    const linkedIssues = Array.isArray(detail.linked_issues) && detail.linked_issues.length
      ? detail.linked_issues
      : (detail.pr?.bot_pr?.source_issue_number
        ? [{
            number: detail.pr.bot_pr.source_issue_number,
            title: null,
            url: detail.pr.bot_pr.source_issue_url || null,
            linked_by: 'bot_source_issue',
          }]
        : []);
    if (linkedIssues.length) {
      const issueBlock = element('div', '', 'issue-chain-block linked-issue-block');
      issueBlock.append(element('h3', `关联 Issue（${linkedIssues.length}）`, 'issue-chain-heading'));
      const issueList = element('div', '', 'issue-chain-list');
      for (const linked of linkedIssues) {
        const itemRow = element('div', '', 'issue-chain-item linked-issue-item');
        const meta = element('div', '', 'issue-chain-meta');
        meta.append(badge(linked.linked_by === 'bot_source_issue' ? '来源 Issue' : '关单关联', 'info'));
        const label = `#${linked.number}${linked.title ? ' ' + linked.title : ''}`;
        meta.append(linked.url ? link(linked.url, label, 'issue-pr-link') : element('span', label, 'issue-pr-link'));
        itemRow.append(meta);
        issueList.append(itemRow);
      }
      issueBlock.append(issueList);
      panel.append(issueBlock);
    }
  } else {
    const prs = detail.linked_pull_requests || [];
    const prsTotal = Number(detail.linked_pull_requests_total ?? prs.length);
    const prBlock = element('div', '', 'issue-chain-block linked-pr-block');
    prBlock.append(element('h3', detail.linked_pull_requests_truncated
      ? `关联 PR（显示 ${prs.length} / 共 ${prsTotal} 个）`
      : `关联 PR（${prsTotal}）`, 'issue-chain-heading'));
    if (!prs.length) {
      prBlock.append(element('p', '暂无关联 PR。只有 PR 正文使用 GitHub closing keyword（如 Closes #123）或由 bot 为本 Issue 开出时，PR 才会列在这里；不会根据分支名或标题猜测。', 'muted issue-chain-text'));
    } else {
      const prList = element('div', '', 'issue-chain-list');
      for (const pr of prs) {
        const prRow = element('div', '', 'issue-chain-item linked-pr-item');
        prRow.dataset.prNumber = String(pr.number);
        prRow.dataset.prState = pr.state;
        const prMeta = element('div', '', 'issue-chain-meta');
        const [prStateLabel, prTone] = pr.state === 'merged' ? ['已合并', 'success']
          : pr.state === 'closed' ? ['已关闭', '']
            : pr.draft ? ['草稿', 'neutral'] : ['开放中', 'info'];
        prMeta.append(badge(prStateLabel, prTone));
        if (pr.linked_by === 'bot_source_issue') prMeta.append(badge('Bot PR · 来源 Issue', 'info'));
        const prText = `#${pr.number}${pr.title ? ' ' + pr.title : ''}`;
        prMeta.append(pr.url ? link(pr.url, prText, 'issue-pr-link') : element('span', prText, 'issue-pr-link'));
        if (pr.author) prMeta.append(element('span', `@${pr.author}`, 'muted issue-chain-text'));
        prRow.append(prMeta);
        const prFacts = element('div', '', 'issue-chain-meta linked-pr-facts');
        if (Number.isFinite(pr.additions) && Number.isFinite(pr.deletions)) {
          prFacts.append(element('span', `+${pr.additions} −${pr.deletions}`, 'linked-pr-diff'));
        }
        if (Number.isFinite(pr.changed_files)) {
          prFacts.append(element('span', `${pr.changed_files} 个文件`, 'muted'));
        }
        if (pr.checks && pr.checks.total > 0) {
          const c = pr.checks;
          const cls = c.failed > 0 ? 'check-pill-fail' : c.running > 0 ? 'check-pill-running' : 'check-pill-pass';
          const txt = c.failed > 0 ? `CI ${c.failed} 失败` : c.running > 0 ? 'CI 运行中' : `CI ${c.passed}/${c.total} ✓`;
          prFacts.append(element('span', txt, `task-check-pill ${cls}`));
        } else {
          prFacts.append(element('span', 'CI 未知', 'muted'));
        }
        prFacts.append(element('span', pr.state === 'merged' ? '已合并'
          : pr.state === 'closed' ? '已关闭'
            : pr.mergeable === true ? '可合并' : pr.mergeable === false ? '存在冲突' : '合并状态未知', 'muted'));
        if (pr.updated_at) prFacts.append(element('span', `更新于 ${timestamp(pr.updated_at) || pr.updated_at}`, 'muted issue-chain-time'));
        prRow.append(prFacts);
        prList.append(prRow);
      }
      prBlock.append(prList);
    }
    panel.append(prBlock);
  }

  const tasksBlock = element('div', '', 'issue-chain-block');
  const tasksTotal = Number(detail.tasks_total ?? (detail.tasks || []).length);
  const tasksHeading = detail.tasks_truncated
    ? `关联任务（显示 ${(detail.tasks || []).length} / 共 ${tasksTotal} 条）`
    : `关联任务（${tasksTotal}）`;
  tasksBlock.append(element('h3', tasksHeading, 'issue-chain-heading'));
  if (!detail.tasks?.length) {
    tasksBlock.append(element('p', '暂无关联任务记录。', 'muted issue-chain-text'));
  } else {
    const list = element('div', '', 'issue-chain-list');
    for (const item of detail.tasks) {
      const row = element('div', '', 'issue-chain-item');
      const roleCaption = item.role_kind === 'development' ? '开发' : item.role_kind === 'review' ? '检视' : '通用';
      const titleText = typeof humanTaskTitle === 'function' ? humanTaskTitle(item) : (item.summary || `任务 ${shortId(item.id)}`);
      const open = button(titleText, () => openTask(item.id).catch(error), 'btn-text linkish issue-chain-link');
      open.dataset.attentionTask = item.id;
      const meta = element('div', '', 'issue-chain-meta');
      meta.append(badge(roleCaption, item.role_kind === 'development' ? 'info' : ''), state(item.status));
      if (item.head_sha) meta.append(element('span', `提交 ${String(item.head_sha).slice(0, 7)}`, 'muted issue-chain-sha'));
      if (item.updated_at) meta.append(element('span', timestamp(item.updated_at) || item.updated_at, 'muted issue-chain-time'));
      row.append(meta, open);
      if (item.error_cause?.label || item.error_cause?.action) {
        row.append(element('p', [item.error_cause.label, item.error_cause.action].filter(Boolean).join('：'), 'muted issue-chain-text'));
      }
      list.append(row);
    }
    tasksBlock.append(list);
    if (detail.tasks_truncated) {
      tasksBlock.append(element('p', `仅展示最近 ${detail.tasks.length} 条任务记录（共 ${tasksTotal} 条）。`, 'muted issue-chain-text'));
    }
  }
  panel.append(tasksBlock);

  const dispatchBlock = element('div', '', 'issue-chain-block');
  const allEvents = detail.dispatch_events || [];
  const eventsTotal = Number(detail.dispatch_events_total ?? allEvents.length);
  const dispatchHeading = detail.dispatch_events_truncated
    ? `事件分派记录（显示 ${allEvents.length} / 共 ${eventsTotal} 条）`
    : `事件分派记录（${eventsTotal}）`;
  dispatchBlock.append(element('h3', dispatchHeading, 'issue-chain-heading'));
  if (!allEvents.length) {
    dispatchBlock.append(element('p', '暂无事件分派决策记录。', 'muted issue-chain-text'));
  } else {
    const list = element('div', '', 'issue-chain-list');
    const renderEventItem = ev => {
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
      return row;
    };
    const initialCount = 8;
    for (const ev of allEvents.slice(0, initialCount)) list.append(renderEventItem(ev));
    dispatchBlock.append(list);
    if (allEvents.length > initialCount) {
      const rest = allEvents.slice(initialCount);
      const moreBtn = button(`展开其余 ${rest.length} 条分派记录`, () => {
        for (const ev of rest) list.append(renderEventItem(ev));
        moreBtn.remove();
      }, 'btn-text linkish issue-chain-link');
      dispatchBlock.append(moreBtn);
    }
    if (detail.dispatch_events_truncated) {
      dispatchBlock.append(element('p', `仅展示最近 ${allEvents.length} 条分派记录（共 ${eventsTotal} 条）。`, 'muted issue-chain-text'));
    }
  }
  panel.append(dispatchBlock);
  return panel;
}

function renderWorkbenchIssueRow(item, { expanded, detail, loading, err, onToggle }) {
  const row = element('article', '', 'workbench-issue-row' + (expanded ? ' is-expanded' : ''));
  row.dataset.issueNumber = String(item.number);
  row.dataset.issueStatus = item.status;

  // Col 1: Issue number, title, GitHub link
  const infoCol = element('div', '', 'issue-col issue-col-info');
  const headLine = element('div', '', 'issue-title-line');
  const numSpan = element('strong', `#${item.number}`, 'issue-num-tag');
  const titleSpan = element('span', item.title || `Issue #${item.number}`, 'issue-title-text');
  titleSpan.title = item.title || `Issue #${item.number}`;
  headLine.append(numSpan, titleSpan);
  if (item.url) {
    const gh = link(item.url, '↗', 'issue-gh-link');
    gh.setAttribute('aria-label', `在 GitHub 打开 Issue #${item.number}`);
    gh.title = '在 GitHub 打开';
    headLine.append(gh);
  }
  infoCol.append(headLine);
  const sub = element('div', '', 'issue-row-sub');
  if (item.github_state === 'closed') sub.append(badge('已关闭', ''));
  const delivery = item.delivery || null;
  const activeDev = ['queued', 'running', 'preparing', 'implementing', 'validating', 'publishing', 'retry_wait', 'waiting_pr_head', 'result_ready', 'waiting_coordination', 'waiting_event']
    .includes(item.development?.status);
  const partialPr = item.status === 'developing' && !activeDev && !!item.pr && delivery?.status === 'partial';
  const undeclaredDelivery = partialPr && delivery?.declared === false;
  const deliveryPrs = Array.isArray(delivery?.prs) ? delivery.prs : [];
  if (deliveryPrs.length > 1) {
    sub.append(element('span', 'PR 链：', 'muted'));
    deliveryPrs.forEach((pr, index) => {
      if (index) sub.append(element('span', ' → ', 'muted'));
      const stateText = pr.state === 'merged' ? '已合入' : pr.state === 'closed' ? '已关闭' : '开放中';
      const linkText = `#${pr.number}（${stateText}）`;
      sub.append(pr.url ? link(pr.url, linkText, 'issue-pr-link') : element('span', linkText, 'issue-pr-link'));
    });
  } else if (item.pr) {
    const prText = partialPr && !undeclaredDelivery ? `→ 部分 PR #${item.pr.number}` : `→ PR #${item.pr.number}`;
    const prNode = item.pr.url ? link(item.pr.url, prText, 'issue-pr-link') : element('span', prText, 'issue-pr-link');
    sub.append(prNode);
    if (item.pr.checks && item.pr.checks.total > 0) {
      const c = item.pr.checks;
      const cls = c.failed > 0 ? 'check-pill-fail' : c.running > 0 ? 'check-pill-running' : 'check-pill-pass';
      const txt = c.failed > 0 ? `CI ${c.failed} 失败` : c.running > 0 ? 'CI 运行中' : `CI ${c.passed}/${c.total} ✓`;
      sub.append(element('span', txt, `task-check-pill ${cls}`));
    }
  }
  if (sub.childElementCount) infoCol.append(sub);

  // Col 2: Auto-development status badge
  const statusCol = element('div', '', 'issue-col issue-col-status');
  const budgetEscalated = delivery?.budget_escalated === true;
  const [stLabel, stTone] = budgetEscalated
    ? ['部分交付预算已满', 'warning']
    : partialPr
      ? (undeclaredDelivery ? ['未声明交付完整度', 'warning'] : ['已开部分 PR', 'info'])
      : item.status === 'pr_opened' && delivery?.status === 'complete' && delivery.closing_keyword === false
        ? ['待补关单关键词', 'warning']
        : (issueStatusMeta[item.status] || [item.status, '']);
  statusCol.append(badge(stLabel, stTone));

  // Col 3: Outcome or reason why not developed + next step
  const reasonCol = element('div', '', 'issue-col issue-col-reason');
  reasonCol.append(element('p', item.reason || '—', 'issue-reason-text'));
  if (delivery?.remaining_items?.length) reasonCol.append(element('p', `剩余项：${delivery.remaining_items.join('；')}`, 'muted issue-next-step'));
  if (delivery?.blocked_by?.length) reasonCol.append(element('p', `阻塞依赖：${delivery.blocked_by.join('、')}`, 'muted issue-next-step'));
  if (budgetEscalated) {
    reasonCol.append(element('p', `部分交付预算：已连续 ${delivery.partial_count ?? deliveryPrs.filter(pr => pr.status === 'partial').length}/${delivery.max_partial_prs ?? 3} 个，转 bot-needs-human`, 'muted issue-next-step'));
  }
  if (item.next_step) reasonCol.append(element('p', `下一步：${item.next_step}`, 'muted issue-next-step'));

  // Col 4: Activity time & toggle detail chain
  const actionCol = element('div', '', 'issue-col issue-col-actions');
  const actIso = item.last_activity || '';
  const rel = typeof waitedFor === 'function' ? waitedFor(actIso) : null;
  const fullTime = timestamp(actIso) || '—';
  const timeSpan = element('span', rel ? `${rel}前` : fullTime, 'muted task-updated-text');
  if (actIso) timeSpan.dataset.updatedAt = actIso;
  timeSpan.title = fullTime;
  const toggleBtn = button(expanded ? '收起链路' : '查看链路', () => onToggle(item.number), 'quiet issue-chain-toggle');
  toggleBtn.setAttribute('aria-expanded', String(!!expanded));
  toggleBtn.setAttribute('aria-label', `${expanded ? '收起' : '查看'} Issue #${item.number} 的处理链路`);
  toggleBtn.dataset.issueToggle = String(item.number);
  actionCol.append(timeSpan, toggleBtn);

  row.append(infoCol, statusCol, reasonCol, actionCol);

  if (expanded) {
    if (loading) {
      const box = element('div', '', 'issue-chain-panel');
      box.append(element('p', '正在读取该 Issue 的决策与任务链路…', 'muted'));
      row.append(box);
    } else if (err) {
      const box = element('div', '', 'issue-chain-panel');
      const alertP = element('p', `链路读取失败：${readErrorText(err)}`, 'view-error');
      alertP.setAttribute('role', 'alert');
      box.append(alertP);
      row.append(box);
    } else if (detail) {
      row.append(renderIssueChainPanel(detail, item.repository_id, item.number));
    }
  }
  return row;
}

function renderWorkbenchPrRow(item, { expanded, detail, loading, err, onToggle }) {
  const row = element('article', '', 'workbench-issue-row workbench-pr-row' + (expanded ? ' is-expanded' : ''));
  row.dataset.prNumber = String(item.number);
  row.dataset.prStatus = item.status;

  // Col 1: PR number, title, GitHub link, Bot PR / source Issue / CI badges
  const infoCol = element('div', '', 'issue-col issue-col-info');
  const headLine = element('div', '', 'issue-title-line');
  const numSpan = element('strong', `#${item.number}`, 'issue-num-tag');
  const titleSpan = element('span', item.title || `PR #${item.number}`, 'issue-title-text');
  titleSpan.title = item.title || `PR #${item.number}`;
  headLine.append(numSpan, titleSpan);
  if (item.url) {
    const gh = link(item.url, '↗', 'issue-gh-link');
    gh.setAttribute('aria-label', `在 GitHub 打开 PR #${item.number}`);
    gh.title = '在 GitHub 打开';
    headLine.append(gh);
  }
  infoCol.append(headLine);
  const sub = element('div', '', 'issue-row-sub');
  if (item.high_risk_stale) {
    const hrBadge = badge(`高风险滞留 >${item.high_risk_sla_hours || 24}h (${item.age_hours ?? ''}h)`, 'danger');
    if (Array.isArray(item.high_risk_reasons) && item.high_risk_reasons.length) hrBadge.title = item.high_risk_reasons.join('；');
    sub.append(hrBadge);
  } else if (item.is_high_risk) {
    const hrBadge = badge('高风险', 'warning');
    if (Array.isArray(item.high_risk_reasons) && item.high_risk_reasons.length) hrBadge.title = item.high_risk_reasons.join('；');
    sub.append(hrBadge);
  }
  if (item.has_conflict) sub.append(badge('有合并冲突', 'danger'));
  if (item.reverted_by_pr_number) sub.append(badge(`已被 #${item.reverted_by_pr_number} 回滚`, 'danger'));
  if (item.is_bot_pr) sub.append(badge('Bot PR', 'info'));
  if (item.workflows_touched) sub.append(badge('含 CI 改动', 'warning'));
  if (Number.isSafeInteger(item.diff_files_count)) sub.append(badge(`改 ${item.diff_files_count} 文件`, ''));
  if (item.bot_pr?.source_issue_number) {
    const srcText = `← Issue #${item.bot_pr.source_issue_number}`;
    const srcNode = item.bot_pr.source_issue_url ? link(item.bot_pr.source_issue_url, srcText, 'issue-pr-link') : element('span', srcText, 'issue-pr-link');
    sub.append(srcNode);
  }
  if (item.draft) sub.append(badge('草稿', ''));
  if (item.github_state === 'closed' && item.status !== 'merged' && item.status !== 'closed_unmerged') sub.append(badge('已关闭', ''));
  if (item.checks && item.checks.total > 0) {
    const c = item.checks;
    const cls = c.failed > 0 ? 'check-pill-fail' : c.running > 0 ? 'check-pill-running' : 'check-pill-pass';
    const txt = c.failed > 0 ? `CI ${c.failed} 失败` : c.running > 0 ? 'CI 运行中' : `CI ${c.passed}/${c.total} ✓`;
    const pill = element('span', txt, `task-check-pill ${cls}`);
    if (c.failed > 0 && Array.isArray(c.failed_names) && c.failed_names.length) pill.title = `失败检查：${c.failed_names.join('、')}`;
    sub.append(pill);
  }
  if (sub.childElementCount) infoCol.append(sub);

  // Col 2: PR status badge
  const statusCol = element('div', '', 'issue-col issue-col-status');
  const [stLabel, stTone] = prStatusMeta[item.status] || [item.status, ''];
  statusCol.append(badge(stLabel, stTone));

  // Col 3: Reason + next step
  const reasonCol = element('div', '', 'issue-col issue-col-reason');
  let reasonText = item.reason || '—';
  if (item.status === 'merged' && item.merged_at) {
    reasonText = `${item.reason || 'PR 已合入'} · 合入于 ${timestamp(item.merged_at) || item.merged_at}`;
  } else if (item.status === 'closed_unmerged' && item.closed_at) {
    reasonText = `${item.reason || 'PR 已关闭，未合入'} · 关闭于 ${timestamp(item.closed_at) || item.closed_at}`;
  }
  reasonCol.append(element('p', reasonText, 'issue-reason-text'));
  if (item.next_step) reasonCol.append(element('p', `下一步：${item.next_step}`, 'muted issue-next-step'));

  // Col 4: Activity time & toggle detail chain
  const actionCol = element('div', '', 'issue-col issue-col-actions');
  const actIso = item.last_activity || '';
  const rel = typeof waitedFor === 'function' ? waitedFor(actIso) : null;
  const fullTime = timestamp(actIso) || '—';
  const timeSpan = element('span', rel ? `${rel}前` : fullTime, 'muted task-updated-text');
  if (actIso) timeSpan.dataset.updatedAt = actIso;
  timeSpan.title = fullTime;
  const toggleBtn = button(expanded ? '收起链路' : '查看链路', () => onToggle(item.number), 'quiet issue-chain-toggle');
  toggleBtn.setAttribute('aria-expanded', String(!!expanded));
  toggleBtn.setAttribute('aria-label', `${expanded ? '收起' : '查看'} PR #${item.number} 的处理链路`);
  toggleBtn.dataset.prToggle = String(item.number);
  actionCol.append(timeSpan, toggleBtn);

  row.append(infoCol, statusCol, reasonCol, actionCol);

  if (expanded) {
    if (loading) {
      const box = element('div', '', 'issue-chain-panel');
      box.append(element('p', '正在读取该 PR 的决策与任务链路…', 'muted'));
      row.append(box);
    } else if (err) {
      const box = element('div', '', 'issue-chain-panel');
      const alertP = element('p', `链路读取失败：${readErrorText(err)}`, 'view-error');
      alertP.setAttribute('role', 'alert');
      box.append(alertP);
      row.append(box);
    } else if (detail) {
      row.append(renderIssueChainPanel(detail, item.repository_id, item.number));
    }
  }
  return row;
}
