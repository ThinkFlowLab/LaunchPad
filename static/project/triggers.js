// Project automation permissions (unified PATCH /policy form) and event intake (PUT /manager), sharing one save bar.
const projectEventGroups = [
  ['Issue 事件', [
    ['issue.opened', 'Issue 打开'],
    ['issue.updated', 'Issue 修改或可信评论'],
    ['issue.mention', 'Issue 评论提到 bot'],
    ['issue.development_label', '有人加上开发标签'],
    ['review.published.issue', 'Issue 检视发布（可能开始开发）'],
  ]],
  ['PR 事件', [
    ['pull_request.opened', 'PR 打开或 Ready for review'],
    ['pull_request.synchronize', 'PR 推送新提交'],
    ['pull_request.updated', 'PR 修改、讨论或检视'],
    ['pull_request.mention', 'PR 评论提到 bot'],
    ['pull_request.checks_failed', '他人 PR 检查失败分析'],
    ['review.published.pr', 'bot PR 检视发布（可能修订 PR）'],
  ]],
  ['CI 与 Actions 事件', [
    ['actions.run_failed', '接收默认分支和版本标签的 Actions 失败事件'],
  ]],
];
const projectEventCaptions = projectEventGroups.flatMap(([, items]) => items);

const projectTriggerError = err => {
  const code = err.code || /· (\w+)$/.exec(err.message)?.[1];
  return code === 'manager_revision_conflict' ? '项目配置已被修改，请刷新后再保存事件开关。'
    : code === 'invalid_event_filters' ? '事件开关或标签无效：标签最多 50 个字符，最多 30 个。' : readErrorText(err);
};

// Cohesive single PATCH /policy card combining capability ceiling, QA gate, auto-merge policy, and direct branch writes.
function projectPermissionsPolicyForm(save, editable) {
  const target = current, policy = target.policy;
  const savedCeiling = projectCeilingOf(policy);
  const savedQa = policy.delivery_gates?.pull_request_qa !== false;
  const savedPlanFirst = policy.delivery_gates?.plan_first_mode === 'confirm' ? 'confirm' : 'transparent';
  const savedReviewBlocking = policy.delivery_gates?.review_check_blocking_conclusion === 'action_required' ? 'action_required' : 'failure';
  const savedReviewFailClosed = policy.delivery_gates?.review_check_fail_closed !== false;
  const savedReviewReqChanges = policy.delivery_gates?.review_request_changes_on_veto === true;
  const savedAutoMerge = policy.auto_merge_policy || 'disallow';
  const savedDirectWrites = Number(policy.direct_branch_writes ?? 0) === 1;
  const savedLearningMode = policy.review_learning_mode === 'direct' ? 'direct' : 'confirm';

  const ceilingGroup = automationLadder({
    name: 'capability_ceiling',
    legend: '权限上限（bot 在本项目最高写入档位）',
    options: githubWriteLadderItems(projectCeilingOptions),
    value: savedCeiling,
    className: 'project-ceiling-choices',
  });
  const qaGate = checkbox('pull_request_qa', savedQa, '普通任务开 PR 前需要独立 QA 通过');
  const planFirstSelect = element('select');
  planFirstSelect.name = 'plan_first_mode';
  planFirstSelect.setAttribute('aria-label', '编码前方案对齐模式');
  planFirstSelect.dataset.testid = 'policy-plan-first-mode';
  for (const [value, label] of [
    ['transparent', '透明直通（默认，计划记录后自动继续）'],
    ['confirm', '高风险先确认（仅高风险计划暂停，等待确认/调整/取消）'],
  ]) {
    const option = element('option', label); option.value = value; option.selected = value === savedPlanFirst; planFirstSelect.append(option);
  }
  const planFirstField = element('label', '编码前方案对齐模式');
  planFirstField.append(planFirstSelect);

  const reviewBlockingSelect = element('select');
  reviewBlockingSelect.name = 'review_check_blocking_conclusion';
  reviewBlockingSelect.setAttribute('aria-label', 'PR 检视阻塞时 Check Run 结论');
  reviewBlockingSelect.dataset.testid = 'policy-review-check-blocking-conclusion';
  for (const [value, label] of [
    ['failure', '红灯失败 failure（默认，可作为分支保护必需检查拦合入）'],
    ['action_required', '需处理 action_required（橙色感叹号）'],
  ]) {
    const option = element('option', label); option.value = value; option.selected = value === savedReviewBlocking; reviewBlockingSelect.append(option);
  }
  const reviewBlockingField = element('label', 'PR 检视阻塞时 Check Run 结论');
  reviewBlockingField.append(reviewBlockingSelect);
  const reviewFailClosed = checkbox('review_check_fail_closed', savedReviewFailClosed, 'PR 检视未发布结果即异常终止时按 fail-closed 标为红灯');
  const reviewReqChanges = checkbox('review_request_changes_on_veto', savedReviewReqChanges, 'PR 检视阻塞时允许以 bot 身份提交 REQUEST_CHANGES（复审通过自动 dismiss）');

  const autoMergeGroup = automationLadder({
    name: 'auto_merge_policy',
    legend: '自动合并策略',
    options: autoMergeLadderItems(projectAutoMergeOptions),
    value: savedAutoMerge,
    className: 'project-auto-merge-choices',
  });

  const directWrites = checkbox('direct_branch_writes', savedDirectWrites, '允许直接写分支');
  const learningModeSelect = element('select');
  learningModeSelect.name = 'review_learning_mode';
  learningModeSelect.setAttribute('aria-label', 'PR 检视经验生效方式');
  for (const [value, label] of [
    ['confirm', '需维护者确认后生效（默认）'],
    ['direct', '维护者显式指令直写为生效'],
  ]) {
    const option = element('option', label); option.value = value; option.selected = value === savedLearningMode; learningModeSelect.append(option);
  }
  const learningModeField = element('label', 'PR 检视经验（Learnings）生效方式'); learningModeField.append(learningModeSelect);
  const mergeCapHint = note('');
  mergeCapHint.dataset.testid = 'policy-merge-cap-hint';
  const syncMergeHint = level => {
    const covered = projectCeilingCovers(level, 'merge');
    mergeCapHint.hidden = covered;
    if (!covered) {
      mergeCapHint.textContent = `当前权限上限是「${projectCeilingTitle(level)}」，低于「可合并」，自动合并与直接写分支不会生效；调高上限后按此处策略执行。`;
    }
  };
  syncMergeHint(savedCeiling);

  const formCard = settingsForm('能力与交付权限', [
    ceilingGroup,
    qaGate,
    note('角色、飞书群与私聊的 GitHub 写入档位均以权限上限为顶；关闭独立 QA 后，普通任务通过安全与冲突预检即可开 PR。'),
    planFirstField,
    note('编码前方案对齐检查点要求 Manager 先提交实施计划再修改代码。透明直通为默认；高风险先确认仅对达到风险阈值的计划暂停任务，确认、调整或取消前不会修改代码或产生外部状态变更。'),
    reviewBlockingField,
    reviewFailClosed,
    reviewReqChanges,
    note('通用 PR 检视会回写 launchpad/code-review Check Run（开始时标为进行中、阻塞时标为红灯或需处理、附行内告警）；开启 REQUEST_CHANGES 仅对阻塞结论生效，复审无阻塞时自动撤销旧阻塞状态，永不经 post_review 发送 APPROVE。'),
    autoMergeGroup,
    directWrites,
    note('允许直接写分支仅对「可合并」档项目角色生效（飞书群和助手始终只通过任务改代码）；写默认分支仍受自动合并策略约束。'),
    learningModeField,
    note('PR 检视中，维护者的纠正回复可沉淀为项目检视经验并注入后续检视。默认先存为待确认，在项目知识页确认后生效；直写模式仅对维护者「记住 / 以后不要」等显式指令直接生效，非指令纠正仍需确认。凭据、.github/workflows/ 与权限策略边界永不沉淀。'),
    mergeCapHint,
  ], async form => {
    const nextCeiling = form.elements.capability_ceiling.value;
    const nextQa = form.elements.pull_request_qa.checked;
    const nextPlanFirst = form.elements.plan_first_mode.value === 'confirm' ? 'confirm' : 'transparent';
    const nextReviewBlocking = form.elements.review_check_blocking_conclusion.value === 'action_required' ? 'action_required' : 'failure';
    const nextReviewFailClosed = form.elements.review_check_fail_closed.checked;
    const nextReviewReqChanges = form.elements.review_request_changes_on_veto.checked;
    const nextAutoMerge = form.elements.auto_merge_policy.value;
    const nextDirect = form.elements.direct_branch_writes.checked;
    const nextLearningMode = form.elements.review_learning_mode.value;
    const patch = {};
    if (nextCeiling !== savedCeiling) patch.capability_ceiling = nextCeiling;
    const gates = {};
    if (nextQa !== savedQa) gates.pull_request_qa = nextQa;
    if (nextPlanFirst !== savedPlanFirst) gates.plan_first_mode = nextPlanFirst;
    if (nextReviewBlocking !== savedReviewBlocking) gates.review_check_blocking_conclusion = nextReviewBlocking;
    if (nextReviewFailClosed !== savedReviewFailClosed) gates.review_check_fail_closed = nextReviewFailClosed;
    if (nextReviewReqChanges !== savedReviewReqChanges) gates.review_request_changes_on_veto = nextReviewReqChanges;
    if (Object.keys(gates).length) patch.delivery_gates = gates;
    if (nextAutoMerge !== savedAutoMerge) patch.auto_merge_policy = nextAutoMerge;
    if (nextDirect !== savedDirectWrites) patch.direct_branch_writes = nextDirect;
    if (nextLearningMode !== savedLearningMode) patch.review_learning_mode = nextLearningMode;
    if (Object.keys(patch).length) await save(patch);
  }, { editable, draftKey: 'policy-permissions', hideActions: true });
  formCard.classList.add('project-permissions-card');

  formCard.settingForm.addEventListener('change', event => {
    if (event.target?.name === 'capability_ceiling') syncMergeHint(event.target.value);
  });
  ceilingGroup.sync();
  autoMergeGroup.sync();
  syncMergeHint(formCard.settingForm.elements.capability_ceiling.value || savedCeiling);
  return formCard;
}

// Asynchronous holder for event intake inside「基本与自动化」; mounts into the unified save bar once loaded.
function projectEventsContainer(onMounted = null) {
  const target = current, id = target.id, token = renderToken, holder = element('div', '', 'project-events-host');
  const message = element('p', '', 'view-error'); message.setAttribute('role', 'alert');
  const live = () => current === target && renderToken === token && current.section === 'basic' && holder.isConnected;
  const refresh = async () => {
    try {
      const { manager } = await api(`/api/repositories/${id}/manager`);
      if (!live()) return;
      const cardNode = projectEventFiltersCard(manager, target);
      holder.replaceChildren(cardNode, message);
      message.textContent = '';
      onMounted?.(cardNode);
      target.eventsAnchor?.(); target.eventsAnchor = null;
    } catch (err) {
      if (!live()) return;
      holder.replaceChildren(consoleState('事件来源配置读取失败', '当前状态未知，请重新读取。', { retry: refresh, retryLabel: '重新读取事件配置' }), message);
      message.textContent = projectTriggerError(err);
    }
  };
  holder.append(card('监听的事件来源'));
  holder.firstChild.append(note('正在读取项目事件来源配置…'));
  void refresh();
  return holder;
}

function projectEventFiltersCard(manager, target) {
  const id = target.id, editable = target.canConfigure !== false, events = manager.events;
  const groupsWrap = element('div', '', 'manager-event-groups');
  for (const [groupTitle, items] of projectEventGroups) {
    const group = element('section', '', 'manager-event-group');
    group.append(element('h4', groupTitle));
    const boxes = element('div', '', 'manager-events');
    for (const [key, caption] of items) boxes.append(checkbox('event:' + key, events[key], caption));
    group.append(boxes);
    groupsWrap.append(group);
  }
  const labelGrid = element('div', '', 'field-grid');
  labelGrid.append(
    field('有人给 Issue 加上这些标签时', input('issue.labels', events['issue.labels'].join(', '), { placeholder: '逗号分隔；留空不监听' })),
    field('有人给 PR 加上这些标签时', input('pull_request.labels', events['pull_request.labels'].join(', '), { placeholder: '逗号分隔；留空不监听' })),
  );
  const status = element('p', '', 'muted'); status.dataset.actionsStatus = '';
  status.setAttribute('role', 'status'); status.setAttribute('aria-live', 'polite'); status.setAttribute('aria-atomic', 'true');
  const policy = element('p', '', 'muted'); policy.dataset.actionsPolicy = ''; policy.hidden = true;
  if (target.policy.actions_failures_enabled) showActionsFailureStatus(status, target.actionsFailures, target.actionsFailuresRead, policy);
  else status.textContent = 'Actions 失败补扫：未开启。';

  const section = settingsForm('监听的事件来源', [
    note(`草稿、已关闭对象、bot 自身内容与仓库外评论不触发自动处理；关闭的来源不产生分派调用。当前 @ 提及名称：${manager.mention_names.map(name => '@' + name).join('、') || '（已关闭）'}。`),
    note('Actions 失败事件会随 Webhook 接收并每 10 分钟补扫默认分支与版本标签失败；「他人 PR 检查失败分析」仅回复建议。开启来源不会扩大 GitHub 写权限。'),
    groupsWrap,
    labelGrid,
    status,
    policy,
  ], async form => {
    const list = key => form.elements[key].value.split(',').map(label => label.trim()).filter(Boolean);
    const value = Object.fromEntries(projectEventCaptions.map(([key]) => [key, form.elements['event:' + key].checked]));
    try {
      await api(`/api/repositories/${id}/manager`, 'PUT', {
        expected_revision: manager.prompt.revision,
        events: { ...value, 'issue.labels': list('issue.labels'), 'pull_request.labels': list('pull_request.labels') },
      });
      return '已保存事件开关';
    } catch (err) {
      throw new Error(projectTriggerError(err));
    }
  }, { editable, draftKey: 'event-filters', hideActions: editable });
  section.dataset.overviewAnchor = 'project-events';
  return section;
}
