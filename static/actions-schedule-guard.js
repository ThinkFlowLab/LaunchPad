// Project Actions Schedule Guard panel rendered inside #/projects/:id/schedules.
// Auto-discovers trusted default-branch `.github/workflows/*.yml` `on.schedule` workflows,
// manages project guard settings, and shows preflight diagnostics + dispatch / safe-cancel audit logs.

const asgCeilingLabels = {
  read: '只读 (read)',
  comment: '可评论 (comment)',
  issue: '可提 Issue (issue)',
  develop: '可开 PR (develop)',
  merge: '可合并 (merge)',
};

const asgReadinessLabels = {
  ready: { text: '托管中', cls: 'status status-success' },
  excluded: { text: '已排除', cls: 'status' },
  github_disabled: { text: 'GitHub 上已停用', cls: 'status status-warning' },
  missing_workflow_dispatch: { text: '缺少 workflow_dispatch', cls: 'status status-warning' },
  required_inputs_missing_default: { text: '必填 inputs 缺默认值', cls: 'status status-warning' },
  event_branch_mismatch: { text: '事件分支不一致（已跳过）', cls: 'status status-warning' },
  invalid_cron: { text: 'Cron 无效', cls: 'status status-warning' },
  invalid_yaml: { text: 'YAML 异常', cls: 'status status-danger' },
  blocked_by_project_preflight: { text: '项目前置未就绪', cls: 'status status-warning' },
};

const asgMismatchKindLabels = {
  schedule_only: '仅 schedule 运行',
  dispatch_only: '仅无参 dispatch 运行',
  event_divergent: '条件不一致',
};

function asgFormatMismatchJobs(jobs) {
  if (!Array.isArray(jobs) || !jobs.length) return '';
  const shown = jobs.slice(0, 4).map(j => {
    const id = j?.job_id || j?.job_name || 'unknown';
    const label = asgMismatchKindLabels[j?.kind] || '条件不一致';
    return `${id}（${label}）`;
  });
  return jobs.length > 4 ? `${shown.join('、')} 等 ${jobs.length} 个 job` : shown.join('、');
}

const asgDispatchStateLabels = {
  inflight: '补触发进行中',
  dispatched: '已补触发',
  skipped: '已跳过',
  failed: '补触发失败',
  unknown: '结果待确认',
};

const asgDispatchReasonLabels = {
  delayed_schedule_fallback: '超过宽限期未见 schedule 运行，已确定性补触发',
  schedule_observed: '周期内已收到 schedule 运行',
  schedule_already_ran: '实时核验周期内已有 schedule 运行',
  cycle_run_active: '实时核验周期内已有排队/运行中的运行',
  cycle_already_succeeded: '实时核验周期内已有成功运行',
  workflow_disabled: '该 workflow 在 GitHub 上已停用，未补触发',
};

// A workflow's state on GitHub, read on every scan: GitHub runs neither the schedule nor a dispatch of a disabled one.
function asgFormatGithubState(wf) {
  if (!wf.github_state) return '待扫描同步';
  if (wf.github_state === 'active') return '已启用（active）';
  return `已停用（${wf.github_state}${wf.github_state_at ? ` · ${timestamp(wf.github_state_at)} 起` : ''}）`;
}

const asgCancelDecisionLabels = {
  pending: '等待实时核验',
  cancelled: '已安全取消迟到 run',
  preserved_run_a_cancelled: '已放行防双杀（补触发 runA 已被取消）',
  preserved_run_a_failed: '已放行兜底（补触发 runA 未成功）',
  preserved_run_a_unconfirmed: '已放行防误杀（补触发 runA 状态不可确认）',
  preserved_cancel_disabled: '已放行（迟到自动取消未开启）',
  preserved_permission_missing: '已放行（缺少权限或权限上限不足）',
  already_completed: '迟到 run 已完成，无需取消',
  cancel_failed: '取消请求失败',
};

function asgFormatPermission(ok, raw) {
  if (ok === true) return `已就绪（${raw || 'write'}）`;
  if (ok === false) return `缺失（当前：${raw || 'none'}）`;
  return '待首次扫描同步';
}

function asgFormatWebhook(ok) {
  if (ok === true) return '已订阅';
  if (ok === false) return '未订阅';
  return '待同步';
}

function asgFormatConcurrency(wf) {
  const group = wf.concurrency_group ? `（group: ${wf.concurrency_group}）` : '';
  const queue = { max: 'queue: max', expression: 'queue 使用表达式' }[wf.concurrency_queue] || '';
  if (wf.cancel_in_progress === 'true') {
    return `风险：已设为 cancel-in-progress: true${queue ? ` 和 ${queue}` : ''}${group}`;
  }
  if (wf.cancel_in_progress === 'expression') {
    return `注意：cancel-in-progress 使用表达式${queue ? `，${queue}` : ''}${group}`;
  }
  // queue: max keeps every pending run instead of letting the newest replace the one waiting, so runs pile up.
  if (wf.concurrency_queue === 'max') {
    return `风险：queue: max，等待中的运行不会被新的顶掉，可能堆积${group}`;
  }
  if (wf.concurrency_queue === 'expression') {
    return `注意：queue 使用表达式，可能为 max${group}`;
  }
  if (wf.has_concurrency) {
    return `安全：cancel-in-progress: false${group}`;
  }
  return '未配置（建议补充 cancel-in-progress: false）';
}

function asgRecommendedSnippet(wf) {
  const base = wf.workflow_basename || 'nightly.yml';
  const slug = base.replace(/\.(?:ya?ml)$/i, '').replace(/[^a-zA-Z0-9._-]+/g, '-');
  const cron = wf.crons?.[0] || '0 16 * * *';
  return [
    'on:',
    '  schedule:',
    `    - cron: '${cron}'`,
    '  workflow_dispatch:',
    '',
    'concurrency:',
    `  group: ${slug}-\${{ github.ref_name }}  # 按分支分组`,
    '  cancel-in-progress: false  # 迟到的 schedule 运行排队等待，不取消正在跑的补触发运行',
    '  # 不加 queue: max：默认每组最多一个在等，新的顶掉旧的，定时运行不会堆积',
    '',
    '# 可选：仓库侧 guard job（与控制面安全取消形成双层防重）',
    'jobs:',
    '  guard:',
    '    runs-on: ubuntu-latest',
    '    permissions:',
    '      actions: read',
    '    outputs:',
    '      skip: ${{ steps.check.outputs.skip }}',
    '    steps:',
    '      - id: check',
    '        env:',
    '          GH_TOKEN: ${{ github.token }}',
    '        run: |',
    '          skip=false',
    '          if [ "${{ github.event_name }}" = "schedule" ]; then',
    '            since=$(date -u -d "20 hours ago" +%Y-%m-%dT%H:%M:%SZ)',
    `            done=$(gh run list -R "$GITHUB_REPOSITORY" -w ${base} -e workflow_dispatch -s success --created ">=$since" --json databaseId -q length)`,
    '            [ "$done" -gt 0 ] && skip=true',
    '          fi',
    '          echo "skip=$skip" >> "$GITHUB_OUTPUT"',
  ].join('\n');
}

function asgExternalLink(url, text) {
  const a = document.createElement('a');
  a.href = url;
  a.target = '_blank';
  a.rel = 'noopener noreferrer';
  a.textContent = text;
  return a;
}

function renderActionsScheduleGuard(panel, ctx) {
  const { read, command, busy, invalidate, active } = ctx;
  const editable = ctx.editable !== false;
  const host = element('section', '', 'actions-schedule-guard-panel');
  host.setAttribute('data-testid', 'actions-schedule-guard-section');
  panel.append(host);

  let guardData = null;
  let loadErr = '';
  let seq = 0;

  const load = async () => {
    const id = ++seq;
    loadErr = '';
    try {
      const data = await read('get_actions_schedule_guard', { limit: 20 });
      if (!active() || id !== seq) return;
      guardData = data;
      draw();
    } catch (err) {
      if (!active() || id !== seq) return;
      if (invalidate(err)) return;
      loadErr = readErrorText(err);
      draw();
    }
  };

  const draw = () => {
    if (!active()) return;
    host.replaceChildren();
    host.className = 'actions-schedule-guard-panel schedule-surface';
    if (loadErr) {
      host.append(note('读取定时 Actions 兜底状态失败：' + loadErr), button('重试读取', () => void load(), 'quiet'));
      return;
    }
    if (!guardData) {
      host.append(note('正在读取默认分支定时工作流与前置权限状态…'));
      return;
    }

    const settings = guardData.settings || {};
    const preflight = guardData.preflight || {};
    const scan = guardData.scan || {};
    const summary = guardData.summary || {};
    const workflows = Array.isArray(guardData.workflows) ? guardData.workflows : [];
    const dispatches = Array.isArray(guardData.dispatches) ? guardData.dispatches : [];
    const cancels = Array.isArray(guardData.cancels) ? guardData.cancels : [];

    // 1. Preflight readiness diagnostics
    const preflightBox = element('div', '', 'asg-card');
    preflightBox.setAttribute('data-testid', 'asg-preflight');
    const preflightHead = element('div', '', 'asg-card-head');
    const statusBadge = element(
      'span',
      preflight.ready_for_dispatch ? '前置就绪' : (preflight.guard_enabled === false ? '已关闭' : '待补齐前置条件'),
      preflight.ready_for_dispatch ? 'status status-success' : (preflight.guard_enabled === false ? 'status' : 'status status-warning'),
    );
    preflightHead.append(element('h4', '前置体检与默认分支扫描'));
    preflightBox.append(
      preflightHead,
      facts([
        ['项目状态', preflight.project_enabled ? '已启用' : '已停用'],
        ['权限上限', `${asgCeilingLabels[preflight.capability_ceiling] || preflight.capability_ceiling || '未知'}（最低要求：可提 Issue，无需可开 PR）`],
        ['App actions: write', asgFormatPermission(preflight.actions_write_ok, preflight.actions_permission)],
        ['App contents: read', asgFormatPermission(preflight.contents_read_ok, preflight.contents_permission)],
        ['Webhook 订阅', `workflow_run：${asgFormatWebhook(preflight.workflow_run_webhook_ok)} · push：${asgFormatWebhook(preflight.push_webhook_ok)}`],
        ['可信默认分支', scan.default_branch ? `${scan.default_branch}${scan.last_scanned_sha ? ` @ ${scan.last_scanned_sha.slice(0, 8)}` : ''}` : '尚未扫描'],
        ['最近扫描时间', scan.last_scanned_at ? timestamp(scan.last_scanned_at) : '尚未扫描'],
      ]),
    );
    const alerts = element('div', '', 'event-trigger-alerts');
    for (const blocker of (preflight.blockers || [])) {
      alerts.append(element('p', `阻塞：${blocker.message}`, 'asg-alert asg-alert-danger'));
    }
    for (const warn of (preflight.warnings || [])) {
      alerts.append(element('p', `提示：${warn.message}`, 'asg-alert asg-alert-warn'));
    }
    const toolbar = element('div', '', 'schedule-toolbar');
    const recBox = element('div', '', 'asg-records');
    recBox.setAttribute('data-testid', 'asg-records');
    host.append(toolbar, alerts);

    // 2. Project-level controls form
    const form = element('form', '', 'asg-form');
    form.setAttribute('data-testid', 'asg-settings-form');
    form.append(element('h4', '项目级兜底开关与参数'));

    const enabledCb = document.createElement('input');
    enabledCb.type = 'checkbox';
    enabledCb.checked = settings.enabled !== false;
    enabledCb.disabled = !editable;
    enabledCb.setAttribute('aria-label', '启用定时 Actions 延迟自动兜底触发');
    enabledCb.setAttribute('data-testid', 'asg-enabled');

    const graceIn = document.createElement('input');
    graceIn.type = 'number';
    graceIn.min = '1';
    graceIn.max = '720';
    graceIn.value = String(settings.grace_minutes ?? 15);
    graceIn.disabled = !editable;
    graceIn.setAttribute('aria-label', '延迟宽限分钟数');
    graceIn.setAttribute('data-testid', 'asg-grace-minutes');

    const cancelLateCb = document.createElement('input');
    cancelLateCb.type = 'checkbox';
    cancelLateCb.checked = settings.cancel_late_duplicate !== false;
    cancelLateCb.disabled = !editable;
    cancelLateCb.setAttribute('aria-label', '迟到重复 schedule 自动取消');
    cancelLateCb.setAttribute('data-testid', 'asg-cancel-late');

    const checkRow = (labelText, cb, hint) => {
      const box = element('div', '', 'asg-check-row');
      const lab = document.createElement('label');
      lab.className = 'asg-check-label';
      lab.append(cb, element('span', labelText));
      box.append(lab);
      if (hint) box.append(note(hint));
      return box;
    };

    const formErr = element('p', '', 'error');
    if (!editable) {
      form.append(note('当前账号缺少计划管理权限（schedules.manage），定时 Actions 兜底配置为只读。'));
    }
    const saveBtn = button('保存兜底配置', null, 'btn-primary');
    saveBtn.type = 'submit';
    saveBtn.disabled = busy() || !editable;
    if (!editable) saveBtn.title = '需要计划管理权限（schedules.manage）';
    const scanBtn = button('立即扫描默认分支', () => {
      if (!editable) return;
      void command('actions_schedule_guard.scan', {}, guardData?.revision);
    }, 'quiet');
    scanBtn.type = 'button';
    scanBtn.disabled = busy() || !editable;
    if (!editable) scanBtn.title = '需要计划管理权限（schedules.manage）';
    const refreshBtn = button('刷新兜底状态', () => void load(), 'quiet');
    refreshBtn.type = 'button';

    const formActions = element('div', '', 'actions');
    formActions.append(saveBtn);

    form.onsubmit = e => {
      e.preventDefault();
      if (!editable) return;
      formErr.textContent = '';
      const graceVal = Number(graceIn.value);
      if (!Number.isSafeInteger(graceVal) || graceVal < 1 || graceVal > 720) {
        formErr.textContent = '延迟宽限分钟数须为 1 至 720 的整数。';
        return;
      }
      void command(
        'actions_schedule_guard.update',
        {
          enabled: enabledCb.checked,
          grace_minutes: graceVal,
          cancel_late_duplicate: cancelLateCb.checked,
        },
        guardData?.revision,
      );
    };

    form.append(
      checkRow(
        '启用定时 Actions 延迟自动兜底触发（默认开启）',
        enabledCb,
        '关闭后停止自动补触发和迟到取消；已发现的工作流清单仍保留供查看。',
      ),
      field('延迟宽限分钟数（默认 15 分钟，范围 1–720）', graceIn),
      checkRow(
        '迟到重复 schedule 自动取消（防双杀安全模式）',
        cancelLateCb,
        '仅当实时回查确认补触发运行 runA 仍在排队或运行（queued/pending/waiting/requested/in_progress，含在并发组中排队等待）或已 completed/success 时才取消迟到 runB；若 runA 已被 cancelled/failure/timed_out 或不可确认，绝不取消 runB。',
      ),
      formErr,
      formActions,
    );
    const showConfig = scheduleDrawer(host, '定时 Actions 延迟兜底触发', form, { discard:true, close: changed => { if (changed) draw(); } });
    const showRecords = scheduleDrawer(host, '兜底记录', recBox);
    const showChecks = scheduleDrawer(host, '前置体检', preflightBox);
    toolbar.append(statusBadge, note(settings.enabled ? '已开启 · 宽限 ' + settings.grace_minutes + ' 分钟' : '已关闭'),
      button('兜底记录', showRecords), button('兜底设置', showConfig, 'btn-primary'));

    // 3. Discovered scheduled workflows list
    const wfBox = element('div', '', 'asg-workflows');
    wfBox.setAttribute('data-testid', 'asg-workflows');
    const foot = element('div', '', 'schedule-links');
    foot.append(
      note(`托管就绪 ${summary.ready_workflows ?? 0} 条 · 黑名单已排除 ${summary.excluded_workflows ?? 0} 条`
        + (summary.github_disabled_workflows ? ` · GitHub 上已停用 ${summary.github_disabled_workflows} 条` : '')
        + ` · 暂不可托管 ${summary.ineligible_workflows ?? 0} 条`),
    );

    foot.append(button('前置体检', showChecks), scanBtn, refreshBtn);
    if (!workflows.length) {
      wfBox.append(note(
        scan.last_scanned_at
          ? '当前可信默认分支的 .github/workflows/*.yml 中未发现声明 on.schedule 的工作流。'
          : '尚未完成默认分支扫描，可点击「立即扫描默认分支」发现定时工作流。',
      ));
    } else {
      const grid = element('div', '', 'asg-workflow-list');
      const columns = element('div', '', 'schedule-columns');
      for (const label of ['工作流', '定时规则 · UTC', '最近周期', '托管状态', '操作']) columns.append(element('span', label));
      grid.append(columns);
      for (const wf of workflows) {
        const card = element('article', '', 'asg-workflow-card');
        card.dataset.workflowPath = wf.workflow_path;

        const info = element('div', '', 'asg-card');
        const titleWrap = element('div', '', 'asg-wf-title');
        titleWrap.append(element('strong', wf.workflow_name || wf.workflow_basename), element('code', wf.workflow_path, 'asg-code'));
        const badgeInfo = asgReadinessLabels[wf.readiness] || { text: wf.readiness, cls: 'status' };


        const mismatchJobs = Array.isArray(wf.event_branch_mismatch_jobs) ? wf.event_branch_mismatch_jobs : [];
        const wdSummary = !wf.has_workflow_dispatch
          ? '未声明（无法补触发）'
          : (wf.required_inputs_missing_default?.length
            ? `已跳过：必填项缺少默认值（${wf.required_inputs_missing_default.join('、')}）`
            : (mismatchJobs.length
              ? `已跳过：事件分支不一致（${asgFormatMismatchJobs(mismatchJobs)}）`
              : '已声明且与 schedule 无参分支一致'));

        const latestDispatchText = wf.latest_dispatch
          ? `${asgDispatchStateLabels[wf.latest_dispatch.state] || wf.latest_dispatch.state} · 周期 ${wf.latest_dispatch.cycle_key}`
            + (wf.latest_dispatch.dispatch_run_id ? ` · run #${wf.latest_dispatch.dispatch_run_id}` : '')
          : '尚无周期记录';

        const status = element('div', '', 'schedule-state');
        status.append(element('span', badgeInfo.text, badgeInfo.cls));
        const cron = element('div', '', 'schedule-cell');
        cron.append(element('span','定时规则 · UTC','schedule-caption'), wf.crons?.join('；') || '无有效规则');
        const latest = element('div', '', 'schedule-cell');
        latest.append(element('span','最近周期','schedule-caption'),latestDispatchText);
        const details = scheduleDrawer(card, wf.workflow_basename || wf.workflow_path, info);
        card.append(titleWrap, cron, latest, status, button('查看', details));
        info.append(
          note(wf.readiness_reason || ''),
          facts([
            ['UTC Cron', wf.crons?.length ? wf.crons.join('；') : (wf.invalid_crons?.length ? `无效：${wf.invalid_crons.join('；')}` : '无')],
            ['GitHub 状态', asgFormatGithubState(wf)],
            ['下次逻辑周期', wf.next_cycle_at ? timestamp(wf.next_cycle_at) : '无'],
            ['workflow_dispatch', wdSummary],
            ['并发策略', asgFormatConcurrency(wf)],
            ['仓库侧 guard', wf.has_schedule_guard ? '已检测到 schedule 跳过守卫' : '未检测到（可选补充）'],
            ['最近周期记录', latestDispatchText],
          ]),
        );

        const recs = Array.isArray(wf.recommendations) ? wf.recommendations : [];
        if (recs.length) {
          const recList = element('div', '', 'asg-recs');
          for (const rec of recs) {
            recList.append(element('p', rec.message, rec.severity === 'warn' ? 'asg-alert asg-alert-warn' : 'asg-alert asg-alert-info'));
          }
          const needsYamlHint = !mismatchJobs.length && recs.some(r => [
            'missing_workflow_dispatch',
            'concurrency_cancel_in_progress_true',
            'concurrency_queue_max',
            'concurrency_missing',
            'schedule_guard_recommended',
          ].includes(r.code));
          if (needsYamlHint) {
            const details = element('details', '', 'fold asg-snippet-fold');
            details.append(
              element('summary', '查看仓库侧防重推荐 YAML 片段（concurrency + 可选 guard）'),
              element('pre', asgRecommendedSnippet(wf), 'asg-snippet'),
            );
            recList.append(details);
          }
          info.append(recList);
        }

        const wfActions = element('div', '', 'actions');
        const toggleBtn = button(
          wf.excluded ? '恢复托管' : '排除托管',
          () => {
            if (!editable) return;
            void command(
              'actions_schedule_guard.update',
              wf.excluded ? { include_workflow: wf.workflow_path } : { exclude_workflow: wf.workflow_path },
              guardData?.revision,
            );
          },
          'quiet',
        );
        toggleBtn.type = 'button';
        toggleBtn.disabled = busy() || !editable;
        if (!editable) toggleBtn.title = '需要计划管理权限（schedules.manage）';
        wfActions.append(toggleBtn);
        info.append(wfActions);
        grid.append(card);
      }
      wfBox.append(grid);
    }
    host.append(wfBox,foot);

    // 4. Recent fallback dispatches & late-cancel audit logs
    if (dispatches.length || cancels.length) {
      if (dispatches.length) {
        recBox.append(element('h4', `最近延迟兜底记录（近 ${dispatches.length} 条）`));
        for (const item of dispatches.slice(0, 12)) {
          const line = element('p', '', 'muted asg-record-line');
          const stateLabel = asgDispatchStateLabels[item.state] || item.state;
          const reasonLabel = item.reason ? (asgDispatchReasonLabels[item.reason] || item.reason) : '';
          line.append(
            `${item.dispatched_at ? timestamp(item.dispatched_at) : timestamp(item.created_at)} · ${item.workflow_basename} · 周期 ${item.cycle_key} · ${stateLabel}`,
            reasonLabel ? `（${reasonLabel}）` : '',
          );
          if (item.dispatch_run_id) {
            line.append(' · ');
            if (item.dispatch_html_url) line.append(asgExternalLink(item.dispatch_html_url, `补触发 run #${item.dispatch_run_id}`));
            else line.append(`补触发 run #${item.dispatch_run_id}`);
          }
          recBox.append(line);
        }
      }
      if (cancels.length) {
        recBox.append(element('h4', `最近迟到 schedule 重复处置记录（近 ${cancels.length} 条）`));
        for (const item of cancels.slice(0, 12)) {
          const line = element('p', '', 'muted asg-record-line');
          const decLabel = asgCancelDecisionLabels[item.decision] || item.decision;
          line.append(`${timestamp(item.updated_at || item.created_at)} · ${item.workflow_path} · 迟到 `);
          if (item.late_run_html_url) line.append(asgExternalLink(item.late_run_html_url, `run #${item.late_run_id}`));
          else line.append(`run #${item.late_run_id}`);
          line.append(` · ${decLabel}`);
          if (item.dispatch_run_id) {
            const st = [item.dispatch_run_status, item.dispatch_run_conclusion].filter(Boolean).join('/');
            line.append(`（核验 runA #${item.dispatch_run_id}${st ? `：${st}` : ''}）`);
          }
          if (item.detail) line.append(` — ${item.detail}`);
          recBox.append(line);
        }
      }
    } else recBox.append(note('暂无兜底或迟到重复运行记录。'));
  };

  void load();
}
