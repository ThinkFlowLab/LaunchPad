// Project Management Board Report Helpers & Slim Settings Entry Card.
// Full direct in-place canvas editing lives on the live `#management` board page
// (#/projects/:id/board-editor?tab=management); Project Settings shows a crisp summary card
// with direct entry so there is only ONE unified page for viewing and editing.

const BOARD_REPORT_HEALTH_LABELS = {
  on_track: { label: '整体正常推进', tone: 'is-good' },
  at_risk: { label: '存在风险', tone: 'is-warn' },
  attention: { label: '需重点关注', tone: 'is-bad' },
};

const BOARD_REPORT_ERROR_HINTS = {
  board_report_revision_conflict: '汇报内容已被其他人更新（版本冲突），请刷新读取最新版本后再保存。',
  expected_revision_required: '缺少版本号，请刷新后重试。',
  board_report_secret_blocked: '内容未通过公开看板安全扫描（检测到凭据、私钥或云预签名 URL），已拦截保存。请移除敏感信息后重试。',
  board_report_too_large: '本期汇报内容总大小超过 256 KiB 上限，请精简后再保存。',
  board_report_period_limit_reached: '单仓历史周报数量已达系统上限。',
  board_report_period_exists: '目标周期已存在，请切换至该周期查看或更换新周期标识。',
  board_report_period_locked: '该周期已过封存时间或已结转至新周期，整期已进入永久只读归档，不可再修改。如需跟进，请在当前活跃周期中记录。',
  board_report_period_delete_forbidden: '已封存历史周期或含承诺/进展留痕的周报不允许删除，以确保历史数据不丢失。',
  board_report_use_cycle_start: '请点击「封存上周并启动本周」来启动筹备中周期，确保上周自动封存且本周基线计划锁定。',
  board_report_cycle_already_active: '该周迭代已处于进行中状态，无需重复启动。',
  board_report_sync_draft_only: '仅「筹备中（未公开）」周期支持增量同步上周变动。',
  board_report_rollover_draft_forbidden: '筹备中（未公开）草稿不能作为传统结转来源；请直接切换至该草稿并点击「封存上周并启动本周」。',
  board_report_not_found: '指定汇报周期不存在或已被删除。',
  board_report_source_not_found: '结转来源周期不存在，请刷新后重新选择。',
  board_report_next_week_plan_locked: '该周期时间已过或已结转至新周期，原本的下周计划已定稿不可静默编辑；如需增加进展、调整或关闭，请在对应下期的「本周计划」中操作并写明原因。',
  board_report_committed_item_delete_forbidden: '承接自上期的承诺计划项不允许静默删除；如不再执行，请点击「关闭事项」并填写关闭原因留痕。',
  board_report_committed_item_edit_forbidden: '承接自上期的承诺计划原定标题与基线不允许静默改写；可增加进展或点击「记录调整 / 顺延」并填写原因留痕。',
  board_report_audit_log_tampered: '已记录的进展时间线与调整/关闭记录为只增不可删，禁止篡改历史留痕。',
  board_report_adjustment_reason_required: '将计划标记为「已调整」或「已关闭」时，必须填写明确的调整或关闭原因。',
  invalid_board_report_schedule_timezone: '时区无效，请输入有效的 IANA 时区名称（例如 Asia/Shanghai）。',
  invalid_board_report_schedule_weekday: '封存星期无效，请选择周一至周日。',
  invalid_board_report_schedule_time: '封存时间格式无效，请使用 24 小时制 HH:MM。',
  invalid_board_report_schedule: '周报封存计划参数无效。',
  invalid_board_report_period_key: '周期标识格式无效：建议使用 ISO 周（如 2026-W53）或 2–24 位字母/数字/连字符。',
  invalid_board_report_url: '链接格式无效：仅支持 http:// 或 https:// 公开链接。',
  invalid_board_report_field: '存在格式无效或超长的字段，请检查输入内容后重试。',
  invalid_board_report_roadmap: 'Roadmap 里程碑条目格式无效或超过 50 条上限。',
  invalid_board_report_rollover_source: '结转来源周期不能与目标周期相同。',
  unsupported_board_report_asset_type: '仅支持上传 PNG、JPEG、WebP 或 GIF 位图图片（出于安全策略，不支持 SVG 与视频文件）。',
  board_report_asset_too_large: '图片文件超过 5 MiB 单张上限，请压缩后再上传。',
  board_report_asset_quota_exceeded: '当前项目的周报图片总容量或数量已达上限（100 MiB / 1,000 张）。',
  invalid_board_report_asset: '图片内容格式无效，请重新选择图片文件。',
  capability_forbidden: '只有具备项目配置权限的管理员才能编辑项目管理汇报。',
};

function projectBoardReportErrorMessage(err) {
  const code = err?.code || '';
  if (Object.hasOwn(BOARD_REPORT_ERROR_HINTS, code)) return BOARD_REPORT_ERROR_HINTS[code];
  return typeof readErrorText === 'function' ? readErrorText(err) : String(err?.message || err);
}

/** Computes ISO week key & human-readable date span in `timezone` (default: Asia/Shanghai / Beijing time). */
function defaultIsoWeekPeriod(now = new Date(), timezone = 'Asia/Shanghai') {
  let y = now.getUTCFullYear();
  let m = now.getUTCMonth() + 1;
  let d = now.getUTCDate();
  try {
    const parts = Object.fromEntries(
      new Intl.DateTimeFormat('en-US', {
        timeZone: timezone || 'Asia/Shanghai',
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
      }).formatToParts(now).map(p => [p.type, p.value]),
    );
    y = Number(parts.year);
    m = Number(parts.month);
    d = Number(parts.day);
  } catch { /* fallback to UTC */ }
  const dayDate = new Date(Date.UTC(y, m - 1, d));
  const dayNum = dayDate.getUTCDay() || 7;
  const monday = new Date(dayDate);
  monday.setUTCDate(dayDate.getUTCDate() - dayNum + 1);
  const sunday = new Date(monday);
  sunday.setUTCDate(monday.getUTCDate() + 6);
  const thursday = new Date(monday);
  thursday.setUTCDate(monday.getUTCDate() + 3);
  const yearStart = new Date(Date.UTC(thursday.getUTCFullYear(), 0, 1));
  const weekNo = Math.ceil((((thursday - yearStart) / 86400000) + 1) / 7);
  const periodKey = `${thursday.getUTCFullYear()}-W${String(weekNo).padStart(2, '0')}`;
  const fmt = dt => `${dt.getUTCMonth() + 1}/${dt.getUTCDate()}`;
  return { periodKey, periodLabel: `${fmt(monday)} – ${fmt(sunday)}` };
}

/** Given an ISO week key like '2026-W52', returns the next ISO week key + Mon–Sun label. */
function nextIsoWeekFromKey(periodKey, timezone = 'Asia/Shanghai') {
  const m = /^([0-9]{4})-W(0[1-9]|[1-4][0-9]|5[0-3])$/.exec(String(periodKey || '').trim());
  if (!m) return defaultIsoWeekPeriod(new Date(Date.now() + 7 * 86400000), timezone);
  const year = Number(m[1]);
  const week = Number(m[2]);
  const jan4 = new Date(Date.UTC(year, 0, 4));
  const jan4Dow = jan4.getUTCDay() || 7;
  const week1MonMs = jan4.getTime() - (jan4Dow - 1) * 86400000;
  const nextMon = new Date(week1MonMs + week * 7 * 86400000);
  return defaultIsoWeekPeriod(nextMon, 'UTC');
}

/**
 * Slim summary entry card rendered in 「项目设置 → 接入与对外 → 公开看板」.
 * Displays the latest management report snapshot & routes directly to the full-width in-place canvas editor.
 */
function projectBoardReportSection({
  repoId,
  board = null,
  canConfigure = false,
  live = () => true,
}) {
  const id = String(repoId);
  const host = element('section', '', 'card board-report-summary-card');
  host.dataset.testid = 'project-board-report-card';

  const st = {
    loading: true,
    error: null,
    canConfigure: Boolean(canConfigure),
    boardUrl: board?.url ? `${board.url}#management` : null,
    boardEnabled: Boolean(board?.enabled),
    data: null,
  };

  async function load() {
    st.loading = true;
    st.error = null;
    render();
    try {
      const data = await api(`/api/repositories/${encodeURIComponent(id)}/board/reports`);
      if (!live()) return;
      st.loading = false;
      st.data = data;
      st.canConfigure = data.can_configure === true;
      st.boardUrl = data.board_url || st.boardUrl;
      st.boardEnabled = data.board_enabled === true || st.boardEnabled;
      render();
    } catch (err) {
      if (!live()) return;
      st.loading = false;
      st.error = err;
      render();
    }
  }

  function render() {
    host.replaceChildren();
    const editorHref = `#/projects/${encodeURIComponent(id)}/board-editor?tab=management`;

    const head = element('div', '', 'board-report-summary-head');
    const titleWrap = element('div', '', 'board-report-summary-title');
    const titleRow = element('div', '', 'board-report-summary-title-row');
    titleRow.append(element('h2', '项目管理汇报（#management）'));

    const report = st.data?.report || null;
    const periods = Array.isArray(st.data?.periods) ? st.data.periods : [];
    const roadmap = Array.isArray(st.data?.settings?.roadmap) ? st.data.settings.roadmap : [];

    if (!st.loading && !st.error) {
      if (report) {
        const hm = BOARD_REPORT_HEALTH_LABELS[report.health_status] || BOARD_REPORT_HEALTH_LABELS.on_track;
        const badge = element('span', `${report.period_key} · ${hm.label}`, `board-report-status-pill ${hm.tone}`);
        badge.dataset.testid = 'project-board-report-status';
        titleRow.append(badge);
      } else {
        const badge = element('span', '尚未发布周报', 'board-report-status-pill');
        badge.dataset.testid = 'project-board-report-status';
        titleRow.append(badge);
      }
    }
    titleWrap.append(titleRow);

    if (st.loading) {
      titleWrap.append(note('正在读取项目管理汇报状态…'));
    } else if (st.error) {
      const errP = element('p', projectBoardReportErrorMessage(st.error), 'view-error');
      errP.setAttribute('role', 'alert');
      titleWrap.append(errP);
    } else if (report) {
      const summaryText = report.executive_summary
        ? report.executive_summary
        : '本期暂未填写总评，可直接进入看板页面补充总评、周计划进展或新增汇报模块。';
      const excerpt = element('p', summaryText, 'board-report-summary-excerpt');
      titleWrap.append(excerpt);

      const meta = element('div', '', 'board-report-summary-meta');
      const secCount = Array.isArray(report.custom_sections) ? report.custom_sections.length : 0;
      const legacyCount = Array.isArray(report.legacy_issues) ? report.legacy_issues.length : 0;
      const qualityCount = Array.isArray(report.quality_tasks) ? report.quality_tasks.length : 0;
      const fgPrs = Array.isArray(st.data?.settings?.filter_groups?.prs) ? st.data.settings.filter_groups.prs.length : 0;
      const fgIss = Array.isArray(st.data?.settings?.filter_groups?.issues) ? st.data.settings.filter_groups.issues.length : 0;
      const draftKey = st.data?.draft_period_key || null;
      const publicPeriodsCount = periods.filter(p => p.cycle_state !== 'draft').length;
      const chips = [
        ...(legacyCount ? [`遗留问题 ${legacyCount} 项`] : []),
        `Roadmap ${roadmap.length} 项`,
        `本周计划 ${(report.weekly_plan || []).length} 项`,
        ...(draftKey ? [`筹备草稿 ${draftKey}（未公开）`] : []),
        ...((report.next_week_plan || []).length ? [`下周计划 ${report.next_week_plan.length} 项`] : []),
        ...(qualityCount ? [`质量加固 ${qualityCount} 项`] : []),
        ...(fgPrs + fgIss ? [`标签筛选组 ${fgPrs + fgIss} 组`] : []),
        `附加模块 ${secCount} 个`,
        `公开周期 ${publicPeriodsCount} 期`,
      ];
      if (report.updated_at) {
        chips.push(`更新于 ${new Date(report.updated_at).toLocaleString('zh-CN', { hour12: false })}`);
      }
      for (const text of chips) {
        meta.append(element('span', text, 'board-report-summary-chip'));
      }
      titleWrap.append(meta);
    } else {
      titleWrap.append(note('在真实公开看板的「项目管理」页签上直接编写周期汇报、维护 Roadmap 里程碑与增删通栏模块，保存后 1 秒内生效且不触发容器重建。'));
    }

    const actions = element('div', '', 'board-report-summary-actions');
    if (st.error) {
      actions.append(button('重试', () => { void load(); }, 'quiet'));
    }
    if (st.boardUrl && st.boardEnabled) {
      const pubLink = link(st.boardUrl, '打开公开看板 ↗', 'button-link quiet');
      pubLink.dataset.testid = 'project-board-report-open-public';
      actions.append(pubLink);
    }
    const editCta = element(
      'a',
      st.canConfigure ? '✎ 在看板页面中直接编辑' : '在看板页面中查看',
      st.canConfigure ? 'button-link btn-primary' : 'button-link btn-secondary',
    );
    editCta.href = editorHref;
    editCta.dataset.testid = 'project-board-open-management-editor';
    actions.append(editCta);

    head.append(titleWrap, actions);
    host.append(head);
  }

  void load();
  return host;
}
