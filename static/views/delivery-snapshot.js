/* Cross-repo Delivery Health Snapshot comparison view integrated into #/projects */

let projectListViewMode = 'config'; // 'config' | 'delivery'
let crossRepoDeliveryWindow = '7d';
let crossRepoDeliveryOnlyBreached = false;
let crossRepoDeliverySeq = 0;

function publicBoardTabForMetric(key) {
  if (key === 'ready_to_merge' || key === 'review_round_trip' || key === 'ai_review_dismissal') return 'prs';
  if (key === 'ci_first_pass' || key === 'main_ci') return 'ci';
  return 'overview';
}

function normalizePublicBoardUrl(rawUrl) {
  const text = typeof rawUrl === 'string' ? rawUrl.trim() : '';
  if (!text) return null;
  try {
    const parsed = new URL(text);
    if (!['https:', 'http:'].includes(parsed.protocol)) return null;
    parsed.hash = '';
    return parsed.href;
  } catch {
    return null;
  }
}

function publicBoardTabUrl(boardUrl, tab = 'overview') {
  const base = normalizePublicBoardUrl(boardUrl);
  if (!base) return null;
  const safeTab = ['overview', 'issues', 'prs', 'ci'].includes(tab) ? tab : 'overview';
  return `${base}#${safeTab}`;
}

function deliveryEntryTarget(repositoryId, boardUrl, { tab = 'overview', fallback = 'board_settings' } = {}) {
  const externalUrl = publicBoardTabUrl(boardUrl, tab);
  if (externalUrl) return { href: externalUrl, external: true };
  const id = encodeURIComponent(String(repositoryId ?? ''));
  return {
    href: fallback === 'overview' ? `#/projects/${id}/overview` : `#/projects/${id}/integrations?tab=board`,
    external: false,
  };
}

// Both the efficiency cards and the project dashboard download the authenticated
// export for the displayed window. A replaced view must not start a late download.
function deliveryExportControls(repositoryId, name, windowName, prefix, alive) {
  const repoId = String(repositoryId);
  const row = element('div', '', 'eff-export-row');
  const status = element('span', '', 'eff-export-status');
  status.dataset.testid = `${prefix}-export-status`;
  status.setAttribute('role', 'status');
  status.setAttribute('aria-live', 'polite');
  const buttons = [];
  async function download(format) {
    for (const btn of buttons) btn.disabled = true;
    status.textContent = '正在准备导出…';
    try {
      const exported = await api(`/api/repositories/${encodeURIComponent(repoId)}/pr-metrics/export?format=${format}&window=${encodeURIComponent(windowName)}`);
      if (!alive() || !row.isConnected) return;
      const filename = exported.filename || `pr-metrics-${repoId}.${format}`;
      const content = format === 'csv' ? exported.content : JSON.stringify(exported, null, 2);
      const type = format === 'csv' ? exported.content_type : 'application/json';
      const address = URL.createObjectURL(new Blob([content], { type }));
      try {
        const anchor = document.createElement('a');
        anchor.href = address;
        anchor.download = filename;
        anchor.click();
        status.textContent = `已导出 ${filename}`;
      } finally {
        setTimeout(() => URL.revokeObjectURL(address), 1000);
      }
    } catch (err) {
      if (alive()) status.textContent = `导出失败：${readErrorText(err)}`;
    } finally {
      for (const btn of buttons) btn.disabled = false;
    }
  }
  for (const format of ['json', 'csv']) {
    const caption = `导出 ${format.toUpperCase()}`;
    const btn = button(caption, () => void download(format), 'btn-secondary');
    btn.dataset.testid = `${prefix}-export-${format}`;
    btn.dataset.format = format;
    btn.dataset.repositoryId = repoId;
    btn.setAttribute('aria-label', `${name || `项目 ${repoId}`} ${caption}`);
    buttons.push(btn);
  }
  row.append(...buttons, status);
  return row;
}

function ensureProjectsViewSwitch(visible) {
  const toolbar = document.querySelector('.list-panel .heading.toolbar');
  if (!toolbar) return null;
  const tr = (key, fallback) => (typeof t === 'function' ? t(key) : fallback);
  let switcher = document.getElementById('projects-view-switch');
  if (!switcher) {
    switcher = element('div', '', 'projects-view-switch');
    switcher.id = 'projects-view-switch';
    switcher.dataset.testid = 'projects-view-switch';
    switcher.setAttribute('role', 'group');
    switcher.setAttribute('aria-label', tr('projects.list.view_switch_aria', '项目列表视图切换'));

    const cfgBtn = button(tr('projects.list.view_list', '项目列表'), () => {
      if (projectListViewMode === 'config') return;
      projectListViewMode = 'config';
      updateProjectsViewSwitchButtons();
      render().catch(error);
    }, 'quiet workbench-filter-pill');
    cfgBtn.dataset.projectsView = 'config';

    const delBtn = button(tr('projects.list.view_delivery', '交付健康快照'), () => {
      if (projectListViewMode === 'delivery') return;
      projectListViewMode = 'delivery';
      updateProjectsViewSwitchButtons();
      render().catch(error);
    }, 'quiet workbench-filter-pill');
    delBtn.dataset.projectsView = 'delivery';

    switcher.append(cfgBtn, delBtn);
    const actions = toolbar.querySelector('.actions');
    if (actions) actions.prepend(switcher);
    else toolbar.append(switcher);
  }
  switcher.hidden = !visible;
  updateProjectsViewSwitchButtons();
  return switcher;
}

function updateProjectsViewSwitchButtons() {
  const switcher = document.getElementById('projects-view-switch');
  if (!switcher) return;
  const tr = (key, fallback) => (typeof t === 'function' ? t(key) : fallback);
  switcher.setAttribute('aria-label', tr('projects.list.view_switch_aria', '项目列表视图切换'));
  for (const btn of switcher.querySelectorAll('[data-projects-view]')) {
    if (btn.dataset.projectsView === 'config') btn.textContent = tr('projects.list.view_list', '项目列表');
    else if (btn.dataset.projectsView === 'delivery') btn.textContent = tr('projects.list.view_delivery', '交付健康快照');
    btn.setAttribute('aria-pressed', String(btn.dataset.projectsView === projectListViewMode));
  }
}

function formatCrossHours(h) {
  if (h == null || !Number.isFinite(Number(h))) return '—';
  const v = Number(h);
  return v >= 48 ? `${(v / 24).toFixed(1)}d` : `${v.toFixed(1)}h`;
}

async function renderCrossRepoDeliverySnapshot(requestVersion) {
  const seq = ++crossRepoDeliverySeq;
  const rowsEl = $('rows');
  const paging = $('paging');
  if (paging) paging.hidden = true;
  rowsEl.dataset.view = 'projects-delivery';
  rowsEl.replaceChildren(consoleState('正在载入跨仓交付健康快照', '正在聚合授权范围内启用仓库的合入速度、回滚率、定时回归与实时护栏。', { tone: 'loading' }));
  rowsEl.setAttribute('aria-busy', 'true');
  $('count').textContent = '跨仓交付健康快照读取中…';

  try {
    const qs = new URLSearchParams({ window: crossRepoDeliveryWindow });
    if (crossRepoDeliveryOnlyBreached) qs.set('only_breached', '1');
    const data = await api('/api/pr-metrics/cross-repo-snapshot?' + qs);
    if (requestVersion !== renderVersion || seq !== crossRepoDeliverySeq || tab !== 'projects' || projectListViewMode !== 'delivery') return;

    const totals = data.totals || {};
    const repos = Array.isArray(data.repositories) ? data.repositories : [];
    $('count').textContent = `共 ${totals.repositories ?? repos.length} 个启用仓库 · 越线 ${totals.breached ?? 0} · 关注 ${totals.attention ?? 0} · 健康 ${totals.healthy ?? 0}`;

    const wrap = element('div', '', 'cross-delivery-wrap');
    wrap.dataset.testid = 'cross-repo-delivery-panel';

    // Controls + Summary bar
    const topBar = element('div', '', 'cross-delivery-topbar');
    const summaryStrip = element('div', '', 'cross-delivery-summary');
    const addPill = (label, value, tone = '') => {
      const p = element('div', '', `cross-delivery-stat${tone ? ' is-' + tone : ''}`);
      p.append(element('span', label, 'cross-delivery-stat-label'), element('strong', value, 'cross-delivery-stat-val'));
      summaryStrip.append(p);
    };
    addPill('越线仓库', String(totals.breached ?? 0), (totals.breached ?? 0) > 0 ? 'danger' : '');
    addPill('近 7d 总合入', String(totals.merged_7d ?? 0));
    addPill('近 7d / 30d 回滚', `${totals.reverts_7d ?? 0} / ${totals.reverts_30d ?? 0}`, (totals.reverts_7d ?? 0) > 0 ? 'warning' : '');
    addPill('高风险滞留 >24h', String(totals.high_risk_stale_total ?? 0), (totals.high_risk_stale_total ?? 0) > 0 ? 'danger' : '');
    addPill('主干红灯超 2h', String(totals.main_ci_red_repos ?? 0), (totals.main_ci_red_repos ?? 0) > 0 ? 'danger' : '');
    addPill('Nightly 异常仓', String(totals.nightly_breached_repos ?? 0), (totals.nightly_breached_repos ?? 0) > 0 ? 'danger' : '');

    const controls = element('div', '', 'cross-delivery-controls');
    for (const [wk, wl] of [['7d', '近 7 天'], ['30d', '近 30 天']]) {
      const b = button(wl, () => {
        if (crossRepoDeliveryWindow === wk) return;
        crossRepoDeliveryWindow = wk;
        render().catch(error);
      }, 'quiet workbench-filter-pill');
      b.setAttribute('aria-pressed', String(crossRepoDeliveryWindow === wk));
      b.dataset.crossWindow = wk;
      controls.append(b);
    }
    const onlyLbl = element('label', '', 'workbench-issue-closed-check');
    const onlyChk = document.createElement('input');
    onlyChk.type = 'checkbox';
    onlyChk.checked = crossRepoDeliveryOnlyBreached;
    onlyChk.dataset.testid = 'cross-delivery-only-breached';
    onlyChk.addEventListener('change', () => {
      crossRepoDeliveryOnlyBreached = onlyChk.checked;
      render().catch(error);
    });
    onlyLbl.append(onlyChk, '仅看越线 / 关注仓库');
    controls.append(onlyLbl);

    topBar.append(summaryStrip, controls);
    wrap.append(topBar);

    if (!repos.length) {
      wrap.append(consoleState(
        crossRepoDeliveryOnlyBreached ? '当前没有越线或关注仓库' : '暂无可展示的仓库快照',
        crossRepoDeliveryOnlyBreached ? '全部启用仓库当前均处于健康状态，可取消勾选查看全量列表。' : '启用仓库并完成采集或回填后将在此展示跨仓横评数据。',
      ));
      rowsEl.replaceChildren(wrap);
      return;
    }

    const scroll = element('div', '', 'cross-delivery-table-wrap');
    const table = element('table', '', 'cross-delivery-table');
    table.dataset.testid = 'cross-repo-delivery-table';
    const thead = document.createElement('thead');
    const hr = document.createElement('tr');
    for (const col of ['项目', '健康状态', '7d 合入 / P50 / P90', '回滚 (7d/30d) & 修复', '高风险 >24h', '开放冲突', '主干 CI 红灯', '主定时回归 (7d)', '发版节奏', '非作者正式批准 (只报数)']) {
      hr.append(element('th', col));
    }
    thead.append(hr);

    const tbody = document.createElement('tbody');
    for (const r of repos) {
      const tr = document.createElement('tr');
      tr.dataset.repositoryId = r.repository_id;
      if (r.health_status === 'breached') tr.className = 'is-breached';
      else if (r.health_status === 'attention') tr.className = 'is-attention';

      // 1. Project link
      const tdRepo = document.createElement('td');
      const repoTarget = deliveryEntryTarget(r.repository_id, r.public_board_url, { tab: 'overview', fallback: 'overview' });
      const repoLink = consoleLink(
        repoTarget.href,
        r.full_name,
        repoTarget.external ? `打开 ${r.full_name} 公开看板` : `查看 ${r.full_name} 项目总览`,
      );
      if (repoTarget.external) {
        repoLink.target = '_blank';
        repoLink.rel = 'noopener';
      }
      tdRepo.append(repoLink, element('div', `默认分支 ${r.default_branch}`, 'cross-cell-sub'));

      // 2. Status
      const tdStatus = document.createElement('td');
      const stLabel = r.health_status === 'breached' ? `越线 (${r.breach_count})` : r.health_status === 'attention' ? '关注' : '健康';
      const stTone = r.health_status === 'breached' ? 'danger' : r.health_status === 'attention' ? 'warning' : 'success';
      tdStatus.append(badge(stLabel, stTone));

      // 3. Velocity
      const tdVel = document.createElement('td');
      tdVel.append(
        element('div', `${r.merged_7d} 合入`),
        element('div', `P50 ${formatCrossHours(r.merge_p50_hours)} / P90 ${formatCrossHours(r.merge_p90_hours)}`, r.merge_p90_breached ? 'cross-cell-danger' : 'cross-cell-sub'),
      );

      // 4. Quality
      const tdQual = document.createElement('td');
      tdQual.append(
        element('div', `${r.reverts_7d_rate_per_1k.toFixed(1)}‰ (${r.reverts_7d_count}) / ${r.reverts_30d_rate_per_1k.toFixed(1)}‰ (${r.reverts_30d_count})`, r.revert_breached ? 'cross-cell-danger' : r.revert_attention ? 'cross-cell-warn' : ''),
        element('div', `30d 回归修复 ${r.fix_forward_30d_count} 次`, 'cross-cell-sub'),
      );

      // 5. High-risk stale
      const tdHr = document.createElement('td');
      tdHr.append(badge(r.high_risk_stale_count > 0 ? `${r.high_risk_stale_count} 个` : '0', r.high_risk_stale_breached ? 'danger' : 'success'));

      // 6. Conflicts
      const tdCf = document.createElement('td');
      tdCf.append(
        element('div', `${r.conflict_ratio_pct.toFixed(1)}%`, r.conflict_breached ? 'cross-cell-danger' : ''),
        element('div', `${r.conflicted_count}/${r.open_non_draft_count} 开放`, 'cross-cell-sub'),
      );

      // 7. Main CI red duration
      const tdCi = document.createElement('td');
      if (r.main_ci_status === 'broken') {
        tdCi.append(badge(`红灯 ${formatCrossHours(r.main_ci_red_hours)}`, r.main_ci_breached ? 'danger' : 'warning'));
      } else if (r.main_ci_status === 'healthy') {
        tdCi.append(badge('绿灯', 'success'));
      } else {
        tdCi.append(element('span', '—', 'muted'));
      }

      // 8. Nightly
      const tdNt = document.createElement('td');
      if (r.primary_nightly) {
        const pn = r.primary_nightly;
        const passText = pn.pass_rate_7d != null ? `${pn.pass_rate_7d.toFixed(0)}% (${pn.runs_7d_passed}/${pn.runs_7d_total})` : '无运行';
        tdNt.append(
          element('div', passText, pn.breached ? 'cross-cell-danger' : ''),
          element('div', `连红 ${pn.consecutive_failures} · ${pn.distinct_days_7d}/7 天${r.nightly_count > 1 ? ` · 共 ${r.nightly_count} 条` : ''}`, 'cross-cell-sub'),
        );
      } else {
        tdNt.append(element('span', '未配置', 'muted'));
      }

      // 9. Release
      const tdRel = document.createElement('td');
      if (r.release_last_tag || r.release_cadence_days) {
        tdRel.append(
          element('div', r.release_last_tag || '未发版'),
          element('div', r.release_overdue_days != null ? (r.release_overdue_days > 0 ? `延期 ${r.release_overdue_days}d` : '按期') : '未设周期', r.release_breached ? 'cross-cell-danger' : 'cross-cell-sub'),
        );
      } else {
        tdRel.append(element('span', '—', 'muted'));
      }

      // 10. Formal non-author approval (report only)
      const tdAppr = document.createElement('td');
      const totalRate = r.formal_approved_rate_pct != null ? `${r.formal_approved_rate_pct.toFixed(0)}%` : '—';
      const split = `人 ${r.human_approved_rate_pct != null ? `${r.human_approved_rate_pct.toFixed(0)}%` : '—'} · AI ${r.ai_approved_rate_pct != null ? `${r.ai_approved_rate_pct.toFixed(0)}%` : '—'}`;
      tdAppr.append(element('div', totalRate), element('div', split, 'cross-cell-sub'));

      tr.append(tdRepo, tdStatus, tdVel, tdQual, tdHr, tdCf, tdCi, tdNt, tdRel, tdAppr);
      tbody.append(tr);
    }

    table.append(thead, tbody);
    scroll.append(table);
    wrap.append(scroll);
    rowsEl.replaceChildren(wrap);
  } catch (err) {
    if (requestVersion !== renderVersion || seq !== crossRepoDeliverySeq) return;
    $('count').textContent = '跨仓交付健康快照读取失败';
    const card = consoleState('跨仓交付健康快照暂时无法读取', readErrorText(err), {
      tone: 'error',
      retry: () => render().catch(error),
    });
    rowsEl.replaceChildren(card);
  } finally {
    if (requestVersion === renderVersion) rowsEl.removeAttribute('aria-busy');
  }
}
