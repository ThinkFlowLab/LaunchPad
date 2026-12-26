// Project Event Triggers editor, deterministic script studio, revision rollback & run ledger
// rendered inside #/projects/:id/schedules. Manages workflow_run / workflow_job / status /
// check_run / board_data.uploaded triggers via /api/management.

const eventTriggerTypeLabels = {
  workflow_run: 'GitHub Actions Workflow 完成（workflow_run）',
  workflow_job: 'GitHub Actions Job 完成（workflow_job）',
  status: 'Commit Status 提交状态更新（status）',
  check_run: 'Check Run 检查完成（check_run）',
  'board_data.uploaded': '公开看板数据写入（board_data.uploaded）',
};

const eventTriggerActionModeLabels = {
  task: '确定性 AI 任务（task）',
  script: '确定性脚本（script · 0 LLM）',
  dispatch_ai: 'AI 事件分派（dispatch_ai）',
  ignore: '静默忽略（ignore）',
};

const eventTriggerWriteTierLabels = {
  none: '只读（无 GitHub 写入）',
  comment: '可评论',
  issue: '可提 Issue',
  develop: '可开 PR',
  merge: '可合并',
};

const eventTriggerCapabilityLabels = {
  review: '发布正式检视（review）',
  pull_request: '改代码并开 bot PR（pull_request）',
  actions_rerun: '重跑失败 Actions（actions_rerun）',
  workflow_dispatch: '受控触发指定 Workflow（workflow_dispatch）',
  board_data: '受窄写入公开看板数据（board_data）',
};

const eventTriggerSelfHealLabels = {
  auto_apply: '自动自愈生效（支持一键回滚）',
  propose_only: '仅留存候选修订（人工审批）',
  disabled: '禁止自愈改写',
};

const eventTriggerRunStatusLabels = {
  created: '已创建任务',
  script_done: '脚本已完成',
  script_skipped: '脚本已跳过',
  script_escalated: '脚本升级任务',
  script_failed_fallback: '脚本失败兜底任务',
  dispatched_ai: '已转 AI 事件分派',
  ignored: '已静默忽略',
  skipped_script: '脚本已忽略',
  skipped_script_error_folded: '脚本同错已折叠跳过',
  skipped_script_error_circuit_open: '脚本报错超限已熔断跳过',
  skipped_bot_dispatched: '已防递归跳过（AI 自身触发）',
  skipped_cooldown: '冷却期跳过',
  skipped_budget: '每日预算耗尽跳过',
  skipped_overlap: '并发重叠跳过',
  skipped_dev_active: '已有进行中开发跳过',
  skipped_disabled: '项目已停用跳过',
  skipped_auth: '服务身份授权异常跳过',
  skipped_no_pr: '未关联 PR 跳过',
};

const EVENT_TRIGGER_SCRIPT_MAX_BYTES = 16384;
const EVENT_TRIGGER_ACTION_SCRIPT_MAX_BYTES = 32768;

const eventTriggerScriptDecisionLabels = {
  match: ['脚本命中', 'et-decision-match'],
  ignore: ['脚本忽略', 'et-decision-ignore'],
  unknown: ['脚本未知（交 AI 诊断）', 'et-decision-unknown'],
  error: ['脚本报错', 'et-decision-error'],
  done: ['脚本完成', 'et-decision-match'],
  skip: ['脚本跳过', 'et-decision-ignore'],
  escalate: ['脚本升级 dev', 'et-decision-unknown'],
};

function eventTriggerUtf8Bytes(text) {
  const s = String(text || '');
  if (!s) return 0;
  if (typeof Blob === 'function') return new Blob([s]).size;
  let bytes = 0;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c < 0x80) bytes += 1;
    else if (c < 0x800) bytes += 2;
    else if (c >= 0xd800 && c <= 0xdbff) { bytes += 4; i++; }
    else bytes += 3;
  }
  return bytes;
}

function eventTriggerCanonicalEventType(ev) {
  if (ev === 'workflow_run') return 'workflow_run.completed';
  if (ev === 'workflow_job') return 'workflow_job.completed';
  if (ev === 'check_run') return 'check_run.completed';
  return String(ev || 'workflow_run.completed');
}

function eventTriggerSchemaFieldType(def) {
  if (!def || typeof def !== 'object') return 'any';
  if (Array.isArray(def.enum) && def.enum.length) return def.enum.map(v => JSON.stringify(v)).join(' | ');
  if (Array.isArray(def.type)) return def.type.join(' | ');
  if (def.type === 'array') return (def.items ? eventTriggerSchemaFieldType(def.items) : 'any') + '[]';
  return String(def.type || 'any');
}

function formatTriggerPermissionText(tier, capabilities, actionMode) {
  if (actionMode === 'ignore') return '静默忽略（无写入权限）';
  if (actionMode === 'dispatch_ai') return '进入对象 Manager AI 分派（由 task_type 最小权限模板控制）';
  const t = eventTriggerWriteTierLabels[tier] || eventTriggerWriteTierLabels.none;
  const caps = (capabilities || []).map(c => eventTriggerCapabilityLabels[c] || c);
  return `GitHub 写档位：${t} (${tier || 'none'})；专项能力：${caps.length ? caps.join('、') : '无'}`;
}

function eventTriggerScriptTemplate(ev) {
  if (ev === 'board_data.uploaded') {
    return [
      'function filter(event, helpers) {',
      '  const paths = helpers.arr(event.data.paths);',
      '  if (helpers.anyPathMatch(paths, ["**/heartbeat.json", "**/tmp/**"])) {',
      '    return { decision: "ignore", reason: "心跳或临时文件跳过" };',
      '  }',
      '  if (helpers.anyPathMatch(paths, ["**/summary.json", "**/results/**"])) {',
      '    return { decision: "match", reason: "命中核心评测数据上传", tags: ["board-data"] };',
      '  }',
      '  return { decision: "unknown", reason: "未覆盖目录结构，交 AI 任务分析并完善脚本" };',
      '}',
    ].join('\n');
  }
  if (ev === 'status') {
    return [
      'function filter(event, helpers) {',
      '  const ctx = helpers.str(event.data.context);',
      '  const state = helpers.lower(event.data.state);',
      '  if (state !== "success") {',
      '    return { decision: "ignore", reason: "Commit Status 非绿灯跳过" };',
      '  }',
      '  if (ctx === "Gate / Merge") {',
      '    return { decision: "match", reason: "命中门禁绿灯", tags: ["gate"] };',
      '  }',
      '  return { decision: "ignore", reason: "非目标 status context" };',
      '}',
    ].join('\n');
  }
  if (ev === 'check_run') {
    return [
      'function filter(event, helpers) {',
      '  const name = helpers.str(event.data.check_name);',
      '  const conclusion = helpers.lower(event.data.conclusion);',
      '  if (conclusion === "success" || conclusion === "skipped") {',
      '    return { decision: "ignore", reason: "检查通过或跳过" };',
      '  }',
      '  return { decision: "match", reason: "检查失败：" + name, tags: ["check-run"] };',
      '}',
    ].join('\n');
  }
  if (ev === 'workflow_job') {
    return [
      'function filter(event, helpers) {',
      '  const job = helpers.str(event.data.job_name);',
      '  const conclusion = helpers.lower(event.data.conclusion);',
      '  if (conclusion === "success" || conclusion === "skipped") {',
      '    return { decision: "ignore", reason: "作业已成功或跳过" };',
      '  }',
      '  if (conclusion === "failure" && helpers.includesAny(job, ["e2e", "bench", "release"])) {',
      '    return { decision: "match", reason: "关键作业失败需 AI 诊断", tags: ["job-failure"] };',
      '  }',
      '  return { decision: "unknown", reason: "非常规作业失败，交 AI 分析" };',
      '}',
    ].join('\n');
  }
  return [
    'function filter(event, helpers) {',
    '  const title = helpers.str(event.data.display_title || event.data.workflow_name);',
    '  const conclusion = helpers.lower(event.data.conclusion);',
    '  if (conclusion === "cancelled" || conclusion === "skipped") {',
    '    return { decision: "ignore", reason: "工作流已取消或跳过" };',
    '  }',
    '  if (conclusion === "failure" || helpers.includesAny(title, ["nightly", "bench"])) {',
    '    return { decision: "match", reason: "命中需要自动分析的工作流完成事件", tags: ["ci"] };',
    '  }',
    '  return { decision: "unknown", reason: "边界情况交 AI 任务诊断并建议完善脚本" };',
    '}',
  ].join('\n');
}

function eventTriggerActionScriptTemplate(ev) {
  if (ev === 'status') {
    return [
      'async function run(event, ctx) {',
      '  const d = event.data || {};',
      '  if (d.state !== "success") {',
      '    return { outcome: "skip", reason: "Commit Status 非 success：" + String(d.state || "") };',
      '  }',
      '  const sha = ctx.helpers.str(d.head_sha || d.sha);',
      '  if (!sha) return { outcome: "skip", reason: "缺少 head_sha" };',
      '  const prsRes = await ctx.github.read("GET", "/commits/" + sha + "/pulls");',
      '  if (!prsRes.ok) return { outcome: "escalate", reason: "读取关联 PR 失败：" + String(prsRes.detail || prsRes.error) };',
      '  const openPrs = ctx.helpers.arr(prsRes.data).filter(pr => pr && pr.state === "open" && !pr.draft);',
      '  if (openPrs.length === 0) return { outcome: "skip", reason: "无开放非草稿 PR" };',
      '  if (openPrs.length > 1) return { outcome: "escalate", reason: "存在多个开放 PR 共享同一提交，转 dev 确认" };',
      '  const pr = openPrs[0];',
      '  const mergeRes = await ctx.github.write({',
      '    method: "PUT",',
      '    path: "/pulls/" + pr.number + "/merge",',
      '    key: "gate-merge-pr-" + pr.number + "-" + sha,',
      '    body: { sha, merge_method: "squash" },',
      '  });',
      '  if (!mergeRes.ok) return { outcome: "escalate", reason: "合并失败：" + String(mergeRes.detail || mergeRes.error), hints: { pr_number: pr.number, sha } };',
      '  return { outcome: "done", summary: "已锁 SHA 合入 PR #" + pr.number, data: { pr_number: pr.number, sha } };',
      '}',
    ].join('\n');
  }
  return [
    'async function run(event, ctx) {',
    '  const d = event.data || {};',
    '  ctx.log("info", "Received event " + event.event_type, { dedup_key: event.dedup_key });',
    '  const conclusion = ctx.helpers.lower(d.conclusion || d.state);',
    '  if (conclusion === "success" || conclusion === "skipped") {',
    '    return { outcome: "skip", reason: "事件结论为 " + conclusion + "，跳过处理" };',
    '  }',
    '  return { outcome: "escalate", reason: "需要 dev 排查：" + String(d.check_name || d.workflow_name || event.event_type) };',
    '}',
  ].join('\n');
}

function renderEventTriggerEditor(panel, ctx) {
  const { project, read, command, busy, invalidate, active } = ctx;
  const host = element('section', '', 'event-trigger-panel');
  host.setAttribute('data-testid', 'event-triggers-section');
  panel.append(host);

  let triggersData = null;
  let runsData = null;
  let boardRules = [];
  const filters = {};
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

  const openScriptRevisionsDrawer = item => {
    const box = element('div', '', 'schedule-records');
    box.setAttribute('data-testid', 'event-trigger-script-revisions');
    box.append(element('p', '正在加载脚本版本历史…', 'muted'));
    const open = scheduleDrawer(host, `脚本版本历史 · ${item.name}（当前 v${item.script_revision || 1}）`, box);
    open();
    void read('list_event_trigger_script_revisions', { trigger_id: item.id, limit: 30 }).then(data => {
      if (!active()) return;
      box.replaceChildren();
      const revs = Array.isArray(data?.revisions) ? data.revisions : [];
      if (!revs.length) {
        box.append(note('暂无脚本修订历史。'));
        return;
      }
      for (const rev of revs) {
        const cardEl = element('div', '', 'et-dryrun-sample');
        const badgeLabel = { manual: '手动保存', auto_heal: '自动自愈', proposal: '候选修订', rollback: '一键回滚' }[rev.source_kind] || rev.source_kind;
        const head = element('div', '', 'et-chip-row');
        head.append(
          element('strong', rev.script_revision != null ? `v${rev.script_revision}` : '候选'),
          element('span', badgeLabel, 'badge'),
          element('span', rev.created_at ? timestamp(rev.created_at) : '', 'muted'),
        );
        if (rev.source_task_id) {
          head.append(consoleLink(`#/tasks/${encodeURIComponent(rev.source_task_id)}`, `来源任务 ${rev.source_task_id.slice(0, 8)}`));
        }
        const actionsRow = element('div', '', 'actions');
        if (rev.script_revision != null && rev.script_revision !== item.script_revision) {
          const rbBtn = button(`一键回滚到 v${rev.script_revision}`, async () => {
            if (!await askConfirm({
              title: `回滚「${item.name}」的确定性脚本到 v${rev.script_revision}？`,
              body: ['回滚仅替换脚本源码并生成新版本记录，不会改动规则的权限、事件过滤或运行护栏。'],
              action: '确认回滚',
            })) return;
            await command('event_trigger.rollback_script', {
              id: item.id,
              target_script_revision: rev.script_revision,
            }, triggersData?.revision);
            void load(`已回滚脚本到 v${rev.script_revision}`);
          }, 'quiet');
          rbBtn.setAttribute('data-testid', `rollback-script-v${rev.script_revision}`);
          rbBtn.disabled = busy();
          actionsRow.append(rbBtn);
        }
        if (rev.source_kind === 'proposal' && rev.status === 'proposed') {
          const applyBtn = button('审批应用此修订', async () => {
            await command('event_trigger.apply_script_proposal', {
              id: item.id,
              revision_id: rev.id,
            }, triggersData?.revision);
            void load('已应用候选脚本修订');
          }, 'btn-primary');
          applyBtn.disabled = busy();
          actionsRow.append(applyBtn);
        }
        cardEl.append(head, element('p', rev.summary || '', 'muted'));
        if (rev.diff_text) {
          const fold = document.createElement('details');
          const sum = document.createElement('summary');
          sum.textContent = '查看变更 Diff 与源码';
          fold.append(sum, element('pre', rev.diff_text, 'asg-snippet'));
          cardEl.append(fold);
        }
        if (actionsRow.children.length) cardEl.append(actionsRow);
        box.append(cardEl);
      }
    }).catch(err => {
      if (!active()) return;
      box.replaceChildren(element('p', '加载脚本版本历史失败：' + readErrorText(err), 'error'));
    });
  };

  const makeDraft = existing => {
    if (!existing) {
      return {
        id: null,
        revision: null,
        name: '',
        enabled: true,
        event: 'workflow_run',
        action_mode: 'task',
        github_write_tier: 'none',
        capabilities: [],
        workflow: '',
        job_name: '',
        context: '',
        state: 'success',
        check_name: '',
        branch: '',
        conclusions: 'success, failure',
        trigger_events: '',
        path_prefix: '',
        sources: ['oidc'],
        filter_script: '',
        max_script_error_escalations_per_day: 5,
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
        script_code: '',
        fallback_role: 'dev',
        self_heal_mode: 'auto_apply',
        max_auto_heals_per_day: 3,
        dispatch_instruction: '',
      };
    }
    const spec = existing.spec || {};
    const f = spec.filters || {};
    const g = spec.guardrails || {};
    const t = spec.task || {};
    const sc = spec.script || {};
    const actionMode = existing.action_mode || spec.action_mode || 'task';
    const wd = (actionMode === 'script' ? sc.workflow_dispatch_policy : t.workflow_dispatch_policy) || {};
    const bdIds = actionMode === 'script' ? sc.board_data_rule_ids : t.board_data_rule_ids;
    const legacyWrites = Array.isArray(t.writes) ? [...t.writes] : [];
    const perms = existing.permissions || spec.permissions || {
      github_write_tier: existing.github_write_tier || (legacyWrites.includes('github') ? 'issue' : 'none'),
      capabilities: legacyWrites.filter(w => w !== 'github'),
    };
    return {
      id: existing.id,
      revision: existing.revision,
      name: spec.name || existing.name || '',
      enabled: existing.state === 'active',
      event: spec.event || 'workflow_run',
      action_mode: actionMode,
      github_write_tier: perms.github_write_tier || 'none',
      capabilities: Array.isArray(perms.capabilities) ? [...perms.capabilities] : legacyWrites.filter(w => w !== 'github'),
      workflow: f.workflow || '',
      job_name: f.job_name || '',
      context: f.context || '',
      state: f.state || (Array.isArray(f.states) && f.states[0]) || '',
      check_name: f.check_name || '',
      branch: f.branch || '',
      conclusions: Array.isArray(f.conclusions) ? f.conclusions.join(', ') : '',
      trigger_events: Array.isArray(f.trigger_events) ? f.trigger_events.join(', ') : '',
      path_prefix: f.path_prefix || '',
      sources: Array.isArray(f.sources) && f.sources.length ? [...f.sources] : ['oidc'],
      filter_script: spec.filter_script || '',
      max_script_error_escalations_per_day: spec.max_script_error_escalations_per_day ?? 5,
      exclude_bot_dispatched: g.exclude_bot_dispatched !== false,
      cooldown_ms: g.cooldown_ms ?? 60000,
      max_runs_per_day: g.max_runs_per_day ?? 20,
      concurrency: g.concurrency ?? 1,
      overlap_policy: g.overlap_policy || 'skip',
      instruction: t.instruction || '',
      target_mode: t.target_mode === 'pull_request' ? 'pull_request' : 'branch',
      target_branch: t.target_branch || '',
      writes: legacyWrites,
      allowed_workflows: Array.isArray(wd.allowed_workflows) ? wd.allowed_workflows.join(', ') : '',
      allowed_refs: Array.isArray(wd.allowed_refs) ? wd.allowed_refs.join(', ') : '',
      max_dispatches: wd.max_dispatches ?? 3,
      board_data_rule_ids: Array.isArray(bdIds) ? [...bdIds] : [],
      script_code: sc.code || '',
      fallback_role: sc.fallback_role || 'dev',
      self_heal_mode: existing.script_self_heal_mode || sc.self_heal_mode || 'auto_apply',
      max_auto_heals_per_day: sc.max_auto_heals_per_day ?? 3,
      dispatch_instruction: spec.dispatch_ai?.instruction || '',
    };
  };

  const draw = () => {
    if (!active()) return;
    host.replaceChildren();
    host.className = 'event-trigger-panel schedule-surface';
    if (flash) host.append(note(flash));
    if (loadErr) {
      host.append(note('加载事件触发器失败：' + loadErr), button('重试加载', () => void load(), 'quiet'));
      return;
    }

    const triggers = triggersData?.triggers || [];
    const runs = runsData?.runs || [];
    const preflight = triggersData?.preflight || null;
    const preflightWarnings = Array.isArray(preflight?.warnings) ? preflight.warnings : [];
    const table = scheduleList(['规则名称', '触发条件', '执行出口与权限'], { active:'启用中', paused:'已暂停' }, filters);
    const bar = element('div', '', 'schedule-toolbar');
    const newBtn = button('新建事件触发器', () => {
      editing = makeDraft(null);
      draw();
    }, 'btn-primary');
    newBtn.disabled = busy();
    const recBox = element('div', '', 'schedule-records');
    const showRuns = scheduleDrawer(host, '触发记录', recBox);
    bar.append(table.filter, button('触发记录', showRuns), newBtn);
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
      host.append(note('暂无事件触发器。新建规则后，可在 CI 完成、Commit Status / Check Run 或看板数据写入时自动执行确定性脚本或任务。'));
    } else if (triggers.length) {
      for (const item of triggers) {
        const spec = item.spec || {};
        const actionMode = item.action_mode || spec.action_mode || 'task';
        const title = element('div', '', 'schedule-name');
        title.append(element('strong', item.name));
        if (actionMode === 'script') {
          title.append(element('span', `确定性脚本 v${item.script_revision || 1}`, 'badge'));
        } else if (actionMode === 'dispatch_ai') {
          title.append(element('span', 'AI 分派', 'badge'));
        } else if (actionMode === 'ignore') {
          title.append(element('span', '忽略', 'badge'));
        }
        if (spec.filter_script) title.append(element('span', '筛选脚本', 'badge'));

        const f = spec.filters || {};
        const filterSummary = spec.event === 'board_data.uploaded'
          ? [f.path_prefix ? `目录前缀 ${f.path_prefix}/` : '全部路径', `来源 ${(f.sources || ['oidc']).join('/')}`].join(' · ')
          : spec.event === 'status'
            ? [
                f.context ? `Context: ${f.context}` : '全部 Context',
                f.state ? `状态: ${f.state}` : (f.states?.length ? `状态: ${f.states.join('/')}` : ''),
                f.branch ? `分支: ${f.branch}` : '',
              ].filter(Boolean).join(' · ')
            : spec.event === 'check_run'
              ? [
                  f.check_name ? `Check: ${f.check_name}` : '全部 Check',
                  f.branch ? `分支: ${f.branch}` : '',
                  f.conclusions?.length ? `结论: ${f.conclusions.join('/')}` : '',
                ].filter(Boolean).join(' · ')
              : [
                  f.workflow ? `Workflow: ${f.workflow}` : '全部 Workflow',
                  f.job_name ? `Job: ${f.job_name}` : '',
                  f.branch ? `分支: ${f.branch}` : '',
                  f.conclusions?.length ? `结论: ${f.conclusions.join('/')}` : '',
                  f.trigger_events?.length ? `来源事件: ${f.trigger_events.join('/')}` : '',
                ].filter(Boolean).join(' · ');

        const eventLabel = {
          workflow_run: '工作流完成',
          workflow_job: '作业完成',
          status: '提交状态更新',
          check_run: '检查运行完成',
          'board_data.uploaded': '看板数据写入',
        }[spec.event] || spec.event;
        const trigger = element('div', eventLabel);
        trigger.append(note(filterSummary));

        // Explicit permission display in trigger list (mandatory M1 requirement)
        const perms = item.permissions || spec.permissions || {
          github_write_tier: item.github_write_tier || ((spec.task?.writes || []).includes('github') ? 'issue' : 'none'),
          capabilities: (spec.task?.writes || []).filter(w => w !== 'github'),
        };
        const permSummaryText = item.permission_display?.summary_zh
          || formatTriggerPermissionText(perms.github_write_tier, perms.capabilities, actionMode);
        const taskCol = element('div', '');
        const permBadge = element('div', permSummaryText);
        permBadge.setAttribute('data-testid', 'event-trigger-permission-summary');
        taskCol.append(permBadge);
        if (actionMode === 'task' && spec.task?.target_mode === 'pull_request') {
          taskCol.append(note('目标: 关联 PR'));
        }
        if (actionMode === 'script') {
          const shLabel = eventTriggerSelfHealLabels[item.script_self_heal_mode || spec.script?.self_heal_mode || 'auto_apply'] || '自动自愈';
          taskCol.append(note(`自愈策略：${shLabel} · 兜底角色：${spec.script?.fallback_role || 'dev'}`));
        }

        const acts = element('div', '', 'actions');
        const editBtn = button('编辑', () => {
          editing = makeDraft(item);
          draw();
        }, 'quiet');
        const extraBtns = [];
        if (actionMode === 'script') {
          const revBtn = button('脚本版本', () => openScriptRevisionsDrawer(item), 'quiet');
          revBtn.setAttribute('data-testid', 'event-trigger-revisions-btn');
          revBtn.disabled = busy();
          extraBtns.push(revBtn);
        }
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
        acts.append(editBtn, ...extraBtns, scheduleMore(item.name, toggleBtn, delBtn));
        const row = table.add(item.name, item.state, [title, trigger, taskCol], acts);
        row.dataset.triggerId = item.id;
        if (item.latest_run) {
          const lr = item.latest_run;
          const label = eventTriggerRunStatusLabels[lr.status] || lr.status;
          const linePart = lr.script_error_line != null ? ` · 第 ${lr.script_error_line} 行` : '';
          const scriptPart = lr.script_outcome
            ? ` · 脚本:${lr.script_outcome}`
            : lr.script_decision
              ? ` · 脚本:${lr.script_decision}`
              : '';
          title.append(element('p', `最近记录：${label}${scriptPart}${linePart}${lr.reason ? `（${lr.reason}）` : ''} · ${lr.created_at ? timestamp(lr.created_at) : ''}`, 'muted'));
        }
      }
      table.update();
      host.append(table.list);
    }
    const foot = element('div', '', 'schedule-links');
    foot.append(note('事件触发 AI 任务与确定性脚本。只需发送消息时，请使用「飞书通知」。'), button('刷新触发器', () => void load()));
    host.append(foot);

    if (editing) {
      const form = element('form', '', 'schedule-form');
      form.setAttribute('data-testid', 'event-trigger-form');
      const caption = editing.id ? `编辑事件触发器（${editing.name}）` : '新建事件触发器';
      const errNote = element('p', '', 'error');

      const nameIn = document.createElement('input');
      nameIn.value = editing.name;
      nameIn.placeholder = '例如：门禁绿灯锁 SHA 自动合入 PR';
      nameIn.required = true;

      // Keep eventSel as the FIRST <select> in <form> for UI stability.
      const eventSel = document.createElement('select');
      for (const [val, text] of Object.entries(eventTriggerTypeLabels)) {
        const opt = document.createElement('option');
        opt.value = val;
        opt.textContent = text;
        eventSel.append(opt);
      }
      eventSel.value = editing.event;

      const actionModeSel = segmentedField('执行出口（action_mode）', [
        ['task', 'AI 任务', '匹配后创建确定性任务'],
        ['script', '确定性脚本', 'QuickJS 沙箱 0 LLM 执行，失败直转 dev 兜底'],
        ['dispatch_ai', 'AI 分派', '进入对象 Manager 事件分派'],
        ['ignore', '静默忽略', '命中即静默跳过'],
      ], { name: 'trigger_action_mode', value: editing.action_mode });

      const enabledCb = document.createElement('input');
      enabledCb.type = 'checkbox';
      enabledCb.checked = editing.enabled;

      const wfIn = document.createElement('input');
      wfIn.value = editing.workflow;
      wfIn.placeholder = '例如：bench.yml、.github/workflows/bench.yml 或工作流名称';

      const jobIn = document.createElement('input');
      jobIn.value = editing.job_name;
      jobIn.placeholder = '例如：bench-gaia-release（支持 * 通配符）';

      const ctxIn = document.createElement('input');
      ctxIn.value = editing.context;
      ctxIn.placeholder = '例如：Gate / Merge（支持 * 通配符，留空匹配全部 context）';
      ctxIn.setAttribute('data-testid', 'event-trigger-status-context');

      const stateSel = segmentedField('Commit Status 状态', [
        ['', '任意'],
        ['success', 'success'],
        ['failure', 'failure'],
        ['error', 'error'],
        ['pending', 'pending'],
      ], { name: 'trigger_status_state', value: editing.state || '' });

      const checkNameIn = document.createElement('input');
      checkNameIn.value = editing.check_name;
      checkNameIn.placeholder = '例如：unit 或 build-*（支持 * 通配符）';
      checkNameIn.setAttribute('data-testid', 'event-trigger-check-name');

      const branchIn = document.createElement('input');
      branchIn.value = editing.branch;
      branchIn.placeholder = '例如：main 或 feat/*（留空匹配全部分支）';

      const conclIn = document.createElement('input');
      conclIn.value = editing.conclusions;
      conclIn.placeholder = '例如：success, failure（留空匹配任意结论）';

      const trigEvIn = document.createElement('input');
      trigEvIn.value = editing.trigger_events;
      trigEvIn.placeholder = '例如：schedule, workflow_dispatch, push（留空不限）';

      const prefixIn = document.createElement('input');
      prefixIn.value = editing.path_prefix;
      prefixIn.placeholder = '例如：gaia-results/full（留空匹配任意路径）';

      // Unified GithubPermissionGrant controls + explicit live permission summary banner
      const writeTierSel = segmentedField('GitHub 写档位（github_write_tier · 运行期按项目上限封顶）', [
        ['none', '只读 (none)'],
        ['comment', '可评论 (comment)'],
        ['issue', '可提 Issue (issue)'],
        ['develop', '可开 PR (develop)'],
        ['merge', '可合并 (merge)'],
      ], { name: 'trigger_github_write_tier', value: editing.github_write_tier || 'none' });

      const writeChecks = new Map();
      const writeLabels = new Map();
      const writesBox = element('div', '', 'actions');
      for (const [id, label] of [
        ['review', '发布正式检视（post_review）'],
        ['pull_request', '改代码并开 bot PR（pull_request · 仅 task 模式）'],
        ['workflow_dispatch', '受控触发 Workflow（dispatch_workflow）'],
        ['board_data', '受窄写入看板数据（write_board_data）'],
        ['actions_rerun', '重跑失败 Actions（rerun_failed_run）'],
      ]) {
        const lbl = document.createElement('label');
        const cb = document.createElement('input');
        cb.type = 'checkbox';
        cb.checked = editing.capabilities.includes(id) || editing.writes.includes(id);
        writeChecks.set(id, cb);
        writeLabels.set(id, lbl);
        lbl.append(cb, ' ' + label);
        writesBox.append(lbl);
      }

      const permPreview = element('p', '', 'muted');
      permPreview.setAttribute('data-testid', 'event-trigger-permission-preview');

      const currentSelectedCapabilities = () => {
        const mode = actionModeSel.value;
        const allowed = mode === 'script'
          ? ['workflow_dispatch', 'board_data']
          : mode === 'task'
            ? ['review', 'pull_request', 'actions_rerun', 'workflow_dispatch', 'board_data']
            : [];
        return allowed.filter(id => writeChecks.get(id)?.checked);
      };

      const refreshPermissionPreview = () => {
        const mode = actionModeSel.value;
        const tier = (mode === 'task' || mode === 'script') ? writeTierSel.value : 'none';
        const caps = currentSelectedCapabilities();
        permPreview.textContent = '完整权限清单：' + formatTriggerPermissionText(tier, caps, mode);
      };

      // Optional filter_script section
      const scriptSection = element('div', '', 'et-script-section');
      scriptSection.setAttribute('data-testid', 'event-trigger-filter-script-section');
      const scriptTop = element('div', '', 'et-script-header');
      scriptTop.append(element('strong', '可选：可执行筛选脚本（QuickJS WASM 沙箱）'));
      const scriptCounter = element('span', '', 'et-script-counter muted');
      scriptCounter.setAttribute('data-testid', 'event-trigger-script-bytes');
      scriptTop.append(scriptCounter);

      const scriptIn = document.createElement('textarea');
      scriptIn.rows = 8;
      scriptIn.className = 'et-script-textarea';
      scriptIn.setAttribute('data-testid', 'event-trigger-filter-script-input');
      scriptIn.spellcheck = false;
      scriptIn.value = editing.filter_script || '';
      scriptIn.placeholder = '留空表示仅使用上方基础粗筛；填写 function filter(event, helpers) { return { decision: "match" | "ignore" | "unknown", reason: "..." }; }';

      const updateScriptCounter = () => {
        const bytes = eventTriggerUtf8Bytes(scriptIn.value);
        scriptCounter.textContent = `${bytes} / ${EVENT_TRIGGER_SCRIPT_MAX_BYTES} B`;
        scriptCounter.classList.toggle('et-script-counter-over', bytes > EVENT_TRIGGER_SCRIPT_MAX_BYTES);
      };
      scriptIn.addEventListener('input', updateScriptCounter);
      updateScriptCounter();

      const scriptErrCapIn = document.createElement('input');
      scriptErrCapIn.type = 'number';
      scriptErrCapIn.min = '1';
      scriptErrCapIn.max = '20';
      scriptErrCapIn.value = String(editing.max_script_error_escalations_per_day ?? 5);
      scriptErrCapIn.setAttribute('data-testid', 'event-trigger-script-error-cap');

      const scriptToolBar = element('div', '', 'actions');
      const insertTplBtn = button('插入四态模板', () => {
        scriptIn.value = eventTriggerScriptTemplate(eventSel.value);
        updateScriptCounter();
      }, 'quiet');
      insertTplBtn.type = 'button';
      insertTplBtn.setAttribute('data-testid', 'event-trigger-insert-template-btn');

      const clearScriptBtn = button('清空脚本', () => {
        scriptIn.value = '';
        updateScriptCounter();
      }, 'quiet');
      clearScriptBtn.type = 'button';

      const dryRunBtn = button('试跑近 7 天事件', null, 'quiet');
      dryRunBtn.type = 'button';
      dryRunBtn.setAttribute('data-testid', 'event-trigger-dry-run-btn');
      scriptToolBar.append(insertTplBtn, clearScriptBtn, dryRunBtn);

      const dryRunOut = element('div', '', 'et-dryrun-box');
      dryRunOut.setAttribute('data-testid', 'event-trigger-dry-run-result');

      const schemaFold = document.createElement('details');
      schemaFold.className = 'et-schema-box';
      schemaFold.setAttribute('data-testid', 'event-trigger-schema-viewer');
      const schemaSummary = document.createElement('summary');
      schemaSummary.textContent = '查看当前事件 JSON Schema 与 helpers 参考（Draft 2020-12）';
      const schemaBody = element('div', '', 'et-schema-body');
      schemaFold.append(schemaSummary, schemaBody);
      let schemaSeq = 0;

      const loadTriggerSchema = async () => {
        const mySeq = ++schemaSeq;
        const canonicalEv = eventTriggerCanonicalEventType(eventSel.value);
        schemaBody.replaceChildren(element('p', '正在加载事件 JSON Schema…', 'muted'));
        try {
          const doc = await api('/api/events/schemas?surface=project_trigger&events=' + encodeURIComponent(canonicalEv));
          if (!active() || mySeq !== schemaSeq) return;
          schemaBody.replaceChildren();
          const helperEntries = doc?.contract?.helpers && typeof doc.contract.helpers === 'object'
            ? Object.entries(doc.contract.helpers)
            : [];
          if (helperEntries.length) {
            const hWrap = element('div', '', 'et-schema-helpers');
            hWrap.append(element('strong', '内置纯计算 helpers：'));
            const chipRow = element('div', '', 'et-chip-row');
            for (const [sig, desc] of helperEntries) {
              const chip = element('code', sig, 'et-code-chip');
              if (desc) chip.title = String(desc);
              chipRow.append(chip);
            }
            hWrap.append(chipRow);
            schemaBody.append(hWrap);
          }
          const evList = Array.isArray(doc?.events) ? doc.events : [];
          for (const evDoc of evList) {
            const cardEl = element('div', '', 'et-schema-event');
            cardEl.append(
              element('strong', `${evDoc.label || evDoc.event_type}（${evDoc.event_type}）`),
              element('p', evDoc.description || '', 'muted'),
            );
            const fullSchema = evDoc.schema || evDoc.envelope_schema || null;
            const props = fullSchema?.properties?.data?.properties || evDoc.data_schema?.properties || {};
            const grid = element('div', '', 'et-schema-fields');
            for (const [fname, fdef] of Object.entries(props)) {
              const cell = element('div', '', 'et-schema-field');
              cell.append(
                element('code', `event.data.${fname}`, 'et-code-chip'),
                element('span', eventTriggerSchemaFieldType(fdef), 'muted'),
                ...(fdef?.description ? [element('span', String(fdef.description), 'muted')] : []),
              );
              grid.append(cell);
            }
            cardEl.append(grid);
            if (fullSchema) {
              const rawFold = document.createElement('details');
              const rawSum = document.createElement('summary');
              rawSum.textContent = '展开完整 Draft 2020-12 JSON Schema 与示例';
              const copyBtn = button('复制 Schema', () => {
                const txt = JSON.stringify(fullSchema, null, 2);
                if (navigator.clipboard?.writeText) void navigator.clipboard.writeText(txt);
              }, 'quiet');
              copyBtn.type = 'button';
              const pre = element('pre', JSON.stringify({ example: evDoc.example ?? null, schema: fullSchema }, null, 2), 'asg-snippet');
              rawFold.append(rawSum, copyBtn, pre);
              cardEl.append(rawFold);
            }
            schemaBody.append(cardEl);
          }
        } catch (err) {
          if (!active() || mySeq !== schemaSeq) return;
          schemaBody.replaceChildren(element('p', '加载事件 Schema 失败：' + readErrorText(err), 'error'));
        }
      };
      schemaFold.addEventListener('toggle', () => {
        if (schemaFold.open) void loadTriggerSchema();
      });

      const buildCurrentFilters = ev => (
        ev === 'board_data.uploaded'
          ? {
              ...(prefixIn.value.trim() ? { path_prefix: prefixIn.value.trim() } : {}),
              sources: ['oidc'],
            }
          : ev === 'status'
            ? {
                ...(ctxIn.value.trim() ? { context: ctxIn.value.trim() } : {}),
                ...(stateSel.value ? { state: stateSel.value } : {}),
                ...(branchIn.value.trim() ? { branch: branchIn.value.trim() } : {}),
              }
            : ev === 'check_run'
              ? {
                  action: 'completed',
                  ...(checkNameIn.value.trim() ? { check_name: checkNameIn.value.trim() } : {}),
                  ...(branchIn.value.trim() ? { branch: branchIn.value.trim() } : {}),
                  ...(parseCsv(conclIn.value).length ? { conclusions: parseCsv(conclIn.value) } : {}),
                }
              : {
                  action: 'completed',
                  ...(wfIn.value.trim() ? { workflow: wfIn.value.trim() } : {}),
                  ...(ev === 'workflow_job' && jobIn.value.trim() ? { job_name: jobIn.value.trim() } : {}),
                  ...(branchIn.value.trim() ? { branch: branchIn.value.trim() } : {}),
                  ...(parseCsv(conclIn.value).length ? { conclusions: parseCsv(conclIn.value) } : {}),
                  ...(ev === 'workflow_run' && parseCsv(trigEvIn.value).length ? { trigger_events: parseCsv(trigEvIn.value) } : {}),
                }
      );

      dryRunBtn.onclick = async () => {
        dryRunBtn.disabled = true;
        dryRunOut.replaceChildren(element('p', '正在沙箱试跑近 7 天事件（0 LLM 成本）…', 'muted'));
        try {
          const ev = eventSel.value;
          const res = await read('preview_event_trigger_script', {
            event: ev,
            filters: buildCurrentFilters(ev),
            ...(scriptIn.value.trim() ? { filter_script: scriptIn.value } : {}),
            window_days: 7,
          });
          if (!active()) return;
          dryRunOut.replaceChildren();
          const counts = res?.script_counts || { match: 0, ignore: 0, unknown: 0, error: 0 };
          const stats = element('div', '', 'et-dryrun-stats');
          for (const [k, label] of [['match', '命中放行'], ['ignore', '脚本忽略'], ['unknown', '未知交 AI'], ['error', '脚本报错']]) {
            const box = element('div', '', `et-stat-card et-stat-${k}`);
            box.append(element('strong', String(counts[k] ?? 0)), element('span', label, 'muted'));
            stats.append(box);
          }
          dryRunOut.append(
            element('p', `近 ${res?.window_days ?? 7} 天扫描 ${res?.scanned_events ?? 0} 条事件，通过基础粗筛 ${res?.structured_matched ?? res?.stage1_matched ?? 0} 条，预计触发 AI 任务 ${res?.estimated_triggers ?? 0} 次。`, 'muted'),
            stats,
          );
          if (Array.isArray(res?.script_dependencies) && res.script_dependencies.length) {
            dryRunOut.append(element('p', '检测到按需数据依赖：' + res.script_dependencies.join(', '), 'muted'));
          }
          const samples = Array.isArray(res?.samples) ? res.samples : [];
          if (samples.length) {
            const listEl = element('div', '', 'et-dryrun-samples');
            for (const s of samples.slice(0, 8)) {
              const dec = s.script_decision ?? s.decision ?? 'match';
              const errLine = s.script_error_line ?? s.line ?? null;
              const tags = Array.isArray(s.script_tags) ? s.script_tags : (Array.isArray(s.tags) ? s.tags : []);
              const reason = s.script_reason ?? s.reason ?? '';
              const [dLabel, dCls] = eventTriggerScriptDecisionLabels[dec] || [String(dec), ''];
              const itemEl = element('div', '', 'et-dryrun-sample');
              const top = element('div', '', 'et-chip-row');
              top.append(element('span', dLabel, 'et-decision-badge ' + dCls), element('span', s.title ? `${s.event_type} · ${s.title}` : s.event_type, 'muted'));
              if (errLine != null) top.append(element('span', `第 ${errLine} 行`, 'et-decision-badge et-decision-error'));
              for (const tg of tags) top.append(element('code', '#' + tg, 'et-code-chip'));
              itemEl.append(top, element('p', reason, 'muted'));
              listEl.append(itemEl);
            }
            dryRunOut.append(listEl);
          }
        } catch (err) {
          if (!active()) return;
          dryRunOut.replaceChildren(element('p', '试跑失败：' + readErrorText(err), 'error'));
        } finally {
          dryRunBtn.disabled = false;
        }
      };

      scriptSection.append(
        scriptTop,
        note('在基础粗筛命中后运行纯 JS 筛选脚本（严禁 I/O，超时 50–100 ms 硬中断）。返回 ignore 直接跳过不创建任务；unknown 或 error 会附完整事件 JSON Schema 与行号交给 AI 任务诊断，并受同错折叠与每日上限熔断保护。'),
        scriptToolBar,
        scriptIn,
        (() => { const l = document.createElement('label'); l.append(element('span', '每日脚本错误升级上限（1–20，超限自动熔断跳过）'), scriptErrCapIn); return l; })(),
        schemaFold,
        dryRunOut,
      );

      // Deterministic Action Script section (action_mode === 'script')
      const actionScriptSection = element('div', '', 'et-script-section');
      actionScriptSection.setAttribute('data-testid', 'event-trigger-action-script-section');
      const actionScriptTop = element('div', '', 'et-script-header');
      actionScriptTop.append(element('strong', '确定性脚本代码（QuickJS WASM · async function run(event, ctx)）'));
      const actionScriptCounter = element('span', '', 'et-script-counter muted');
      actionScriptCounter.setAttribute('data-testid', 'event-trigger-action-script-bytes');
      actionScriptTop.append(actionScriptCounter);

      const actionScriptIn = document.createElement('textarea');
      actionScriptIn.rows = 12;
      actionScriptIn.className = 'et-script-textarea';
      actionScriptIn.setAttribute('data-testid', 'event-trigger-action-script-input');
      actionScriptIn.spellcheck = false;
      actionScriptIn.value = editing.script_code || '';
      actionScriptIn.placeholder = 'async function run(event, ctx) { ... return { outcome: "done", summary: "..." }; }';

      const updateActionScriptCounter = () => {
        const bytes = eventTriggerUtf8Bytes(actionScriptIn.value);
        actionScriptCounter.textContent = `${bytes} / ${EVENT_TRIGGER_ACTION_SCRIPT_MAX_BYTES} B`;
        actionScriptCounter.classList.toggle('et-script-counter-over', bytes > EVENT_TRIGGER_ACTION_SCRIPT_MAX_BYTES);
      };
      actionScriptIn.addEventListener('input', updateActionScriptCounter);
      updateActionScriptCounter();

      const selfHealSel = segmentedField('脚本失败自愈策略', [
        ['auto_apply', '自动生效（默认）', '通过重放与 7 天对比门禁后自动写入新版本，支持一键回滚'],
        ['propose_only', '仅留存候选', '生成候选修订等待管理员审批应用'],
        ['disabled', '禁止改写', '仅直转 dev 处理当次事件，不改写脚本'],
      ], { name: 'trigger_script_self_heal', value: editing.self_heal_mode || 'auto_apply' });

      const fallbackRoleIn = document.createElement('input');
      fallbackRoleIn.value = editing.fallback_role || 'dev';
      fallbackRoleIn.placeholder = '默认 dev';

      const maxAutoHealsIn = document.createElement('input');
      maxAutoHealsIn.type = 'number';
      maxAutoHealsIn.min = '1';
      maxAutoHealsIn.max = '10';
      maxAutoHealsIn.value = String(editing.max_auto_heals_per_day ?? 3);

      const actionScriptBar = element('div', '', 'actions');
      const insertActionTplBtn = button('插入脚本模板', () => {
        actionScriptIn.value = eventTriggerActionScriptTemplate(eventSel.value);
        updateActionScriptCounter();
      }, 'quiet');
      insertActionTplBtn.type = 'button';
      insertActionTplBtn.setAttribute('data-testid', 'event-trigger-insert-action-template-btn');

      const actionDryRunBtn = button('试跑确定性脚本（近 7 天）', null, 'quiet');
      actionDryRunBtn.type = 'button';
      actionDryRunBtn.setAttribute('data-testid', 'event-trigger-action-dry-run-btn');
      actionScriptBar.append(insertActionTplBtn, actionDryRunBtn);

      const actionDryRunOut = element('div', '', 'et-dryrun-box');
      actionDryRunOut.setAttribute('data-testid', 'event-trigger-action-dry-run-result');

      actionDryRunBtn.onclick = async () => {
        actionDryRunBtn.disabled = true;
        actionDryRunOut.replaceChildren(element('p', '正在沙箱 dry-run 近 7 天历史事件（不执行真实写入）…', 'muted'));
        try {
          const ev = eventSel.value;
          const res = await read('preview_event_trigger_script', {
            event: ev,
            action_mode: 'script',
            filters: buildCurrentFilters(ev),
            permissions: {
              github_write_tier: writeTierSel.value,
              capabilities: currentSelectedCapabilities(),
            },
            script: { code: actionScriptIn.value },
            window_days: 7,
          });
          if (!active()) return;
          actionDryRunOut.replaceChildren();
          const counts = res?.action_script_counts || { done: 0, skip: 0, escalate: 0, error: 0 };
          const stats = element('div', '', 'et-dryrun-stats');
          for (const [k, label] of [['done', '脚本完成'], ['skip', '脚本跳过'], ['escalate', '升级 dev'], ['error', '脚本报错']]) {
            const box = element('div', '', `et-stat-card et-stat-${k === 'done' ? 'match' : k === 'skip' ? 'ignore' : k === 'escalate' ? 'unknown' : 'error'}`);
            box.append(element('strong', String(counts[k] ?? 0)), element('span', label, 'muted'));
            stats.append(box);
          }
          actionDryRunOut.append(
            element('p', `近 ${res?.window_days ?? 7} 天扫描 ${res?.scanned_events ?? 0} 条，粗筛命中 ${res?.structured_matched ?? 0} 条，试跑 ${res?.script_evaluated ?? 0} 条。`, 'muted'),
            stats,
          );
          for (const s of (Array.isArray(res?.samples) ? res.samples : []).slice(0, 8)) {
            const out = s.script_outcome || 'skip';
            const [dLabel, dCls] = eventTriggerScriptDecisionLabels[out] || [out, ''];
            const itemEl = element('div', '', 'et-dryrun-sample');
            const top = element('div', '', 'et-chip-row');
            top.append(element('span', dLabel, 'et-decision-badge ' + dCls), element('span', s.title || s.dedup_key, 'muted'));
            if (s.script_error_line != null) top.append(element('span', `第 ${s.script_error_line} 行`, 'et-decision-badge et-decision-error'));
            const planned = Array.isArray(s.planned_writes) ? s.planned_writes : [];
            const detail = s.script_summary || s.script_reason || '';
            itemEl.append(top, element('p', detail, 'muted'));
            if (planned.length) {
              itemEl.append(element('p', '计划写入：' + planned.map(w => `${w.kind} ${w.method || ''} ${w.path || w.workflow || ''} (${w.allowed ? '允许' : '拒绝:' + w.error})`).join('；'), 'muted'));
            }
            actionDryRunOut.append(itemEl);
          }
        } catch (err) {
          if (!active()) return;
          actionDryRunOut.replaceChildren(element('p', '试跑失败：' + readErrorText(err), 'error'));
        } finally {
          actionDryRunBtn.disabled = false;
        }
      };

      const sdkFold = document.createElement('details');
      sdkFold.className = 'et-schema-box';
      sdkFold.setAttribute('data-testid', 'event-trigger-sdk-viewer');
      const sdkSummary = document.createElement('summary');
      sdkSummary.textContent = '查看确定性脚本 SDK 契约文档（describe_automation_script_sdk）';
      const sdkBody = element('div', '', 'et-schema-body');
      sdkFold.append(sdkSummary, sdkBody);
      sdkFold.addEventListener('toggle', async () => {
        if (!sdkFold.open || sdkBody.dataset.loaded === '1') return;
        sdkBody.replaceChildren(element('p', '正在加载 SDK 契约文档…', 'muted'));
        try {
          const doc = await api('/api/events/automation-script-sdk?templates=0');
          if (!active()) return;
          sdkBody.dataset.loaded = '1';
          sdkBody.replaceChildren(element('pre', JSON.stringify(doc, null, 2), 'asg-snippet'));
        } catch (err) {
          if (!active()) return;
          sdkBody.replaceChildren(element('p', '加载 SDK 契约失败：' + readErrorText(err), 'error'));
        }
      });

      actionScriptSection.append(
        actionScriptTop,
        note('资源硬限额：源码 ≤ 32 KiB、内存 ≤ 16 MiB、纯 JS CPU ≤ 500 ms、墙上时间 ≤ 30 s、读 ≤ 20 次、写 ≤ 5 次；禁用 fetch/fs/process/setTimeout。失败或主动 escalate 时直转 dev 任务兜底并附已写回执防重。'),
        actionScriptBar,
        actionScriptIn,
        selfHealSel,
        (() => { const l = document.createElement('label'); l.append(element('span', '失败兜底角色（默认 dev）'), fallbackRoleIn); return l; })(),
        (() => { const l = document.createElement('label'); l.append(element('span', '单规则每日自动自愈上限（1–10，默认 3）'), maxAutoHealsIn); return l; })(),
        sdkFold,
        actionDryRunOut,
      );

      const dispatchInstIn = document.createElement('textarea');
      dispatchInstIn.rows = 4;
      dispatchInstIn.value = editing.dispatch_instruction || '';
      dispatchInstIn.placeholder = '可选：传递给对象 Manager 事件分派的补充说明。';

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

      const overlapSel = segmentedField('并发重叠策略', [['skip', '跳过重叠事件（skip）'], ['queue', '继续入队排队（queue）']],
        { name: 'trigger_overlap_policy', value: editing.overlap_policy });

      const targetModeSel = segmentedField('任务目标模式', [
        ['branch', '按分支检出', '默认。检出触发分支或下方填写的分支。'],
        ['pull_request', '透传关联 PR', '用于 CI 完成后触发 PR 检视或 bot PR 修复。'],
      ], { name: 'trigger_target_mode', value: editing.target_mode });

      const targetBranchIn = document.createElement('input');
      targetBranchIn.value = editing.target_branch;
      targetBranchIn.placeholder = '填 trigger 自动检出触发分支，或填固定分支名，留空用默认分支';

      const instIn = document.createElement('textarea');
      instIn.rows = 5;
      instIn.value = editing.instruction;
      instIn.placeholder = '写明 AI 分析或开发步骤。';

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

      const wfRow = wrap('Workflow 文件/名称', wfIn);
      const jobRow = wrap('Job 名称（workflow_job 专用）', jobIn);
      const trigEvRow = wrap('原始触发事件（workflow_run 专用）', trigEvIn);
      const statusGroup = element('div', '');
      statusGroup.append(wrap('Commit Status Context（支持 * 通配符）', ctxIn), stateSel);
      const checkRunRow = wrap('Check Run 名称（支持 * 通配符）', checkNameIn);
      const branchRow = wrap('分支（支持 * 通配符）', branchIn);
      const conclRow = wrap('允许的结论（逗号分隔）', conclIn);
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

      const taskGroup = element('div', '');
      const targetModeRow = targetModeSel;
      const targetBranchRow = wrap('任务检出分支', targetBranchIn);
      taskGroup.append(targetModeRow, targetBranchRow, wrap('AI 任务指令', instIn));

      const dispatchGroup = element('div', '');
      dispatchGroup.append(wrap('AI 事件分派补充说明（可选）', dispatchInstIn));

      const permFold = scheduleFold('统一权限声明与双重封顶', permPreview, writeTierSel, writesBox, wdGroup, bdGroup);

      const syncVisibility = () => {
        const ev = eventSel.value;
        const mode = actionModeSel.value;
        const isWf = ev === 'workflow_run' || ev === 'workflow_job';
        const isBoard = ev === 'board_data.uploaded';
        const prTarget = !isBoard && targetModeSel.value === 'pull_request';

        wfRow.hidden = !isWf;
        jobRow.hidden = ev !== 'workflow_job';
        trigEvRow.hidden = ev !== 'workflow_run';
        statusGroup.hidden = ev !== 'status';
        checkRunRow.hidden = ev !== 'check_run';
        branchRow.hidden = isBoard;
        conclRow.hidden = !(isWf || ev === 'check_run');
        boardEvGroup.hidden = !isBoard;

        taskGroup.hidden = mode !== 'task';
        instIn.required = mode === 'task';
        actionScriptSection.hidden = mode !== 'script';
        dispatchGroup.hidden = mode !== 'dispatch_ai';
        permFold.hidden = mode === 'ignore' || mode === 'dispatch_ai';

        targetModeRow.hidden = isBoard;
        targetBranchRow.hidden = prTarget;

        // Capability checkboxes allowed by mode
        for (const cap of ['review', 'pull_request', 'actions_rerun']) {
          const lbl = writeLabels.get(cap);
          if (lbl) lbl.hidden = mode !== 'task';
        }
        wdGroup.hidden = !writeChecks.get('workflow_dispatch').checked;
        bdGroup.hidden = !writeChecks.get('board_data').checked;
        refreshPermissionPreview();

        if (ev === 'workflow_job' && preflight?.workflow_job_webhook_ok === false) {
          eventPreflightWarn.textContent = 'Webhook 订阅提示：当前 GitHub App 未订阅 workflow_job（Workflow job）事件，保存后将无法收到 GitHub 回调；请先在 GitHub App 设置中勾选「Workflow job」并同步项目接入，或改选 workflow_run。';
          eventPreflightWarn.hidden = false;
        } else if (ev === 'workflow_run' && preflight?.workflow_run_webhook_ok === false) {
          eventPreflightWarn.textContent = 'Webhook 订阅提示：当前 GitHub App 未订阅 workflow_run（Workflow run）事件，保存后将无法收到 GitHub 回调；请先在 GitHub App 设置中勾选「Workflow run」并同步项目接入。';
          eventPreflightWarn.hidden = false;
        } else if (ev === 'status' && preflight?.status_webhook_ok === false) {
          eventPreflightWarn.textContent = 'Webhook 订阅提示：当前 GitHub App 未订阅 status（Status）事件，保存后将无法收到 Commit Status 回调；请先在 GitHub App 设置中勾选「Status」并同步项目接入。';
          eventPreflightWarn.hidden = false;
        } else if (ev === 'check_run' && preflight?.check_run_webhook_ok === false) {
          eventPreflightWarn.textContent = 'Webhook 订阅提示：当前 GitHub App 未订阅 check_run（Check run）事件，保存后将无法收到 Check Run 回调；请先在 GitHub App 设置中勾选「Check run」并同步项目接入。';
          eventPreflightWarn.hidden = false;
        } else {
          eventPreflightWarn.textContent = '';
          eventPreflightWarn.hidden = true;
        }
      };
      eventSel.onchange = () => {
        syncVisibility();
        if (schemaFold.open) void loadTriggerSchema();
      };
      actionModeSel.onchange = syncVisibility;
      writeTierSel.onchange = refreshPermissionPreview;
      targetModeSel.onchange = syncVisibility;
      for (const cb of writeChecks.values()) cb.onchange = syncVisibility;
      syncVisibility();

      const saveBtn = button(editing.id ? '保存修改' : '创建事件触发器', null);
      saveBtn.type = 'submit';
      const cancelBtn = button('取消', () => form.closest('dialog').querySelector('.schedule-close').click(), 'quiet');
      cancelBtn.type = 'button';

      form.onsubmit = e => {
        e.preventDefault();
        errNote.textContent = '';
        const ev = eventSel.value;
        const mode = actionModeSel.value;
        const selectedCaps = currentSelectedCapabilities();
        const tier = (mode === 'task' || mode === 'script') ? writeTierSel.value : 'none';
        const permissions = { github_write_tier: tier, capabilities: selectedCaps };
        const syncedWrites = [
          ...(selectedCaps.includes('pull_request') ? ['pull_request'] : []),
          ...(selectedCaps.includes('review') ? ['review'] : []),
          ...(tier !== 'none' ? ['github'] : []),
          ...(selectedCaps.includes('actions_rerun') ? ['actions_rerun'] : []),
          ...(selectedCaps.includes('workflow_dispatch') ? ['workflow_dispatch'] : []),
          ...(selectedCaps.includes('board_data') ? ['board_data'] : []),
        ];
        const builtFilters = buildCurrentFilters(ev);
        const trimmedFilterScript = scriptIn.value.trim();

        const wdPolicy = selectedCaps.includes('workflow_dispatch')
          ? {
              allowed_workflows: parseCsv(wdWfIn.value),
              ...(parseCsv(wdRefIn.value).length ? { allowed_refs: parseCsv(wdRefIn.value) } : {}),
              max_dispatches: Math.max(1, Number(wdMaxIn.value) || 3),
            }
          : undefined;
        const bdRuleIds = selectedCaps.includes('board_data') ? parseCsv(bdRulesIn.value) : undefined;

        const args = {
          ...(editing.id ? { id: editing.id, revision: editing.revision } : { actor_id: 'auto', owner_id: 'self', maintainer_id: 'self' }),
          name: nameIn.value.trim(),
          enabled: enabledCb.checked,
          event: ev,
          action_mode: mode,
          permissions,
          filters: builtFilters,
          filter_script: trimmedFilterScript ? scriptIn.value : null,
          max_script_error_escalations_per_day: Math.max(1, Math.min(20, Number(scriptErrCapIn.value) || 5)),
          guardrails: {
            exclude_bot_dispatched: excludeBotCb.checked,
            cooldown_ms: Math.max(0, Number(cooldownIn.value) || 0),
            max_runs_per_day: Math.max(1, Number(budgetIn.value) || 20),
            concurrency: Math.max(1, Number(concIn.value) || 1),
            overlap_policy: overlapSel.value,
          },
        };

        if (mode === 'task') {
          const prTargetMode = ev !== 'board_data.uploaded' && targetModeSel.value === 'pull_request';
          args.task = {
            instruction: instIn.value.trim(),
            ...(prTargetMode
              ? { target_mode: 'pull_request' }
              : (targetBranchIn.value.trim() ? { target_branch: targetBranchIn.value.trim() } : {})),
            writes: syncedWrites,
            ...(wdPolicy ? { workflow_dispatch_policy: wdPolicy } : {}),
            ...(bdRuleIds ? { board_data_rule_ids: bdRuleIds } : {}),
          };
        } else if (mode === 'script') {
          args.script = {
            code: actionScriptIn.value,
            fallback_role: fallbackRoleIn.value.trim() || 'dev',
            self_heal_mode: selfHealSel.value,
            max_auto_heals_per_day: Math.max(1, Math.min(10, Number(maxAutoHealsIn.value) || 3)),
            ...(wdPolicy ? { workflow_dispatch_policy: wdPolicy } : {}),
            ...(bdRuleIds ? { board_data_rule_ids: bdRuleIds } : {}),
          };
        } else if (mode === 'dispatch_ai') {
          args.dispatch_ai = dispatchInstIn.value.trim() ? { instruction: dispatchInstIn.value.trim() } : {};
        }

        void command('event_trigger.save', args, triggersData?.revision);
      };

      form.append(
        wrap('规则名称', nameIn),
        wrap('触发事件类型', eventSel),
        eventPreflightWarn,
        actionModeSel,
        wrap('启用该触发器', enabledCb),
        wfRow,
        jobRow,
        trigEvRow,
        statusGroup,
        checkRunRow,
        branchRow,
        conclRow,
        boardEvGroup,
        scheduleFold('筛选脚本与试跑', scriptSection),
        scheduleFold('防重复与运行限制',
          wrap('排除本平台任务发起的 workflow_dispatch（防自递归，不拦截定时兜底补触发）', excludeBotCb),
          wrap('冷却时间（毫秒）', cooldownIn),
          wrap('每日最多触发次数', budgetIn),
          wrap('单规则最大并发任务数', concIn),
          overlapSel),
        taskGroup,
        actionScriptSection,
        dispatchGroup,
        permFold,
        errNote,
        (() => { const a = element('div', '', 'schedule-footer'); a.append(cancelBtn, saveBtn); return a; })(),
      );
      scheduleDrawer(host, caption, form, { discard:true, close: () => { editing = null; draw(); } })();
    }

    if (runs.length) {
      recBox.append(element('h4', `最近事件触发记录（近 ${runs.length} 条）`));
      for (const run of runs.slice(0, 12)) {
        const line = element('p', '', 'muted');
        const label = eventTriggerRunStatusLabels[run.status] || run.status;
        const linePart = run.script_error_line != null ? ` · 第 ${run.script_error_line} 行` : '';
        const scriptPart = run.script_outcome
          ? ` · 脚本:${run.script_outcome}`
          : run.script_decision
            ? ` · 脚本:${run.script_decision}`
            : '';
        line.append(
          `${run.created_at ? timestamp(run.created_at) : ''} · ${run.event_type} · ${label}${scriptPart}${linePart}`,
          run.reason ? `（${run.reason}）` : '',
        );
        if (run.task_id) {
          line.append(' · ', consoleLink(`#/tasks/${encodeURIComponent(run.task_id)}`, `查看任务 ${run.task_id.slice(0, 8)}`));
        }
        recBox.append(line);
      }
    } else recBox.append(note('暂无事件触发记录。'));
  };

  void load();
  return { reload: load };
}
