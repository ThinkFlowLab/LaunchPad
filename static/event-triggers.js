// Project Event-Triggered AI Tasks editor & run ledger rendered inside #/projects/:id/schedules.
// Manages workflow_run / workflow_job / board_data.uploaded triggers via /api/management.

const eventTriggerTypeLabels = {
  workflow_run: 'GitHub Actions Workflow 完成（workflow_run）',
  workflow_job: 'GitHub Actions Job 完成（workflow_job）',
  'board_data.uploaded': '公开看板数据写入（board_data.uploaded）',
};

const eventTriggerRunStatusLabels = {
  created: '已创建任务',
  skipped_script: '脚本已忽略',
  skipped_script_error_folded: '脚本同错已折叠跳过',
  skipped_script_error_circuit_open: '脚本报错超限已熔断跳过',
  skipped_bot_dispatched: '已防递归跳过（AI 自身触发）',
  skipped_cooldown: '冷却期跳过',
  skipped_budget: '每日预算耗尽跳过',
  skipped_overlap: '并发重叠跳过',
  skipped_disabled: '项目已停用跳过',
  skipped_auth: '服务身份授权异常跳过',
  skipped_no_pr: '未关联 PR 跳过',
};

const EVENT_TRIGGER_SCRIPT_MAX_BYTES = 16384;

const eventTriggerScriptDecisionLabels = {
  match: ['脚本命中', 'et-decision-match'],
  ignore: ['脚本忽略', 'et-decision-ignore'],
  unknown: ['脚本未知（交 AI 诊断）', 'et-decision-unknown'],
  error: ['脚本报错', 'et-decision-error'],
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
  return String(ev || 'workflow_run.completed');
}

function eventTriggerSchemaFieldType(def) {
  if (!def || typeof def !== 'object') return 'any';
  if (Array.isArray(def.enum) && def.enum.length) return def.enum.map(v => JSON.stringify(v)).join(' | ');
  if (Array.isArray(def.type)) return def.type.join(' | ');
  if (def.type === 'array') return (def.items ? eventTriggerSchemaFieldType(def.items) : 'any') + '[]';
  return String(def.type || 'any');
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
          ...(spec.filter_script ? [element('span', '筛选脚本', 'badge')] : []),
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
          spec.filter_script ? `脚本错误日限: ${spec.max_script_error_escalations_per_day ?? 5}` : '',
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
          const linePart = lr.script_error_line != null ? ` · 第 ${lr.script_error_line} 行` : '';
          const scriptPart = lr.script_decision ? ` · 脚本:${lr.script_decision}` : '';
          row.append(element('p', `最近记录：${label}${scriptPart}${linePart}${lr.reason ? `（${lr.reason}）` : ''} · ${lr.created_at ? timestamp(lr.created_at) : ''}`, 'muted'));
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

      // Optional executable JS filter script (QuickJS WASM sandbox, 4-state ignore/match/unknown/error)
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
      eventSel.onchange = () => {
        syncVisibility();
        if (schemaFold.open) void loadTriggerSchema();
      };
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
        const filters = buildCurrentFilters(ev);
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
        const trimmedScript = scriptIn.value.trim();
        const args = {
          ...(editing.id ? { id: editing.id, revision: editing.revision } : { actor_id: 'auto', owner_id: 'self', maintainer_id: 'self' }),
          name: nameIn.value.trim(),
          enabled: enabledCb.checked,
          event: ev,
          filters,
          filter_script: trimmedScript ? scriptIn.value : null,
          max_script_error_escalations_per_day: Math.max(1, Math.min(20, Number(scriptErrCapIn.value) || 5)),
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
        scriptSection,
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
        const linePart = run.script_error_line != null ? ` · 第 ${run.script_error_line} 行` : '';
        const scriptPart = run.script_decision ? ` · 脚本:${run.script_decision}` : '';
        line.append(
          `${run.created_at ? timestamp(run.created_at) : ''} · ${run.event_type} · ${label}${scriptPart}${linePart}`,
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
