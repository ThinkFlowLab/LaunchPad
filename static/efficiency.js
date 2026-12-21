// #50 S2: global Efficiency dashboard. It reads the shared cross-repo delivery snapshot (now including the four
// Owner-approved headline metrics and their health lamps) and deep-links every lamp into the project's delivery view.
// No separate data endpoint, migration or model call is introduced here.
async function renderEfficiencyPage(request) {
  const page = $('console-page');
  if (!page) return;
  const head = element('div', '', 'console-page-head console-page-head-split');
  const title = element('div', '', 'console-page-head-copy');
  title.append(
    element('p', '效率', 'eyebrow'),
    element('h1', '效率'),
    element('p', '按项目查看四项头条交付指标的健康灯：Ready→合入耗时、检视响应与往返、AI 检视采纳/驳回、CI 首次通过率。数值与近 30 天前的基线窗口对比，绿灯不差于基线、黄灯超过 1.0–1.25 倍、红灯超过 1.25 倍或出现回滚/逃逸信号；已合 PR 不足 10 个标记为数据不足。', 'muted'),
  );
  const refresh = button('刷新效率', () => { void renderEfficiencyPage(++renderVersion); }, 'btn-secondary');
  refresh.dataset.testid = 'efficiency-refresh';
  head.append(title, refresh);

  const root = element('div', '', 'eff-page');
  root.dataset.testid = 'efficiency-page';
  const body = element('div', '', 'eff-page-body');
  body.setAttribute('aria-busy', 'true');
  body.append(consoleState('正在读取项目效率', '读取各项目近 30 天交付指标与基线窗口。', { tone: 'loading' }));
  root.append(body);
  page.replaceChildren(head, root);

  const alive = () => request === renderVersion && tab === 'efficiency' && root.isConnected;
  const load = async () => {
    body.setAttribute('aria-busy', 'true');
    try {
      const data = await api('/api/pr-metrics/cross-repo-snapshot?window=30d');
      if (!alive()) return;
      const rows = Array.isArray(data?.repositories) ? data.repositories : [];
      body.replaceChildren();
      if (!rows.length) {
        body.append(consoleState('还没有可查看的项目', '当前账号下没有可读取的项目交付数据。'));
        return;
      }
      const strip = element('div', '', 'wb-status-strip eff-summary-strip');
      const counts = { green: 0, yellow: 0, red: 0, gray: 0 };
      let rollback = 0;
      for (const row of rows) {
        if (row.headline?.rollback_escape) rollback++;
        for (const metric of row.headline?.metrics || []) {
          if (Object.hasOwn(counts, metric.status)) counts[metric.status]++;
        }
      }
      const pill = (label, value, tone = '') => {
        const box = element('div', '', `wb-strip-pill${tone ? ' ' + tone : ''}`);
        box.append(element('span', label, 'wb-strip-label'), element('strong', value, 'wb-strip-value'));
        return box;
      };
      strip.append(
        pill('项目', String(rows.length), ''),
        pill('绿灯', String(counts.green), counts.green ? 'is-success' : ''),
        pill('黄灯', String(counts.yellow), counts.yellow ? 'is-warning' : ''),
        pill('红灯', String(counts.red), counts.red ? 'is-danger' : ''),
        pill('数据不足', String(counts.gray), ''),
        ...(rollback ? [pill('回滚/逃逸项目', String(rollback), 'is-danger')] : []),
      );
      body.append(strip);

      // Reuse the authenticated export endpoint for the card's repository and the window the dashboard is showing;
      // the API returns the file envelope (JSON payload or CSV content), so the browser downloads it as a blob.
      const windowName = String(data?.window?.name || '30d');
      const exportMetrics = async (row, format, status) => {
        const repoId = String(row.repository_id);
        status.textContent = '正在准备导出…';
        try {
          const exported = await api(`/api/repositories/${encodeURIComponent(repoId)}/pr-metrics/export?format=${format}&window=${encodeURIComponent(windowName)}`);
          if (!alive()) return;
          const filename = String(exported?.filename || `pr-metrics-${repoId}.${format}`);
          const content = format === 'csv' ? String(exported?.content ?? '') : JSON.stringify(exported, null, 2);
          const type = format === 'csv' ? String(exported?.content_type || 'text/csv; charset=utf-8') : 'application/json';
          const address = URL.createObjectURL(new Blob([content], { type }));
          const anchor = document.createElement('a');
          anchor.href = address;
          anchor.download = filename;
          anchor.click();
          setTimeout(() => URL.revokeObjectURL(address), 1000);
          status.textContent = `已导出 ${filename}`;
        } catch (err) {
          if (!alive()) return;
          status.textContent = `导出失败：${readErrorText(err)}`;
        }
      };

      const list = element('div', '', 'eff-project-list');
      for (const row of rows) {
        const card = element('article', '', 'eff-project-card');
        card.dataset.testid = 'efficiency-project-card';
        card.dataset.projectId = String(row.repository_id);
        const cardHead = element('div', '', 'eff-project-head');
        const name = element('a', row.full_name || `项目 ${row.repository_id}`, 'eff-project-link');
        name.href = `#/projects/${encodeURIComponent(String(row.repository_id))}/overview`;
        const metricsLink = element('a', '交付指标 →', 'wb-section-link');
        metricsLink.href = `#/projects/${encodeURIComponent(String(row.repository_id))}/overview/delivery?window=30d`;
        metricsLink.dataset.testid = 'efficiency-project-delivery-link';
        const actions = element('div', '', 'eff-project-actions');
        actions.append(metricsLink);
        const exportRow = element('div', '', 'eff-export-row');
        const exportStatus = element('span', '', 'eff-export-status');
        exportStatus.dataset.testid = 'efficiency-export-status';
        exportStatus.setAttribute('role', 'status');
        exportStatus.setAttribute('aria-live', 'polite');
        for (const [format, caption] of [['json', '导出 JSON'], ['csv', '导出 CSV']]) {
          const exportButton = button(caption, () => { void exportMetrics(row, format, exportStatus); }, 'btn-secondary');
          exportButton.dataset.testid = `efficiency-export-${format}`;
          exportButton.dataset.format = format;
          exportButton.dataset.repositoryId = String(row.repository_id);
          exportButton.setAttribute('aria-label', `${row.full_name || `项目 ${row.repository_id}`} ${caption}`);
          exportRow.append(exportButton);
        }
        exportRow.append(exportStatus);
        actions.append(exportRow);
        cardHead.append(name, actions);
        card.append(cardHead);
        const headline = row.headline;
        if (headline?.window) {
          const from = String(headline.window.from || '').slice(0, 10);
          const to = String(headline.window.to || '').slice(0, 10);
          const baseFrom = String(headline.window.baseline_from || '').slice(0, 10);
          const baseTo = String(headline.window.baseline_to || '').slice(0, 10);
          card.append(element('p', `对比窗口：近 30 天 ${from} ~ ${to} · 基线 ${baseFrom} ~ ${baseTo} · 已合 PR ${Number(headline.merged_current || 0)} / 基线 ${Number(headline.merged_baseline || 0)}`, 'eff-window-note'));
        }
        const cohort = row.throughput_30d;
        if (cohort) {
          card.append(element('p', cohort.samples
            ? `有效合入 ${cohort.effective} / ${cohort.samples}（满 30 天） · 同批回滚率 ${cohort.revert_rate_per_1k}‰`
            : '有效合入与同批回滚率 · 暂无满 30 天的样本', 'eff-window-note'));
        }
        card.append(renderEfficiencyHeadline(row, { compact: false }));
        list.append(card);
      }
      body.append(list);
    } catch (err) {
      if (!alive()) return;
      body.replaceChildren(consoleState('项目效率未能读取', `${readErrorText(err)}。尚不能判断各项目的效率健康状态。`, {
        tone: 'error',
        retry: () => void load(),
      }));
    } finally {
      if (alive()) body.removeAttribute('aria-busy');
    }
  };
  await load();
}
