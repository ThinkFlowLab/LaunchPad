function consoleState(title, text, { tone = '', retry, retryLabel = t('action.reload'), retryId } = {}) {
  // #553: empty / loading / error share one component. `tone` stays the public
  // switch so existing callers keep working: '' is empty, 'loading' waits,
  // 'error' is a failure (role=alert) and must never be styled as an empty list.
  const kind = tone === 'error' ? 'error' : tone === 'loading' ? 'loading' : 'empty';
  if (kind === 'error' && sessionExpired) return sessionExpiredState(title, text);
  const box = element('div', '', 'console-state console-state-' + kind);
  box.setAttribute('role', kind === 'error' ? 'alert' : 'status');
  box.setAttribute('data-testid', 'console-state-' + kind);
  if (kind === 'loading') box.setAttribute('aria-busy', 'true');
  // #554: decorative inline mark for empty and error (loading keeps its spinner); consoleIcon() lives in shell.js,
  // which a bare test page may not load.
  if (kind !== 'loading' && typeof consoleIcon === 'function') { const mark = consoleIcon(kind === 'error' ? 'alert' : 'tray'); mark.classList.add('console-state-icon'); box.append(mark); }
  box.append(element('h2', title), element('p', text));
  if (retry) {
    const btn = button(retryLabel, retry, 'btn-secondary');
    btn.setAttribute('data-testid', 'console-state-retry');
    if (retryId) btn.id = retryId;
    box.append(btn);
  }
  return box;
}
const states = {
  accepted:['已接收','success'], invalid_signature:['签名无效','danger'], invalid_payload:['正文无效','danger'], payload_too_large:['正文过大','danger'],
  unknown_endpoint:['入口不存在','danger'], missing_event_or_delivery:['投递信息不全','danger'],
  queued:['待执行','info'], running:['执行中','info'], preparing:['准备中','info'], implementing:['开发中','info'], validating:['测试中','info'], publishing:['发布中','info'],
  succeeded:['已完成','success'], completed:['已完成','success'], pr_opened:['已创建 PR','success'], failed:['失败','danger'],
  waiting_configuration:['配置待补','warning'], waiting_environment:['等待环境','warning'], waiting_permission:['权限待处理','warning'],
  waiting_coordination:['等待协调','info'], waiting_event:['等待事件','info'],
  waiting_pr_head:['等待 PR 更新','info'], waiting_publication:['发布待确认','warning'], retry_wait:['等待重试','warning'], needs_help:['需要人工介入','warning'], needs_replan:['需重新规划','warning'], paused:['已暂停','warning'], cancelled:['已取消',''], superseded:['已过时',''],
  ready:['就绪','success'], busy:['执行中','info'], stopped:['已停止',''], provisioning:['创建中','info'], recovering:['恢复中','info'], resetting:['重置中','warning'], reset_failed:['重置失败','danger'], unavailable:['不可用','danger'], result_ready:['待发布','info'], deleted:['已移除','']
};
// A task someone paused or cancelled has no fault: one sentence says who did it, when, and how to go on. Null for every other task.
const taskStopCodes = { user_pause: '暂停', user_cancel: '取消', manager_pause: '暂停', manager_cancel: '取消' };
function taskStopText(task) {
  if (!['paused', 'cancelled'].includes(task?.status) || !Object.hasOwn(taskStopCodes, task.error_code || '')) return null;
  const action = taskStopCodes[task.error_code];
  const stop = task.stopped, who = task.error_code.startsWith('manager_') ? '项目 Manager' : stop?.by === 'self' ? '你' : stop?.name || '有人';
  return `${who}${stop?.at ? `${/[!-~]$/.test(who) ? ' ' : ''}于 ${timestamp(stop.at)} ` : ''}${action}了这个任务。${action === '暂停' ? '已有进度和证据都保留；需要继续时点「重试」。' : ''}`;
}
function state(value) { const [caption,tone]=states[value]||[value,'']; const badge=element('span',caption,'status'+(tone?' status-'+tone:''));badge.title=value;return badge; }
