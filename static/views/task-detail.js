
function renderTaskHeader(task, detail = null) {
  const backLink = $('task-back-link');
  if (backLink && !taskReturnOrigin) {
    const repoLabel = task.full_name ? task.full_name.split('/').pop() : (task.repository_id ? `项目 ${task.repository_id}` : '工作区');
    backLink.textContent = `← 返回 ${repoLabel} 项目总览`;
    backLink.href = task.repository_id ? `#/projects/${task.repository_id}/overview` : '#/projects';
  }

  const realSummary = task.summary && task.summary !== task.id ? String(task.summary) : '';
  const objNum = taskObjectNumber(task);
  $('task-title').textContent = objNum == null
    ? objectLabel(task)
    : realSummary
      ? (realSummary.includes('#' + objNum) ? realSummary : `${objectLabel(task)} · ${realSummary}`)
      : `${modeLabels[task.kind] || task.kind} · ${objectLabel(task)}`;

  const badges = $('task-badges');
  badges.replaceChildren(taskState(task));
  const activeRole = detail?.role_flow?.active_role;
  if (activeRole && task.status === 'running') {
    const roleCap = ({ manager: 'Manager 规划中', dev: 'Dev 执行中', reviewer: 'Reviewer 检视中', test: 'Tester 测试中', qa: 'QA 验收中', ux: 'UX 评估中' })[activeRole] || `${activeRole} 执行中`;
    badges.append(badge(roleCap, 'info'));
  }
  const prio = task.priority || 'P2';
  badges.append(badge(prio, prio === 'P0' ? 'danger' : prio === 'P1' ? 'warning' : ''));
  badges.append(element('code', '#' + shortId(task.id), 'task-id-chip'));
  const elapsed = typeof taskElapsedLabel === 'function' ? taskElapsedLabel(task) : '';
  if (elapsed) badges.append(element('span', elapsed, 'muted task-elapsed-chip'));
  if (task.repository_id) {
    const repoLink = element('a', task.full_name || '仓库 ' + task.repository_id, 'muted task-repo-link');
    repoLink.href = `#/projects/${task.repository_id}/overview`;
    badges.append(repoLink);
  }

  const actions = $('task-actions');
  const url = githubUrl(task), destination = taskConfigurationDestination(task);
  const blocked = task.status === 'waiting_coordination' ? task.structured?.children?.blocked : null;
  const neutralBlocked = Boolean(blocked && !blocked.destination);
  const canManage = detail?.can_manage !== false;
  const pausable = canManage && ['running', 'preparing', 'implementing', 'validating', 'publishing', 'queued', 'retry_wait'].includes(task.status);
  const cancellable = canManage && !terminalStates.includes(task.status) && task.status !== 'cancelled';
  // A scheduled wakeup is the timer subscription created by POST /api/tasks/:id/wakeup (#39).
  const subscriptions = Array.isArray(detail?.event_subscriptions) ? detail.event_subscriptions : [];
  const activeWakeup = subscriptions.find(sub => sub.state === 'active' && (sub.events || []).length === 0 && sub.hints?.scheduled === true) || null;
  const wakeable = canManage && ['paused', 'waiting_event'].includes(task.status) && !activeWakeup;
  const signature = `${task.id}:${task.status}:${url || ''}:${destination?.section || ''}:${neutralBlocked}:${canManage}:${pausable}:${cancellable}:${wakeable}:${activeWakeup?.id || ''}`;
  if (actions.childElementCount && actions.dataset.signature === signature) return;
  actions.dataset.signature = signature;
  actions.replaceChildren();

  if (destination) {
    actions.append(button(destination.caption, () => {
      if (typeof rememberInboxReturn === 'function') rememberInboxReturn(taskInboxOrigin, task.repository_id);
      leaveTaskDetailPage();
      openProject(task.repository_id, destination.section);
    }));
  } else if (neutralBlocked) {
    // Mixed or unexplained child causes: do not guess a settings page, point at the child entries instead.
    actions.append(button('查看子任务', () => {
      const first = $('task-fault-box').querySelector?.('.task-blocked-children button');
      first?.scrollIntoView?.({ behavior: 'smooth', block: 'center' });
      first?.focus?.({ preventScroll: true });
    }));
  }
  if (canManage && !terminalStates.includes(task.status)) {
    const steer = button('运行中指导', () => {
      void confirmDialog({
        title: '运行中指导',
        body: ['指导只用于过程纠偏，不会修改任务契约、权限上限或验收标准；将在下一个安全工具回合投递，并要求执行角色显式吸收、回报调整摘要，全程写入时间线与审计。'],
        action: '发送指导',
        input: { label: '指导内容' },
        progress: '正在写入运行中指导…',
        run: async instruction => {
          await api('/api/tasks/' + encodeURIComponent(task.id) + '/steering', 'POST', { instruction });
          if (openTaskId === task.id) { taskPollError = ''; notice('task-error'); }
          await refreshTask();
        },
      });
    }, 'quiet');
    steer.dataset.testid = 'task-steering-open';
    actions.append(steer);
    actions.append(button('追加指令', () => {
      void confirmDialog({
        title: '追加任务指令',
        body: ['补充指令将在下一轮安全检查点送达执行角色，不会覆盖已有任务契约与权限上限。'],
        action: '发送指令',
        input: { label: '补充指令内容' },
        progress: '正在写入指令…',
        run: async instruction => {
          await api('/api/tasks/' + encodeURIComponent(task.id) + '/instructions', 'POST', { instruction });
          if (openTaskId === task.id) { taskPollError = ''; notice('task-error'); }
          await refreshTask();
        },
      });
    }, 'quiet'));
  }
  if (wakeable) {
    // One resume at a time a person picks. The task stays parked until then; cancelling restores the previous state.
    actions.append(button('定时唤醒', () => {
      void confirmDialog({
        title: '定时唤醒任务',
        body: ['到点后任务自动恢复排队继续执行；取消定时会回到安排前的状态。补充说明请先写入「追加指令」。'],
        action: '安排唤醒',
        input: { label: '唤醒时间', type: 'datetime-local' },
        progress: '正在安排定时唤醒…',
        run: async value => {
          const at = new Date(value);
          if (Number.isNaN(at.getTime())) throw new Error('请选择有效的唤醒时间');
          if (at.getTime() < Date.now() + 60_000) throw new Error('唤醒时间需晚于当前时间 1 分钟');
          await api('/api/tasks/' + encodeURIComponent(task.id) + '/wakeup', 'POST', { at: at.toISOString() });
          if (openTaskId === task.id) { taskPollError = ''; notice('task-error'); }
          await refreshTask();
        },
      });
    }, 'quiet'));
  }
  if (pausable) {
    actions.append(button('暂停', async event => {
      const btn = event.currentTarget; btn.disabled = true;
      try { await api('/api/tasks/' + encodeURIComponent(task.id) + '/pause', 'POST', {}); if (openTaskId === task.id) { taskPollError = ''; notice('task-error'); } }
      catch (err) { if (openTaskId === task.id) { taskPollError = ''; notice('task-error', readErrorText(err)); } }
      finally { btn.disabled = false; }
      await refreshTask();
    }, 'quiet'));
  }
  if (canManage && taskRetryable(task)) {
    actions.append(button('重试', async event => {
      const retry = event.currentTarget; retry.disabled = true;
      try { await api('/api/tasks/' + task.id + '/retry', 'POST', {}); if (openTaskId === task.id) { taskPollError = ''; notice('task-error'); notice('message'); } }
      catch (err) { if (openTaskId === task.id) { taskPollError = ''; notice('task-error', retryErrorText(err)); } }
      finally { retry.disabled = false; }
      await refreshTask();
    }));
  }
  if (cancellable) {
    actions.append(button('取消任务', async () => {
      const ok = await askConfirm({ title: '取消当前任务？', body: ['取消后将立即回收运行占用并停止正在运行的角色进程，已有记录保留供审计。'], action: '确认取消', danger: true });
      if (!ok) return;
      try { await api('/api/tasks/' + encodeURIComponent(task.id) + '/cancel', 'POST', {}); if (openTaskId === task.id) { taskPollError = ''; notice('task-error'); } await refreshTask(); }
      catch (err) { if (openTaskId === task.id) { taskPollError = ''; notice('task-error', readErrorText(err)); } }
    }, 'quiet task-cancel-btn'));
  }
  actions.append(button('刷新任务', () => refreshTask(), 'quiet'), button('关闭', () => taskView.close(), 'quiet'));
}

function renderTaskSummaryBody(task, detail) {
  // 1. Task Goal
  const goalBox = $('task-goal-box');
  if (goalBox) {
    const goal = goalText(task.structured?.contract?.goal || task.summary) || objectLabel(task);
    const criteria = task.structured?.contract?.criteria || [];
    const sig = JSON.stringify([goal, criteria]);
    if (goalBox.dataset.signature !== sig) {
      goalBox.dataset.signature = sig;
      goalBox.replaceChildren();
      const p = element('p', '', 'task-goal-line');
      p.append(element('strong', '任务目标：'), element('span', goal, 'task-goal-text'));
      goalBox.append(p);
      if (criteria.length) {
        const fold = element('details', '', 'fold task-criteria-fold');
        fold.append(element('summary', `验收标准（${criteria.length} 项）`));
        const ul = element('ul', '', 'task-criteria-list');
        for (const item of criteria) ul.append(element('li', item));
        fold.append(ul);
        goalBox.append(fold);
      }
    }
  }

  // 1.5 Delivery Mainline Header (frames this task as an internal step within the canonical 5-stage mainline)
  const mainlineBar = $('task-mainline-bar');
  if (mainlineBar) {
    const ml = detail?.delivery_mainline || null;
    if (!ml || typeof renderDeliveryMainlineStrip !== 'function') {
      mainlineBar.hidden = true;
      mainlineBar.replaceChildren();
      if (mainlineBar.dataset) delete mainlineBar.dataset.signature;
    } else {
      const resolvedStage = detail?.delivery_task_stage || (() => {
        const kind = String(task.kind || '');
        const endpoint = String(task.structured?.contract?.endpoint || '');
        const targetType = String(task.target?.type || (isPrTask(task) ? 'pr' : 'issue'));
        if (kind === 'review.issue') return 'issue';
        if (kind === 'review.pr') return 'review';
        if (kind.startsWith('actions.') || kind.includes('ci')) return 'gate';
        if (kind.startsWith('development.')) return 'pr';
        if (endpoint === 'review') return targetType === 'issue' ? 'issue' : 'review';
        if (endpoint === 'reviewable_pull_request') return 'pr';
        if (kind === 'task.request' && targetType === 'issue' && (endpoint === 'report' || !endpoint)) return 'issue';
        return 'pr';
      })();
      const stageScopeNotes = {
        issue: '本任务是该交付主线「Issue」阶段的一轮内部执行步骤；完整 PR、门禁、检视与合入状态请以下方五阶段主线为准。',
        pr: '本任务是该交付主线「PR / 开发」阶段的一轮内部执行步骤；完整门禁、检视与合入状态请以下方五阶段主线为准。',
        gate: '本任务是该交付主线「门禁」阶段的一轮内部执行步骤；完整门禁、检视与合入状态请以下方五阶段主线为准。',
        review: '本任务是该交付主线「检视」阶段的一轮内部执行步骤；完整 PR、门禁、人工批准与合入状态请以下方五阶段主线为准。',
        merge: '本任务是该交付主线「合入」阶段的一轮内部执行步骤；完整合入与合并队列状态请以下方五阶段主线为准。',
      };
      const stageScope = stageScopeNotes[resolvedStage] || stageScopeNotes.pr;
      const mlSig = JSON.stringify([ml.object_type, ml.number, ml.bucket, ml.stages, ml.headline, ml.detail_url, stageScope]);
      if (mainlineBar.dataset.signature !== mlSig) {
        mainlineBar.dataset.signature = mlSig;
        const strip = renderDeliveryMainlineStrip(ml, { variant: 'task-header', scopeNote: stageScope });
        if (strip) mainlineBar.replaceChildren(strip);
        else mainlineBar.replaceChildren();
      }
      mainlineBar.hidden = mainlineBar.childElementCount === 0;
    }
  }

  // 2. Active Fault Callout (visible without opening details)
  const faultBox = $('task-fault-box');
  if (faultBox) {
    const blocked = task.structured?.children?.blocked;
    const showBlocked = blocked && task.status === 'waiting_coordination';
    const showFault = showBlocked || (!['succeeded', 'pr_opened', 'completed', 'running', 'queued', 'waiting_event'].includes(task.status) && (task.error_code || task.error_detail));
    if (!showFault) {
      faultBox.hidden = true;
      faultBox.replaceChildren();
      faultBox.classList.remove('task-blocked-callout');
      if (faultBox.dataset) delete faultBox.dataset.signature;
    } else if (showBlocked) {
      // The callout holds focusable child buttons. The 5 s poll must not replace them while the aggregate is unchanged.
      const signature = JSON.stringify([blocked.count, blocked.statuses, blocked.error_codes, blocked.label, blocked.action, blocked.destination,
        (blocked.children || []).map(child => [child.id, child.status, child.error_code, child.recovery])]);
      if (faultBox.dataset.signature !== signature) {
        faultBox.dataset.signature = signature;
        faultBox.classList.add('task-blocked-callout');
        const children = element('ul', '', 'task-blocked-children');
        for (const child of blocked.children || []) {
          const item = element('li', '');
          item.append(button(`子任务 ${child.id}`, () => openTask(child.id).catch(error), 'quiet linkish'),
            element('span', ` · ${(states[child.status] || [child.status])[0]} · ${child.error_code || '无错误码'} · ${child.recovery}`));
          children.append(item);
        }
        faultBox.replaceChildren(
          element('strong', '子任务阻塞原因：'),
          element('span', `${blocked.label}（${blocked.count} 个子任务）`),
          children,
          element('span', '处理建议：' + blocked.action, 'muted'),
        );
      }
      faultBox.hidden = false;
    } else {
      faultBox.classList.remove('task-blocked-callout');
      if (faultBox.dataset) delete faultBox.dataset.signature;
      const detailText = task.error_detail || (task.error_code === 'pr_head_pending' ? 'PR 尚未指向刚推送的提交' : ownershipErrors[task.error_code] || taskErrorText(task.error_code));
      const waitingEvent = task.status === 'waiting_event' || task.error_code === 'event_subscription_pending';
      faultBox.replaceChildren(
        element('strong', waitingEvent ? '等待事件订阅：' : task.error_code === 'repository_has_no_commit' ? '等待原因：' : '异常原因：'),
        element('span', detailText || task.error_code || ''),
        ...(task.error_cause?.action ? [element('span', ' · 处理建议：' + task.error_cause.action, 'muted')] : []),
      );
      faultBox.hidden = false;
    }
  }

  // 3. External Associations Bar (Issue, PR, GitHub Actions, Source Delivery)
  const extBar = $('task-external-bar');
  if (extBar) {
    const ext = task.external || {};
    const isPr = isPrTask(task);
    const fallbackNum = taskObjectNumber(task);
    const subs = Array.isArray(detail?.event_subscriptions) ? detail.event_subscriptions : [];
    const sourceDelivery = task.structured?.contract?.source?.delivery_id || task.source_delivery_id || null;
    const originText = task.origin && typeof taskOriginCaption === 'function' ? taskOriginCaption(task.origin) : '';
    const extSig = JSON.stringify([ext, subs, detail?.can_manage, task.status, sourceDelivery, originText, githubUrl(task), isPr, fallbackNum]);
    if (extBar.dataset.signature !== extSig) {
      extBar.dataset.signature = extSig;
      extBar.replaceChildren();

      // Issue item
      const issueItem = element('div', '', 'task-ext-item');
      issueItem.append(element('span', '关联 Issue', 'task-ext-label'));
      if (ext.issue) {
        const text = `#${ext.issue.number}${ext.issue.title ? ' · ' + clipText(ext.issue.title, 44) : ''}`;
        issueItem.append(ext.issue.url ? link(ext.issue.url, text, 'task-ext-link') : element('span', text, 'task-ext-value'));
        if (ext.issue.state) issueItem.append(badge(ext.issue.state === 'closed' ? '已关闭' : 'Open', ext.issue.state === 'closed' ? '' : 'success'));
      } else if (fallbackNum && !isPr) {
        const fbUrl = githubUrl(task);
        issueItem.append(fbUrl ? link(fbUrl, `#${fallbackNum}`, 'task-ext-link') : element('span', `#${fallbackNum}`, 'task-ext-value'));
      } else {
        issueItem.append(element('span', '未关联 Issue', 'muted'));
      }
      extBar.append(issueItem);

      // PR item
      const prItem = element('div', '', 'task-ext-item');
      prItem.append(element('span', '关联 PR', 'task-ext-label'));
      if (ext.pull_request) {
        const pr = ext.pull_request;
        const label = `PR #${pr.number}${pr.branch ? ` (${pr.branch})` : ''}`;
        prItem.append(pr.url ? link(pr.url, label, 'task-ext-link') : element('span', label, 'task-ext-value'));
        const prTone = pr.state === 'merged' ? 'success' : pr.draft ? 'warning' : pr.state === 'open' ? 'info' : '';
        const prText = pr.state === 'merged' ? '已合入' : pr.draft ? 'Draft' : pr.state === 'closed' ? '已关闭' : 'Open';
        prItem.append(badge(prText, prTone));
      } else if (fallbackNum && isPr) {
        const fbUrl = githubUrl(task);
        prItem.append(fbUrl ? link(fbUrl, `PR #${fallbackNum}`, 'task-ext-link') : element('span', `PR #${fallbackNum}`, 'task-ext-value'));
      } else {
        prItem.append(element('span', '尚未创建 PR', 'muted'));
      }
      extBar.append(prItem);

      // GitHub Actions item
      const actItem = element('div', '', 'task-ext-item task-ext-actions');
      actItem.append(element('span', 'GitHub Actions', 'task-ext-label'));
      const act = ext.actions;
      if (act && act.total > 0) {
        const pills = element('div', '', 'task-check-pills');
        for (const chk of act.checks || []) {
          const running = chk.status !== 'completed';
          const skipped = chk.status === 'completed' && ['neutral', 'skipped'].includes(chk.conclusion);
          const ok = chk.status === 'completed' && chk.conclusion === 'success';
          const mark = running ? '● 运行中' : skipped ? '– 跳过' : ok ? '✓' : '✕';
          const cls = running ? 'check-pill-running' : skipped ? 'check-pill-skipped' : ok ? 'check-pill-pass' : 'check-pill-fail';
          const pillText = `${chk.name} ${mark}`;
          pills.append(chk.details_url ? link(chk.details_url, pillText, `task-check-pill ${cls}`) : element('span', pillText, `task-check-pill ${cls}`));
        }
        actItem.append(pills);
        if (act.url) actItem.append(link(act.url, '查看运行 ↗', 'task-ext-sublink'));
      } else {
        actItem.append(element('span', act?.events_unsubscribed ? '暂无检查记录（App 未订阅 Check run）' : '暂无检查记录', 'muted'));
        if (act?.url) actItem.append(link(act.url, '查看 Actions ↗', 'task-ext-sublink'));
      }
      if (act?.head_sha) {
        const syncBtn = button('同步检查', async event => {
          const btn = event.currentTarget;
          btn.disabled = true;
          try {
            const syncRes = await api('/api/tasks/' + encodeURIComponent(task.id) + '/checks?sync=1');
            if (openTaskId === task.id) {
              if (syncRes?.partial && syncRes.error) {
                await refreshTask();
                taskPollError = '';
                notice('task-error', readErrorText(new Error(syncRes.error)));
              } else if (syncRes?.synced === false && syncRes.reason && !syncRes.cached) {
                taskPollError = '';
                notice('task-error', readErrorText(new Error(syncRes.reason)));
              } else {
                taskPollError = '';
                notice('task-error');
                await refreshTask();
              }
            }
          } catch (err) {
            if (openTaskId === task.id) { taskPollError = ''; notice('task-error', readErrorText(err)); }
          } finally {
            btn.disabled = false;
          }
        }, 'btn-text task-ext-sublink');
        actItem.append(syncBtn);
      }
      extBar.append(actItem);

      // Plain-language origin caption (#699)
      if (originText) {
        const orgItem = element('div', '', 'task-ext-item');
        orgItem.append(element('span', originText, 'muted task-origin-inline'));
        extBar.append(orgItem);
      }

      // Source webhook delivery (#238)
      if (sourceDelivery) {
        const srcItem = element('div', '', 'task-ext-item');
        srcItem.dataset.sourceDelivery = sourceDelivery;
        srcItem.append(element('span', '来源投递', 'task-ext-label'));
        srcItem.append(button('查看投递', () => openTaskDelivery(sourceDelivery).catch(error), 'quiet linkish'));
        extBar.append(srcItem);
      }

      // Active or resolved webhook event subscriptions (#1168) and scheduled wakeups (#39)
      if (subs.length) {
        const subItem = element('div', '', 'task-ext-item task-ext-subscriptions');
        subItem.dataset.testid = 'task-subscriptions-bar';
        subItem.append(element('span', '事件订阅', 'task-ext-label'));
        const activeSub = subs.find(s => s.state === 'active') || subs[0];
        const timer = (activeSub.events || []).length === 0 && activeSub.hints?.scheduled === true;
        const [subCaption, subTone] = (timer
          ? { active: ['定时唤醒', 'info'], matched: ['已到点', 'success'], timed_out: ['已到点唤醒', 'warning'], cancelled: ['已取消', ''] }
          : { active: ['等待触发', 'info'], matched: ['已命中', 'success'], timed_out: ['超时唤醒', 'warning'], cancelled: ['已取消', ''] })[activeSub.state] || [activeSub.state, ''];
        subItem.append(badge(subCaption, subTone));
        const hintSummary = typeof formatSubscriptionHints === 'function' ? formatSubscriptionHints(activeSub.hints) : '';
        const eventSummary = timer
          ? `将于 ${timestamp(new Date(activeSub.timeout_at).toISOString())} 自动继续${activeSub.note ? ` · ${clipText(activeSub.note, 48)}` : ''}`
          : `${(activeSub.events || []).join('/')}${hintSummary ? ` (${hintSummary})` : ''}${activeSub.note ? ` · ${clipText(activeSub.note, 48)}` : ''}`;
        subItem.append(element('span', eventSummary, 'task-ext-value'));
        if (!timer && activeSub.state === 'active' && Number.isFinite(activeSub.timeout_at)) {
          subItem.append(element('span', '超时唤醒 ' + timestamp(new Date(activeSub.timeout_at).toISOString()), 'muted'));
        }
        if (activeSub.state === 'active' && detail?.can_manage !== false && !terminalStates.includes(task.status)) {
          const quickCancel = button(timer ? '取消定时' : '取消订阅', async event => {
            const btn = event.currentTarget;
            btn.disabled = true;
            try {
              const cancelPath = timer
                ? `/api/tasks/${encodeURIComponent(task.id)}/wakeup/cancel`
                : `/api/tasks/${encodeURIComponent(task.id)}/subscriptions/${encodeURIComponent(activeSub.id)}/cancel`;
              await api(cancelPath, 'POST', {});
              await refreshTask();
            } catch (err) {
              btn.disabled = false;
              taskPollError = '';
              notice('task-error', readErrorText(err));
            }
          }, 'btn-text task-ext-sublink');
          quickCancel.dataset.testid = (timer ? 'bar-cancel-wakeup-' : 'bar-cancel-subscription-') + activeSub.id;
          subItem.append(quickCancel);
        }
        extBar.append(subItem);
      }
    }
  }

  // 4. Role Flow Diagram
  const flowBar = $('task-flow-bar');
  if (flowBar && typeof renderRoleFlowDiagram === 'function') {
    const flowData = detail?.role_flow || null;
    const flowSig = JSON.stringify(flowData);
    if (flowBar.dataset.signature !== flowSig) {
      flowBar.dataset.signature = flowSig;
      flowBar.replaceChildren();
      const head = element('div', '', 'task-flow-head');
      head.append(element('span', '角色流转框图', 'task-ext-label'), element('span', '点击任一已执行角色可定位并展开下方对应记录', 'muted task-flow-hint'));
      const scrollerWrap = element('div', '', 'flow-scroll-wrap');
      scrollerWrap.append(renderRoleFlowDiagram(flowData, { compact: false, onSelectRun: focusRoleRunBlock }));
      flowBar.append(head, scrollerWrap);
    }
  }
}

function taskConfigurationDestination(task) {
  if (!task.repository_id) return null;
  const blocked = task.status === 'waiting_coordination' ? task.structured?.children?.blocked : null;
  // The aggregate comes from the children's own failure causes; mixed or unknown causes have no settings page.
  if (blocked) return blocked.destination || null;
  if (!['failed', 'waiting_configuration', 'waiting_environment', 'waiting_permission', 'paused'].includes(task.status)) return null;
  if (task.error_cause?.cause === 'role_configuration') return { section: 'roles', caption: '打开角色配置' };
  if (task.error_cause?.cause === 'environment') return { section: 'machine', caption: '检查项目电脑' };
  if (['model_not_configured', 'task_models_invalid', 'model_not_available', 'model_configuration_changed', 'model_key_missing', 'model_authentication_failed'].includes(task.error_code))
    return { section: 'model', caption: '打开项目模型配置' };
  return null;
}

async function refreshLive(task, current = () => openTaskId === task.id && taskView.open) {
  const box = $('timeline-command');
  if (task.status !== 'running') { box.hidden = true; liveCommand = null; return; }
  let live = await api(`/api/tasks/${task.id}/live?offset=${liveCommand?.offset || 0}`).catch(() => null);
  if (!current()) return;
  if (live?.running && liveCommand && live.operation_id !== liveCommand.operation_id) { liveCommand = null; live = await api(`/api/tasks/${task.id}/live?offset=0`).catch(() => null); }
  if (!current()) return;
  if (!live?.running) { box.hidden = true; liveCommand = null; return; }
  if (!liveCommand) liveCommand = { operation_id: live.operation_id, offset: 0, text: '', seen: Date.now() };
  liveCommand.text = (liveCommand.text + live.output).slice(-65536); liveCommand.offset = live.offset;
  const panel = scroller(box.parentElement), atBottom = panel.scrollHeight - panel.scrollTop - panel.clientHeight < 60;
  const head = element('div', '', 'step-head'), meta = element('span', '', 'step-meta');
  const notes = [live.timeout_ms ? `超时 ${Math.max(1, Math.round(live.timeout_ms / 60000))} 分钟` : '', live.keep_background ? '保留后台进程' : ''].filter(Boolean);
  meta.append(badge('运行中', 'info'), element('span', notes.join(' · ')));
  head.append(element('strong', '正在执行实时命令'), meta);
  box.replaceChildren(head, element('pre', '$ ' + live.command, 'command'), element('pre', liveCommand.text || '（还没有输出）', 'output live-output'));
  const docPanel = typeof document !== 'undefined' && (panel === document.scrollingElement || panel === document.documentElement || panel === document.body);
  box.hidden = false; if (atBottom && (!docPanel || panel.scrollTop > 0)) panel.scrollTop = panel.scrollHeight;
}

const ownershipErrors = { bot_pr_identity_changed: 'PR 身份改变，需要核对原 PR', bot_pr_author_changed: 'PR 作者改变，需要管理员确认', bot_pr_head_repository_changed: 'PR 的 head 仓库改变，需要管理员确认', bot_pr_branch_changed: 'PR 的 head 分支改变，需要管理员确认' };
function liveText(task) {
  if (terminalStates.includes(task.status)) return null;
  if (task.status === 'queued') return task.error_code === 'preempted_by_priority'
    ? `${preemptedMessage}（原排队序号 ${task.queue_seq ?? '—'}）；并发名额空出后自动继续。`
    : '排队中，等待这个仓库的虚拟电脑空闲…';
  const next = task.error_cause?.attempt_retry && task.next_run_at ? `下次重试：${timestamp(task.next_run_at)}。` : '';
  if (task.status === 'waiting_configuration' && task.error_code === 'repository_has_no_commit') return emptyRepositoryMessage;
  if (task.status === 'waiting_pr_head') return `PR 尚未指向刚推送的提交 ${task.pushed_sha || '（读取中）'}；正在自动重读 PR head，匹配后继续更新 PR 描述。不会重复推送或增加修订轮数。`;
  if (task.status === 'publishing') return '正在发布到 GitHub…';
  if (ownershipErrors[task.error_code]) return ownershipErrors[task.error_code] + '；已暂停，不会推送其他作者或分支。';
  if (task.status.startsWith('waiting_') || task.status === 'retry_wait' || ['needs_replan', 'needs_help'].includes(task.status) || task.status === 'paused') {
    const caption = (states[task.status] || [task.status])[0], cause = task.error_cause;
    if (!cause) return `已暂停：${caption}${task.error_code ? '（' + task.error_code + '）' : ''}`;
    const count = !cause.retry_cycle && task.status === 'retry_wait' && task.error_code !== 'github_rate_limited' && task.retry_count ? `同一种失败已连续出现 ${task.retry_count} 次，满 5 次后改为每 8 小时重试。` : '';
    return `已暂停：${caption} · ${cause.label}（${task.error_code}）。${count}${cause.action}${next}`;
  }
  return { prepare: '正在准备工作区：拉取固定提交并写入虚拟电脑…', model: 'Agent 正在请求模型或执行工具…', validate: '正在虚拟电脑里运行仓库测试…', publish: '正在发布到 GitHub…' }[task.phase] || '执行中…';
}

document.addEventListener('keydown', event => {
  if (event.key !== 'Escape' || !openTaskId) return;
  if (typeof tab !== 'undefined' && tab !== 'task') return;
  if (confirmView?.open || $('detail')?.open || $('editor')?.open || taskPickerDialog?.open) return;
  const activeTag = document.activeElement?.tagName;
  if (activeTag === 'INPUT' || activeTag === 'TEXTAREA' || activeTag === 'SELECT') return;
  event.preventDefault();
  closeTaskDetail();
});
