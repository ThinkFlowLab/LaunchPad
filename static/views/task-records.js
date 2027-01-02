// Reads a task route that pages with `next_after` (oldest first) until the server says there is no more, so the newest
// records (the delegation running now) are never cut off. If the cursor stops moving forward, reading stops and the
// result is marked incomplete; callers must then not claim to know what is happening now.
async function pagedTaskRecords(path, key, after = 0) {
  let first = null, rows = [], complete = true;
  for (;;) {
    const value = await api(`${path}${path.includes('?') ? '&' : '?'}limit=100&after=${after}`), page = Array.isArray(value[key]) ? value[key] : [];
    first ||= value; rows = rows.concat(page);
    if (value.next_after == null) break;
    if (!page.length || !(Number(value.next_after) > after)) { complete = false; break; }
    after = Number(value.next_after);
  }
  return first && { ...first, [key]: rows, complete };
}
const taskRoleView = id => pagedTaskRecords(`/api/tasks/${encodeURIComponent(id)}/roles`, 'assignments').catch(() => null);
const runCaptions = { running: '进行中', completed: '已结束', succeeded: '已结束', fault: '中止', failed: '失败', interrupted: '中断', stopped: '已停止', cancelled: '已取消' };
const stopReasons = { role_revision_checkpoint: '换到新 revision', engine_restart: '控制面重启', cancel_timeout: '取消超时' };
const recoveryModes = { new_session: '新会话', checkpoint_transcript: '从检查点续接', native_resume: '原会话恢复', rebuilt_from_task_records: '按任务记录重建', fresh_evaluation: '全新验收' };
// A task's role records (GET /api/tasks/:id/roles). Each delegation keeps the runs that actually executed it, with the
// harness each run used, and the role's name and responsibility from the snapshot its latest run started with: a role
// instance may be rebound to another harness or definition later, which must not rewrite the past. Only a delegation
// that has not run yet takes the instance's current snapshot; one whose run has no readable snapshot (role_snapshot may
// be null) is marked as having no historical definition rather than borrowing today's.
// Null when the records cannot be read, so the page says so instead of guessing how the task ran.
function roleRecords(value) {
  if (!value || !Array.isArray(value.instances)) return null;
  const byInstance = new Map(value.instances.map(instance => [instance.id, instance])), runs = Array.isArray(value.runs) ? value.runs : [];
  const snapshots = value.snapshots && typeof value.snapshots === 'object' ? value.snapshots : {}, snapshot = id => id && Object.hasOwn(snapshots, id) ? snapshots[id] : null;
  return { instances: value.instances, runs, snapshot, complete: value.complete !== false,
    assignments: (Array.isArray(value.assignments) ? value.assignments : []).map(a => {
      const instance = byInstance.get(a.instance_id), mine = runs.filter(run => run.assignment_id === a.id);
      // Before its first run a delegation can only name the harness and definition its instance is bound to now.
      const harnesses = mine.length ? mine.map(run => run.harness).filter(Boolean).filter((id, at, list) => id !== list[at - 1]) : [instance?.harness].filter(Boolean);
      const definition = mine.length ? snapshot(mine.at(-1).role_snapshot) : snapshot(instance?.snapshot_id);
      return { ...a, role: instance?.role, name: definition?.name, responsibility: definition?.responsibility, definitionMissing: mine.length > 0 && !definition, runs: mine, harnesses, harness: harnesses.at(-1) };
    }) };
}
// The purpose the controller wrote for each delegation lives in its handoff event. Handoff events only accumulate, so
// later refreshes read only the events after the last one read, and only while some delegation has not been matched.
let handoffPurposes = { task: null, after: 0, purposes: {} };
async function rolePurposes(id, roles) {
  if (!roles?.assignments.length) return {};
  if (handoffPurposes.task !== id) handoffPurposes = { task: id, after: 0, purposes: {} };
  const cache = handoffPurposes;
  if (roles.assignments.every(a => Object.hasOwn(cache.purposes, a.id))) return cache.purposes;
  const page = await pagedTaskRecords(`/api/tasks/${encodeURIComponent(id)}/events?type=role_handoff&include_data=1`, 'events', cache.after).catch(() => null);
  for (const event of page?.events || []) {
    if (event.data?.assignment_id) cache.purposes[event.data.assignment_id] = typeof event.data.purpose === 'string' ? event.data.purpose : null;
    if (Number(event.id) > cache.after) cache.after = Number(event.id);
  }
  return cache.purposes;
}
const controllerOf = roles => roles?.instances.find(instance => instance.role === 'manager') || null;
