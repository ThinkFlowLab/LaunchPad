// Project Event-Triggered AI Tasks editor & run ledger rendered inside #/projects/:id/schedules.
// Manages workflow_run / workflow_job / board_data.uploaded triggers via /api/management.

const eventTriggerTypeLabels = {
  workflow_run: 'GitHub Actions Workflow 完成（workflow_run）',
  workflow_job: 'GitHub Actions Job 完成（workflow_job）',
  'board_data.uploaded': '公开看板数据写入（board_data.uploaded）',
};

const eventTriggerRunStatusLabels = {
  created: '已创建任务',
  skipped_bot_dispatched: '已防递归跳过（AI 自身触发）',
  skipped_cooldown: '冷却期跳过',
  skipped_budget: '每日预算耗尽跳过',
  skipped_overlap: '并发重叠跳过',
  skipped_disabled: '项目已停用跳过',
  skipped_auth: '服务身份授权异常跳过',
  skipped_no_pr: '未关联 PR 跳过',
};

function renderEventTriggerEditor(panel, ctx) {
  const { project, read, command, busy, invalidate, active } = ctx;
  const host = element('section', '', 'event-trigger-panel');
  host.setAttribute('data-testid', 'event-triggers-section');
  panel.append(host);

  let triggersData = null;
  let runsData = null;
  let boardRules = [];
  let selectedId = '';
  let editing = null;
  let flash = '';
  let loadErr = '';
  let seq = 0;

  const parseCsv = raw => String(raw || '').split(/[\n,]+/).map(s => s.trim()).filter(Boolean);

  const load = async (msg = '') => {
    const id = ++seq;
    flash = msg;
    loadErr = '';
    try {
      const [tr, rn, br] = await Promise.all([
        read('list_event_triggers', { limit: 50 }),
        read('list_event_trigger_runs', { limit: 20 }),
        api(`/api/repositories/${encodeURIComponent(project)}/board/task-data-rules`).catch(() => ({ rules: [] })),
      ]);
      if (!active() || id !== seq) return;
      triggersData = tr || { triggers: [] };
      runsData = rn || { runs: [] };
      boardRules = Array.isArray(br?.rules) ? br.rules : [];
      draw();
    } catch (err) {
      if (!active() || id !== seq) return;
      if (invalidate(err)) return;
      loadErr = readErrorText(err);
      draw();
    }
  };

  const makeDraft = existing => {
    if (!existing) {
      return {
        id: null,
        revision: null,
        name: '',
        enabled: true,
        event: 'workflow_run',
        workflow: '',
        job_name: '',
        branch: '',
        conclusions: 'success, failure',
        trigger_events: '',
        path_prefix: '',
        sources: ['oidc'],
        exclude_bot_dispatched: true,
        cooldown_ms: 60000,
        max_runs_per_day: 20,
        concurrency: 1,
        overlap_policy: 'skip',
        instruction: '',
        target_mode: 'branch',
        target_branch: 'trigger',
        writes: [],
        allowed_workflows: '',
        allowed_refs: '',
        max_dispatches: 3,
        board_data_rule_ids: [],
      };
    }
    const spec = existing.spec || {};
    const f = spec.filters || {};
    const g = spec.guardrails || {};
    const t = spec.task || {};
    const wd = t.workflow_dispatch_policy || {};
    return {
      id: existing.id,
      revision: existing.revision,
      name: spec.name || existing.name || '',
      enabled: existing.state === 'active',
      event: spec.event || 'workflow_run',
      workflow: f.workflow || '',
      job_name: f.job_name || '',
      branch: f.branch || '',
      conclusions: Array.isArray(f.conclusions) ? f.conclusions.join(', ') : '',
      trigger_events: Array.isArray(f.trigger_events) ? f.trigger_events.join(', ') : '',
      path_prefix: f.path_prefix || '',
      sources: Array.isArray(f.sources) && f.sources.length ? [...f.sources] : ['oidc'],
      exclude_bot_dispatched: g.exclude_bot_dispatched !== false,
      cooldown_ms: g.cooldown_ms ?? 60000,
      max_runs_per_day: g.max_runs_per_day ?? 20,
      concurrency: g.concurrency ?? 1,
      overlap_policy: g.overlap_policy || 'skip',
      instruction: t.instruction || '',
      target_mode: t.target_mode === 'pull_request' ? 'pull_request' : 'branch',
      target_branch: t.target_branch || '',
      writes: Array.isArray(t.writes) ? [...t.writes] : [],
      allowed_workflows: Array.isArray(wd.allowed_workflows) ? wd.allowed_workflows.join(', ') : '',
      allowed_refs: Array.isArray(wd.allowed_refs) ? wd.allowed_refs.join(', ') : '',
      max_dispatches: wd.max_dispatches ?? 3,
      board_data_rule_ids: Array.isArray(t.board_data_rule_ids) ? [...t.board_data_rule_ids] : [],
    };
  };

  const draw = () => {
    if (!active()) return;
    host.replaceChildren();
    host.append(
      element('h3', '事件触发 AI 任务（Event-Triggered Tasks）'),
      note('当 GitHub Actions Workflow / Job 完成（支持 success/failure 结论与分支通配符）或公开看板 OIDC 数据上传后，自动拉起项目 AI 分析任务；支持防自递归、冷却、每日预算、受控 workflow_dispatch 白名单与受窄看板数据回写。'),
    );
    if (flash) host.append(note(flash));
    if (loadErr) {
      host.append(note('加载事件触发器失败：' + loadErr), button('重试加载', () => void load(), 'quiet'));
      return;
    }

    const triggers = triggersData?.triggers || [];
    const runs = runsData?.runs || [];
    const preflight = triggersData?.preflight || null;
    const preflightWarnings = Array.isArray(preflight?.warnings) ? preflight.warnings : [];
    const bar = element('div', '', 'actions');
    const newBtn = button('新建事件触发器', () => {
      selectedId = '';
      editing = makeDraft(null);
      draw();
    });
    newBtn.disabled = busy();
    bar.append(newBtn, button('刷新触发器', () => void load(), 'quiet'));
    host.append(bar);

    if (preflightWarnings.length) {
      const warnBox = element('div', '', 'event-trigger-alerts');
      warnBox.setAttribute('data-testid', 'event-trigger-preflight-warnings');
      for (const w of preflightWarnings) {
        const alert = element('p', 'Webhook 订阅提示：' + w.message, 'asg-alert asg-alert-warn');
        alert.setAttribute('data-testid', 'event-trigger-preflight-warning');
        if (w.code) alert.dataset.warningCode = w.code;
        warnBox.append(alert);
      }
      host.append(warnBox);
    }

    if (!triggers.length && !editing) {
      host.append(note('当前尚未配置项目事件触发器。可点击「新建事件触发器」配置 CI 完成后自动诊断并回写公开看板的无人值守闭环。'));
    } else if (triggers.length) {
      const list = element('div', '', 'schedule-list');
      for (const item of triggers) {
        const spec = item.spec || {};
        const row = element('div', '', 'schedule-item');
        row.dataset.triggerId = item.id;
        const head = element('div', '', 'actions');
        head.append(
          element('strong', item.name),
          element('span', item.state === 'active' ? '运行中' : '已暂停', 'badge'),
          element('span', eventTriggerTypeLabels[spec.event] || spec.event, 'muted'),
        );
        const f = spec.filters || {};
        const filterSummary = spec.event === 'board_data.uploaded'
          ? [f.path_prefix ? `目录前缀 ${f.path_prefix}/` : '全部路径', `来源 ${(f.sources || ['oidc']).join('/')}`].join(' · ')
          : [
              f.workflow ? `Workflow: ${f.workflow}` : '全部 Workflow',
              f.job_name ? `Job: ${f.job_name}` : '',
              f.branch ? `分支: ${f.branch}` : '',
              f.conclusions?.length ? `结论: ${f.conclusions.join('/')}` : '',
              f.trigger_events?.length ? `来源事件: ${f.trigger_events.join('/')}` : '',
            ].filter(Boolean).join(' · ');
        const g = spec.guardrails || {};
        const writes = spec.task?.writes || [];
        const meta = [
          filterSummary,
          spec.task?.target_mode === 'pull_request' ? '目标: 关联 PR' : '',
          `防自递归: ${g.exclude_bot_dispatched !== false ? '开' : '关'}`,
          `冷却: ${Math.round((g.cooldown_ms ?? 0) / 1000)}s`,
          `日限: ${g.max_runs_per_day ?? 20}`,
          writes.length ? `授权写入: ${writes.join(', ')}` : '只读报告',
        ].filter(Boolean).join(' | ');
        const acts = element('div', '', 'actions');
        const editBtn = button('编辑', () => {
          selectedId = item.id;
          editing = makeDraft(item);
          draw();
        }, 'quiet');
        const toggleAction = item.state === 'active' ? 'pause' : 'resume';
        const toggleBtn = button(item.state === 'active' ? '暂停' : '恢复', () => {
          void command(`event_trigger.${toggleAction}`, { id: item.id, revision: item.revision }, triggersData?.revision);
        }, 'quiet');
        const delBtn = button('删除', async () => {
          if (!await askConfirm({
            title: `删除事件触发器「${item.name}」？`,
            body: ['删除后将不再监听对应事件，已创建的任务不受影响。'],
            action: '确认删除',
          })) return;
          void command('event_trigger.delete', { id: item.id, revision: item.revision }, triggersData?.revision);
        }, 'quiet destructive');
        editBtn.disabled = busy();
        toggleBtn.disabled = busy();
        delBtn.disabled = busy();
        acts.append(editBtn, toggleBtn, delBtn);
        row.append(head, element('p', meta, 'muted'));
        if (item.latest_run) {
          const lr = item.latest_run;
          const label = eventTriggerRunStatusLabels[lr.status] || lr.status;
          row.append(element('p', `最近记录：${label}${lr.reason ? `（${lr.reason}）` : ''} · ${lr.created_at ? timestamp(lr.created_at) : ''}`, 'muted'));
        }
        row.append(acts);
        list.append(row);
      }
      host.append(list);
    }

    if (editing) {
      const form = element('form', '', 'schedule-form');
      form.setAttribute('data-testid', 'event-trigger-form');
      form.append(element('h4', editing.id ? `编辑事件触发器（${editing.name}）` : '新建事件触发器'));
      const errNote = element('p', '', 'error');

      const nameIn = document.createElement('input');
      nameIn.value = editing.name;
      nameIn.placeholder = '例如：GAIA-165 全量评测自动诊断';
      nameIn.required = true;

      const eventSel = document.createElement('select');
      for (const [val, text] of Object.entries(eventTriggerTypeLabels)) {
        const opt = document.createElement('option');
        opt.value = val;
        opt.textContent = text;
        eventSel.append(opt);
      }
      eventSel.value = editing.event;

      const enabledCb = document.createElement('input');
      enabledCb.type = 'checkbox';
      enabledCb.checked = editing.enabled;

      const wfIn = document.createElement('input');
      wfIn.value = editing.workflow;
      wfIn.placeholder = '例如：bench.yml、.github/workflows/bench.yml 或工作流名称';

      const jobIn = document.createElement('input');
      jobIn.value = editing.job_name;
      jobIn.placeholder = '例如：bench-gaia-release（支持 * 通配符）';

      const branchIn = document.createElement('input');
      branchIn.value = editing.branch;
      branchIn.placeholder = '例如：bench-nullius 或 bench-*（留空匹配全部分支）';

      const conclIn = document.createElement('input');
      conclIn.value = editing.conclusions;
      conclIn.placeholder = '例如：success, failure（留空匹配任意结论）';

      const trigEvIn = document.createElement('input');
      trigEvIn.value = editing.trigger_events;
      trigEvIn.placeholder = '例如：schedule, workflow_dispatch, push（留空不限）';

      const prefixIn = document.createElement('input');
      prefixIn.value = editing.path_prefix;
      prefixIn.placeholder = '例如：gaia-results/full（留空匹配任意路径）';

      const excludeBotCb = document.createElement('input');
      excludeBotCb.type = 'checkbox';
      excludeBotCb.checked = editing.exclude_bot_dispatched;

      const cooldownIn = document.createElement('input');
      cooldownIn.type = 'number';
      cooldownIn.min = '0';
      cooldownIn.value = String(editing.cooldown_ms);

      const budgetIn = document.createElement('input');
      budgetIn.type = 'number';
      budgetIn.min = '1';
      budgetIn.max = '500';
      budgetIn.value = String(editing.max_runs_per_day);

      const concIn = document.createElement('input');
      concIn.type = 'number';
      concIn.min = '1';
      concIn.max = '10';
      concIn.value = String(editing.concurrency);

      const overlapSel = document.createElement('select');
      for (const [val, text] of [['skip', '跳过重叠事件（skip）'], ['queue', '继续入队排队（queue）']]) {
        const opt = document.createElement('option');
        opt.value = val;
        opt.textContent = text;
        overlapSel.append(opt);
      }
      overlapSel.value = editing.overlap_policy;

      const targetModeSel = document.createElement('select');
      targetModeSel.setAttribute('aria-label', '任务目标模式');
      for (const [val, text] of [
        ['branch', '按分支检出（默认）'],
        ['pull_request', '透传关联 PR（用于 CI 完成后触发 PR 检视）'],
      ]) {
        const opt = document.createElement('option');
        opt.value = val;
        opt.textContent = text;
        targetModeSel.append(opt);
      }
      targetModeSel.value = editing.target_mode;

      const targetBranchIn = document.createElement('input');
      targetBranchIn.value = editing.target_branch;
      targetBranchIn.placeholder = '填 trigger 自动检出触发分支，或填固定分支名，留空用默认分支';

      const instIn = document.createElement('textarea');
      instIn.rows = 5;
      instIn.value = editing.instruction;
      instIn.placeholder = '写明 AI 分析步骤：读取首跑日志/产物 -> 筛选失败用例并经 dispatch_workflow + subscribe_event 重跑 -> 对比昨日基线归因 -> 经 write_board_data 写入诊断 JSON。';
      instIn.required = true;

      const writeChecks = new Map();
      const writesBox = element('div', '', 'actions');
      for (const [id, label] of [
        ['review', '发布正式检视（post_review）'],
        ['workflow_dispatch', '受控触发 Workflow（dispatch_workflow）'],
        ['board_data', '受窄写入看板数据（write_board_data）'],
        ['actions_rerun', '重跑失败 Actions（rerun_failed_run）'],
        ['github', '评论/Issue（github_write）'],
      ]) {
        const lbl = document.createElement('label');
        const cb = document.createElement('input');
        cb.type = 'checkbox';
        cb.checked = editing.writes.includes(id);
        writeChecks.set(id, cb);
        lbl.append(cb, ' ' + label);
        writesBox.append(lbl);
      }

      const wdWfIn = document.createElement('input');
      wdWfIn.value = editing.allowed_workflows;
      wdWfIn.placeholder = '例如：bench.yml（逗号分隔，必填，不允许通配符）';
      const wdRefIn = document.createElement('input');
      wdRefIn.value = editing.allowed_refs;
      wdRefIn.placeholder = '例如：bench-nullius, bench-*（可选）';
      const wdMaxIn = document.createElement('input');
      wdMaxIn.type = 'number';
      wdMaxIn.min = '1';
      wdMaxIn.max = '20';
      wdMaxIn.value = String(editing.max_dispatches);

      const bdRulesIn = document.createElement('input');
      bdRulesIn.value = editing.board_data_rule_ids.join(', ');
      bdRulesIn.placeholder = boardRules.length
        ? `可选规则 ID：${boardRules.map(r => `${r.id} (${r.name})`).join(', ')}`
        : '请先在「公开看板 → 数据与 OIDC」创建 AI 任务看板数据写入规则';

      const wrap = (labelText, control) => {
        const l = document.createElement('label');
        l.append(element('span', labelText), control);
        return l;
      };

      const wfGroup = element('div', '');
      wfGroup.append(wrap('Workflow 文件/名称', wfIn), wrap('分支（支持 * 通配符）', branchIn), wrap('允许的结论（逗号分隔）', conclIn));
      const jobRow = wrap('Job 名称（workflow_job 专用）', jobIn);
      const trigEvRow = wrap('原始触发事件（workflow_run 专用）', trigEvIn);
      const boardEvGroup = element('div', '');
      boardEvGroup.append(wrap('看板数据目录前缀（board_data.uploaded 专用）', prefixIn));

      const wdGroup = element('div', '');
      wdGroup.append(wrap('允许 dispatch 的 Workflow 白名单', wdWfIn), wrap('允许 dispatch 的分支白名单（可选）', wdRefIn), wrap('单任务最大 dispatch 次数', wdMaxIn));
      const bdGroup = element('div', '');
      bdGroup.append(wrap('绑定的看板数据写入规则 ID（逗号分隔）', bdRulesIn));
      if (boardRules.length) {
        bdGroup.append(note('本项目已有看板数据写入规则：' + boardRules.map(r => `${r.id}（${r.name} · ${r.path_prefix}/）`).join('；')));
      }

      const eventPreflightWarn = element('p', '', 'asg-alert asg-alert-warn event-trigger-form-warn');
      eventPreflightWarn.setAttribute('data-testid', 'event-trigger-form-webhook-warning');
      eventPreflightWarn.hidden = true;

      const targetModeRow = wrap('任务目标模式', targetModeSel);
      const targetBranchRow = wrap('任务检出分支', targetBranchIn);

      const syncVisibility = () => {
        const ev = eventSel.value;
        const prTarget = ev !== 'board_data.uploaded' && targetModeSel.value === 'pull_request';
        wfGroup.hidden = ev === 'board_data.uploaded';
        jobRow.hidden = ev !== 'workflow_job';
        trigEvRow.hidden = ev !== 'workflow_run';
        boardEvGroup.hidden = ev !== 'board_data.uploaded';
        targetModeRow.hidden = ev === 'board_data.uploaded';
        targetBranchRow.hidden = prTarget;
        wdGroup.hidden = !writeChecks.get('workflow_dispatch').checked;
        bdGroup.hidden = !writeChecks.get('board_data').checked;
        if (ev === 'workflow_job' && preflight?.workflow_job_webhook_ok === false) {
          eventPreflightWarn.textContent = 'Webhook 订阅提示：当前 GitHub App 未订阅 workflow_job（Workflow job）事件，保存后将无法收到 GitHub 回调；请先在 GitHub App 设置中勾选「Workflow job」并同步项目接入，或改选 workflow_run。';
          eventPreflightWarn.hidden = false;
        } else if (ev === 'workflow_run' && preflight?.workflow_run_webhook_ok === false) {
          eventPreflightWarn.textContent = 'Webhook 订阅提示：当前 GitHub App 未订阅 workflow_run（Workflow run）事件，保存后将无法收到 GitHub 回调；请先在 GitHub App 设置中勾选「Workflow run」并同步项目接入。';
          eventPreflightWarn.hidden = false;
        } else {
          eventPreflightWarn.textContent = '';
          eventPreflightWarn.hidden = true;
        }
      };
      eventSel.onchange = syncVisibility;
      targetModeSel.onchange = syncVisibility;
      for (const cb of writeChecks.values()) cb.onchange = syncVisibility;
      syncVisibility();

      const saveBtn = button(editing.id ? '保存修改' : '创建事件触发器', null);
      saveBtn.type = 'submit';
      const cancelBtn = button('取消', () => { editing = null; draw(); }, 'quiet');
      cancelBtn.type = 'button';

      form.onsubmit = e => {
        e.preventDefault();
        errNote.textContent = '';
        const ev = eventSel.value;
        const selectedWrites = [...writeChecks.entries()].filter(([, cb]) => cb.checked).map(([id]) => id);
        const filters = ev === 'board_data.uploaded'
          ? {
              ...(prefixIn.value.trim() ? { path_prefix: prefixIn.value.trim() } : {}),
              sources: ['oidc'],
            }
          : {
              action: 'completed',
              ...(wfIn.value.trim() ? { workflow: wfIn.value.trim() } : {}),
              ...(ev === 'workflow_job' && jobIn.value.trim() ? { job_name: jobIn.value.trim() } : {}),
              ...(branchIn.value.trim() ? { branch: branchIn.value.trim() } : {}),
              ...(parseCsv(conclIn.value).length ? { conclusions: parseCsv(conclIn.value) } : {}),
              ...(ev === 'workflow_run' && parseCsv(trigEvIn.value).length ? { trigger_events: parseCsv(trigEvIn.value) } : {}),
            };
        const prTargetMode = ev !== 'board_data.uploaded' && targetModeSel.value === 'pull_request';
        const taskSpec = {
          instruction: instIn.value.trim(),
          ...(prTargetMode
            ? { target_mode: 'pull_request' }
            : (targetBranchIn.value.trim() ? { target_branch: targetBranchIn.value.trim() } : {})),
          writes: selectedWrites,
          ...(selectedWrites.includes('workflow_dispatch')
            ? {
                workflow_dispatch_policy: {
                  allowed_workflows: parseCsv(wdWfIn.value),
                  ...(parseCsv(wdRefIn.value).length ? { allowed_refs: parseCsv(wdRefIn.value) } : {}),
                  max_dispatches: Math.max(1, Number(wdMaxIn.value) || 3),
                },
              }
            : {}),
          ...(selectedWrites.includes('board_data')
            ? { board_data_rule_ids: parseCsv(bdRulesIn.value) }
            : {}),
        };
        const args = {
          ...(editing.id ? { id: editing.id, revision: editing.revision } : { actor_id: 'auto', owner_id: 'self', maintainer_id: 'self' }),
          name: nameIn.value.trim(),
          enabled: enabledCb.checked,
          event: ev,
          filters,
          guardrails: {
            exclude_bot_dispatched: excludeBotCb.checked,
            cooldown_ms: Math.max(0, Number(cooldownIn.value) || 0),
            max_runs_per_day: Math.max(1, Number(budgetIn.value) || 20),
            concurrency: Math.max(1, Number(concIn.value) || 1),
            overlap_policy: overlapSel.value,
          },
          task: taskSpec,
        };
        editing = null;
        void command('event_trigger.save', args, triggersData?.revision);
      };

      form.append(
        wrap('规则名称', nameIn),
        wrap('触发事件类型', eventSel),
        eventPreflightWarn,
        wrap('启用该触发器', enabledCb),
        wfGroup,
        jobRow,
        trigEvRow,
        boardEvGroup,
        wrap('排除本平台任务发起的 workflow_dispatch（防自递归，不拦截定时兜底补触发）', excludeBotCb),
        wrap('冷却时间（毫秒）', cooldownIn),
        wrap('每日最多触发次数', budgetIn),
        wrap('单规则最大并发任务数', concIn),
        wrap('并发重叠策略', overlapSel),
        targetModeRow,
        targetBranchRow,
        wrap('AI 分析任务指令', instIn),
        element('strong', '受控写入权限（最小权限，从不授予 pull_request）'),
        writesBox,
        wdGroup,
        bdGroup,
        errNote,
        (() => { const a = element('div', '', 'actions'); a.append(saveBtn, cancelBtn); return a; })(),
      );
      host.append(form);
    }

    if (runs.length) {
      const recBox = element('div', '', 'schedule-records');
      recBox.append(element('h4', `最近事件触发记录（近 ${runs.length} 条）`));
      for (const run of runs.slice(0, 12)) {
        const line = element('p', '', 'muted');
        const label = eventTriggerRunStatusLabels[run.status] || run.status;
        line.append(
          `${run.created_at ? timestamp(run.created_at) : ''} · ${run.event_type} · ${label}`,
          run.reason ? `（${run.reason}）` : '',
        );
        if (run.task_id) {
          line.append(' · ', consoleLink(`#/tasks/${encodeURIComponent(run.task_id)}`, `查看任务 ${run.task_id.slice(0, 8)}`));
        }
        recBox.append(line);
      }
      host.append(recBox);
    }
  };

  void load();
}
