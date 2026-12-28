// Project Management Board Report Editor (shared between Project Settings → 公开看板 & Visual Board Editor #management).
// Manages project-level Roadmap milestones, per-period reports (health status, executive summary, weekly plan,
// next week plan, highlights, and 0..N generic full-width custom_sections), and one-click rollover from last period.

const BOARD_REPORT_HEALTH_OPTIONS = [
  ['on_track', '整体正常推进'],
  ['at_risk', '存在风险'],
  ['attention', '需重点关注'],
];

const BOARD_REPORT_ROADMAP_STATUS_OPTIONS = [
  ['done', '已完成'],
  ['on_track', '按计划'],
  ['at_risk', '有风险'],
  ['delayed', '延期'],
  ['not_started', '未开始'],
];

const BOARD_REPORT_WEEKLY_STATUS_OPTIONS = [
  ['done', '已完成'],
  ['in_progress', '进行中'],
  ['at_risk', '有风险'],
  ['blocked', '已阻塞'],
  ['not_started', '未开始'],
];

const BOARD_REPORT_TONE_OPTIONS = [
  ['good', '绿（正向/完成）'],
  ['info', '蓝（推进中）'],
  ['warn', '黄（关注/风险）'],
  ['bad', '红（异常/阻塞）'],
  ['neutral', '灰（中性）'],
];

const BOARD_REPORT_ERROR_HINTS = {
  board_report_revision_conflict: '汇报内容已被其他人更新（版本冲突），请先刷新读取最新版本后再保存。',
  expected_revision_required: '缺少版本号，请刷新后重试。',
  board_report_secret_blocked: '内容未通过公开看板安全扫描（检测到凭据、私钥或云预签名 URL），已拦截保存。请移除敏感信息后重试。',
  board_report_too_large: '本期汇报内容总大小超过 256 KiB 上限，请精简后再保存。',
  board_report_period_limit_reached: '单仓最多保留 104 期历史周报，请先删除旧周期后再新增。',
  board_report_period_exists: '目标周期已存在，请切换至该周期编辑或更换新周期标识。',
  board_report_not_found: '指定汇报周期不存在或已被删除。',
  board_report_source_not_found: '结转来源周期不存在，请刷新后重新选择。',
  invalid_board_report_period_key: '周期标识格式无效：建议使用 ISO 周（如 2026-W52）或 2–24 位字母/数字/连字符。',
  invalid_board_report_url: '链接格式无效：仅支持 http:// 或 https:// 公开链接。',
  invalid_board_report_field: '存在格式无效或超长的字段，请检查输入内容后重试。',
  invalid_board_report_roadmap: 'Roadmap 里程碑条目格式无效或超过 50 条上限。',
  invalid_board_report_rollover_source: '结转来源周期不能与目标周期相同。',
  capability_forbidden: '只有具备项目配置权限的管理员才能编辑项目管理汇报。',
};

function projectBoardReportErrorMessage(err) {
  const code = err?.code || '';
  if (Object.hasOwn(BOARD_REPORT_ERROR_HINTS, code)) return BOARD_REPORT_ERROR_HINTS[code];
  return typeof readErrorText === 'function' ? readErrorText(err) : String(err?.message || err);
}

/** Computes ISO week key & human-readable date span (e.g. { periodKey: '2026-W52', periodLabel: '12/21 – 12/27' }). */
function defaultIsoWeekPeriod(now = new Date()) {
  const utc = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
  const dayNum = utc.getUTCDay() || 7;
  const monday = new Date(utc);
  monday.setUTCDate(utc.getUTCDate() - dayNum + 1);
  const sunday = new Date(monday);
  sunday.setUTCDate(monday.getUTCDate() + 6);
  const thursday = new Date(monday);
  thursday.setUTCDate(monday.getUTCDate() + 3);
  const yearStart = new Date(Date.UTC(thursday.getUTCFullYear(), 0, 1));
  const weekNo = Math.ceil((((thursday - yearStart) / 86400000) + 1) / 7);
  const periodKey = `${thursday.getUTCFullYear()}-W${String(weekNo).padStart(2, '0')}`;
  const fmt = d => `${d.getUTCMonth() + 1}/${d.getUTCDate()}`;
  return { periodKey, periodLabel: `${fmt(monday)} – ${fmt(sunday)}` };
}

function parseBoardReportNumberList(text) {
  const out = [];
  const seen = new Set();
  for (const raw of String(text || '').split(/[\s,，;；#]+/)) {
    const clean = raw.trim();
    if (!clean || !/^\d+$/.test(clean)) continue;
    const num = Number(clean);
    if (!Number.isSafeInteger(num) || num < 1 || seen.has(num)) continue;
    seen.add(num);
    out.push(num);
    if (out.length >= 10) break;
  }
  return out;
}

function parseBoardReportRefs(text) {
  const out = [];
  const seen = new Set();
  for (const raw of String(text || '').split(/[\s,，;；]+/)) {
    const clean = raw.trim();
    if (!clean || seen.has(clean)) continue;
    seen.add(clean);
    out.push(clean);
    if (out.length >= 10) break;
  }
  return out;
}

function makeSelect(name, options, selectedValue, disabled = false) {
  const sel = document.createElement('select');
  sel.name = name;
  sel.disabled = disabled;
  for (const [val, lbl] of options) {
    const opt = document.createElement('option');
    opt.value = val;
    opt.textContent = lbl;
    if (val === selectedValue) opt.selected = true;
    sel.append(opt);
  }
  return sel;
}

function projectBoardReportSection({
  repoId,
  board = null,
  canConfigure = false,
  live = () => true,
  compact = false,
  onSaved = null,
}) {
  const id = String(repoId);
  const host = element('section', '', 'board-report-editor' + (compact ? ' is-compact' : ' card'));
  host.dataset.testid = compact ? 'board-editor-report-panel' : 'project-board-report-card';

  const st = {
    loading: true,
    loadError: null,
    canConfigure: Boolean(canConfigure),
    boardUrl: board?.url ? `${board.url}#management` : null,
    settings: null,
    periods: [],
    selectedPeriodKey: '',
    isDraftNewPeriod: false,
    periodDraft: null,
    roadmapDraft: [],
    showRoadmap: true,
    savingPeriod: false,
    savingRoadmap: false,
    rollingOver: false,
    deletingPeriod: false,
    periodFlash: '',
    periodError: '',
    roadmapFlash: '',
    roadmapError: '',
    activeSubtab: 'period', // 'period' | 'roadmap' (used in compact mode to keep editing crisp)
  };
  let loadSeq = 0;

  function blankPeriodDraft(periodKey, periodLabel = '') {
    return {
      period_key: periodKey,
      period_label: periodLabel,
      health_status: 'on_track',
      executive_summary: '',
      highlights: { prs: [], issues: [] },
      weekly_plan: [],
      next_week_plan: [],
      custom_sections: [],
      revision: 0,
    };
  }

  function clonePeriodToDraft(rep) {
    return {
      period_key: rep.period_key,
      period_label: rep.period_label || '',
      health_status: rep.health_status || 'on_track',
      executive_summary: rep.executive_summary || '',
      highlights: {
        prs: Array.isArray(rep.highlights?.prs) ? [...rep.highlights.prs] : [],
        issues: Array.isArray(rep.highlights?.issues) ? [...rep.highlights.issues] : [],
      },
      weekly_plan: (rep.weekly_plan || []).map(it => ({ ...it, refs: [...(it.refs || [])] })),
      next_week_plan: (rep.next_week_plan || []).map(it => ({ ...it })),
      custom_sections: (rep.custom_sections || []).map(sec => ({
        ...sec,
        badges: (sec.badges || []).map(b => ({ ...b })),
        items: (sec.items || []).map(it => ({ ...it })),
      })),
      revision: Number(rep.revision || 1),
    };
  }

  async function load(requestedPeriod = '', opts = {}) {
    const seq = ++loadSeq;
    st.loading = !st.settings || Boolean(opts.showLoading);
    st.loadError = null;
    if (st.loading) render();
    try {
      const qs = requestedPeriod ? `?period=${encodeURIComponent(requestedPeriod)}` : '';
      const data = await api(`/api/repositories/${encodeURIComponent(id)}/board/reports${qs}`);
      if (!live() || seq !== loadSeq) return;
      st.loading = false;
      st.canConfigure = data.can_configure === true;
      st.boardUrl = data.board_url || st.boardUrl;
      st.settings = data.settings || { roadmap: [], defaults: {}, revision: 1 };
      st.roadmapDraft = (st.settings.roadmap || []).map(m => ({ ...m }));
      st.showRoadmap = st.settings.defaults?.show_roadmap !== false;
      st.periods = Array.isArray(data.periods) ? data.periods : [];
      if (data.report) {
        st.selectedPeriodKey = data.report.period_key;
        st.isDraftNewPeriod = false;
        st.periodDraft = clonePeriodToDraft(data.report);
      } else {
        const def = defaultIsoWeekPeriod();
        st.selectedPeriodKey = def.periodKey;
        st.isDraftNewPeriod = true;
        st.periodDraft = blankPeriodDraft(def.periodKey, def.periodLabel);
      }
      if (opts.periodFlash !== undefined) st.periodFlash = opts.periodFlash;
      if (opts.roadmapFlash !== undefined) st.roadmapFlash = opts.roadmapFlash;
      st.periodError = '';
      st.roadmapError = '';
      render();
    } catch (err) {
      if (!live() || seq !== loadSeq) return;
      st.loading = false;
      st.loadError = err;
      render();
    }
  }

  async function saveCurrentPeriod() {
    if (!st.canConfigure || st.savingPeriod || !st.periodDraft) return;
    const key = String(st.periodDraft.period_key || '').trim();
    if (!key) {
      st.periodError = '请填写汇报周期标识（例如 2026-W52）。';
      render();
      return;
    }
    for (let i = 0; i < st.periodDraft.weekly_plan.length; i++) {
      if (!String(st.periodDraft.weekly_plan[i].title || '').trim()) {
        st.periodError = `本周计划第 ${i + 1} 项标题不能为空。`;
        render();
        return;
      }
    }
    for (let i = 0; i < st.periodDraft.next_week_plan.length; i++) {
      if (!String(st.periodDraft.next_week_plan[i].title || '').trim()) {
        st.periodError = `下周计划第 ${i + 1} 项标题不能为空。`;
        render();
        return;
      }
    }
    for (let i = 0; i < st.periodDraft.custom_sections.length; i++) {
      const sec = st.periodDraft.custom_sections[i];
      if (!String(sec.title || '').trim()) {
        st.periodError = `扩展板块 #${i + 1} 的标题不能为空。`;
        render();
        return;
      }
      for (let j = 0; j < (sec.items || []).length; j++) {
        if (!String(sec.items[j].title || '').trim()) {
          st.periodError = `板块「${sec.title}」第 ${j + 1} 条标题不能为空。`;
          render();
          return;
        }
      }
    }

    st.savingPeriod = true;
    st.periodError = '';
    st.periodFlash = '';
    render();
    try {
      const payload = {
        expected_revision: st.isDraftNewPeriod ? 0 : (st.periodDraft.revision || 1),
        period_label: st.periodDraft.period_label || '',
        health_status: st.periodDraft.health_status || 'on_track',
        executive_summary: st.periodDraft.executive_summary || '',
        highlights: {
          prs: st.periodDraft.highlights?.prs || [],
          issues: st.periodDraft.highlights?.issues || [],
        },
        weekly_plan: st.periodDraft.weekly_plan.map(it => ({
          ...(it.id ? { id: it.id } : {}),
          title: String(it.title || '').trim(),
          status: it.status || 'in_progress',
          progress: Math.max(0, Math.min(100, Math.round(Number(it.progress) || 0))),
          note: String(it.note || '').trim(),
          refs: Array.isArray(it.refs) ? it.refs : [],
        })),
        next_week_plan: st.periodDraft.next_week_plan.map(it => ({
          ...(it.id ? { id: it.id } : {}),
          title: String(it.title || '').trim(),
          target: String(it.target || '').trim(),
          owner: String(it.owner || '').trim(),
        })),
        custom_sections: st.periodDraft.custom_sections.map(sec => ({
          ...(sec.id ? { id: sec.id } : {}),
          title: String(sec.title || '').trim(),
          subtitle: String(sec.subtitle || '').trim(),
          enabled: sec.enabled !== false,
          layout: sec.layout === 'markdown' ? 'markdown' : 'items',
          badges: (sec.badges || []).filter(b => String(b.text || '').trim()).map(b => ({
            text: String(b.text).trim(),
            tone: b.tone || 'neutral',
          })),
          items: (sec.items || []).map(it => ({
            ...(it.id ? { id: it.id } : {}),
            title: String(it.title || '').trim(),
            status_label: String(it.status_label || '').trim(),
            tone: it.tone || 'neutral',
            detail: String(it.detail || '').trim(),
            owner: String(it.owner || '').trim(),
            url: String(it.url || '').trim() || null,
          })),
          markdown: String(sec.markdown || '').trim(),
        })),
      };
      await api(`/api/repositories/${encodeURIComponent(id)}/board/reports/${encodeURIComponent(key)}`, 'PUT', payload);
      if (!live()) return;
      st.savingPeriod = false;
      await load(key, { periodFlash: `已保存 ${key} 周期汇报，公开看板已即时生效。` });
      if (typeof onSaved === 'function') onSaved();
    } catch (err) {
      if (!live()) return;
      st.savingPeriod = false;
      st.periodError = projectBoardReportErrorMessage(err);
      render();
    }
  }

  async function saveRoadmap() {
    if (!st.canConfigure || st.savingRoadmap) return;
    for (let i = 0; i < st.roadmapDraft.length; i++) {
      if (!String(st.roadmapDraft[i].title || '').trim()) {
        st.roadmapError = `Roadmap 第 ${i + 1} 项里程碑标题不能为空。`;
        render();
        return;
      }
    }
    st.savingRoadmap = true;
    st.roadmapError = '';
    st.roadmapFlash = '';
    render();
    try {
      await api(`/api/repositories/${encodeURIComponent(id)}/board/reports/roadmap`, 'PUT', {
        expected_revision: st.settings?.revision || 1,
        defaults: { show_roadmap: Boolean(st.showRoadmap) },
        roadmap: st.roadmapDraft.map(m => ({
          ...(m.id ? { id: m.id } : {}),
          title: String(m.title || '').trim(),
          target_date: String(m.target_date || '').trim(),
          status: m.status || 'on_track',
          progress: Math.max(0, Math.min(100, Math.round(Number(m.progress) || 0))),
          summary: String(m.summary || '').trim(),
        })),
      });
      if (!live()) return;
      st.savingRoadmap = false;
      await load(st.isDraftNewPeriod ? '' : st.selectedPeriodKey, { roadmapFlash: 'Roadmap 里程碑已保存，公开看板已即时生效。' });
      if (typeof onSaved === 'function') onSaved();
    } catch (err) {
      if (!live()) return;
      st.savingRoadmap = false;
      st.roadmapError = projectBoardReportErrorMessage(err);
      render();
    }
  }

  async function rolloverFromPrevious() {
    if (!st.canConfigure || st.rollingOver) return;
    const def = defaultIsoWeekPeriod();
    const targetKey = st.isDraftNewPeriod
      ? String(st.periodDraft?.period_key || def.periodKey).trim()
      : def.periodKey;
    const targetLabel = st.isDraftNewPeriod
      ? String(st.periodDraft?.period_label || def.periodLabel).trim()
      : def.periodLabel;
    const sourceKey = st.periods.find(p => p.period_key !== targetKey)?.period_key || null;
    if (!sourceKey) {
      st.periodError = '尚未找到可用于结转的上一期周报，请先保存至少一期周报。';
      render();
      return;
    }
    const existsTarget = st.periods.some(p => p.period_key === targetKey);
    if (existsTarget) {
      const ok = await askConfirm({
        title: `覆盖 ${targetKey} 并从 ${sourceKey} 结转？`,
        body: [
          `目标周期 ${targetKey} 已经存在。继续结转将用 ${sourceKey} 的「下周计划」生成本期「本周计划」，并沿用其扩展板块结构。`,
        ],
        action: '确认结转覆盖',
      });
      if (!ok) return;
    }
    st.rollingOver = true;
    st.periodError = '';
    st.periodFlash = '';
    render();
    try {
      const res = await api(
        `/api/repositories/${encodeURIComponent(id)}/board/reports/${encodeURIComponent(targetKey)}/rollover`,
        'POST',
        {
          source_period_key: sourceKey,
          period_label: targetLabel,
          overwrite: existsTarget,
        },
      );
      if (!live()) return;
      st.rollingOver = false;
      await load(targetKey, {
        periodFlash: `已从 ${res.source_period_key || sourceKey} 结转至 ${targetKey}（带入 ${res.carried_items ?? 0} 项本周计划与 ${res.carried_sections ?? 0} 个板块）。`,
      });
      if (typeof onSaved === 'function') onSaved();
    } catch (err) {
      if (!live()) return;
      st.rollingOver = false;
      st.periodError = projectBoardReportErrorMessage(err);
      render();
    }
  }

  async function deleteCurrentPeriod() {
    if (!st.canConfigure || st.deletingPeriod || st.isDraftNewPeriod || !st.selectedPeriodKey) return;
    const key = st.selectedPeriodKey;
    if (!await askConfirm({
      title: `删除 ${key} 周期汇报？`,
      body: ['删除后将立即从公开看板「项目管理」页签移除该期归档，且无法恢复。'],
      action: '删除该期汇报',
      destructive: true,
    })) return;
    st.deletingPeriod = true;
    st.periodError = '';
    st.periodFlash = '';
    render();
    try {
      await api(`/api/repositories/${encodeURIComponent(id)}/board/reports/${encodeURIComponent(key)}`, 'DELETE', {});
      if (!live()) return;
      st.deletingPeriod = false;
      await load('', { periodFlash: `已删除周期 ${key} 的汇报归档。` });
      if (typeof onSaved === 'function') onSaved();
    } catch (err) {
      if (!live()) return;
      st.deletingPeriod = false;
      st.periodError = projectBoardReportErrorMessage(err);
      render();
    }
  }

  function buildRoadmapEditor() {
    const wrap = element('div', '', 'board-report-panel');
    wrap.dataset.testid = 'board-report-roadmap-section';
    const disabled = !st.canConfigure || st.savingRoadmap;

    const head = element('div', '', 'board-report-subhead');
    head.append(element(compact ? 'h3' : 'h3', 'Roadmap 里程碑（跨周延续）'));
    const showWrap = checkbox('report_show_roadmap', st.showRoadmap, '在「项目管理」页签展示 Roadmap');
    const showChk = showWrap.querySelector('input');
    showChk.disabled = disabled;
    showChk.addEventListener('change', () => { st.showRoadmap = showChk.checked; });
    head.append(showWrap);
    wrap.append(head);

    const list = element('div', '', 'board-report-list');
    if (!st.roadmapDraft.length) {
      list.append(note('尚未添加里程碑。点击下方「+ 添加里程碑」维护项目阶段目标。'));
    } else {
      st.roadmapDraft.forEach((m, idx) => {
        const row = element('div', '', 'board-report-row-card');
        row.dataset.roadmapIndex = String(idx);

        const titleInp = input(`rm_title_${idx}`, m.title || '', { maxLength: 160, placeholder: '例如：M1 · 统一调度引擎重构' });
        titleInp.disabled = disabled;
        titleInp.addEventListener('input', () => { m.title = titleInp.value; });

        const dateInp = input(`rm_date_${idx}`, m.target_date || '', { maxLength: 40, placeholder: '例如：2027-01 上旬' });
        dateInp.disabled = disabled;
        dateInp.addEventListener('input', () => { m.target_date = dateInp.value; });

        const statusSel = makeSelect(`rm_status_${idx}`, BOARD_REPORT_ROADMAP_STATUS_OPTIONS, m.status || 'on_track', disabled);
        statusSel.addEventListener('change', () => {
          m.status = statusSel.value;
          if (m.status === 'done' && Number(m.progress) < 100) {
            m.progress = 100;
            progInp.value = '100';
          }
        });

        const progInp = input(`rm_prog_${idx}`, String(m.progress ?? 0), { type: 'number', min: 0, max: 100, step: 5 });
        progInp.disabled = disabled;
        progInp.addEventListener('input', () => { m.progress = Number(progInp.value) || 0; });

        const sumInp = input(`rm_summary_${idx}`, m.summary || '', { maxLength: 1000, placeholder: '关键进展、风险或验证说明' });
        sumInp.disabled = disabled;
        sumInp.addEventListener('input', () => { m.summary = sumInp.value; });

        const gridTop = element('div', '', 'board-report-grid-4');
        gridTop.append(
          field(`里程碑 #${idx + 1}`, titleInp),
          field('目标时间', dateInp),
          field('状态', statusSel),
          field('进度 (%)', progInp),
        );

        const rowActs = element('div', '', 'board-report-row-actions');
        if (st.canConfigure) {
          const upBtn = button('上移', () => {
            if (idx <= 0) return;
            [st.roadmapDraft[idx - 1], st.roadmapDraft[idx]] = [st.roadmapDraft[idx], st.roadmapDraft[idx - 1]];
            render();
          }, 'quiet');
          upBtn.disabled = disabled || idx === 0;
          const downBtn = button('下移', () => {
            if (idx >= st.roadmapDraft.length - 1) return;
            [st.roadmapDraft[idx], st.roadmapDraft[idx + 1]] = [st.roadmapDraft[idx + 1], st.roadmapDraft[idx]];
            render();
          }, 'quiet');
          downBtn.disabled = disabled || idx === st.roadmapDraft.length - 1;
          const delBtn = button('删除', () => {
            st.roadmapDraft.splice(idx, 1);
            render();
          }, 'quiet destructive');
          delBtn.disabled = disabled;
          rowActs.append(upBtn, downBtn, delBtn);
        }

        row.append(gridTop, field('关键进展与说明', sumInp), rowActs);
        list.append(row);
      });
    }
    wrap.append(list);

    if (st.roadmapFlash) {
      const f = element('p', st.roadmapFlash, 'view-success flash');
      f.setAttribute('role', 'status');
      wrap.append(f);
    }
    if (st.roadmapError) {
      const e = element('p', st.roadmapError, 'view-error');
      e.setAttribute('role', 'alert');
      wrap.append(e);
    }

    if (st.canConfigure) {
      const acts = element('div', '', 'actions');
      const addBtn = button('+ 添加里程碑', () => {
        st.roadmapDraft.push({ title: '', target_date: '', status: 'on_track', progress: 0, summary: '' });
        render();
      }, 'quiet');
      addBtn.disabled = disabled || st.roadmapDraft.length >= 50;
      addBtn.dataset.testid = 'board-report-add-roadmap';

      const saveBtn = button(st.savingRoadmap ? '保存中…' : '保存 Roadmap', () => { void saveRoadmap(); }, 'btn-primary');
      saveBtn.disabled = disabled;
      saveBtn.dataset.testid = 'board-report-save-roadmap';
      acts.append(addBtn, saveBtn);
      wrap.append(acts);
    }

    return wrap;
  }

  function buildPeriodEditor() {
    const wrap = element('div', '', 'board-report-panel');
    wrap.dataset.testid = 'board-report-period-section';
    const d = st.periodDraft;
    if (!d) return wrap;
    const disabled = !st.canConfigure || st.savingPeriod || st.rollingOver || st.deletingPeriod;

    // Period switcher & toolbar
    const bar = element('div', '', 'board-report-toolbar');
    const leftBar = element('div', '', 'board-report-toolbar-group');

    const periodSel = document.createElement('select');
    periodSel.name = 'board_report_period_select';
    periodSel.setAttribute('aria-label', '选择已保存的汇报周期');
    periodSel.dataset.testid = 'board-report-period-select';
    if (st.isDraftNewPeriod) {
      const draftOpt = document.createElement('option');
      draftOpt.value = '__new__';
      draftOpt.textContent = `新建周期：${d.period_key || '未命名'}`;
      draftOpt.selected = true;
      periodSel.append(draftOpt);
    }
    for (const p of st.periods) {
      const opt = document.createElement('option');
      opt.value = p.period_key;
      opt.textContent = p.period_label ? `${p.period_key}（${p.period_label}）` : p.period_key;
      if (!st.isDraftNewPeriod && p.period_key === st.selectedPeriodKey) opt.selected = true;
      periodSel.append(opt);
    }
    if (!st.periods.length && !st.isDraftNewPeriod) {
      const emptyOpt = document.createElement('option');
      emptyOpt.value = '__new__';
      emptyOpt.textContent = '暂无已保存周期';
      periodSel.append(emptyOpt);
    }
    periodSel.addEventListener('change', () => {
      if (periodSel.value && periodSel.value !== '__new__') {
        void load(periodSel.value, { periodFlash: '' });
      }
    });
    leftBar.append(periodSel);

    if (st.canConfigure) {
      const newBtn = button('+ 新建周期', () => {
        const def = defaultIsoWeekPeriod();
        let key = def.periodKey;
        if (st.periods.some(p => p.period_key === key)) {
          const nextWeek = new Date(Date.now() + 7 * 86400000);
          key = defaultIsoWeekPeriod(nextWeek).periodKey;
        }
        st.isDraftNewPeriod = true;
        st.selectedPeriodKey = key;
        st.periodDraft = blankPeriodDraft(key, def.periodLabel);
        st.periodFlash = '';
        st.periodError = '';
        render();
      }, 'quiet');
      newBtn.disabled = disabled;
      newBtn.dataset.testid = 'board-report-new-period';

      const rollBtn = button(st.rollingOver ? '结转中…' : '从上周结转本周', () => { void rolloverFromPrevious(); }, 'btn-secondary');
      rollBtn.disabled = disabled || !st.periods.length;
      rollBtn.title = st.periods.length
        ? '把上一期的「下周计划」转为本期「本周计划」，并沿用扩展板块结构'
        : '请先保存至少一期周报后再使用结转功能';
      rollBtn.dataset.testid = 'board-report-rollover-btn';
      leftBar.append(newBtn, rollBtn);

      if (!st.isDraftNewPeriod && st.periods.length) {
        const delPeriodBtn = button(st.deletingPeriod ? '删除中…' : '删除本期', () => { void deleteCurrentPeriod(); }, 'quiet destructive');
        delPeriodBtn.disabled = disabled;
        delPeriodBtn.dataset.testid = 'board-report-delete-period';
        leftBar.append(delPeriodBtn);
      }
    }

    bar.append(leftBar);
    wrap.append(bar);

    // Core period metadata
    const keyInp = input('period_key', d.period_key || '', {
      maxLength: 24,
      placeholder: '例如 2026-W52',
    });
    keyInp.disabled = disabled || !st.isDraftNewPeriod;
    keyInp.dataset.testid = 'board-report-period-key';
    keyInp.addEventListener('input', () => { d.period_key = keyInp.value; });

    const labelInp = input('period_label', d.period_label || '', {
      maxLength: 64,
      placeholder: '例如 12/21 – 12/27',
    });
    labelInp.disabled = disabled;
    labelInp.dataset.testid = 'board-report-period-label';
    labelInp.addEventListener('input', () => { d.period_label = labelInp.value; });

    const healthSel = makeSelect('health_status', BOARD_REPORT_HEALTH_OPTIONS, d.health_status || 'on_track', disabled);
    healthSel.dataset.testid = 'board-report-health-status';
    healthSel.addEventListener('change', () => { d.health_status = healthSel.value; });

    const metaGrid = element('div', '', 'board-report-grid-3');
    metaGrid.append(
      field('周期标识', keyInp),
      field('日期范围标签', labelInp),
      field('本期整体状态', healthSel),
    );
    wrap.append(metaGrid);

    const execTa = document.createElement('textarea');
    execTa.name = 'executive_summary';
    execTa.rows = 2;
    execTa.maxLength = 2000;
    execTa.disabled = disabled;
    execTa.placeholder = '1–2 句核心进展、关键风险与下阶段焦点…';
    execTa.value = d.executive_summary || '';
    execTa.dataset.testid = 'board-report-exec-summary';
    execTa.addEventListener('input', () => { d.executive_summary = execTa.value; });
    wrap.append(field('本期总评', execTa));

    const hlPrInp = input('highlights_prs', (d.highlights?.prs || []).join(', '), {
      placeholder: '可选，逗号分隔 PR 编号（如 412, 408），留空自动取最新合入',
    });
    hlPrInp.disabled = disabled;
    hlPrInp.addEventListener('input', () => {
      d.highlights = { ...(d.highlights || {}), prs: parseBoardReportNumberList(hlPrInp.value) };
    });
    const hlIssInp = input('highlights_issues', (d.highlights?.issues || []).join(', '), {
      placeholder: '可选，逗号分隔 Issue 编号（如 399, 395），留空自动取最新活跃',
    });
    hlIssInp.disabled = disabled;
    hlIssInp.addEventListener('input', () => {
      d.highlights = { ...(d.highlights || {}), issues: parseBoardReportNumberList(hlIssInp.value) };
    });
    const hlGrid = element('div', '', 'board-report-grid-2');
    hlGrid.append(field('置顶重点 PR 编号（可选）', hlPrInp), field('置顶重点 Issue 编号（可选）', hlIssInp));
    wrap.append(hlGrid);

    // Weekly plan items
    const weeklySec = element('div', '', 'board-report-subblock');
    weeklySec.append(element('h4', `本周计划与完成情况（${d.weekly_plan.length}）`));
    const weeklyList = element('div', '', 'board-report-list');
    d.weekly_plan.forEach((item, idx) => {
      const row = element('div', '', 'board-report-row-card');
      const tInp = input(`wp_title_${idx}`, item.title || '', { maxLength: 160, placeholder: '本周事项标题' });
      tInp.disabled = disabled;
      tInp.addEventListener('input', () => { item.title = tInp.value; });

      const sSel = makeSelect(`wp_status_${idx}`, BOARD_REPORT_WEEKLY_STATUS_OPTIONS, item.status || 'in_progress', disabled);
      sSel.addEventListener('change', () => {
        item.status = sSel.value;
        if (item.status === 'done' && Number(item.progress) < 100) {
          item.progress = 100;
          pInp.value = '100';
        }
      });

      const pInp = input(`wp_prog_${idx}`, String(item.progress ?? 0), { type: 'number', min: 0, max: 100, step: 5 });
      pInp.disabled = disabled;
      pInp.addEventListener('input', () => { item.progress = Number(pInp.value) || 0; });

      const rInp = input(`wp_refs_${idx}`, (item.refs || []).join(', '), { placeholder: '关联如 #412, v2.4.0-rc1' });
      rInp.disabled = disabled;
      rInp.addEventListener('input', () => { item.refs = parseBoardReportRefs(rInp.value); });

      const nInp = input(`wp_note_${idx}`, item.note || '', { maxLength: 1000, placeholder: '进展或阻塞说明' });
      nInp.disabled = disabled;
      nInp.addEventListener('input', () => { item.note = nInp.value; });

      const g1 = element('div', '', 'board-report-grid-4');
      g1.append(field(`事项 #${idx + 1}`, tInp), field('状态', sSel), field('进度 (%)', pInp), field('关联标签', rInp));
      row.append(g1, field('进展说明', nInp));
      if (st.canConfigure) {
        const ra = element('div', '', 'board-report-row-actions');
        const up = button('上移', () => { if (idx > 0) { [d.weekly_plan[idx - 1], d.weekly_plan[idx]] = [d.weekly_plan[idx], d.weekly_plan[idx - 1]]; render(); } }, 'quiet');
        up.disabled = disabled || idx === 0;
        const dn = button('下移', () => { if (idx < d.weekly_plan.length - 1) { [d.weekly_plan[idx], d.weekly_plan[idx + 1]] = [d.weekly_plan[idx + 1], d.weekly_plan[idx]]; render(); } }, 'quiet');
        dn.disabled = disabled || idx === d.weekly_plan.length - 1;
        const rm = button('删除', () => { d.weekly_plan.splice(idx, 1); render(); }, 'quiet destructive');
        rm.disabled = disabled;
        ra.append(up, dn, rm);
        row.append(ra);
      }
      weeklyList.append(row);
    });
    weeklySec.append(weeklyList);
    if (st.canConfigure) {
      const addWp = button('+ 添加本周计划', () => {
        d.weekly_plan.push({ title: '', status: 'in_progress', progress: 0, note: '', refs: [] });
        render();
      }, 'quiet');
      addWp.disabled = disabled || d.weekly_plan.length >= 50;
      addWp.dataset.testid = 'board-report-add-weekly';
      weeklySec.append(addWp);
    }
    wrap.append(weeklySec);

    // Next week plan items
    const nextSec = element('div', '', 'board-report-subblock');
    nextSec.append(element('h4', `下周计划（${d.next_week_plan.length}）`));
    const nextList = element('div', '', 'board-report-list');
    d.next_week_plan.forEach((item, idx) => {
      const row = element('div', '', 'board-report-row-card');
      const tInp = input(`nw_title_${idx}`, item.title || '', { maxLength: 160, placeholder: '下周重点事项' });
      tInp.disabled = disabled;
      tInp.addEventListener('input', () => { item.title = tInp.value; });

      const tgInp = input(`nw_target_${idx}`, item.target || '', { maxLength: 1000, placeholder: '预期交付目标或验收标准' });
      tgInp.disabled = disabled;
      tgInp.addEventListener('input', () => { item.target = tgInp.value; });

      const owInp = input(`nw_owner_${idx}`, item.owner || '', { maxLength: 64, placeholder: '负责人/小组' });
      owInp.disabled = disabled;
      owInp.addEventListener('input', () => { item.owner = owInp.value; });

      const g = element('div', '', 'board-report-grid-3');
      g.append(field(`下周事项 #${idx + 1}`, tInp), field('预期目标', tgInp), field('负责人', owInp));
      row.append(g);
      if (st.canConfigure) {
        const ra = element('div', '', 'board-report-row-actions');
        const up = button('上移', () => { if (idx > 0) { [d.next_week_plan[idx - 1], d.next_week_plan[idx]] = [d.next_week_plan[idx], d.next_week_plan[idx - 1]]; render(); } }, 'quiet');
        up.disabled = disabled || idx === 0;
        const dn = button('下移', () => { if (idx < d.next_week_plan.length - 1) { [d.next_week_plan[idx], d.next_week_plan[idx + 1]] = [d.next_week_plan[idx + 1], d.next_week_plan[idx]]; render(); } }, 'quiet');
        dn.disabled = disabled || idx === d.next_week_plan.length - 1;
        const rm = button('删除', () => { d.next_week_plan.splice(idx, 1); render(); }, 'quiet destructive');
        rm.disabled = disabled;
        ra.append(up, dn, rm);
        row.append(ra);
      }
      nextList.append(row);
    });
    nextSec.append(nextList);
    if (st.canConfigure) {
      const addNw = button('+ 添加下周计划', () => {
        d.next_week_plan.push({ title: '', target: '', owner: '' });
        render();
      }, 'quiet');
      addNw.disabled = disabled || d.next_week_plan.length >= 50;
      addNw.dataset.testid = 'board-report-add-next-week';
      nextSec.append(addNw);
    }
    wrap.append(nextSec);

    // Generic full-width custom_sections manager (management-only UI; public board shows titles natively with zero "自定义" labels)
    const customSec = element('div', '', 'board-report-subblock');
    customSec.dataset.testid = 'board-report-custom-sections';
    customSec.append(
      element('h4', `可扩展通栏板块（${d.custom_sections.length}）`),
      note('按项目汇报需要自由增删与排序（0–20 个）。每个板块将在公开看板上全宽纵向展示，前台直接呈现您填写的标题与内容，不显示“自定义”等后台管理字样。'),
    );

    const secList = element('div', '', 'board-report-list');
    d.custom_sections.forEach((sec, sIdx) => {
      const cardEl = element('div', '', 'board-report-section-card');
      cardEl.dataset.customSectionIndex = String(sIdx);

      const secTitleInp = input(`cs_title_${sIdx}`, sec.title || '', { maxLength: 160, placeholder: '板块标题（如：生态建设、客户进展、风险协调）' });
      secTitleInp.disabled = disabled;
      secTitleInp.dataset.testid = `board-report-section-title-${sIdx}`;
      secTitleInp.addEventListener('input', () => { sec.title = secTitleInp.value; });

      const secSubInp = input(`cs_sub_${sIdx}`, sec.subtitle || '', { maxLength: 240, placeholder: '可选副标题' });
      secSubInp.disabled = disabled;
      secSubInp.addEventListener('input', () => { sec.subtitle = secSubInp.value; });

      const layoutSel = makeSelect(`cs_layout_${sIdx}`, [
        ['items', '条目列表（通栏结构化行）'],
        ['markdown', 'Markdown 文档与表格（安全子集）'],
      ], sec.layout || 'items', disabled);
      layoutSel.dataset.testid = `board-report-section-layout-${sIdx}`;
      layoutSel.addEventListener('change', () => {
        sec.layout = layoutSel.value;
        render();
      });

      const enabledWrap = checkbox(`cs_enabled_${sIdx}`, sec.enabled !== false, '前台显示');
      const enabledChk = enabledWrap.querySelector('input');
      enabledChk.disabled = disabled;
      enabledChk.addEventListener('change', () => { sec.enabled = enabledChk.checked; });

      const secHeadGrid = element('div', '', 'board-report-grid-3');
      secHeadGrid.append(field(`板块标题 #${sIdx + 1}`, secTitleInp), field('副标题（可选）', secSubInp), field('展示形态', layoutSel));

      const secCtrlRow = element('div', '', 'board-report-row-actions');
      secCtrlRow.append(enabledWrap);
      if (st.canConfigure) {
        const up = button('上移', () => { if (sIdx > 0) { [d.custom_sections[sIdx - 1], d.custom_sections[sIdx]] = [d.custom_sections[sIdx], d.custom_sections[sIdx - 1]]; render(); } }, 'quiet');
        up.disabled = disabled || sIdx === 0;
        const dn = button('下移', () => { if (sIdx < d.custom_sections.length - 1) { [d.custom_sections[sIdx], d.custom_sections[sIdx + 1]] = [d.custom_sections[sIdx + 1], d.custom_sections[sIdx]]; render(); } }, 'quiet');
        dn.disabled = disabled || sIdx === d.custom_sections.length - 1;
        const rm = button('删除板块', () => { d.custom_sections.splice(sIdx, 1); render(); }, 'quiet destructive');
        rm.disabled = disabled;
        secCtrlRow.append(up, dn, rm);
      }

      // Section badges editor
      const badgesBox = element('div', '', 'board-report-badges-editor');
      const badgesRow = element('div', '', 'board-report-badges-list');
      (sec.badges || []).forEach((b, bIdx) => {
        const bWrap = element('div', '', 'board-report-badge-item');
        const bTxt = input(`cs_${sIdx}_badge_${bIdx}`, b.text || '', { maxLength: 48, placeholder: '摘要标签如 外部贡献者 +2' });
        bTxt.disabled = disabled;
        bTxt.addEventListener('input', () => { b.text = bTxt.value; });
        const bTone = makeSelect(`cs_${sIdx}_tone_${bIdx}`, BOARD_REPORT_TONE_OPTIONS, b.tone || 'neutral', disabled);
        bTone.addEventListener('change', () => { b.tone = bTone.value; });
        bWrap.append(bTxt, bTone);
        if (st.canConfigure) {
          const bRm = button('×', () => { sec.badges.splice(bIdx, 1); render(); }, 'quiet');
          bRm.disabled = disabled;
          bRm.setAttribute('aria-label', '删除摘要标签');
          bWrap.append(bRm);
        }
        badgesRow.append(bWrap);
      });
      badgesBox.append(badgesRow);
      if (st.canConfigure && (sec.badges || []).length < 8) {
        const addBadge = button('+ 摘要标签', () => {
          sec.badges = sec.badges || [];
          sec.badges.push({ text: '', tone: 'info' });
          render();
        }, 'quiet');
        addBadge.disabled = disabled;
        badgesBox.append(addBadge);
      }

      cardEl.append(secHeadGrid, secCtrlRow, badgesBox);

      if (sec.layout === 'markdown') {
        const mdTa = document.createElement('textarea');
        mdTa.name = `cs_md_${sIdx}`;
        mdTa.rows = 6;
        mdTa.maxLength = 64000;
        mdTa.disabled = disabled;
        mdTa.className = 'board-ext-code-area';
        mdTa.placeholder = '支持 Markdown 表格、列表、**加粗**、[链接](https://...) 与 #123 仓内自动链接（原始 HTML 会被安全转义）：\n| 客户 / 场景 | 当前阶段 | 本周进展 | 下一步 |\n| --- | --- | --- | --- |\n| 试点客户 A | 终验阶段 | 稳定运行 10 天 | 下周输出验收报告 |';
        mdTa.value = sec.markdown || '';
        mdTa.dataset.testid = `board-report-section-md-${sIdx}`;
        mdTa.addEventListener('input', () => { sec.markdown = mdTa.value; });
        cardEl.append(field('Markdown 内容（支持通栏表格）', mdTa));
      } else {
        const itemsBox = element('div', '', 'board-report-list');
        sec.items = sec.items || [];
        sec.items.forEach((it, iIdx) => {
          const itRow = element('div', '', 'board-report-item-row');
          const itTitle = input(`cs_${sIdx}_it_title_${iIdx}`, it.title || '', { maxLength: 160, placeholder: '条目名称' });
          itTitle.disabled = disabled;
          itTitle.addEventListener('input', () => { it.title = itTitle.value; });

          const itStatus = input(`cs_${sIdx}_it_st_${iIdx}`, it.status_label || '', { maxLength: 40, placeholder: '状态标签（可选，如 进展良好）' });
          itStatus.disabled = disabled;
          itStatus.addEventListener('input', () => { it.status_label = itStatus.value; });

          const itTone = makeSelect(`cs_${sIdx}_it_tone_${iIdx}`, BOARD_REPORT_TONE_OPTIONS, it.tone || 'neutral', disabled);
          itTone.addEventListener('change', () => { it.tone = itTone.value; });

          const itOwner = input(`cs_${sIdx}_it_owner_${iIdx}`, it.owner || '', { maxLength: 64, placeholder: '负责人（可选）' });
          itOwner.disabled = disabled;
          itOwner.addEventListener('input', () => { it.owner = itOwner.value; });

          const itDetail = input(`cs_${sIdx}_it_detail_${iIdx}`, it.detail || '', { maxLength: 1000, placeholder: '进展与详情说明' });
          itDetail.disabled = disabled;
          itDetail.addEventListener('input', () => { it.detail = itDetail.value; });

          const itUrl = input(`cs_${sIdx}_it_url_${iIdx}`, it.url || '', { maxLength: 500, placeholder: '可选 https:// 链接' });
          itUrl.disabled = disabled;
          itUrl.addEventListener('input', () => { it.url = itUrl.value; });

          const gTop = element('div', '', 'board-report-grid-4');
          gTop.append(field('条目标题', itTitle), field('状态文案', itStatus), field('标签颜色', itTone), field('负责人', itOwner));
          const gBot = element('div', '', 'board-report-grid-2');
          gBot.append(field('详情说明', itDetail), field('链接（可选）', itUrl));
          itRow.append(gTop, gBot);
          if (st.canConfigure) {
            const ira = element('div', '', 'board-report-row-actions');
            const rmIt = button('删除条目', () => { sec.items.splice(iIdx, 1); render(); }, 'quiet destructive');
            rmIt.disabled = disabled;
            ira.append(rmIt);
            itRow.append(ira);
          }
          itemsBox.append(itRow);
        });
        cardEl.append(itemsBox);
        if (st.canConfigure && sec.items.length < 50) {
          const addIt = button('+ 添加条目', () => {
            sec.items.push({ title: '', status_label: '', tone: 'good', detail: '', owner: '', url: '' });
            render();
          }, 'quiet');
          addIt.disabled = disabled;
          addIt.dataset.testid = `board-report-add-item-${sIdx}`;
          cardEl.append(addIt);
        }
      }

      secList.append(cardEl);
    });
    customSec.append(secList);
    if (st.canConfigure) {
      const addSec = button('+ 添加板块', () => {
        d.custom_sections.push({
          title: '',
          subtitle: '',
          enabled: true,
          layout: 'items',
          badges: [],
          items: [{ title: '', status_label: '', tone: 'good', detail: '', owner: '', url: '' }],
          markdown: '',
        });
        render();
      }, 'btn-secondary');
      addSec.disabled = disabled || d.custom_sections.length >= 20;
      addSec.dataset.testid = 'board-report-add-section';
      customSec.append(addSec);
    }
    wrap.append(customSec);

    if (st.periodFlash) {
      const f = element('p', st.periodFlash, 'view-success flash');
      f.setAttribute('role', 'status');
      wrap.append(f);
    }
    if (st.periodError) {
      const e = element('p', st.periodError, 'view-error');
      e.setAttribute('role', 'alert');
      wrap.append(e);
    }

    if (st.canConfigure) {
      const saveBar = element('div', '', 'actions board-report-save-bar');
      const saveBtn = button(st.savingPeriod ? '保存中…' : '保存本期汇报', () => { void saveCurrentPeriod(); }, 'btn-primary');
      saveBtn.disabled = disabled;
      saveBtn.dataset.testid = 'board-report-save-period';
      saveBar.append(saveBtn);
      wrap.append(saveBar);
    } else {
      wrap.append(note('当前账号仅有只读权限，无法编辑项目管理汇报内容。'));
    }

    return wrap;
  }

  function render() {
    if (st.loading) {
      host.replaceChildren(consoleState('正在读取项目管理汇报', '正在加载 Roadmap 里程碑与周期周报归档…', { tone: 'loading' }));
      return;
    }
    if (st.loadError) {
      host.replaceChildren(consoleState('项目管理汇报读取失败', projectBoardReportErrorMessage(st.loadError), {
        tone: 'error',
        retry: () => { void load('', { showLoading: true }); },
        retryLabel: '重试',
      }));
      return;
    }

    const head = element('div', '', 'board-report-header');
    const titleWrap = element('div', '', 'board-report-header-title');
    titleWrap.append(
      element(compact ? 'h3' : 'h2', '项目管理汇报（#management）'),
      note('编辑项目级 Roadmap、每周汇报与可扩展通栏板块；保存前自动执行凭据防泄漏扫描，保存后 1 秒内直接在公开看板生效，无需重建容器。'),
    );
    const headActs = element('div', '', 'board-report-header-actions');
    if (st.boardUrl && !compact) {
      const openLink = link(st.boardUrl, '打开项目管理页 ↗', 'button-link quiet');
      headActs.append(openLink);
    }
    const reloadBtn = button('刷新', () => { void load(st.isDraftNewPeriod ? '' : st.selectedPeriodKey, { showLoading: true }); }, 'quiet');
    headActs.append(reloadBtn);
    head.append(titleWrap, headActs);

    if (compact) {
      const seg = element('div', '', 'board-editor-seg board-report-subtabs');
      seg.setAttribute('role', 'tablist');
      for (const [key, lbl] of [['period', '周期周报与板块'], ['roadmap', 'Roadmap 里程碑']]) {
        const b = button(lbl, () => {
          st.activeSubtab = key;
          render();
        }, st.activeSubtab === key ? 'quiet is-active' : 'quiet');
        b.setAttribute('role', 'tab');
        b.setAttribute('aria-selected', st.activeSubtab === key ? 'true' : 'false');
        b.dataset.testid = `board-report-subtab-${key}`;
        seg.append(b);
      }
      host.replaceChildren(
        head,
        seg,
        st.activeSubtab === 'roadmap' ? buildRoadmapEditor() : buildPeriodEditor(),
      );
    } else {
      host.replaceChildren(head, buildPeriodEditor(), buildRoadmapEditor());
    }
  }

  render();
  void load('', { showLoading: true });
  return host;
}
