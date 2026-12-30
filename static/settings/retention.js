// Each category loads only what its cards show.
// Cleanup by days (#671): one form for every window, saved with PUT /api/storage/retention (platform administrators,
// audited) and applied by the daily cleanup; group chats keep their own per-chat setting, summarised here.
async function retentionCard(size, count, time, refresh) {
  const view = await api('/api/storage/retention'), section = settingsCard('空间回收', 'h2'), form = element('form', '', 'project-form');
  const { settings, defaults, bounds } = view, status = note(''); status.setAttribute('role', 'status');
  const ci = view.ci_deliveries ?? { payload_days: 3, row_days: 7 };
  const ciParts = [];
  if (ci.payload_days != null) ciParts.push(`${ci.payload_days} 天清正文`);
  if (ci.row_days != null) ciParts.push(`${ci.row_days} 天删无活跃引用行`);
  const ciSummary = ciParts.length ? ciParts.join('、') : '已由环境变量关闭';
  const number = (name, value, [min, max]) => input(name, value ?? '', { type: 'number', min, max, step: 1 });
  const fields = [
    ['trajectory_days', '轨迹正文：任务结束后保留天数（留空不过期）', `结束的任务和事件分派的轨迹文件，关闭超过这么多天后删除；会话的轨迹不删。同一次运行的模型请求、工具调用和日志在同一个文件里，所以按文件整体删除。同一窗口也清理 bot-data 上已结束任务的 browser-evidence/ 截图目录；没有对应任务的目录视为遗留并删除。`],
    ['manager_payload_days', 'manager 重复正文保留天数', `默认 ${defaults.manager_payload_days} 天。控制面另存了同样的请求和结果。`],
    ['workspace_finished_days', '任务工作区：任务结束后保留天数', `默认 ${defaults.workspace_finished_days} 天；没有任务记录的目录也按这个。为打开的 PR 保留的不受影响。`],
    ['workspace_failed_days', '任务工作区：任务失败后保留天数', `默认 ${defaults.workspace_failed_days} 天。`],
    ['webhook_payload_days', 'Webhook 投递正文保留天数（核心事件留空不过期）', `至少 ${bounds.webhook_payload_days[0]} 天。核心业务投递删除正文后仍保留记录行、状态和 sha256；高频 CI 投递（check_run / workflow_job / workflow_run / check_suite）不受留空影响，按服务端分级策略回收（当前：${ciSummary}）。`],
    ['project_notes_keep_versions', '项目知识历史：每文件至少保留版本数（留空不过期）', `默认 ${defaults.project_notes_keep_versions ?? 50} 个版本。裁剪 ../notes/.write-history 时始终保留最新版本，并满足版本数与保留天数的并集要求，再安全清理孤立 blob。`],
    ['project_notes_keep_days', '项目知识历史：保留天数（留空不过期）', `默认 ${defaults.project_notes_keep_days ?? 30} 天。夜间自动记忆整理产生的历史版本也按此规则裁剪。`],
    ['feedback_days', '角色意见箱保留天数（留空不过期）', `默认永久保留。设置天数后，超过保留期的历史角色意见及其压缩正文文件由每日清理删除；每日清理也会自动清扫超过 1 小时的无主孤儿文件。`]];
  const controls = {}, windows = element('div', '', 'storage-windows');
  for (const [key, label, help] of fields) {
    controls[key] = number(key, settings[key], bounds[key] || [1, 10000]);
    const group = element('div');
    group.append(field(label, controls[key]), note(help)); windows.append(group);
  }
  form.append(windows);
  const overrides = costTable(['项目', '保留天数']), perProject = {};
  overrides.wrap.classList.add('storage-overrides');
  for (const project of view.projects) {
    const control = number('trajectory_days_' + project.id, settings.trajectory_days_by_project[project.id], bounds.trajectory_days);
    // #882: the project name is in a sibling cell, and a sibling is not an accessible name — name the input itself.
    control.setAttribute('aria-label', `${project.name} 轨迹正文保留天数`);
    perProject[project.id] = control;
    const row = document.createElement('tr'), cell = document.createElement('td'); cell.append(perProject[project.id]); row.append(element('td', project.name), cell); overrides.body.append(row);
  }
  if (view.projects.length) form.append(element('p', '项目轨迹正文保留天数（留空沿用系统默认）', 'muted'), overrides.wrap);
  const save = element('button', '保存清理设置'); save.type = 'submit';
  form.append(status, save);
  form.addEventListener('submit', async event => {
    event.preventDefault(); announceSave(status, '', false);
    const value = control => control.value.trim() === '' ? null : Number(control.value);
    const body = Object.fromEntries(fields.map(([key]) => [key, value(controls[key])]));
    for (const key of ['manager_payload_days', 'workspace_finished_days', 'workspace_failed_days']) if (body[key] === null) body[key] = defaults[key];
    body.trajectory_days_by_project = Object.fromEntries(Object.entries(perProject).map(([id, control]) => [id, value(control)]));
    save.disabled = true;
    try { await api('/api/storage/retention', 'PUT', body); announceSave(status, '已保存，下一次每日清理按新设置执行。', false); }
    catch (err) { announceSave(status, readErrorText(err), true); } finally { save.disabled = false; }
  });
  const settingsPanel = element('details', '', 'storage-settings');
  settingsPanel.append(element('summary', '保留天数与项目设置'));
  const action = element('button', '立即回收'), outcome = note('');
  action.type = 'button'; outcome.setAttribute('role', 'status');
  function show(result) {
    action.disabled = result?.status === 'running';
    const when = result?.finished_at ? time(result.finished_at) + ' · ' : '';
    const totals = '已清理 ' + count(result?.count ?? 0) + ' 项，文件 ' + size(result?.file_bytes ?? 0) + '，库内正文 ' + size(result?.payload_bytes ?? 0);
    const messages = { running: '正在按已保存策略回收…', completed: when + (result?.count ? totals : '没有可回收内容。'),
      partial: when + totals + '。有 ' + count(result?.failed) + ' 项清理失败，可稍后重试。',
      failed: '回收失败，请核对统计后重试。', interrupted: '上次回收被服务重启中断，可重新执行。' };
    announceSave(outcome, messages[result?.status] ?? '', ['failed', 'partial', 'interrupted'].includes(result?.status));
  }
  async function follow(result) {
    show(result);
    while (result?.status === 'running') {
      await new Promise(resolve => setTimeout(resolve, 1000));
      if (!section.isConnected) return;
      result = await api('/api/storage/reclaim'); show(result);
    }
    if (section.isConnected) {
      const updated = await api('/api/storage/retention');
      history.replaceChildren(cleanupFacts(updated));
      await refresh?.(section);
    }
  }
  function problem(err) { action.disabled = false; announceSave(outcome, '无法确认回收状态，请稍后重试。' + readErrorText(err), true); }
  action.addEventListener('click', async () => {
    if (action.disabled) return;
    show({ status: 'running' });
    try { await follow(await api('/api/storage/reclaim', 'POST', {})); } catch (err) { problem(err); }
  });
  show(view.reclaim);
  if (view.reclaim?.status === 'running') void follow(view.reclaim).catch(problem);
  section.append(note('按已保存天数清理过期正文、证据和工作区。运行中的任务、会话及为打开的 PR 保留的工作区继续受保护。高频热表（分派事件、Webhook 入站队列、Webhook 去重回执、高频 CI 投递、分派线程与失败证据）自带默认安全保留期，不受留空设置影响；核心业务投递记录与其他历史审计、账本表仍按下方可选配置保留。'), action, outcome);
  settingsPanel.append(note(`设置了天数的类别，每天在后台分批清理一次：核心业务记录行、计费、审计和哈希保留，引用到已删正文的地方会显示「已过保留期删除」。留空表示核心业务类别不过期；高频 CI 投递仍按服务端策略（当前：${ciSummary}）自动分级清理。`), form);
  section.append(settingsPanel);
  const history = element('div');
  function cleanupFacts(current) {
    const last = current.last_cleanup;
    const failedTotal = (last?.trajectories?.failed ?? 0) + (last?.deliveries?.failed ?? 0) + (last?.ci_deliveries_pruned?.failed ?? 0) + (last?.evidence?.failed ?? 0) + (last?.feedback?.failed ?? 0) + (last?.commit_checks?.failed ?? 0)
      + (last?.event_subscriptions?.failed ?? 0) + (last?.dispatch_events?.failed ?? 0) + (last?.dispatch_failures?.failed ?? 0) + (last?.dispatch_threads?.failed ?? 0)
      + (last?.webhook_inbox?.failed ?? 0) + (last?.processed_deliveries?.failed ?? 0)
      + (last?.memory_consolidation_runs?.failed ?? 0) + (last?.project_notes?.failed ?? 0);
    return facts([
      ['最近一次清理', last?.finished_at ? `${time(last.finished_at)}：轨迹文件 ${count(last.trajectories?.count ?? 0)} 个（${size(last.trajectories?.bytes ?? 0)}），Webhook 正文 ${count(last.deliveries?.count ?? 0)} 条（${size(last.deliveries?.bytes ?? 0)}），CI 投递行 ${count(last.ci_deliveries_pruned?.count ?? 0)} 条（${size(last.ci_deliveries_pruned?.bytes ?? 0)}），浏览器证据 ${count(last.evidence?.count ?? 0)} 个目录（${size(last.evidence?.bytes ?? 0)}），角色意见箱 ${count(last.feedback?.count ?? 0)} 项（${size(last.feedback?.bytes ?? 0)}），分派事件 ${count(last.dispatch_events?.count ?? 0)} 条，分派线程 ${count(last.dispatch_threads?.count ?? 0)} 条，分派失败 ${count(last.dispatch_failures?.count ?? 0)} 条，Webhook 队列 ${count(last.webhook_inbox?.count ?? 0)} 条，Webhook 去重 ${count(last.processed_deliveries?.count ?? 0)} 条，提交检查记录 ${count(last.commit_checks?.count ?? 0)} 条，记忆整理记录 ${count(last.memory_consolidation_runs?.count ?? 0)} 条，项目知识历史 ${count(last.project_notes?.count ?? 0)} 条（${size(last.project_notes?.bytes ?? 0)}）`
        + (failedTotal ? `；${count(failedTotal)} 项没能清理，下次再试` : '')
        + (last.manager_window === null ? '；manager 没有应答，保留天数下次再同步' : '') + (last.last_error ? `；最近一个错误：${last.last_error}` : '') : '尚未运行'],
      ['会话记录', current.chats ? `${count(current.chats.configured)} / ${count(current.chats.chats)} 个会话设置了保留天数${current.chats.configured ? `（${current.chats.min_days}–${current.chats.max_days} 天）` : ''}；在「飞书会话」按会话设置` : '没有会话']]);
  }
  history.append(cleanupFacts(view));
  settingsPanel.append(history);
  return section;
}
