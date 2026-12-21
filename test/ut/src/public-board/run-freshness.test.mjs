import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { resolve } from 'node:path';

// Drives gsb.sync.Sync against an in-memory GitHub: unfinished runs are read again every round, runs GitHub
// answers 404 for are marked deleted, and per-workflow counts find completed runs deleted on GitHub (#235).
const PRELUDE = `
import sys, json, tempfile
from datetime import datetime, timedelta, timezone
from gsb.github import GitHubError
from gsb.sync import Sync, stamp

NOW = datetime(2026, 12, 21, 12, 0, 0, tzinfo=timezone.utc)
ago = lambda **kw: stamp(NOW - timedelta(**kw))

def row(id, status="completed", conclusion="success", created=None, wf=7, attempt=1):
    return {"id": id, "attempt": attempt, "name": "CI", "workflow_id": wf, "channel": "ci", "event": "push",
            "status": status, "conclusion": conclusion if status == "completed" else None, "branch": "main",
            "sha": "a" * 40, "created_at": created or ago(hours=3), "started_at": created or ago(hours=3),
            "updated_at": created or ago(hours=3), "url": f"https://github.com/octo/hello/actions/runs/{id}", "jobs": []}

def raw(r, **over):
    out = {"id": r["id"], "name": r["name"], "workflow_id": r["workflow_id"], "event": r["event"], "status": r["status"],
           "conclusion": r["conclusion"], "head_branch": r["branch"], "head_sha": r["sha"], "run_attempt": r["attempt"],
           "created_at": r["created_at"], "run_started_at": r["started_at"], "updated_at": r["updated_at"],
           "html_url": r["url"], "pull_requests": []}
    out.update(over)
    return out

class FakeGitHub:
    """Answers only what a test registered; everything else is a 404 like a deleted run."""
    token = "fixture"
    def __init__(self, runs, workflow_runs=None):
        self.runs, self.workflow_runs, self.calls = runs, workflow_runs or {}, []
    def get(self, path, params=None):
        self.calls.append([path, dict(params or {})])
        if "/actions/workflows/" in path and path.endswith("/runs"):
            wf = int(path.split("/actions/workflows/")[1].split("/")[0])
            lo, hi = params["created"].split("..")
            rows = sorted((r for r in self.workflow_runs.get(wf, []) if lo <= r["created_at"] <= hi), key=lambda r: r["id"], reverse=True)
            return {"total_count": len(rows), "workflow_runs": rows[:params.get("per_page", 30)]}
        ident = path.split("/actions/runs/")[1].split("/")[0]
        if self.runs.get(int(ident)) is None:
            raise GitHubError("Not Found", kind="not_found", status=404)
        return self.runs[int(ident)]

def make_sync(tmp, gh, rows):
    sync = Sync(gh, tmp, "octo/hello", now=NOW, requests=1000)
    for r in rows:
        sync.history.put("runs", r)
    return sync
`;

function runPython(script) {
  const out = execFileSync('python3', ['-c', `import sys\nsys.path.insert(0, ${JSON.stringify(resolve('public-board/single-repo'))})\n${PRELUDE}\n${script}`], {
    env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1' },
  });
  return JSON.parse(out.toString('utf8'));
}

test('unfinished runs older than an hour are read again each round; 404 marks the run deleted', () => {
  const value = runPython(`
finished, gone, recent, waiting = row(1, "in_progress"), row(2, "queued"), row(3, "in_progress", created=ago(minutes=10)), row(4, "pending", created=ago(days=4))
gh = FakeGitHub({1: raw(finished, status="completed", conclusion="failure", updated_at=ago(hours=2)), 4: raw(waiting)})
with tempfile.TemporaryDirectory() as tmp:
    sync = make_sync(tmp, gh, [finished, gone, recent, waiting])
    sync.state["pending"]["run:2-1"] = {"due": ago(hours=1), "tries": 3}
    sync.refresh_stale_runs()
    first = [c[0] for c in gh.calls]
    gh.calls.clear()
    sync.refresh_stale_runs()
    print(json.dumps({
        "first": first, "second": [c[0] for c in gh.calls],
        "finished": sync.history.get("runs", "1-1")["conclusion"],
        "gone": sync.history.get("runs", "2-1").get("deleted"),
        "gone_index": next(r for k, r in sync.history.rows("runs") if k == "2-1").get("deleted"),
        "gone_pending": "run:2-1" in sync.state["pending"],
        "recent": sync.history.get("runs", "3-1")["status"],
        "waiting": sync.history.get("runs", "4-1")["status"],
        "stale": sorted(sync.state["stale"]),
    }))
`);
  // The run deleted on GitHub is read once; the run created ten minutes ago is left to the incremental scan.
  assert.deepEqual(value.first.sort(), ['/repos/octo/hello/actions/runs/1', '/repos/octo/hello/actions/runs/2', '/repos/octo/hello/actions/runs/4']);
  assert.deepEqual(value.second, ['/repos/octo/hello/actions/runs/4'], 'only the run still waiting is read again next round');
  assert.equal(value.finished, 'failure');
  assert.equal(value.gone, true);
  assert.equal(value.gone_index, true, 'the index row carries the flag so views can drop the run without loading records');
  assert.equal(value.gone_pending, false, 'a deleted run leaves the detail queue');
  assert.equal(value.recent, 'in_progress');
  assert.equal(value.waiting, 'pending');
  assert.deepEqual(value.stale, ['4-1']);
});

test('the round-robin keeps at most the limit per round and starts with runs checked least recently', () => {
  const value = runPython(`
rows = [row(i, "queued", created=ago(hours=2 + i)) for i in range(1, 6)]
gh = FakeGitHub({r["id"]: raw(r) for r in rows})
with tempfile.TemporaryDirectory() as tmp:
    sync = make_sync(tmp, gh, rows)
    rounds = []
    for _ in range(3):
        gh.calls.clear()
        sync.refresh_stale_runs(limit=2)
        rounds.append([int(c[0].rsplit("/", 1)[1]) for c in gh.calls])
        sync.now += timedelta(minutes=5)
    print(json.dumps(rounds))
`);
  // Oldest first, then the runs never checked, then the oldest check again.
  assert.deepEqual(value, [[5, 4], [3, 2], [1, 5]]);
});

test('a detail job whose run answers 404 marks the run deleted instead of retrying for a week', () => {
  const value = runPython(`
class NoAttempts(FakeGitHub):
    """The attempt endpoint answers 404 while the run endpoint still has run 10."""
    def get(self, path, params=None):
        if "/attempts/" in path:
            self.calls.append([path, dict(params or {})])
            raise GitHubError("Not Found", kind="not_found", status=404)
        return super().get(path, params)

gone, alive = row(9, "in_progress"), row(10, "in_progress")
with tempfile.TemporaryDirectory() as tmp:
    sync = make_sync(tmp, NoAttempts({10: raw(alive)}), [gone, alive])
    sync.state["pending"] = {key: {"due": ago(minutes=1), "tries": 0} for key in ("run:9-1", "run:10-1", "attempt:8-1")}
    sync.pending()
    print(json.dumps({"deleted": [sync.history.get("runs", k).get("deleted", False) for k in ("9-1", "10-1")],
                      "pending": {k: [v["tries"], v.get("error")] for k, v in sync.state["pending"].items()}}))
`);
  // Run 9 is gone on GitHub too. Run 10 still exists, so its 404 attempt read only backs off.
  assert.deepEqual(value, { deleted: [true, false], pending: { 'run:10-1': [1, 'not_found'] } });
});

test('per-workflow counts find runs deleted on GitHub, bisect large windows and save runs the board missed', () => {
  const value = runPython(`
# 150 board runs of workflow 7 in the window; GitHub deleted 2 of them and has 1 the board never saw.
board = [row(1000 + i, created=ago(days=20, minutes=-i * 30)) for i in range(150)]
github = [raw(r) for r in board if r["id"] not in (1003, 1120)] + [raw(row(2000, created=ago(days=10)))]
# Workflow 8 matches exactly and is only counted.
other = [row(3000 + i, wf=8, created=ago(days=3, minutes=-i)) for i in range(5)]
gh = FakeGitHub({}, {7: github, 8: [raw(r) for r in other]})
with tempfile.TemporaryDirectory() as tmp:
    sync = make_sync(tmp, gh, board + other)
    sync.state["backfill"]["runs"] = {"done": True}
    rounds = []
    for _ in range(4):
        gh.calls.clear()
        sync.reconcile_deletions()
        rounds.append([[c[0].split("/actions/workflows/")[1], c[1].get("per_page")] for c in gh.calls])
        sync.now += timedelta(minutes=5)
    deleted = sorted(r["id"] for _, r in sync.history.rows("runs") if r.get("deleted"))
    print(json.dumps({"rounds": rounds, "deleted": deleted, "saved": bool(sync.history.get("runs", "2000-1")),
                      "jobs": sync.state["deletions"]["jobs"], "relisted": sorted(sync.state["deletions"]["relisted"])}))
`);
  assert.deepEqual(value.deleted, [1003, 1120]);
  assert.equal(value.saved, true, 'a listed run the board lacked is saved');
  assert.deepEqual(value.jobs, {});
  assert.deepEqual(value.relisted, ['7']);
  // Round 1 only counts (one request per workflow); the mismatch is bisected and listed in later rounds.
  assert.deepEqual(value.rounds[0], [['7/runs', 1], ['8/runs', 1]]);
  const later = value.rounds.slice(1).flat();
  const listed = later.filter(([, perPage]) => perPage === 100);
  assert.ok(listed.length > 0 && listed.length <= 12, `bisection stays cheap: ${JSON.stringify(listed)}`);
  assert.ok(listed.every(([path]) => path === '7/runs'), 'only the mismatching workflow is listed');
  assert.ok(later.filter(([, perPage]) => perPage === 1).every(([path]) => path === '8/runs'), 'the matching workflow is only counted');
  // Once re-listed, the workflow is neither counted nor listed again during the cooldown.
  assert.deepEqual(value.rounds[3].filter(([path]) => path === '7/runs'), []);
});

test('reconciliation waits for the backfill and leaves the last hour to the incremental scan', () => {
  const value = runPython(`
board = [row(1, created=ago(minutes=20)), row(2, created=ago(days=2))]
gh = FakeGitHub({}, {7: [raw(board[1])]})
with tempfile.TemporaryDirectory() as tmp:
    sync = make_sync(tmp, gh, board)
    sync.reconcile_deletions()
    before = len(gh.calls)
    sync.state["backfill"]["runs"] = {"done": True}
    sync.reconcile_deletions()
    print(json.dumps({"before": before, "after": gh.calls, "jobs": sync.state["deletions"]["jobs"],
                      "deleted": [k for k, r in sync.history.rows("runs") if r.get("deleted")]}))
`);
  assert.equal(value.before, 0);
  assert.equal(value.after.length, 1);
  assert.match(value.after[0][1].created, /\.\.2026-12-21T11:00:00Z$/);
  assert.deepEqual(value.jobs, {});
  assert.deepEqual(value.deleted, []);
});
