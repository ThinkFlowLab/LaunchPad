"""Lightweight current views backed by the complete public history.

Only generic GitHub data is shown: Issues, pull requests, workflow runs and their jobs, releases, and
the repository's public maintenance views. Nothing depends on how a repository lays out its CI (#938).
"""
from collections import Counter
from datetime import timedelta
import hashlib

from .board import BoardStore
from .ci_catalog import build_ci_panorama_and_shards
from .ci_lanes import ZONE, build_lanes, is_scheduled
from .collectors import parse_ts, Context, collect_ci, summarize_issues, summarize_prs, days_between
from .history import read_json, encode
from .lines import PR_EVENTS, canonical_branch, configured_lines, line_of, target_of
from .work_trend import daily_trend
from .public_sections import public_ops, envelope
from .sync import stamp


# 2: before #938 (lanes, gates, tests and coverage). 3: generic sections only. 4: scheduled runs and their results.
# 5: calendar of Actions runs, grouped by trigger.
# 6: dual-source workflow catalog + trigger/dependency topology + per-workflow shards.
SCHEMA_VERSION = 6


def _stored_ci(history, index, workflow_catalog=None):
    """collect_ci's GitHub reads answered from stored runs and the real `/actions/workflows` catalog."""
    api_rows = workflow_catalog.get("workflows", []) if isinstance(workflow_catalog, dict) else []
    wf_map = {}
    for w in api_rows:
        if isinstance(w, dict) and w.get("id") is not None:
            wf_map[w["id"]] = {
                "id": w["id"], "name": w.get("name"), "path": w.get("path"),
                "state": w.get("state"), "html_url": w.get("html_url"),
            }
    for r in index.values():
        wf_id = r.get("workflow_id")
        if wf_id is not None and wf_id not in wf_map:
            wf_map[wf_id] = {"id": wf_id, "name": r.get("name"), "path": None, "state": "removed" if api_rows else "active", "html_url": r.get("url")}

    class StoredCI:
        def get(self, path, params=None):
            if path.endswith("/actions/workflows"):
                return {"workflows": list(wf_map.values())}
            ident = path.split("/runs/")[1].split("/")[0]
            row = index.get(int(ident))
            record = history.get("runs", history_key(row)) if row else None
            return {"jobs": [{**j, "html_url": j["url"], "steps": [{"name": s, "conclusion": "failure"} for s in j.get("failed_steps", [])]} for j in (record or {}).get("jobs", [])]}
        def paginate(self, *_a, **_kw):
            return [{**r, "head_branch": r["branch"], "head_sha": r["sha"], "run_attempt": r["attempt"],
                     "html_url": r["url"], "run_started_at": r.get("started_at"), "display_title": r.get("title")}
                    for r in sorted(index.values(), key=lambda r: (r["created_at"], r["id"]), reverse=True)]
    return StoredCI()


def _ci_catalog_hash(workflow_catalog, workflow_defs, required_checks):
    stable = {
        "catalog": {
            "fetched": bool((workflow_catalog or {}).get("fetched")),
            "workflows": (workflow_catalog or {}).get("workflows") or [],
        },
        "defs": {
            "default_branch": (workflow_defs or {}).get("default_branch"),
            "required_checks": (workflow_defs or {}).get("required_checks") or [],
            "files": (workflow_defs or {}).get("files") or {},
            "branch_files": (workflow_defs or {}).get("branch_files") or {},
            "blobs": (workflow_defs or {}).get("blobs") or {},
        },
        "required_checks": sorted(set(required_checks or [])),
    }
    return hashlib.sha256(encode(stable).encode("utf-8")).hexdigest()[:24]


def _failing_jobs(history, rows, limit=100):
    """The jobs that failed most often over a workflow's latest runs (their latest attempts)."""
    failed, inspected = Counter(), 0
    for row in sorted(rows, key=lambda r: r.get("created_at") or "", reverse=True)[:limit]:
        record = history.get("runs", history_key(row)) or {}
        if record.get("jobs_status") != "available":
            continue
        inspected += 1
        failed.update(j.get("name") for j in record.get("jobs", []) if j.get("conclusion") in ("failure", "timed_out"))
    return {"top_failed_jobs": [{"name": name, "count": count} for name, count in failed.most_common(3)], "jobs_inspected": inspected}


def _scheduled(history, rows, scheduled_workflows, limit=60):
    """Each scheduled workflow with the latest runs it made on schedule or by hand, oldest first, and what each
    run reported (results.py): the metrics the board charts. Metric names are listed newest run first."""
    by_workflow = {}
    for row in rows:
        if is_scheduled(row, scheduled_workflows) and row.get("status") == "completed":
            by_workflow.setdefault(row["workflow_id"], []).append(row)
    out = []
    for workflow, chosen in by_workflow.items():
        chosen = sorted(chosen, key=lambda r: (r.get("created_at") or "", r["id"]))[-limit:]
        runs = []
        for row in chosen:
            record = history.get("runs", history_key(row)) or row
            results = record.get("results") or {}
            runs.append({"id": row["id"], "attempt": row["attempt"], "created_at": row.get("created_at"), "event": row.get("event"),
                         "conclusion": row.get("conclusion"), "duration_s": record.get("duration_s"), "url": row.get("url"),
                         "sha": (row.get("sha") or "")[:7], "source": results.get("source"),
                         "metrics": {m["name"]: m["value"] for m in results.get("metrics", [])},
                         "jobs": [{"name": j.get("name"), "conclusion": j.get("conclusion"), "duration_s": j.get("duration_s")} for j in record.get("jobs", [])]})
        units = {}
        for run in reversed(runs):
            record = history.get("runs", f"{run['id']}-{run['attempt']}") or {}
            for metric in (record.get("results") or {}).get("metrics", []):
                units.setdefault(metric["name"], metric.get("unit", ""))
        out.append({"workflow_id": workflow, "name": chosen[-1].get("name"), "runs": runs,
                    "metrics": [{"name": name, "unit": unit} for name, unit in units.items()]})
    return sorted(out, key=lambda w: (w["name"] or "", w["workflow_id"] or 0))


def build_snapshot_bundle(sync, old_snapshot=None, *, require_shards=False):
    history, state, meta = sync.history, sync.state, sync.meta
    old = old_snapshot if old_snapshot is not None else read_json(history.root / "site/data/snapshot.json", {})
    supplements = read_json(history.root / ".sync/supplements.json", {})
    workflow_catalog = getattr(sync, "workflow_catalog", None)
    if not isinstance(workflow_catalog, dict):
        workflow_catalog = read_json(history.root / ".sync/workflow-catalog.json", {})
    workflow_defs = getattr(sync, "workflow_defs", None)
    if not isinstance(workflow_defs, dict):
        workflow_defs = read_json(history.root / ".sync/workflow-defs.json", {})
    ops_required = ((((supplements.get("ops") or {}).get("data") or {}).get("branches") or {}).get("protection") or {}).get("required_checks") or []
    defs_required = workflow_defs.get("required_checks") if isinstance(workflow_defs.get("required_checks"), list) else []
    required_checks = sorted({str(c).strip() for c in [*defs_required, *ops_required] if isinstance(c, str) and c.strip()})
    catalog_hash = _ci_catalog_hash(workflow_catalog, workflow_defs, required_checks)

    midnight = sync.now.replace(hour=0, minute=0, second=0)
    cutoff = stamp(midnight - timedelta(days=30))
    progress = sync.progress()
    lines = configured_lines(sync.settings, meta["default_branch"])
    repo = {k: meta.get(k) for k in ("description", "default_branch", "language", "pushed_at")}
    repo.update(stars=meta.get("stargazers_count"), forks=meta.get("forks_count"), license=(meta.get("license") or {}).get("spdx_id"))
    old_repo = (old.get("sections") or {}).get("repo", {}).get("data")
    stale_days = int(sync.settings.get("stale_days", 30))
    review_sla_days = int(sync.settings.get("review_sla_days", 3))
    pr_idle_days = int(sync.settings.get("pr_idle_days", 14))
    raw_label = sync.settings.get("title_label")
    title_label = raw_label.strip() if isinstance(raw_label, str) and raw_label.strip() else None
    desired_config = {"stale_days": stale_days, "review_sla_days": review_sla_days, "pr_idle_days": pr_idle_days}
    desired_deployment = {"label": title_label} if title_label else None
    # A successful poll with no changed records, workflow definitions, or repository metadata does not manufacture a new snapshot.
    # Daily aging, board configuration and health metadata still trigger a rebuild, and an older layout is rebuilt once.
    generated = parse_ts(old.get("generated_at"))
    if (not require_shards and not history.changed and not getattr(sync, "workflows_changed", False)
            and old.get("schema_version") == SCHEMA_VERSION and old.get("ci_catalog_hash") == catalog_hash
            and old.get("lines") == lines and old.get("config") == desired_config
            and old.get("deployment") == desired_deployment and old.get("sync") == progress and old_repo == repo
            and generated and generated.date() == midnight.date()
            and generated.astimezone(ZONE).date() == sync.now.astimezone(ZONE).date()):
        return old, None
    cfg = sync.cfg
    cfg.stale_days = stale_days
    cfg.review_sla_days = review_sla_days
    cfg.pr_idle_days = pr_idle_days
    def aged(rows):
        for row in rows:
            row["age_days"] = days_between(midnight, row.get("created_at"))
            row["idle_days"] = days_between(midnight, row.get("updated_at"))
        return rows
    open_issues = aged(history.select("issues", lambda r: r["state"] == "open"))
    closed_issues = aged(history.select("issues", lambda r: r["state"] == "closed" and (r.get("closed_at") or "") >= cutoff))
    open_prs = aged(history.select("prs", lambda r: r["state"] == "open"))
    closed_prs = aged(history.select("prs", lambda r: r["state"] == "closed" and (r.get("closed_at") or "") >= cutoff))
    counts = {"closed_total": history.aggregate.get("issues:state:closed", 0)}
    for days in (7, 30):
        lo = stamp(midnight - timedelta(days=days))[:10]
        for label, field in (("opened", "created_at"), ("closed", "closed_at")):
            prefix = "issues:" + field + ":"
            counts[f"{label}_{days}d"] = sum(v for k, v in history.aggregate.items() if k.startswith(prefix) and k[len(prefix):] >= lo)
    labels = {label["name"]: label for issue in open_issues for label in issue.get("labels", [])}
    issues = summarize_issues(open_issues, closed_issues, list(labels.values()), counts, cfg)
    prs = summarize_prs(open_prs, closed_prs, cfg, midnight)
    # The ordinary tabs/board show current work; archived objects are retrieved
    # by shard in History. Never prune canonical records when creating previews.
    issues["preview_total"] = len(issues["items"])
    prs["preview_total"] = len(prs["items"])
    # Daily flow for the trend charts comes from the aggregate's day counts, not from the records.
    for kind, data in (("issues", issues), ("prs", prs)):
        data["trend"] = daily_trend(history.aggregate, kind, stamp(sync.now)[:10],
                                    complete=progress["backfill"].get(kind, {}).get("complete", False))
    issues["items"] = issues["items"][:200]
    issues["closed_recent"] = issues["closed_recent"][:100]
    prs["items"] = prs["items"][:200]

    # Index rows written before runs kept their linked PRs, and PRs their
    # branches, are rebuilt from the records once.
    for kind, fields in (("runs", ("event", "pull_requests")), ("prs", ("base",))):
        for key, row in list(history.rows(kind)):
            if any(field not in row for field in fields):
                history.reindex(kind, key)
    # Historical attempts remain in History. CI rates use the latest attempt
    # of each run to avoid double counting reruns.
    index = {}
    for key, row in history.rows("runs"):
        previous = index.get(row["id"])
        if not previous or row["attempt"] > previous["attempt"]:
            index[row["id"]] = row
    all_prs = [row for _, row in history.rows("prs")]
    by_number = {row.get("number"): row for row in all_prs}
    run_line = {ident: line_of(target_of(row, all_prs, by_number), lines, row.get("created_at")) for ident, row in index.items()}
    def project_run(row):
        if row.get("event") in PR_EVENTS:
            return row
        branch = canonical_branch(row.get("branch"), lines, row.get("created_at"))
        return {**row, "branch": branch} if branch != row.get("branch") else row

    wrap = lambda data: {"status": "ok", "data": data, "notes": [], "error": None}
    day = stamp(midnight)[:10]
    if supplements.get("day") != day or "ops" not in supplements:
        # Repository operations are intentionally a daily snapshot.
        supplements["ops"] = envelope(lambda: public_ops(Context(sync.gh.gh, cfg, midnight, meta)))
        supplements = {"day": day, "ops": supplements["ops"]}
        state["supplements_changed"] = True
        history.changed[".sync/supplements.json"] = encode(supplements)
        ops_required = ((((supplements.get("ops") or {}).get("data") or {}).get("branches") or {}).get("protection") or {}).get("required_checks") or []
        required_checks = sorted({str(c).strip() for c in [*defs_required, *ops_required] if isinstance(c, str) and c.strip()})
        catalog_hash = _ci_catalog_hash(workflow_catalog, workflow_defs, required_checks)
    # A finished backfill covers the repository from its creation. While it is still
    # paging backwards, earlier days are unknown, including when no run has arrived.
    runs_backfill_complete = bool(progress["backfill"].get("runs", {}).get("complete"))
    collected_since = (meta["created_at"] if runs_backfill_complete
                       else min((row["created_at"] for row in index.values() if row.get("created_at")), default=None))
    generated_at = stamp(sync.now)
    views = {}
    all_ci_shards: dict[str, dict] = {}
    for line in lines:
        key = line["key"]
        line_meta = {**meta, "default_branch": line["ref"]}
        line_index = {ident: project_run(row) for ident, row in index.items() if run_line[ident] == key}
        ci = collect_ci(Context(_stored_ci(history, line_index, workflow_catalog), cfg, midnight, line_meta))
        rows = line_index.values()
        scheduled_workflows = {r["workflow_id"] for r in rows if r.get("event") == "schedule" and r.get("workflow_id") is not None}
        ci["lanes"] = build_lanes(rows, meta["default_branch"], scheduled_workflows, sync.now, collected_since)
        for workflow in ci["workflows"]:
            workflow.update(_failing_jobs(history, [row for row in line_index.values() if row.get("workflow_id") == workflow["id"]]))
        panorama, line_shards = build_ci_panorama_and_shards(
            repo=sync.repo,
            repo_url=meta["html_url"],
            line_key=key,
            line_ref=line["ref"],
            is_default_line=bool(line.get("default")),
            default_branch=meta["default_branch"],
            history=history,
            line_index=line_index,
            workflow_catalog_doc=workflow_catalog,
            workflow_defs_doc=workflow_defs,
            required_checks=required_checks,
            now=sync.now,
            collected_since=collected_since,
            backfill_runs_complete=runs_backfill_complete,
            generated_at=generated_at,
        )
        ci.update(panorama)
        all_ci_shards.update(line_shards)
        runs = [project_run(row) for row in history.select("runs", lambda r, key=key: run_line.get(r["id"]) == key and r["attempt"] == index[r["id"]]["attempt"], limit=100)]
        views[key] = {"ci": wrap(ci), "runs": runs, "scheduled": wrap({"workflows": _scheduled(history, rows, scheduled_workflows)})}
    main = views[lines[0]["key"]]
    runs = main["runs"]
    releases = history.select("releases", limit=30)
    for release in releases:
        release["validation_run_ids"] = [r["id"] for r in runs if r["sha"] == release["sha"] and r["channel"] == "release"]
    doc = {"schema_version": SCHEMA_VERSION, "ci_catalog_hash": catalog_hash, "generated_at": generated_at, "repo": sync.repo, "repo_url": meta["html_url"],
           "repository": {"name": sync.repo, "url": meta["html_url"], **repo}, "sync": progress,
           "history": {"manifest": "./data/history/manifest.json", "totals": history.manifest["totals"]},
           "issues": issues, "prs": prs, "quality": {"runs": runs, "required_checks": required_checks or old.get("quality", {}).get("required_checks"),
               "workflows": main["ci"]["data"]["workflows"], "status": "available"}, "releases": releases, "notices": [],
           "sections": {"repo": wrap(repo), "issues": wrap(issues), "prs": wrap(prs), "ci": main["ci"], "scheduled": main["scheduled"],
                        "ops": supplements.get("ops", wrap({}))},
           # The CI page switches lines; sections hold the default one.
           "lines": lines,
           "line_sections": {line["key"]: {name: views[line["key"]][name] for name in ("ci", "scheduled")} for line in lines[1:]},
           "config": desired_config}
    if desired_deployment is not None:
        doc["deployment"] = desired_deployment
    doc["board"] = BoardStore(cfg, persist=False).payload(doc)
    doc["details"] = {f"{kind}:{r['number']}": {"body": r.get("body", ""), "cross_references": []}
                      for kind, rows in (("issue", issues["items"] + issues["closed_recent"]), ("pr", prs["items"] + prs["recent_merged"] + prs["recent_closed_unmerged"])) for r in rows}
    return doc, all_ci_shards


def build_snapshot(sync, old_snapshot=None):
    snapshot, _ = build_snapshot_bundle(sync, old_snapshot=old_snapshot)
    return snapshot


def history_key(row):
    return f"{row['id']}-{row['attempt']}"
