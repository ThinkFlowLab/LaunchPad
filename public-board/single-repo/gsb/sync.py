"""Budgeted, restartable collection. The Pages repository owns all progress."""
from __future__ import annotations

from datetime import datetime, timedelta, timezone
import time
from urllib.parse import quote

from .collectors import _slim_issue, _slim_pr
from .config import Config
from .github import GitHubError
from .history import History, encode, read_json
from .project import slim_run, run_details
from .results import RESULTS_VERSION, extract

# 5: jobs with durations; test reports, coverage, gate reports and tagged catalogs are no longer read (#938).
# 6: jobs also retain created_at, started_at, completed_at and normalized runner labels (never runner_name/runner_id).
# 7: jobs also record redacted boolean runner_assigned so jobs cancelled while queued never inflate runner hours.
DETAILS_VERSION = 7
DETAILS_BACKFILL_WINDOW = timedelta(days=31)
DETAILS_BACKFILL_LIMIT = 25
# Fields of run records that only the removed gate, coverage and E2E views used (#938).
RETIRED_RUN_FIELDS = ("tests", "coverage", "coverage_summaries", "gates", "tagged", "reports_status", "inspected", "inspected_at")

# Unfinished-run refresh and deleted-run reconciliation (#235). The incremental scan only lists runs created
# since the last poll, so a run that was still queued then keeps its old state unless it is read again.
STALE_RUN_AGE = timedelta(hours=1)
STALE_RECHECK_LIMIT = 40
# Each round compares every workflow's run count in the board window with GitHub's (`per_page=1`, one request
# per workflow) and bisects mismatching windows until a window fits in one page that can be compared run by run.
RECONCILE_WINDOW = timedelta(days=31)
# Runs created in the last hour are still being picked up by the incremental scan.
RECONCILE_GUARD = timedelta(hours=1)
RECONCILE_COUNT_LIMIT = 60
RECONCILE_STEP_LIMIT = 30
# After a workflow's windows were re-listed, a remaining mismatch (for example a run GitHub counts but hides)
# does not trigger another re-list for a while.
RECONCILE_COOLDOWN = timedelta(hours=6)
RECONCILE_PAGE = 100


def stamp(value):
    return value.astimezone(timezone.utc).isoformat(timespec="seconds").replace("+00:00", "Z")


def date(value):
    return datetime.fromisoformat(value.replace("Z", "+00:00"))


class BudgetExhausted(Exception):
    pass


class Budget:
    def __init__(self, gh, requests=180, seconds=480):
        self.gh, self.left, self.deadline = gh, requests, time.monotonic() + seconds
        self.downloaded = 0
        self.token = gh.token
        self.recent = {}

    def call(self, method, *args, **kwargs):
        if self.left <= 0 or time.monotonic() >= self.deadline:
            raise BudgetExhausted()
        self.left -= 1
        return getattr(self.gh, method)(*args, **kwargs)

    def get(self, *a, **kw):
        return self.call("get", *a, **kw)

    def graphql(self, *a, **kw):
        return self.call("graphql", *a, **kw)

    def paginate(self, path, params=None, *, key=None, max_pages=None):
        # max_pages from the old collector is intentionally not a retention cap unless explicitly provided.
        out, page = [], 1
        while True:
            data = self.get(path, {**(params or {}), "per_page": 100, "page": page})
            rows = data[key] if key else data
            out.extend(rows)
            if len(rows) < 100 or (max_pages is not None and page >= max_pages):
                return out
            page += 1

    def download_artifact(self, repo, artifact_id, **kwargs):
        # An artifact read twice in one collection is downloaded once; each caller's size limit still holds.
        if (repo, artifact_id) in self.recent:
            data = self.recent[repo, artifact_id]
            if len(data) > kwargs["max_bytes"]:
                raise GitHubError("cached artifact exceeds download limit", kind="error")
            return data
        if self.downloaded >= 160 * 1024 * 1024:
            raise BudgetExhausted()
        data = self.call("download_artifact", repo, artifact_id, **kwargs)
        self.downloaded += len(data)
        self.recent[repo, artifact_id] = data
        return data


class Sync:
    def __init__(self, gh, root, repo, settings=None, now=None, requests=180, seconds=480):
        self.history = History(root)
        self.gh = Budget(gh, requests, seconds)
        self.repo, self.settings = repo, settings or {}
        self.now = (now or datetime.now(timezone.utc)).replace(microsecond=0)
        self.state = read_json(self.history.root / ".sync/state.json", {
            "schema": 1, "repository": repo, "started_at": stamp(self.now), "backfill": {},
            "incremental": {}, "pending": {}, "errors": {}, "reconcile": {}})
        if self.state["schema"] != 1 or self.state["repository"].lower() != repo.lower():
            raise ValueError("sync state belongs to a different repository or schema")
        self.base = f"/repos/{repo}"
        self.cfg = Config.from_env(repo=repo)
        self.workflow_catalog = read_json(self.history.root / ".sync/workflow-catalog.json", {
            "schema": 1, "repository": repo, "fetched": False, "workflows": []})
        self.workflow_defs = read_json(self.history.root / ".sync/workflow-defs.json", {})
        self.workflows_changed = False
        if not self.state.get("migrated"):
            old = read_json(self.history.root / "site/data/snapshot.json", {})
            source = (old.get("repository") or {}).get("name", "")
            if source and source.lower() != repo.lower():
                raise ValueError("existing site belongs to another source")
            for kind, keys in (("issues", ("items", "closed_recent")), ("prs", ("items", "recent_merged", "recent_closed_unmerged"))):
                for field in keys:
                    for row in (old.get(kind) or {}).get(field, []):
                        row.pop("age_days", None)
                        row.pop("idle_days", None)
                        self.history.put(kind, row)
            for row in old.get("quality", {}).get("runs", []):
                self.history.put("runs", row)
            self.state["migrated"] = True
        if not self.state.get("retired_fields"):
            self.retire_fields()
            self.state["retired_fields"] = True

    def retire_fields(self):
        """Once: drop what only the removed gate, coverage and E2E views kept from every stored run (#938).

        The rewritten records replace the published ones, and runs counted as the former "gate"
        channel become "ci"; aggregates follow because each record is put again."""
        for bucket, info in list(self.history.manifest["shards"].items()):
            if info["kind"] != "runs":
                continue
            for row in list(self.history._records(bucket).values()):
                cleaned = {k: v for k, v in row.items() if k not in RETIRED_RUN_FIELDS}
                if cleaned.get("channel") == "gate":
                    cleaned["channel"] = "ci"
                if cleaned != row:
                    self.history.put("runs", cleaned)

    def guarded(self, name, fn):
        try:
            fn()
            self.state["errors"].pop(name, None)
        except BudgetExhausted:
            return
        except GitHubError as err:
            # Error categories only: API messages can contain non-public context.
            self.state["errors"][name] = {"kind": err.kind, "at": stamp(self.now)}

    def save_item(self, kind, raw):
        if kind == "issues" and "pull_request" in raw:
            return
        fn = _slim_issue if kind == "issues" else _slim_pr
        row = fn(raw, self.now)
        row["body"] = raw.get("body") or ""
        row.pop("age_days", None)
        row.pop("idle_days", None)
        if kind == "prs":
            old = self.history.get(kind, row["number"])
            if old and old.get("head_sha") == row.get("head_sha"):
                for key in ("review_decision", "mergeable", "reviews", "ci"):
                    row[key] = old[key]
            if row["state"] == "open":
                self.queue("pr:" + str(row["number"]))
        self.history.put(kind, row)

    def queue(self, key, due=None):
        self.state["pending"].setdefault(key, {"due": due or stamp(self.now), "tries": 0})

    def refresh_changed_runs(self, changes):
        """Get only notified IDs, including reruns outside the created-time window."""
        for hint in changes:
            try:
                raw = self.gh.get(self.base + f"/actions/runs/{hint['id']}")
                attempt = raw.get("run_attempt")
                if raw.get("id") != hint['id'] or type(attempt) is not int or attempt < hint['attempt']:
                    raise GitHubError("rerun metadata not ready", kind="rerun_not_ready")
                self.save_run(raw)
                key = History.key("runs", slim_run(raw, self.settings.get("workflows", {})))
                self.state["pending"]["run:" + key]["due"] = stamp(self.now)
                self.changed_jobs.append((hint, key))
                self.state["errors"].pop("rerun:" + str(hint['id']), None)
            except GitHubError as err:
                self.state["errors"]["rerun:" + str(hint['id'])] = {"kind": err.kind, "at": stamp(self.now)}

    def completed_changes(self):
        # Reports may need another poll or exceed this run's budget. Until settled,
        # keep the bot hint as well as the existing durable detail job in Pages.
        return [hint for hint, key in self.changed_jobs
                if "run:" + key not in self.state["pending"]
                and (self.history.get("runs", key) or {}).get("status") == "completed"]

    def objects(self, kind, mode, pages=4):
        store = self.state[mode]
        cursor = store.setdefault(kind, {"page": 1, "done": False})
        if cursor.get("done") and mode != "incremental":
            return
        if mode == "incremental" and cursor.get("done"):
            cursor.update(page=1, done=False, since=cursor["until"])
            cursor.pop("until", None)
        cursor.setdefault("until", stamp(self.now))
        path = self.base + ("/issues" if kind == "issues" else "/pulls")
        params = {"state": "all", "sort": "created", "direction": "asc", "per_page": 100}
        since = cursor.get("since", self.state["started_at"])
        overlap = stamp(date(since) - timedelta(hours=1))
        if mode == "incremental":
            params.update(sort="updated", direction="desc")
            if kind == "issues":
                params["since"] = overlap
        for _ in range(pages):
            rows = self.gh.get(path, {**params, "page": cursor["page"]})
            for row in rows:
                self.save_item(kind, row)
            cursor["page"] += 1
            if len(rows) < 100 or (mode == "incremental" and rows[-1]["updated_at"] < overlap):
                cursor["done"] = True
                cursor["completed_at"] = stamp(self.now)
                break

    def save_run(self, raw):
        # Re-fetch attempts missed while the webhook/collector was offline.
        for attempt in range(1, raw.get("run_attempt", 1)):
            key = f"{raw['id']}-{attempt}"
            if not self.history.get("runs", key):
                self.queue("attempt:" + key)
        row = slim_run(raw, self.settings.get("workflows", {}))
        row["title"] = raw.get("display_title") or row["name"]
        row["duration_s"] = max(0, int((date(row["updated_at"]) - date(row["started_at"])).total_seconds())) if row["status"] == "completed" and row.get("started_at") and row.get("updated_at") else None
        key = History.key("runs", row)
        old = self.history.get("runs", key)
        # A list response is metadata, never evidence that previously read
        # jobs disappeared. Keep them across transient errors.
        if old:
            for field in ("jobs", "jobs_status", "metrics_version", "results"):
                if field in old:
                    row[field] = old[field]
        self.history.put("runs", row)
        job = self.state["pending"].get("run:" + key)
        if job and old and old.get("status") != row["status"]:
            # Runs transitioning between queued/in_progress/completed refresh their jobs immediately.
            job["due"] = stamp(self.now)
        self.queue("run:" + key)

    def latest_runs(self):
        """The latest stored attempt of every run, as the views count them."""
        latest = {}
        for _, row in self.history.rows("runs"):
            prev = latest.get(row["id"])
            if not prev or row["attempt"] > prev["attempt"]:
                latest[row["id"]] = row
        return latest

    def mark_deleted(self, run_id, attempts):
        """GitHub answered 404 for this run: its stored attempts 1..`attempts` leave stats, calendar and alerts (#235).

        The records stay in History so a later listing that still returns the run simply overwrites them."""
        for attempt in range(1, int(attempts) + 1):
            key = f"{run_id}-{attempt}"
            record = self.history.get("runs", key)
            if record and not record.get("deleted"):
                record["deleted"] = True
                record["deleted_at"] = stamp(self.now)
                self.history.put("runs", record)
            self.state["pending"].pop("run:" + key, None)
            self.state.setdefault("stale", {}).pop(key, None)

    def run_exists(self, run_id):
        """False only when GitHub answers 404 for the run itself; other errors propagate."""
        try:
            self.gh.get(self.base + f"/actions/runs/{run_id}")
        except GitHubError as err:
            if err.kind == "not_found":
                return False
            raise
        return True

    def refresh_stale_runs(self, limit=STALE_RECHECK_LIMIT):
        """Read again every run created over an hour ago that is still stored as unfinished (#235).

        The detail queue handles only a few dozen jobs a round, so in a busy repository an unfinished run
        could wait days for its turn. Runs not checked for the longest go first when there are more than `limit`."""
        cutoff = stamp(self.now - STALE_RUN_AGE)
        checks = self.state.setdefault("stale", {})
        stale = {f"{row['id']}-{row['attempt']}": row for row in self.latest_runs().values()
                 if row.get("status") != "completed" and not row.get("deleted") and (row.get("created_at") or "") <= cutoff}
        for key in [k for k in checks if k not in stale]:
            del checks[key]
        order = sorted(stale, key=lambda k: (checks.get(k, ""), stale[k].get("created_at") or "", k))
        for key in order[:limit]:
            row = stale[key]
            checks[key] = stamp(self.now)
            try:
                raw = self.gh.get(self.base + f"/actions/runs/{row['id']}")
            except GitHubError as err:
                if err.kind != "not_found":
                    raise
                self.mark_deleted(row["id"], row["attempt"])
                continue
            self.save_run(raw)
            if raw.get("status") == "completed" or raw.get("run_attempt", 1) != row["attempt"]:
                checks.pop(key, None)

    def _reconcile_window(self, wf_id, window, local):
        """One request for one window of a workflow's runs. Returns the sub-windows still to compare.

        Equal counts end the window. A window of at most one page is compared run by run: listed runs the
        board lacks are saved, stored runs GitHub no longer lists are marked deleted. Larger mismatching
        windows are split in half; a single saturated second is left alone."""
        response = self.gh.get(self.base + f"/actions/workflows/{wf_id}/runs", {
            "created": window["lo"] + ".." + window["hi"], "per_page": RECONCILE_PAGE})
        total = response.get("total_count", 0)
        rows = response.get("workflow_runs") or []
        mine = {r["id"]: r for r in local if window["lo"] <= (r.get("created_at") or "") <= window["hi"]}
        if total == len(mine):
            return []
        if total <= RECONCILE_PAGE and len(rows) == total:
            seen = set()
            for raw in rows:
                seen.add(raw.get("id"))
                stored = mine.get(raw.get("id"))
                if not stored or stored.get("status") != raw.get("status") or stored.get("attempt") != raw.get("run_attempt", 1):
                    self.save_run(raw)
            for run_id, stored in mine.items():
                if run_id not in seen:
                    self.mark_deleted(run_id, stored["attempt"])
            return []
        lo, hi = date(window["lo"]), date(window["hi"])
        if lo >= hi:
            return []
        mid = lo + timedelta(seconds=int((hi - lo).total_seconds()) // 2)
        return [{"lo": stamp(lo), "hi": stamp(mid)}, {"lo": stamp(mid + timedelta(seconds=1)), "hi": stamp(hi)}]

    def reconcile_deletions(self, count_limit=RECONCILE_COUNT_LIMIT, step_limit=RECONCILE_STEP_LIMIT):
        """Find completed runs deleted on GitHub by comparing per-workflow counts in the board window (#235).

        Runs only once the backfill has listed the whole history, and after the live lanes in a round,
        so it spends what budget is left. Bisection jobs are resumable across rounds."""
        if not self.state["backfill"].get("runs", {}).get("done"):
            return
        store = self.state.setdefault("deletions", {})
        checked, jobs, relisted = (store.setdefault(k, {}) for k in ("checked", "jobs", "relisted"))
        lo, hi = stamp(self.now - RECONCILE_WINDOW), stamp(self.now - RECONCILE_GUARD)
        local: dict[int, list] = {}
        for row in self.latest_runs().values():
            if not row.get("deleted") and row.get("workflow_id") is not None:
                local.setdefault(int(row["workflow_id"]), []).append(row)
        steps = 0
        for wf_key in list(jobs):
            job = jobs[wf_key]
            while job["windows"] and steps < step_limit:
                window = job["windows"].pop()
                steps += 1
                try:
                    job["windows"].extend(self._reconcile_window(wf_key, window, local.get(int(wf_key), [])))
                except GitHubError as err:
                    if err.kind != "not_found":
                        job["windows"].append(window)
                        raise
                    job["windows"] = []
            if not job["windows"]:
                del jobs[wf_key]
                relisted[wf_key] = stamp(self.now)
        cooldown = stamp(self.now - RECONCILE_COOLDOWN)
        for wf_key in [k for k, at in relisted.items() if at < cooldown]:
            del relisted[wf_key]
        candidates = []
        for wf_id, rows in local.items():
            count = sum(1 for r in rows if lo <= (r.get("created_at") or "") <= hi)
            wf_key = str(wf_id)
            if count and wf_key not in jobs and wf_key not in relisted:
                candidates.append((checked.get(wf_key, ""), wf_id, count))
        for wf_key in [k for k in checked if not k.isdigit() or int(k) not in local]:
            del checked[wf_key]
        for _, wf_id, count in sorted(candidates)[:count_limit]:
            wf_key = str(wf_id)
            checked[wf_key] = stamp(self.now)
            try:
                total = self.gh.get(self.base + f"/actions/workflows/{wf_id}/runs",
                                    {"created": lo + ".." + hi, "per_page": 1}).get("total_count", 0)
            except GitHubError as err:
                if err.kind == "not_found":
                    continue
                raise
            if total != count:
                jobs[wf_key] = {"windows": [{"lo": lo, "hi": hi}], "started_at": stamp(self.now)}

    def runs(self, mode, pages=4):
        state = self.state[mode]
        scan = state.setdefault("runs", {"windows": [], "done": False})
        if scan["done"] and mode != "incremental":
            return
        if not scan["windows"]:
            lower = scan.get("until", self.meta["created_at"] if mode != "incremental" else self.state["started_at"])
            if mode == "incremental":
                lower = stamp(date(lower) - timedelta(hours=1))
            scan.update(windows=[{"lo": lower, "hi": stamp(self.now), "page": 1}], until=stamp(self.now), done=False)
        for _ in range(pages):
            if not scan["windows"]:
                break
            window = scan["windows"][-1]
            response = self.gh.get(self.base + "/actions/runs", {
                "created": window["lo"] + ".." + window["hi"], "page": window["page"], "per_page": 100})
            # GitHub caps filtered searches at 1,000. Split inclusive time
            # ranges into disjoint seconds before consuming any capped result.
            if response["total_count"] > 1000:
                lo, hi = date(window["lo"]), date(window["hi"])
                if lo >= hi:
                    raise GitHubError("saturated second", kind="time_window_saturated")
                mid = lo + timedelta(seconds=int((hi - lo).total_seconds()) // 2)
                scan["windows"].pop()
                scan["windows"].extend([{"lo": stamp(lo), "hi": stamp(mid), "page": 1},
                                        {"lo": stamp(mid + timedelta(seconds=1)), "hi": stamp(hi), "page": 1}])
                continue
            rows = response["workflow_runs"]
            for row in rows:
                self.save_run(row)
            window["page"] += 1
            if len(rows) < 100 or (window["page"] - 1) * 100 >= response["total_count"]:
                scan["windows"].pop()
        if not scan["windows"]:
            scan.update(done=True, completed_at=stamp(self.now))

    def releases(self, mode, pages=2):
        cursor = self.state[mode].setdefault("releases", {"page": 1, "done": False})
        if cursor["done"]:
            return
        for _ in range(pages):
            rows = self.gh.get(self.base + "/releases", {"page": cursor["page"], "per_page": 100})
            for raw in rows:
                if raw.get("draft"):
                    continue
                row = {"id": raw["id"], "tag": raw["tag_name"], "name": raw.get("name") or raw["tag_name"],
                       "prerelease": raw.get("prerelease", False), "created_at": raw.get("created_at"),
                       "published_at": raw.get("published_at"), "url": raw["html_url"]}
                old = self.history.get("releases", raw["id"])
                row["sha"] = old.get("sha") if old and old["tag"] == row["tag"] else None
                if not row["sha"]:
                    row["sha"] = self.gh.get(self.base + "/commits/" + quote(row["tag"], safe=""))["sha"]
                self.history.put("releases", row)
            cursor["page"] += 1
            if len(rows) < 100:
                cursor.update(done=True, completed_at=stamp(self.now))
                break

    def pr_details(self, number):
        # Query the exact PR rather than the first N open PRs.
        from .collectors import PR_GRAPHQL
        fields = PR_GRAPHQL[PR_GRAPHQL.index("        number"):PR_GRAPHQL.rindex("      }")]
        query = "query($owner:String!,$name:String!,$number:Int!){repository(owner:$owner,name:$name){pullRequest(number:$number){" + fields + "}}}"
        owner, name = self.repo.split("/")
        node = self.gh.graphql(query, {"owner": owner, "name": name, "number": int(number)})["repository"]["pullRequest"]
        row = self.history.get("prs", number)
        if not node or not row:
            return
        from .collectors import _enrich_prs_graphql, Context
        class OnePR:
            def graphql(self, *_):
                return {"repository": {"pullRequests": {"nodes": [node]}}}
        _enrich_prs_graphql(Context(OnePR(), self.cfg, self.now, self.meta), [row])
        self.history.put("prs", row)

    def pending(self, count=30, priority=(), only_priority=False):
        ready = [(key, value) for key, value in self.state["pending"].items() if value["due"] <= stamp(self.now) and (not only_priority or key in priority)]
        urgent = [item for item in ready if item[0] in priority][:count]
        urgent_keys = {key for key, _ in urgent}
        remaining = count - len(urgent)
        rest = [item for item in ready if item[0] not in urgent_keys]
        def _is_active_run(key):
            if not key.startswith("run:"):
                return False
            row = self.history.get("runs", key.split(":", 1)[1])
            return bool(row and row.get("status") != "completed")
        latest = sorted(
            rest,
            key=lambda item: (
                not item[0].startswith("pr:"),
                not _is_active_run(item[0]),
                -int(item[0].split(":")[1].split("-")[0]),
            ),
        )[:(remaining + 1) // 2]
        selected = urgent_keys | {key for key, _ in latest}
        # Keep half the remaining slots for old backlog after the bounded hints.
        due = urgent + latest + sorted((item for item in ready if item[0] not in selected), key=lambda item: (item[1]["due"], item[0]))[:remaining-len(latest)]
        for key, job in due:
            if key not in self.state["pending"]:
                # Dropped earlier in this loop, e.g. another attempt of a run that turned out deleted.
                continue
            kind, ident = key.split(":", 1)
            try:
                if kind == "pr":
                    self.pr_details(ident)
                    del self.state["pending"][key]
                    continue
                run_id, attempt = ident.split("-")
                row = self.history.get("runs", ident)
                if kind == "attempt" or not row or row["status"] != "completed":
                    try:
                        raw = self.gh.get(self.base + f"/actions/runs/{run_id}/attempts/{attempt}")
                    except GitHubError as err:
                        if err.kind != "not_found":
                            raise
                        if kind == "run" and row:
                            # Deleted on GitHub (#235): leave the views instead of retrying with backoff for a week.
                            # Only the run's own 404 decides, as in refresh_stale_runs; a run that still exists
                            # keeps its job and backs off like any other failed read.
                            if self.run_exists(run_id):
                                raise err
                            self.mark_deleted(int(run_id), int(attempt))
                        self.state["pending"].pop(key, None)
                        continue
                    raw["run_attempt"] = int(attempt)
                    self.save_run(raw)
                    row = self.history.get("runs", ident)
                if kind == "attempt":
                    following = self.history.get("runs", f"{run_id}-{int(attempt)+1}")
                    if not following:
                        following = self.gh.get(self.base + f"/actions/runs/{run_id}/attempts/{int(attempt)+1}")
                    row["next_started_at"] = following.get("started_at") or following.get("run_started_at")
                run_details(self.gh, self.cfg, row)
                row["metrics_version"] = DETAILS_VERSION
                # A completed scheduled run also reports its structured result, read once (see results.py).
                wants_results = row["status"] == "completed" and self.scheduled(row) and (row.get("results") or {}).get("version") != RESULTS_VERSION
                if wants_results:
                    try:
                        row["results"] = extract(self.gh, self.repo, row)
                    except GitHubError:
                        pass
                self.history.put("runs", row)
                if kind == "attempt":
                    del self.state["pending"][key]
                    continue
                job["tries"] += 1
                job.pop("error", None)
                missing_results = wants_results and (row.get("results") or {}).get("version") != RESULTS_VERSION
                if row.get("jobs_status") == "unavailable" or missing_results:
                    job["error"] = "details_unavailable"
                # A completed attempt's jobs and result no longer change: it leaves the queue once they are read.
                # Unreadable details are retried with backoff for a week.
                if row["status"] == "completed" and ((row.get("jobs_status") == "available" and not missing_results)
                                                     or date(row["updated_at"]) < self.now - timedelta(days=7)):
                    del self.state["pending"][key]
                else:
                    delay = 120 if row["status"] != "completed" else min(86400, 300 * 2 ** min(job["tries"], 9))
                    job["due"] = stamp(self.now + timedelta(seconds=delay))
            except GitHubError as err:
                job["tries"] += 1
                job.update(error=err.kind, due=stamp(self.now + timedelta(seconds=min(86400, 60 * 2 ** min(job["tries"], 10)))))

    def fetch_workflows(self):
        """Fetch complete Actions workflow catalog metadata (`/actions/workflows`)."""
        rows = self.gh.paginate(self.base + "/actions/workflows", key="workflows", max_pages=10)
        normalized = sorted(
            [
                {
                    "id": w.get("id"),
                    "name": w.get("name"),
                    "path": w.get("path"),
                    "state": w.get("state"),
                    "html_url": w.get("html_url"),
                    "created_at": w.get("created_at"),
                    "updated_at": w.get("updated_at"),
                }
                for w in rows
                if isinstance(w, dict) and w.get("id") is not None
            ],
            key=lambda w: (w["id"], w.get("path") or ""),
        )
        doc = {"schema": 1, "repository": self.repo, "fetched": True, "workflows": normalized}
        if doc != self.workflow_catalog:
            self.workflow_catalog = doc
            self.workflows_changed = True
            self.history.changed[".sync/workflow-catalog.json"] = encode(doc)
        else:
            self.workflow_catalog = doc

    def scheduled_workflows(self):
        """Workflows that run on a schedule: observed `schedule` runs or YAML `schedule` definitions."""
        if getattr(self, "_scheduled", None) is None:
            ids = {row.get("workflow_id") for _, row in self.history.rows("runs") if row.get("event") == "schedule"}
            defs = self.workflow_defs if isinstance(self.workflow_defs, dict) else {}
            files = defs.get("files") if isinstance(defs.get("files"), dict) else {}
            blobs = defs.get("blobs") if isinstance(defs.get("blobs"), dict) else {}
            sched_paths = set()
            for raw_path, fmeta in files.items():
                if not isinstance(fmeta, dict):
                    continue
                sha = fmeta.get("sha")
                parsed = (blobs.get(sha) if isinstance(sha, str) else None) or fmeta.get("inline") or {}
                triggers = parsed.get("triggers") if isinstance(parsed, dict) else []
                if isinstance(triggers, list) and any(isinstance(t, dict) and t.get("event") == "schedule" for t in triggers):
                    norm = str(fmeta.get("path") or raw_path).strip().lstrip("/")
                    if norm.startswith("./"):
                        norm = norm[2:]
                    sched_paths.add(norm)
            if sched_paths and isinstance(self.workflow_catalog, dict):
                for w in self.workflow_catalog.get("workflows") or []:
                    if not isinstance(w, dict) or w.get("id") is None:
                        continue
                    norm = str(w.get("path") or "").strip().lstrip("/")
                    if norm.startswith("./"):
                        norm = norm[2:]
                    if norm in sched_paths:
                        ids.add(w["id"])
            self._scheduled = ids
        return self._scheduled

    def scheduled(self, row):
        """A scheduled run, or a manual run of a scheduled workflow (such as Nightly started by hand)."""
        return row.get("event") == "schedule" or (row.get("event") == "workflow_dispatch" and row.get("workflow_id") in self.scheduled_workflows())

    def queue_results(self, limit=30):
        """Scheduled runs collected before their results were read, newest first, a few per collection."""
        rows = sorted((row for key, row in self.history.rows("runs") if row.get("status") == "completed" and self.scheduled(row)),
                      key=lambda row: row.get("created_at") or "", reverse=True)
        queued = 0
        for row in rows:
            key = f"{row['id']}-{row['attempt']}"
            if queued >= limit or "run:" + key in self.state["pending"]:
                continue
            record = self.history.get("runs", key) or {}
            if (record.get("results") or {}).get("version") != RESULTS_VERSION:
                self.queue("run:" + key)
                queued += 1

    def queue_details_backfill(self, limit=DETAILS_BACKFILL_LIMIT):
        """Smoothly backfill recent 30-day completed runs whose job details predate DETAILS_VERSION."""
        cutoff = stamp(self.now - DETAILS_BACKFILL_WINDOW)
        rows = sorted(
            (
                row for row in self.latest_runs().values()
                if row.get("status") == "completed"
                and not row.get("deleted")
                and (row.get("created_at") or "") >= cutoff
            ),
            key=lambda row: (row.get("created_at") or "", row.get("id") or 0),
            reverse=True,
        )
        queued = 0
        for row in rows:
            if queued >= limit:
                break
            key = f"{row['id']}-{row['attempt']}"
            if "run:" + key in self.state["pending"]:
                continue
            record = self.history.get("runs", key) or {}
            version = record.get("metrics_version")
            if not isinstance(version, int) or version < DETAILS_VERSION:
                self.queue("run:" + key)
                queued += 1

    def collect(self, changed_runs=()):
        self.changed_jobs = []
        self._scheduled = None
        self.workflows_changed = False
        self.workflow_defs = read_json(self.history.root / ".sync/workflow-defs.json", {})
        self.meta = self.gh.get(self.base)
        if (self.meta.get("private") or self.meta.get("visibility", "public") != "public") and not self.cfg.allow_private:
            raise ValueError("public dashboard requires a public source")
        self.guarded("workflows", self.fetch_workflows)
        self.guarded("reruns", lambda: self.refresh_changed_runs(changed_runs))
        self.guarded("rerun_details", lambda: self.pending(count=20, priority={"run:" + key for _, key in self.changed_jobs}, only_priority=True))
        # Fair lane budgets prevent a large initial backfill starving live data.
        for mode in ("incremental", "backfill"):
            for kind in ("issues", "prs"):
                self.guarded(mode + ":" + kind, lambda k=kind, m=mode: self.objects(k, m))
            self.guarded(mode + ":runs", lambda m=mode: self.runs(m))
        self.guarded("releases", lambda: self.releases("backfill"))
        # Weekly rolling reconciliation repairs missed updates, old reruns and
        # pagination movement. It is resumable and never discards known records.
        reconcile = self.state["reconcile"]
        if not reconcile or all(reconcile.get(k, {}).get("done") for k in ("issues", "prs", "runs", "releases")):
            if not reconcile.get("next_at") or reconcile["next_at"] <= stamp(self.now):
                self.state["reconcile"] = {"next_at": stamp(self.now + timedelta(days=7))}
        if self.state["backfill"].get("runs", {}).get("done"):
            for kind in ("issues", "prs"):
                self.guarded("reconcile:" + kind, lambda k=kind: self.objects(k, "reconcile", pages=1))
            self.guarded("reconcile:runs", lambda: self.runs("reconcile", pages=1))
            self.guarded("reconcile:releases", lambda: self.releases("reconcile", pages=1))
        self.guarded("results", lambda: self.queue_results())
        self.guarded("details_backfill", lambda: self.queue_details_backfill())
        # Before the detail queue: an unfinished run must not wait for its turn there (#235).
        self.guarded("stale_runs", self.refresh_stale_runs)
        self.guarded("details", lambda: self.pending(priority={"run:" + key for _, key in self.changed_jobs}))
        # Last, with what budget is left: per-workflow counts find completed runs deleted on GitHub (#235).
        self.guarded("deleted_runs", self.reconcile_deletions)
        self.state["last_poll"] = stamp(self.now)
        return self

    def progress(self):
        backfill = self.state["backfill"]
        return {"started_at": self.state["started_at"],
                "complete": all(backfill.get(k, {}).get("done") for k in ("issues", "prs", "runs", "releases")),
                "backfill": {k: {"complete": bool(v.get("done")), "page": v.get("page"), "windows": len(v.get("windows", []))} for k, v in backfill.items()},
                "totals": self.history.manifest["totals"],
                "pending": sum(1 for k, v in self.state["pending"].items() if not v.get("tries") or v.get("error") or k.startswith(("attempt:", "pr:"))),
                "failed": len(self.state["errors"]) + sum(bool(v.get("error")) for v in self.state["pending"].values())}

    def files(self):
        return {**self.history.files(), ".sync/state.json": encode(self.state)}
