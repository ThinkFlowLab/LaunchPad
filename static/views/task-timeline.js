// The time line of a task: who did what, where it stopped and what happens now. It mixes `activity` of GET
// /api/tasks/:id, the role runs, the milestones a role reported and the events the task was given, in one order by time.
// Everything shown is on record; a part nobody recorded is left out.

const taskEntryIcons = { created: 'plus', paused: 'user', cancelled: 'user', retried: 'user', config_adopted: 'gear', contract_revised: 'file', merge_approved: 'user', decided: 'user',
  instruction: 'message', steering: 'message', priority: 'sliders', timer_set: 'calendar', timer_cancelled: 'calendar', waiting: 'webhook', wait_cancelled: 'webhook', woken: 'webhook', stopped: 'alert', finished: 'badge', published: 'pr' };
/** Who did it: the reader, a person whose name the server may give, the project controller or a role by its name. */
function taskActorName(actor, runs = []) {
  if (actor?.by === 'self') return t('task.you');
  if (actor?.by === 'user') return actor.name || t('task.someone');
  if (actor?.by === 'manager') return t('task.controller');
  if (actor?.by === 'role') return taskRoleName(actor.role, runs);
  return t('task.platform');
}
const taskRoleName = (role, runs = []) => runs.findLast(run => run.role === role)?.name || role || t('task.a_role');
/** The cause of a stop. The server names it in Chinese; the English page has its own name for each kind of cause. */
const taskCauseText = cause => !cause?.cause ? '' : currentLocale() === 'en' ? t('task.cause_' + cause.cause) : cause.label || '';
const taskCoded = (text, code) => text && code ? t('task.coded', { text, code }) : text || code || '';
// Why the controller stopped the task itself: its reason, who has to act and when the task can go on.
const taskAskedText = asked => [asked.reason, asked.help_from && t('task.asked_from', { who: asked.help_from }), asked.resume_condition && t('task.asked_until', { when: asked.resume_condition })];
// A subscription's hints, and what wakes the task.
const taskWaitText = (events, hints) => [(events || []).join(' / ') || t('task.repository_events'), formatSubscriptionHints(hints)].filter(Boolean).join(' · ');

/** What an entry of `activity` says: its title, and the lines under it. */
function taskActivityText(entry, runs) {
  const who = taskActorName(entry.actor, runs), cut = entry.cut ? t('task.cut') : '';
  const because = entry.reason ? t('task.reason', { reason: entry.reason }) : '';
  switch (entry.kind) {
    case 'decided': return [entry.option ? sentence('task.did_decided', { who }, { option: entry.option }) : sentence('task.did_answered', { who }), entry.text, cut];
    case 'instruction': return [sentence('task.did_instruction', { who }), entry.text, cut, because];
    case 'steering': {
      const role = entry.role ? taskRoleName(entry.role, runs) : t('task.a_role');
      return [sentence('task.did_instruction', { who }), entry.text, cut, sentence('task.steering_' + entry.state, { role }, { time: taskEntryTime(entry.state_at) }) + (entry.reply ? t('task.steering_reply', { reply: entry.reply }) : '')];
    }
    case 'priority': return [sentence('task.did_priority', { who }, { from: entry.from || '—', to: entry.to }), because];
    case 'timer_set': return [sentence('task.did_timer_set', { who }, { time: timestamp(entry.wake_at) }), entry.note];
    case 'timer_cancelled': return [sentence('task.did_timer_cancelled', { who }), because];
    case 'waiting': return [sentence('task.did_waiting', { who }, { what: taskWaitText(entry.events, entry.hints) }), entry.note, entry.timeout_at ? t('task.wait_until', { time: timestamp(entry.timeout_at) }) : ''];
    case 'wait_cancelled': return [sentence('task.did_wait_cancelled', { who }), because];
    case 'woken': return [t(['timeout', 'scheduled', 'manager_assigned'].includes(entry.reason) ? 'task.woken_' + entry.reason : 'task.woken'), entry.reason === 'scheduled' ? '' : entry.summary];
    case 'stopped': if (entry.asked) return [sentence(entry.code === 'manager_needs_help' ? 'task.did_ask_help' : 'task.did_defer', { who: t('task.controller') }), ...taskAskedText(entry.asked)];
      return [t('task.did_stop', { reason: taskCoded(taskCauseText(entry) || stateText(entry.status), entry.code) })];
    case 'finished': return [t('task.did_finish', { state: stateText(entry.status) })];
    default: return [sentence('task.did_' + entry.kind, { who }), because];
  }
}

// Today's entries need only the clock; the full time is the hint.
function taskEntryTime(at) {
  const full = timestamp(at);
  return !full ? '' : full.slice(0, 10) === timestamp(Date.now()).slice(0, 10) ? full.slice(11, 16) : full.slice(5, 16);
}
function taskTimeNode(at) {
  const node = element('time', taskEntryTime(at), 'task-entry-time');
  node.dateTime = new Date(at).toISOString(); node.title = timestamp(at);
  return node;
}
// A long text keeps its first lines in sight; the rest opens in place.
function taskLongText(text, className = '') {
  const line = element('p', text, 'task-entry-text' + (className ? ' ' + className : ''));
  if (text.length <= 320 && text.split('\n').length <= 6) return [line];
  line.classList.add('is-clamped');
  const more = button(t('task.show_all'), () => {
    const closed = line.classList.toggle('is-clamped');
    more.textContent = closed ? t('task.show_all') : t('task.show_less'); more.setAttribute('aria-expanded', String(!closed));
  }, 'btn-text task-more');
  more.setAttribute('aria-expanded', 'false');
  return [line, more];
}
function taskEntryNode(item) {
  const node = element('div', '', 'task-entry' + (item.tone ? ' is-' + item.tone : '')), icon = element('span', '', 'task-entry-icon');
  const body = element('div', '', 'task-entry-body'), head = element('div', '', 'task-entry-head');
  node.dataset.entry = item.key; icon.append(consoleIcon(item.icon)); icon.setAttribute('aria-hidden', 'true');
  head.append(element('p', item.title, 'task-entry-title'));
  if (item.at && Number.isFinite(Date.parse(item.at))) head.append(taskTimeNode(item.at));
  body.append(head);
  for (const line of item.lines || []) if (line) body.append(...taskLongText(line));
  for (const made of item.nodes?.() || []) body.append(made);
  node.append(icon, body);
  return node;
}

/** Everything of the time line except the role runs, oldest first, and what goes on now as its last entry. */
function taskEntries(detail, { roles = null, purposes = {}, progress = null, summary = null } = {}) {
  const { task } = detail, runs = Array.isArray(detail.role_runs) ? detail.role_runs : [], activity = detail.activity?.entries || [], items = [];
  const add = (key, at, icon, title, lines = [], extra = {}) => items.push({ key, at, icon, title, lines: lines.filter(Boolean), ...extra });

  const opened = activity.find(entry => entry.kind === 'created'), cause = (detail.dispatch || []).find(event => event.relation === 'created');
  add('created', task.created_at, 'plus', opened ? sentence('task.did_created', { who: taskActorName(opened.actor) }) : t(cause ? 'task.opened_by_event' : 'task.opened'),
    [cause && cardText(cause.summary), cause?.reason && t('task.reason', { reason: cause.reason }), task.origin && taskOriginCaption(task.origin), detail.activity?.truncated && t('task.truncated')]);
  for (const event of detail.dispatch || []) {
    if (event.relation !== 'created') add('event:' + event.event_id, event.decided_at || event.created_at, 'webhook', t('task.given_event'), [cardText(event.summary), event.reason && t('task.reason', { reason: event.reason })]);
  }
  for (const stone of summary?.delivery_summary?.milestones || []) {
    // What a person said while the task ran has an entry of its own.
    if (stone.key === 'steering' || !stone.at) continue;
    const list = (key, values) => values?.length ? t('task.milestone_' + key, { list: values.join(currentLocale() === 'en' ? '; ' : '；') }) : '';
    add('milestone:' + stone.key, stone.at, 'tasks', t('task.milestone_' + stone.key), [stone.summary, list('changes', stone.items), list('acceptance', stone.acceptance), list('tests', stone.tests), stone.human_action && t('task.milestone_human', { action: stone.human_action })],
      stone.key === 'stopped' ? { tone: 'warning' } : {});
  }

  // The last entry says how the task stands now, so the record of the same stop or end is not told again before it.
  const ended = ['paused', 'cancelled'].includes(task.status) && taskStopText(task) ? activity.findLast(entry => entry.kind === task.status)
    : activity.findLast(entry => (entry.kind === 'stopped' || entry.kind === 'finished') && entry.status === task.status && (entry.kind === 'finished' || entry.code === (task.error_code || null)));
  const later = ended && activity.slice(activity.indexOf(ended) + 1).some(entry => entry.kind === 'retried' || entry.kind === 'stopped');
  const standing = later ? null : ended;
  for (const entry of activity) {
    if (entry === standing || entry.kind === 'created') continue;
    if (entry.kind === 'published') { add(entry.id, entry.at, 'pr', '', [], { published: [entry] }); continue; }
    const [title, ...lines] = taskActivityText(entry, runs);
    add(entry.id, entry.at, taskEntryIcons[entry.kind] || 'pulse', title, lines, { stop: entry.kind === 'stopped' ? entry.status + '|' + entry.code : null, tone: entry.kind === 'stopped' ? 'warning' : '' });
  }
  const now = taskNow(detail, { roles, purposes, progress, asked: standing?.asked });
  return { items, now: { key: 'now', at: standing?.at || (terminalStates.includes(task.status) ? task.updated_at : null), ...now } };
}

/**
 * Puts the nodes of the role runs and the entries in one order by time. A stop that directly follows a run which did not
 * get through is written into that run; the same stop several times in a row, and what was published together, are one
 * entry each. A node whose text did not change stays the same node, so the poll never takes the focus from a button in it.
 */
function arrangeTaskEntries(container, entries, runNodes, runs) {
  const time = value => { const at = Date.parse(value || ''); return Number.isNaN(at) ? 0 : at; };
  const rows = [...entries.items.map(item => ({ ...item })), ...runs.map((run, index) => ({ run, node: runNodes[index], at: run.started_at }))]
    .map((row, index) => ({ row, index })).sort((a, b) => time(a.row.at) - time(b.row.at) || a.index - b.index).map(({ row }) => row);
  const shown = [], stops = new Map();
  for (const row of rows) {
    const last = shown.at(-1);
    const told = last?.run && stops.get(last.node);
    if (row.stop && told?.stop === row.stop) { told.times++; told.until = row.at; continue; }
    if (row.stop && last?.run && !told && ['failed', 'paused', 'returned'].includes(last.run.state)) { stops.set(last.node, { stop: row.stop, title: row.title, times: 1 }); continue; }
    if (row.stop && last?.stop === row.stop) { last.times = (last.times || 1) + 1; last.until = row.at; continue; }
    if (row.published && last?.published) { last.published.push(...row.published); continue; }
    shown.push(row.published ? { ...row, published: [...row.published] } : row);
  }
  const repeated = (times, until) => t('task.stopped_times', { count: times, time: taskEntryTime(until) });
  const kept = container._entries || new Map(), next = new Map();
  const nodeOf = item => {
    if (item.times) item.lines = [...item.lines, repeated(item.times, item.until)];
    if (item.published) Object.assign(item, taskPublished(item.published));
    const sign = JSON.stringify([currentLocale(), item.key, item.at, item.icon, item.tone, item.title, item.lines, item.sign, taskEntryTime(item.at)]), old = kept.get(item.key);
    const made = old?.sign === sign ? old : { sign, node: taskEntryNode(item) };
    next.set(item.key, made);
    return made.node;
  };
  for (const node of runNodes) {
    const told = stops.get(node);
    setRunStop(node, !told ? '' : told.times > 1 ? told.title + ' · ' + repeated(told.times, told.until) : told.title);
  }
  const nodes = [...shown.map(row => row.run ? row.node : nodeOf(row)), nodeOf(entries.now)];
  container._entries = next;
  return nodes;
}
// Where the task stopped after this run, under the run's own summary.
function setRunStop(node, text) {
  const summary = node?._summaryParts?.summary;
  if (!summary || (node._stopText || '') === text) return;
  node._stopText = text;
  node._stop?.remove();
  node._stop = text ? element('p', text, 'role-run-stop') : null;
  if (node._stop) summary.append(node._stop);
}
// Comments, labels and a pull request written in one go are one entry with a link to each.
function taskPublished(list) {
  const names = { comment: 'task.pub_comment', review: 'task.pub_review', label: 'task.pub_label', branch: 'task.pub_branch', pull_request: 'task.pub_pull_request' };
  const kinds = new Map();
  for (const entry of list) kinds.set(entry.what, (kinds.get(entry.what) || 0) + 1);
  const name = (what, count) => (Object.hasOwn(names, what) ? t(names[what]) : what) + (count > 1 ? ' × ' + count : '');
  const links = list.filter(entry => entry.url), once = new Set();
  return { title: t('task.did_publish', { what: [...kinds].map(([what, count]) => name(what, count)).join(currentLocale() === 'en' ? ', ' : '、') }), sign: links.map(entry => entry.url),
    nodes: () => {
      if (!links.length) return [];
      const row = element('p', '', 'task-entry-links');
      for (const entry of links) if (!once.has(entry.url) && once.add(entry.url)) row.append(link(entry.url, name(entry.what, 1)));
      return [row];
    } };
}

/**
 * How the task stands: a title, the lines that explain it and the button that solves it. Only recorded facts are used:
 * the status and its cause, the runs and the work handed to them, and the next action the controller wrote down. While
 * the records of the work handed out are not all read, nobody is named.
 */
function taskNow(detail, { roles = null, purposes = {}, progress = null, asked = null } = {}) {
  const { task } = detail, record = task.structured, cause = task.error_cause, status = task.status;
  const say = (tone, icon, title, ...lines) => ({ tone, icon, title, lines: lines.filter(Boolean) });
  if (['succeeded', 'completed', 'pr_opened'].includes(status)) {
    const accepted = record?.acceptance && ['pass', 'pass_with_issues'].includes(record.acceptance.outcome) && record.candidate?.id === record.acceptance.candidate_id && record.revision === record.acceptance.revision;
    return say('success', 'badge', stateText(status), !record?.candidate ? '' : t(accepted ? 'task.now_accepted' : 'task.now_unaccepted'), status === 'pr_opened' ? t('task.now_pr_opened') : '');
  }
  const stopped = taskStopText(task);
  if (stopped) return say(status === 'paused' ? 'warning' : '', 'user', stopped, status === 'paused' ? t('task.now_paused') : '');
  if (status === 'cancelled') return say('', 'alert', t('task.now_cancelled'), obsoleteTask(task) ? cause?.action : '');
  if (status === 'superseded') return say('', 'alert', t('task.now_superseded'));
  if (status === 'queued') {
    if (task.error_code === 'maintenance_paused') return say('info', 'calendar', t('task.now_maintenance'), t('task.now_maintenance_text'));
    if (task.error_code === 'preempted_by_priority') return say('info', 'calendar', t('task.now_preempted'), t('task.now_preempted_text', { seq: task.queue_seq ?? '—' }));
    return say('info', 'calendar', t('task.now_queued'));
  }
  const blocked = status === 'waiting_coordination' ? record?.children?.blocked : null;
  if (blocked) return { ...say('warning', 'tasks', t('task.now_children', { reason: taskCauseText(blocked) || blocked.label, count: blocked.count }), blocked.action), ...taskNowButtons(task, blocked.children) };
  if (status === 'waiting_coordination' && task.error_code === 'task_children_pending') return say('info', 'tasks', t('task.now_children_running'));
  if (status === 'waiting_event') {
    const waits = (detail.event_subscriptions || []).filter(sub => sub.state === 'active'), timer = waits.find(isWakeupSubscription), event = waits.find(sub => !isWakeupSubscription(sub));
    return say('info', timer ? 'calendar' : 'webhook', timer ? t('task.now_timer', { time: timestamp(timer.timeout_at) }) : event ? t('task.now_waiting', { what: taskWaitText(event.events, event.hints) }) : stateText(status), (timer || event)?.note);
  }
  if (status === 'waiting_configuration' && task.error_code === 'repository_has_no_commit') return say('warning', 'alert', t('task.now_no_commit'));
  if (status === 'waiting_pr_head') return say('info', 'pr', t('task.now_pr_head'), t('task.now_pr_head_text', { sha: task.pushed_sha?.slice(0, 12) || '—' }));
  if (Object.hasOwn(ownershipErrors, task.error_code || '')) return say('warning', 'alert', t('task.' + task.error_code), t('task.now_ownership'));
  if (status === 'failed' || status === 'paused' || status === 'retry_wait' || status.startsWith('waiting_') || ['needs_replan', 'needs_help'].includes(status)) {
    const answer = status === 'needs_help' && detail.can_manage !== false ? '#/inbox?item=' + encodeURIComponent(detail.delivery_mainline?.bucket === 'needs_human' ? detail.delivery_mainline.count_key : 'task:' + task.id) : null;
    const retry = task.next_run_at ? t('task.next_retry', { time: timestamp(task.next_run_at) }) : '';
    if (asked) return { ...say('warning', status === 'needs_help' ? 'user' : 'calendar', sentence(status === 'needs_help' ? 'task.did_ask_help' : 'task.did_defer', { who: t('task.controller') }), ...taskAskedText(asked), status === 'retry_wait' ? retry : ''), ...taskNowButtons(task, [], answer) };
    const label = taskCauseText(cause) || (status === 'failed' ? '' : stateText(status)), failed = label || task.error_code ? 'task.now_failed' : 'task.now_failed_unknown';
    const again = cause && !cause.retry_cycle && status === 'retry_wait' && task.error_code !== 'github_rate_limited' && task.retry_count ? t('task.retried', { count: task.retry_count }) : '';
    const next = cause?.attempt_retry ? retry : '';
    return { ...say(status === 'failed' ? 'danger' : 'warning', 'alert', t(status === 'failed' ? failed : 'task.now_stopped', { reason: taskCoded(label, task.error_code) }), task.error_detail, cause?.action, [again, next].filter(Boolean).join(' ')), ...taskNowButtons(task, [], answer) };
  }
  // Without a recorded call the server names the phase instead, which the title already says.
  const action = ['reading', 'editing', 'command'].includes(progress?.current_action?.kind) ? progress.current_action.text : '', doing = action && status === 'running' ? t('task.now_doing', { text: action }) : '';
  const going = (title, ...lines) => say('info', 'pulse', title, ...lines, doing);
  if (status === 'publishing' || task.phase === 'publish') return going(t('task.now_publishing'));
  if (roles?.runs.some(run => run.role === 'qa' && run.status === 'running')) return going(t('task.now_checking'));
  if (roles && !roles.complete) return going(t('task.now_running'), t('task.now_incomplete', { count: roles.assignments.length }));
  const working = roles?.assignments.filter(a => a.status === 'running' && !['manager', 'qa'].includes(a.role)).at(-1);
  if (working) return going(sentence('task.now_working', { role: roleLabel(working.role, working.name) }), purposes[working.id]);
  if (task.phase === 'prepare') return going(t('task.now_preparing'));
  if (task.phase === 'validate') return going(t('task.now_testing'));
  const next = record?.progress?.next_action ? t('task.now_next', { text: record.progress.next_action }) : '';
  if (!roles) return going(t('task.now_running'), t('task.now_no_roles'));
  if (task.phase === 'acceptance') return going(t('task.now_acceptance'));
  if (task.origin?.source_kind === 'role' && task.origin.executor_role) return going(sentence('task.now_working', { role: task.origin.executor_role_name || task.origin.executor_role }), next);
  const active = detail.role_flow?.active_role;
  if (active && active !== 'manager') return going(sentence('task.now_working', { role: taskRoleName(active, detail.role_runs) }), next);
  const controller = controllerOf(roles);
  if (controller) return going(sentence('task.now_deciding', { role: roleLabel(controller.role, roles.snapshot?.(controller.snapshot_id)?.name) }), next);
  return going(t('task.now_running'), next);
}
// The page where the cause can be solved, where a question is answered, and the tasks that hold this one up.
function taskNowButtons(task, children = [], answer = null) {
  const destination = taskConfigurationDestination(task);
  return { sign: [destination?.section, answer, children.map(child => [child.id, child.status, child.error_code, child.recovery])], nodes: () => {
    const nodes = [];
    if (children.length) {
      const list = element('ul', '', 'task-blocked-children');
      for (const child of children) {
        const item = element('li', '');
        item.append(button(t('task.child', { id: child.id }), () => openTask(child.id).catch(error), 'quiet linkish'), element('span', ` · ${stateText(child.status)} · ${child.error_code || t('task.no_code')} · ${child.recovery}`));
        list.append(item);
      }
      nodes.push(list);
    }
    if (answer) { const go = element('a', t('task.answer'), 'button-link'); go.href = answer; const row = element('div', '', 'actions'); row.append(go); nodes.push(row); }
    if (destination) {
      const row = element('div', '', 'actions');
      row.append(button(destination.caption, () => {
        rememberInboxReturn(taskReturnOrigin, task.repository_id);
        leaveTaskDetailPage();
        openProject(task.repository_id, destination.section);
      }, ''));
      nodes.push(row);
    }
    return nodes;
  } };
}
