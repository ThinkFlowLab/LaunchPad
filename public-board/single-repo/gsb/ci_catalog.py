"""Schema v6 CI catalog, trigger/dependency topology, alerts and per-workflow shards.

Combines GitHub's `/actions/workflows` metadata (`.sync/workflow-catalog.json`),
incrementally parsed `.github/workflows/*.yml` definitions (`.sync/workflow-defs.json`),
and stored Actions run/job/result history so every workflow's health, consecutive
failure streak, schedule overdue status, dynamic `event x branch` calendar and
exclusive job health are computed independently without cross-workflow washout.
"""
from __future__ import annotations

from collections import Counter
from datetime import timedelta
import hashlib
import re
import statistics

from .ci_lanes import ZONE, WINDOW
from .collectors import parse_ts
from .lines import PR_EVENTS
from .project import duration_seconds

FAILURE_CONCLUSIONS = ("failure", "timed_out", "startup_failure")
CANCELLED_CONCLUSIONS = ("cancelled", "skipped")
DISABLED_STATES = ("disabled_inactivity", "disabled_manually", "disabled_fork", "removed", "deleted")
REMOVED_STATES = ("removed", "deleted")
AGGREGATED_PR_EVENTS = (
    "pull_request",
    "pull_request_target",
    "pull_request_review",
    "pull_request_review_comment",
    "merge_group",
)
PR_GROUP_EVENTS = frozenset(AGGREGATED_PR_EVENTS)
NON_DEFAULT_BRANCH_PR_EVENTS = frozenset((*PR_EVENTS, "pull_request_review", "pull_request_review_comment"))
MAINTENANCE_WORKFLOW_RE = re.compile(
    r"(?:^|[\s\-_/.(])(cleanup|clean[\s\-_]?up|maintenance|housekeeping|prune|purge|stale|sweeper|janitor|清理|维护)(?:$|[\s\-_/.):])",
    re.IGNORECASE,
)
ALERT_TIER_ORDER = {"gate": 0, "scheduled": 1, "other": 2}
MAX_CALENDAR_CELL_RUNS = 24
MAX_SHARD_RUNS = 100
MAX_JOB_HEALTH_RUNS = 60
MAX_ACTIVE_BRANCHES = 15
MAX_EVENT_BRANCH_SUMMARY = 15
MAX_SHARD_BRANCHES = 30


def _norm_path(value: str | None) -> str:
    if not isinstance(value, str):
        return ""
    clean = value.strip().lstrip("/")
    if clean.startswith("./"):
        clean = clean[2:]
    return clean


def _filename(path: str) -> str:
    return path.rsplit("/", 1)[-1] if path else ""


def _history_key(row: dict) -> str:
    return f"{row['id']}-{row['attempt']}"


def _run_duration(row: dict) -> int | None:
    dur = row.get("duration_s")
    if dur is None and row.get("status") == "completed":
        dur = duration_seconds(row.get("started_at"), row.get("updated_at"))
    return dur


def _rate_stats(runs: list[dict], now) -> dict:
    decided = [r for r in runs if r.get("conclusion") in ("success", *FAILURE_CONCLUSIONS)]
    ok = sum(1 for r in decided if r.get("conclusion") == "success")
    fail = len(decided) - ok
    cancelled = sum(1 for r in runs if r.get("conclusion") in CANCELLED_CONCLUSIONS)
    in_progress = sum(1 for r in runs if r.get("status") != "completed")
    ok_durations = [d for r in runs if r.get("conclusion") == "success" and (d := _run_duration(r)) is not None and d > 0]
    decided_durations = [d for r in decided if (d := _run_duration(r)) is not None and d > 0]
    durations = ok_durations or decided_durations
    week_ago = now - timedelta(days=7)
    failures_7d = 0
    last_failure_at = None
    by_event: Counter = Counter()
    for r in runs:
        ev = r.get("event") or "unknown"
        by_event[ev] += 1
        if r.get("conclusion") in FAILURE_CONCLUSIONS:
            ts = parse_ts(r.get("created_at"))
            if ts and ts >= week_ago:
                failures_7d += 1
            if last_failure_at is None:
                last_failure_at = r.get("created_at")
    return {
        "total": len(runs),
        "success": ok,
        "failure": fail,
        "cancelled": cancelled,
        "in_progress": in_progress,
        "success_rate": round(ok * 100 / len(decided), 1) if decided else None,
        "median_duration_s": int(statistics.median(durations)) if durations else None,
        "p90_duration_s": (
            int(statistics.quantiles(durations, n=10, method="inclusive")[8])
            if len(durations) > 1
            else (durations[0] if durations else None)
        ),
        "max_duration_s": max(durations) if durations else None,
        "failures_7d": failures_7d,
        "last_failure_at": last_failure_at,
        "by_event": dict(by_event.most_common()),
    }


def _failure_streak(runs: list[dict], history) -> tuple[int, str | None, str | None, list[str], str | None]:
    """Consecutive failure streak on newest-first runs, skipping in-progress runs."""
    streak = 0
    latest_conclusion = None
    latest_run_at = None
    latest_run_url = None
    failing_jobs: list[str] = []
    for r in runs:
        if r.get("status") != "completed":
            if latest_conclusion is None:
                latest_conclusion = r.get("status")
                latest_run_at = r.get("created_at")
                latest_run_url = r.get("url")
            continue
        concl = r.get("conclusion")
        if latest_conclusion is None or latest_conclusion not in ("success", *FAILURE_CONCLUSIONS, *CANCELLED_CONCLUSIONS):
            latest_conclusion = concl
            latest_run_at = r.get("created_at")
            latest_run_url = r.get("url")
        if concl in FAILURE_CONCLUSIONS:
            streak += 1
            if not failing_jobs:
                rec = history.get("runs", _history_key(r)) or {}
                failing_jobs = [
                    j.get("name") for j in rec.get("jobs", [])
                    if j.get("name") and j.get("conclusion") in FAILURE_CONCLUSIONS
                ]
        else:
            break
    return streak, latest_conclusion, latest_run_at, failing_jobs, latest_run_url


def _match_required_checks(required_checks: list[str], wf_name: str, jobs_defined: list[dict], observed_job_names: set[str]) -> list[str]:
    if not required_checks:
        return []
    candidates = set()
    if wf_name:
        candidates.add(wf_name.strip().lower())
    for job in jobs_defined:
        for field in ("id", "name"):
            val = job.get(field)
            if isinstance(val, str) and val.strip():
                low = val.strip().lower()
                candidates.add(low)
                if wf_name:
                    candidates.add(f"{wf_name.strip().lower()} / {low}")
    for jname in observed_job_names:
        low = jname.strip().lower()
        candidates.add(low)
        if wf_name:
            candidates.add(f"{wf_name.strip().lower()} / {low}")
    matched = []
    for check in required_checks:
        if not isinstance(check, str) or not check.strip():
            continue
        if check.strip().lower() in candidates:
            matched.append(check.strip())
    return sorted(set(matched))


def _overdue_threshold_hours(max_gap_hours: float) -> float:
    if max_gap_hours >= 24:
        return min(max_gap_hours * 1.5, max_gap_hours + 24.0)
    return max(12.0, max_gap_hours * 2.0)


def _is_maintenance_workflow(name: str, filename: str) -> bool:
    hay = f"{name or ''} {filename or ''}".strip()
    return bool(hay and MAINTENANCE_WORKFLOW_RE.search(hay))


def _alert_tier(wf: dict) -> str:
    if wf.get("state") == "active" and wf.get("required_gate"):
        return "gate"
    if (
        wf.get("state") == "active"
        and (wf.get("schedule_status") or {}).get("is_scheduled")
        and not _is_maintenance_workflow(wf.get("name", ""), wf.get("filename", ""))
    ):
        return "scheduled"
    return "other"


def _primary_group(entry: dict, observed_events: set[str]) -> str:
    state = entry["state"]
    if entry["reusable_only"] or state in DISABLED_STATES:
        return "reusable_disabled"
    yaml_events = {t.get("event") for t in entry.get("triggers", []) if t.get("event")}
    events = yaml_events if yaml_events else observed_events
    if events & PR_GROUP_EVENTS:
        return "pr_mq"
    if "schedule" in events or (not yaml_events and entry["schedule_status"]["is_scheduled"]):
        return "schedule_chain"
    if events & {"push", "release", "create"} or (bool(yaml_events) and bool(entry.get("declared_tags"))):
        return "push_release"
    if "workflow_run" in events and (entry.get("triggered_by") or not (events - {"workflow_run", "workflow_dispatch"})):
        return "downstream"
    return "manual_other"


def _summarize_trigger_group_sub(items: list[dict], group_key: str) -> str:
    if group_key == "schedule":
        snippets = []
        for w in items[:3]:
            cst = w["schedule_status"].get("cst_summary")
            if cst:
                short_cst = cst.replace("每日 ", "").split(" / ")[0]
                snippets.append(f"{short_cst} {w['name']}")
        if snippets:
            has_manual = any(any(t.get("event") == "workflow_dispatch" for t in w["triggers"]) for w in items)
            suffix = " · 含手动" if has_manual else ""
            return " · ".join(snippets[:2]) + suffix
        return f"{len(items)} 个定时 CI"
    branches = []
    tags = []
    paths = []
    for w in items:
        for b in w.get("declared_branches", []):
            if b not in branches:
                branches.append(b)
        for t in w.get("declared_tags", []):
            if t not in tags:
                tags.append(t)
        for p in w.get("declared_paths", []):
            if p not in paths:
                paths.append(p)
    parts = []
    if branches:
        parts.append(", ".join(branches[:2]))
    if tags:
        parts.append("tag " + ", ".join(tags[:2]))
    if paths and len(parts) < 2:
        parts.append(paths[0])
    parts.append(f"{len(items)} 个 CI")
    return " · ".join(parts)


def _edge_label_for_workflow(wf: dict, group_key: str) -> str:
    if group_key == "schedule":
        cst = wf["schedule_status"].get("cst_summary")
        if cst:
            return cst.replace("每日 ", "")[:20]
        return "schedule"
    parts = []
    if wf.get("declared_branches"):
        parts.append(", ".join(wf["declared_branches"][:2]))
    if wf.get("declared_tags"):
        parts.append("tag " + wf["declared_tags"][0])
    if not parts and wf.get("declared_paths"):
        parts.append(wf["declared_paths"][0])
    if not parts:
        return ""
    text = " · ".join(parts)
    return text[:24]


def _build_topology(catalog: list[dict]) -> dict:
    group_defs = [
        ("pr_mq", "PR & Merge Queue", "pr"),
        ("push_release", "Push & Tag (分支/发版)", "push"),
        ("schedule_chain", "Schedule 定时 & 手动", "schedule"),
        ("manual_other", "手动 & 其他触发", "other"),
    ]
    by_group: dict[str, list[dict]] = {k: [] for k, _, _ in group_defs}
    reusable_nodes = []
    downstream_nodes = []
    disabled_summary = []
    wf_nodes = []
    edges = []

    for wf in catalog:
        if wf["state"] in DISABLED_STATES:
            disabled_summary.append({"key": wf["key"], "name": wf["name"], "state": wf["state"]})
            continue
        if wf["reusable_only"]:
            reusable_nodes.append({
                "id": f"wf:{wf['key']}",
                "key": wf["key"],
                "name": wf["name"],
                "path": wf["path"],
                "callers": wf["called_by"],
                "health": "reusable",
            })
            continue
        if wf["primary_group"] == "downstream":
            downstream_nodes.append({
                "id": f"wf:{wf['key']}",
                "key": wf["key"],
                "name": wf["name"],
                "path": wf["path"],
                "upstreams": wf["triggered_by"],
                "success_rate": wf["stats_30d"]["success_rate"],
                "runs_30d": wf["stats_30d"]["total"],
                "health": wf["health"],
            })
            continue
        grp = wf["primary_group"] if wf["primary_group"] in by_group else "manual_other"
        by_group[grp].append(wf)
        subtitle_parts = []
        if wf.get("declared_paths"):
            subtitle_parts.append(f"paths: {wf['declared_paths'][0]}")
        elif wf.get("declared_branches"):
            subtitle_parts.append(", ".join(wf["declared_branches"][:2]))
        elif wf.get("declared_tags"):
            subtitle_parts.append(f"tag {wf['declared_tags'][0]}")
        elif wf.get("jobs_defined"):
            subtitle_parts.append(f"{len(wf['jobs_defined'])} jobs")
        wf_nodes.append({
            "id": f"wf:{wf['key']}",
            "key": wf["key"],
            "name": wf["name"],
            "health": wf["health"],
            "required_gate": wf["required_gate"],
            "required_checks": wf["required_checks"],
            "failure_streak": wf["default_branch_streak"]["failure_streak"],
            "success_rate": wf["stats_30d"]["success_rate"],
            "median_duration_s": wf["stats_30d"]["median_duration_s"],
            "runs_30d": wf["stats_30d"]["total"],
            "subtitle": " · ".join(subtitle_parts[:2]),
            "primary_group": grp,
            "is_scheduled": wf["schedule_status"]["is_scheduled"],
        })

    trigger_groups = []
    for grp_key, label, tone in group_defs:
        items = by_group[grp_key]
        if not items:
            continue
        trg_id = f"trg:{grp_key}"
        trigger_groups.append({
            "id": trg_id,
            "key": grp_key,
            "label": label,
            "tone": tone,
            "sub": _summarize_trigger_group_sub(items, "schedule" if grp_key == "schedule_chain" else grp_key),
            "workflow_keys": [w["key"] for w in items],
        })
        for w in items:
            edges.append({
                "from": trg_id,
                "to": f"wf:{w['key']}",
                "kind": "trigger",
                "tone": tone,
                "label": _edge_label_for_workflow(w, "schedule" if grp_key == "schedule_chain" else grp_key),
            })

    node_ids = {n["id"] for n in wf_nodes} | {n["id"] for n in reusable_nodes} | {n["id"] for n in downstream_nodes}
    seen_edges = {(e["from"], e["to"], e["kind"]) for e in edges}
    for wf in catalog:
        src_id = f"wf:{wf['key']}"
        if src_id not in node_ids:
            continue
        for call in wf.get("calls", []):
            tgt_key = call.get("target_key")
            if not tgt_key:
                continue
            tgt_id = f"wf:{tgt_key}"
            if tgt_id in node_ids and (src_id, tgt_id, "workflow_call") not in seen_edges:
                seen_edges.add((src_id, tgt_id, "workflow_call"))
                edges.append({"from": src_id, "to": tgt_id, "kind": "workflow_call", "tone": "call", "label": "workflow_call"})
        for ds in wf.get("triggers_downstream", []):
            tgt_key = ds.get("key")
            if not tgt_key:
                continue
            tgt_id = f"wf:{tgt_key}"
            if tgt_id in node_ids and (src_id, tgt_id, "workflow_run") not in seen_edges:
                seen_edges.add((src_id, tgt_id, "workflow_run"))
                edges.append({"from": src_id, "to": tgt_id, "kind": "workflow_run", "tone": "run", "label": "workflow_run"})

    return {
        "trigger_groups": trigger_groups,
        "workflow_nodes": wf_nodes,
        "reusable_nodes": reusable_nodes,
        "downstream_nodes": downstream_nodes,
        "disabled_summary": disabled_summary,
        "edges": edges,
    }


def build_ci_panorama_and_shards(
    *,
    repo: str,
    repo_url: str,
    line_key: str,
    line_ref: str,
    is_default_line: bool,
    default_branch: str,
    history,
    line_index: dict,
    workflow_catalog_doc: dict | None,
    workflow_defs_doc: dict | None,
    required_checks: list[str],
    now,
    collected_since: str | None,
    backfill_runs_complete: bool,
    generated_at: str,
) -> tuple[dict, dict[str, dict]]:
    """Build Schema v6 CI panorama payload and per-workflow shard JSON documents.

    Returns ``(panorama_fields, shards_by_relpath)`` where ``shards_by_relpath`` maps
    relative paths under ``board/`` (e.g. ``data/ci/wf-40.json``) to shard payloads.
    """
    catalog_doc = workflow_catalog_doc if isinstance(workflow_catalog_doc, dict) else {}
    defs_doc = workflow_defs_doc if isinstance(workflow_defs_doc, dict) else {}
    api_fetched = bool(catalog_doc.get("fetched"))
    api_workflows = catalog_doc.get("workflows") if isinstance(catalog_doc.get("workflows"), list) else []

    blobs = defs_doc.get("blobs") if isinstance(defs_doc.get("blobs"), dict) else {}
    default_files = defs_doc.get("files") if isinstance(defs_doc.get("files"), dict) else {}
    branch_files = defs_doc.get("branch_files") if isinstance(defs_doc.get("branch_files"), dict) else {}
    raw_files = default_files if is_default_line else (branch_files.get(line_ref) or default_files)
    if not isinstance(raw_files, dict):
        raw_files = {}

    yaml_by_path: dict[str, dict] = {}
    for raw_path, fmeta in raw_files.items():
        if not isinstance(fmeta, dict):
            continue
        norm = _norm_path(fmeta.get("path") or raw_path)
        if not norm:
            continue
        sha = fmeta.get("sha")
        parsed = (blobs.get(sha) if isinstance(sha, str) else None) or fmeta.get("inline") or {}
        if not isinstance(parsed, dict):
            parsed = {}
        yaml_by_path[norm] = {
            "path": norm,
            "sha": sha,
            "ref": fmeta.get("ref") or line_ref,
            "html_url": fmeta.get("html_url") or f"{repo_url}/blob/{line_ref}/{norm}",
            "parsed": parsed,
        }

    # Group runs by workflow_id (newest first).
    runs_by_wf: dict[int, list[dict]] = {}
    for row in line_index.values():
        wf_id = row.get("workflow_id")
        if wf_id is None:
            continue
        runs_by_wf.setdefault(int(wf_id), []).append(row)
    for wf_runs in runs_by_wf.values():
        wf_runs.sort(key=lambda r: (r.get("created_at") or "", r.get("id") or 0), reverse=True)

    merged: dict[str, dict] = {}
    matched_yaml_paths: set[str] = set()
    api_ids: set[int] = set()

    # 1. API workflows (canonical source of IDs and live enabled/disabled states).
    for w in api_workflows:
        if not isinstance(w, dict) or w.get("id") is None:
            continue
        wf_id = int(w["id"])
        api_ids.add(wf_id)
        key = str(wf_id)
        norm_p = _norm_path(w.get("path"))
        ym = yaml_by_path.get(norm_p)
        if ym:
            matched_yaml_paths.add(norm_p)
        parsed = (ym or {}).get("parsed") or {}
        state = str(w.get("state") or "active")
        if state == "deleted":
            state = "removed"
        wf_name = str(w.get("name") or parsed.get("name") or _filename(norm_p) or f"Workflow #{wf_id}").strip()
        wf_html = w.get("html_url") or (f"{repo_url}/actions/workflows/{_filename(norm_p)}" if norm_p else f"{repo_url}/actions")
        yaml_url = (ym or {}).get("html_url") or (f"{repo_url}/blob/{line_ref}/{norm_p}" if norm_p.startswith(".github/workflows/") else None)
        merged[key] = {
            "key": key,
            "id": wf_id,
            "name": wf_name,
            "path": norm_p,
            "filename": _filename(norm_p),
            "html_url": wf_html,
            "yaml_url": yaml_url,
            "state": state,
            "has_yaml": ym is not None,
            "parsed": parsed,
            "runs": runs_by_wf.get(wf_id, []),
        }

    # 2. YAML-only workflows (e.g., pure `workflow_call` reusable workflows not registered in Actions API).
    for norm_p, ym in sorted(yaml_by_path.items()):
        if norm_p in matched_yaml_paths:
            continue
        parsed = ym["parsed"]
        key = "yaml-" + hashlib.sha1(norm_p.encode("utf-8")).hexdigest()[:10]
        wf_name = str(parsed.get("name") or _filename(norm_p)).strip()
        merged[key] = {
            "key": key,
            "id": None,
            "name": wf_name,
            "path": norm_p,
            "filename": _filename(norm_p),
            "html_url": ym["html_url"],
            "yaml_url": ym["html_url"],
            "state": "active",
            "has_yaml": True,
            "parsed": parsed,
            "runs": [],
        }

    # 3. Historical run workflows absent from live API (deleted/removed or API unavailable).
    for wf_id, wf_runs in sorted(runs_by_wf.items()):
        if wf_id in api_ids:
            continue
        key = str(wf_id)
        latest = wf_runs[0]
        wf_name = str(latest.get("name") or f"Workflow #{wf_id}").strip()
        # Try matching YAML by workflow name if API wasn't available.
        matched_ym = None
        if not api_fetched:
            for norm_p, ym in yaml_by_path.items():
                if norm_p not in matched_yaml_paths and (ym["parsed"].get("name") or "").strip().lower() == wf_name.lower():
                    matched_ym = ym
                    matched_yaml_paths.add(norm_p)
                    # Remove the duplicate yaml-only placeholder if one was created above.
                    dup_key = "yaml-" + hashlib.sha1(norm_p.encode("utf-8")).hexdigest()[:10]
                    merged.pop(dup_key, None)
                    break
        norm_p = (matched_ym or {}).get("path", "")
        merged[key] = {
            "key": key,
            "id": wf_id,
            "name": wf_name,
            "path": norm_p,
            "filename": _filename(norm_p),
            "html_url": (matched_ym or {}).get("html_url") or latest.get("url") or f"{repo_url}/actions",
            "yaml_url": (matched_ym or {}).get("html_url"),
            "state": "removed" if api_fetched else "active",
            "has_yaml": matched_ym is not None,
            "parsed": (matched_ym or {}).get("parsed") or {},
            "runs": wf_runs,
        }

    # Lookup indices for cross-workflow references.
    by_path = {e["path"]: e for e in merged.values() if e["path"]}
    by_name_lower = {}
    for e in merged.values():
        low = e["name"].strip().lower()
        if low and low not in by_name_lower:
            by_name_lower[low] = e

    # Pre-initialize relation maps.
    calls_map: dict[str, list[dict]] = {k: [] for k in merged}
    called_by_map: dict[str, list[dict]] = {k: [] for k in merged}
    downstream_map: dict[str, list[dict]] = {k: [] for k in merged}
    triggered_by_map: dict[str, list[dict]] = {k: [] for k in merged}

    for key, entry in merged.items():
        parsed = entry["parsed"]
        for call in parsed.get("calls") or []:
            if not isinstance(call, dict):
                continue
            target_path = _norm_path(call.get("path"))
            target = by_path.get(target_path)
            target_key = target["key"] if target else None
            target_name = target["name"] if target else _filename(target_path)
            calls_map[key].append({
                "job_id": call.get("job_id") or "",
                "path": target_path,
                "target_key": target_key,
                "target_name": target_name,
            })
            if target_key and not any(c["key"] == key for c in called_by_map[target_key]):
                called_by_map[target_key].append({"key": key, "name": entry["name"], "path": entry["path"]})

        for up_name in parsed.get("workflow_run_sources") or []:
            if not isinstance(up_name, str) or not up_name.strip():
                continue
            upstream = by_name_lower.get(up_name.strip().lower())
            if upstream and upstream["key"] != key:
                up_key = upstream["key"]
                if not any(u["key"] == up_key for u in triggered_by_map[key]):
                    triggered_by_map[key].append({"key": up_key, "name": upstream["name"], "path": upstream["path"]})
                if not any(d["key"] == key for d in downstream_map[up_key]):
                    downstream_map[up_key].append({"key": key, "name": entry["name"], "path": entry["path"]})
            else:
                if not any(u["name"] == up_name.strip() for u in triggered_by_map[key]):
                    triggered_by_map[key].append({"key": None, "name": up_name.strip(), "path": ""})

    # Shared 30-day Asia/Shanghai calendar axis.
    first_day = now.astimezone(ZONE).date() - timedelta(days=WINDOW - 1)
    since_dt = parse_ts(collected_since)
    since_date = since_dt.astimezone(ZONE).date() if since_dt else None
    days = [first_day + timedelta(days=i) for i in range(WINDOW)]
    calendar_days = [{"date": d.isoformat(), "collected": since_date is not None and d >= since_date} for d in days]

    catalog_entries = []
    shards_by_relpath: dict[str, dict] = {}
    workflow_shards_index: dict[str, str] = {}
    shard_prefix = "data/ci" if is_default_line else f"data/ci/{line_key}"
    total_runs_30d = 0

    for key, entry in merged.items():
        parsed = entry["parsed"]
        triggers = parsed.get("triggers") if isinstance(parsed.get("triggers"), list) else []
        declared_branches = parsed.get("declared_branches") if isinstance(parsed.get("declared_branches"), list) else []
        declared_tags = parsed.get("declared_tags") if isinstance(parsed.get("declared_tags"), list) else []
        declared_paths = parsed.get("declared_paths") if isinstance(parsed.get("declared_paths"), list) else []
        jobs_defined = parsed.get("jobs") if isinstance(parsed.get("jobs"), list) else []
        is_reusable = bool(parsed.get("is_reusable"))
        reusable_only = bool(parsed.get("reusable_only")) and not entry["runs"]
        parse_error = parsed.get("parse_error")

        all_runs = entry["runs"]
        # Partition runs inside the 30-day Asia/Shanghai calendar window and load job/result details.
        runs_30d = []
        cal_buckets: list[list[tuple]] = [[] for _ in range(WINDOW)]
        observed_events: set[str] = set()
        observed_job_names: set[str] = set()
        run_records_cache: dict[str, dict] = {}

        def get_record(r):
            hk = _history_key(r)
            if hk not in run_records_cache:
                run_records_cache[hk] = history.get("runs", hk) or {}
            return run_records_cache[hk]

        for r in all_runs:
            created = parse_ts(r.get("created_at"))
            if not created:
                continue
            local = created.astimezone(ZONE)
            col = (local.date() - first_day).days
            if 0 <= col < WINDOW:
                runs_30d.append(r)
                ev = r.get("event")
                if ev:
                    observed_events.add(ev)
                dur = _run_duration(r)
                failed_jobs = []
                if r.get("conclusion") in FAILURE_CONCLUSIONS:
                    rec = get_record(r)
                    failed_jobs = [
                        j.get("name") for j in rec.get("jobs", [])
                        if j.get("name") and j.get("conclusion") in FAILURE_CONCLUSIONS
                    ]
                cell = {
                    "id": r["id"],
                    "attempt": r["attempt"],
                    "status": r.get("status"),
                    "conclusion": r.get("conclusion"),
                    "duration_s": dur,
                    "event": ev,
                    "branch": r.get("branch"),
                    "sha": (r.get("sha") or "")[:7],
                    "time": local.strftime("%H:%M:%S"),
                    "url": r.get("url"),
                }
                if failed_jobs:
                    cell["failed_jobs"] = failed_jobs[:4]
                cal_buckets[col].append((created, r["id"], cell))

        total_runs_30d += len(runs_30d)
        calendar_30d: list[list[dict]] = []
        calendar_overflow: dict[str, int] = {}
        for col_idx, bucket in enumerate(cal_buckets):
            bucket.sort(key=lambda item: (item[0], item[1]))
            cells = [item[2] for item in bucket]
            if len(cells) > MAX_CALENDAR_CELL_RUNS:
                fails = [c for c in cells if c.get("conclusion") in FAILURE_CONCLUSIONS][-12:]
                fail_ids = {c["id"] for c in fails}
                rest = [c for c in cells if c["id"] not in fail_ids]
                keep_rest = MAX_CALENDAR_CELL_RUNS - len(fails)
                kept_ids = fail_ids | {c["id"] for c in rest[-keep_rest:]}
                trimmed = [c for c in cells if c["id"] in kept_ids]
                calendar_overflow[str(col_idx)] = len(cells) - len(trimmed)
                calendar_30d.append(trimmed)
            else:
                calendar_30d.append(cells)

        # Build detailed shard runs (up to latest MAX_SHARD_RUNS) and workflow-exclusive job_health & metrics.
        shard_runs = []
        jobs_by_name: dict[str, dict] = {}
        jobs_inspected = 0
        metric_units: dict[str, str] = {}

        for r in all_runs[:MAX_SHARD_RUNS]:
            rec = get_record(r)
            created = parse_ts(r.get("created_at"))
            local = created.astimezone(ZONE) if created else None
            dur = _run_duration(r)
            raw_jobs = rec.get("jobs") or []
            slim_jobs = []
            for j in raw_jobs:
                jname = j.get("name")
                if jname:
                    observed_job_names.add(jname)
                slim_jobs.append({
                    "name": jname,
                    "status": j.get("status"),
                    "conclusion": j.get("conclusion"),
                    "duration_s": j.get("duration_s"),
                    "url": j.get("url"),
                    "failed_steps": j.get("failed_steps") or [],
                })
            if r.get("status") == "completed" and jobs_inspected < MAX_JOB_HEALTH_RUNS and (rec.get("jobs_status") == "available" or slim_jobs):
                jobs_inspected += 1
                for j in slim_jobs:
                    jname = j.get("name")
                    if not jname:
                        continue
                    slot = jobs_by_name.setdefault(jname, {
                        "name": jname, "runs": 0, "success": 0, "failure": 0,
                        "cancelled": 0, "skipped": 0, "durations": [], "last": None, "failed_steps": Counter(),
                    })
                    slot["runs"] += 1
                    concl = j.get("conclusion") or "unknown"
                    if concl == "success":
                        slot["success"] += 1
                    elif concl in FAILURE_CONCLUSIONS:
                        slot["failure"] += 1
                    elif concl == "cancelled":
                        slot["cancelled"] += 1
                    elif concl == "skipped":
                        slot["skipped"] += 1
                    if j.get("duration_s"):
                        slot["durations"].append(j["duration_s"])
                    if slot["last"] is None:
                        slot["last"] = {"conclusion": concl, "url": j.get("url"), "run_id": r["id"], "created_at": r.get("created_at")}
                    for st in j.get("failed_steps", []):
                        slot["failed_steps"][st] += 1

            raw_results = rec.get("results") or {}
            res_metrics = raw_results.get("metrics") or []
            for m in res_metrics:
                if isinstance(m, dict) and m.get("name"):
                    metric_units.setdefault(m["name"], m.get("unit", ""))

            shard_runs.append({
                "id": r["id"],
                "attempt": r["attempt"],
                "title": rec.get("title") or r.get("title") or r.get("name"),
                "event": r.get("event"),
                "branch": r.get("branch"),
                "sha": (r.get("sha") or "")[:7],
                "actor": rec.get("actor") or r.get("author"),
                "status": r.get("status"),
                "conclusion": r.get("conclusion"),
                "created_at": r.get("created_at"),
                "duration_s": dur,
                "url": r.get("url"),
                "date_local": local.date().isoformat() if local else None,
                "time_local": local.strftime("%H:%M:%S") if local else None,
                "jobs": slim_jobs,
                "results": {
                    "source": raw_results.get("source"),
                    "metrics": {m["name"]: m["value"] for m in res_metrics if isinstance(m, dict) and m.get("name")},
                } if raw_results else None,
            })

        job_health = []
        for slot in jobs_by_name.values():
            decided = slot["success"] + slot["failure"]
            job_health.append({
                "name": slot["name"],
                "runs": slot["runs"],
                "success": slot["success"],
                "failure": slot["failure"],
                "cancelled": slot["cancelled"],
                "skipped": slot["skipped"],
                "success_rate": round(slot["success"] * 100 / decided, 1) if decided else None,
                "median_duration_s": int(statistics.median(slot["durations"])) if slot["durations"] else None,
                "last": slot["last"],
                "top_failed_steps": [{"step": k, "count": v} for k, v in slot["failed_steps"].most_common(3)],
            })
        job_health.sort(key=lambda j: (j["success_rate"] if j["success_rate"] is not None else 101, j["name"]))

        metrics_list = [{"name": name, "unit": unit} for name, unit in metric_units.items()]

        stats_30d = _rate_stats(runs_30d, now)

        # Default branch (or current line ref) independent consecutive failure streak (excluding PR events).
        branch_runs = [r for r in all_runs if r.get("branch") == line_ref and r.get("event") not in NON_DEFAULT_BRANCH_PR_EVENTS]
        streak, latest_concl, latest_at, failing_jobs, latest_url = _failure_streak(branch_runs, history)
        default_branch_streak = {
            "branch": line_ref,
            "failure_streak": streak,
            "latest_conclusion": latest_concl,
            "latest_run_at": latest_at,
            "latest_run_url": latest_url,
            "failing_jobs": failing_jobs,
        }

        # Active branches summary (30d runs), prioritized and bounded to prevent ephemeral PR branches
        # from bloating snapshot.json or stalling panorama DOM rendering.
        by_branch: dict[str, list[dict]] = {}
        for r in runs_30d:
            br = r.get("branch") or "(未知分支)"
            by_branch.setdefault(br, []).append(r)
        active_branches_ranked = []
        for br, br_runs in by_branch.items():
            b_stats = _rate_stats(br_runs, now)
            b_streak, b_latest, _, _, _ = _failure_streak(br_runs, history)
            has_non_pr = any(r.get("event") not in PR_EVENTS for r in br_runs)
            active_branches_ranked.append(({
                "branch": br,
                "total": b_stats["total"],
                "success": b_stats["success"],
                "failure": b_stats["failure"],
                "cancelled": b_stats["cancelled"],
                "success_rate": b_stats["success_rate"],
                "failure_streak": b_streak,
                "latest_conclusion": b_latest,
            }, has_non_pr))
        active_branches_ranked.sort(key=lambda item: (
            item[0]["branch"] != line_ref,
            not (item[1] and item[0]["failure_streak"] > 0),
            not item[1],
            not (item[0]["failure_streak"] > 0),
            -item[0]["total"],
            item[0]["branch"],
        ))
        active_branches = [item[0] for item in active_branches_ranked[:MAX_ACTIVE_BRANCHES]]
        shard_branches = [item[0] for item in active_branches_ranked[:MAX_SHARD_BRANCHES]]

        # Event x Branch summary (for inline Tree-Grid expansion in panorama calendar).
        # Aggregate PR / Merge Queue events by event dimension (`→ <line_ref>`) so ephemeral PR head
        # branches never explode into dozens of sub-rows; non-PR events keep real per-branch breakdown.
        by_ev_br: dict[tuple[str, str, bool], list[dict]] = {}
        for r in runs_30d:
            ev = r.get("event") or "unknown"
            if ev in PR_GROUP_EVENTS:
                key_tuple = (ev, f"→ {line_ref}", True)
            else:
                key_tuple = (ev, r.get("branch") or "(未知分支)", False)
            by_ev_br.setdefault(key_tuple, []).append(r)
        event_priority = {
            "schedule": 0,
            "merge_group": 1,
            "push": 2,
            "release": 3,
            "pull_request": 4,
            "pull_request_target": 5,
            "pull_request_review": 6,
            "pull_request_review_comment": 7,
            "workflow_dispatch": 8,
            "workflow_run": 9,
        }
        event_branch_summary = []
        for (ev, br, is_agg), pair_runs in by_ev_br.items():
            eb_stats = _rate_stats(pair_runs, now)
            eb_streak, eb_latest, _, eb_failing_jobs, _ = _failure_streak(pair_runs, history)
            fail_dates = []
            for pr in pair_runs:
                if pr.get("conclusion") in FAILURE_CONCLUSIONS:
                    ts = parse_ts(pr.get("created_at"))
                    if ts:
                        lbl = ts.astimezone(ZONE).strftime("%m/%d")
                        if lbl not in fail_dates:
                            fail_dates.append(lbl)
                if len(fail_dates) >= 3:
                    break
            item = {
                "event": ev,
                "branch": br,
                "aggregated": is_agg,
                "total": eb_stats["total"],
                "success": eb_stats["success"],
                "failure": eb_stats["failure"],
                "cancelled": eb_stats["cancelled"],
                "failure_streak": eb_streak,
                "latest_conclusion": eb_latest,
                "failing_jobs": eb_failing_jobs[:3],
                "recent_fail_dates": list(reversed(fail_dates)),
            }
            if is_agg:
                item["target_branch"] = line_ref
                item["branch_count"] = len({r.get("branch") or "(未知分支)" for r in pair_runs})
            event_branch_summary.append(item)
        event_branch_summary.sort(key=lambda x: (
            not (not x["aggregated"] and x["branch"] == line_ref and x["failure_streak"] > 0),
            not (not x["aggregated"] and x["failure_streak"] > 0),
            x["aggregated"] or x["branch"] != line_ref,
            x["aggregated"],
            -x["failure_streak"],
            event_priority.get(x["event"], 12),
            -x["total"],
            x["branch"],
        ))
        event_branch_summary = event_branch_summary[:MAX_EVENT_BRANCH_SUMMARY]

        # Schedule & overdue detection grounded in real YAML cron expressions.
        # Only workflows whose current valid YAML declares `on.schedule` and `state == "active"`
        # may trigger `schedule_overdue`, avoiding phantom overdue alerts after removing cron triggers.
        yaml_schedules = []
        for t in triggers:
            if t.get("event") == "schedule" and isinstance(t.get("schedules"), list):
                yaml_schedules.extend(s for s in t["schedules"] if isinstance(s, dict))
        has_valid_yaml = bool(entry.get("has_yaml")) and not parse_error
        has_yaml_schedule = has_valid_yaml and any(t.get("event") == "schedule" for t in triggers)
        sched_runs = [r for r in all_runs if r.get("event") == "schedule"]
        is_scheduled = has_yaml_schedule if has_valid_yaml else bool(sched_runs)
        gap_candidates = [float(s["max_gap_hours"]) for s in yaml_schedules if isinstance(s.get("max_gap_hours"), (int, float)) and s["max_gap_hours"] > 0]
        expected_max_gap = min(gap_candidates) if gap_candidates else (24.0 if has_yaml_schedule else None)
        cst_labels = [s["cst_label"] for s in yaml_schedules if isinstance(s.get("cst_label"), str) and s["cst_label"]]
        cst_summary = " · ".join(dict.fromkeys(cst_labels))[:60] if cst_labels else None
        last_sched_ts = parse_ts(sched_runs[0].get("created_at")) if sched_runs else None
        hours_since_sched = round((now - last_sched_ts).total_seconds() / 3600, 1) if last_sched_ts else None
        overdue = False
        if has_yaml_schedule and entry["state"] == "active" and expected_max_gap is not None:
            threshold = _overdue_threshold_hours(expected_max_gap)
            if hours_since_sched is not None and hours_since_sched > threshold:
                overdue = True
            elif last_sched_ts is None and backfill_runs_complete and since_dt is not None:
                if (now - since_dt).total_seconds() / 3600 > threshold:
                    overdue = True

        schedule_status = {
            "is_scheduled": is_scheduled,
            "overdue": overdue,
            "expected_max_gap_hours": expected_max_gap,
            "hours_since_last_run": hours_since_sched,
            "last_scheduled_run_at": sched_runs[0].get("created_at") if sched_runs else None,
            "cst_summary": cst_summary,
        }
        shard_schedule_status = {k: v for k, v in schedule_status.items() if k != "hours_since_last_run"}

        matched_required = _match_required_checks(required_checks, entry["name"], jobs_defined, observed_job_names)
        required_gate = bool(matched_required)

        if entry["state"] in DISABLED_STATES:
            health = "disabled"
        elif reusable_only:
            health = "reusable"
        elif default_branch_streak["failure_streak"] >= 1:
            health = "bad"
        elif overdue:
            health = "warn"
        elif stats_30d["total"] == 0:
            health = "idle"
        elif stats_30d["success_rate"] is not None and stats_30d["success_rate"] < 80:
            health = "warn"
        else:
            health = "good"

        has_alert = (
            (entry["state"] == "active" and default_branch_streak["failure_streak"] >= 1)
            or entry["state"] == "disabled_inactivity"
            or overdue
        )

        last_run = None
        if all_runs:
            lr = all_runs[0]
            last_run = {
                "id": lr["id"],
                "attempt": lr["attempt"],
                "status": lr.get("status"),
                "conclusion": lr.get("conclusion"),
                "branch": lr.get("branch"),
                "event": lr.get("event"),
                "created_at": lr.get("created_at"),
                "duration_s": _run_duration(lr),
                "url": lr.get("url"),
                "sha": (lr.get("sha") or "")[:7],
            }

        rel_shard = f"{shard_prefix}/wf-{key}.json"
        public_shard_href = f"./{rel_shard}"
        workflow_shards_index[key] = public_shard_href

        catalog_item = {
            "key": key,
            "id": entry["id"],
            "name": entry["name"],
            "path": entry["path"],
            "filename": entry["filename"],
            "html_url": entry["html_url"],
            "yaml_url": entry["yaml_url"],
            "state": entry["state"],
            "reusable_only": reusable_only,
            "is_reusable": is_reusable,
            "required_gate": required_gate,
            "required_checks": matched_required,
            "parse_error": parse_error,
            "triggers": triggers,
            "declared_branches": declared_branches,
            "declared_tags": declared_tags,
            "declared_paths": declared_paths,
            "calls": calls_map[key],
            "called_by": called_by_map[key],
            "triggers_downstream": downstream_map[key],
            "triggered_by": triggered_by_map[key],
            "jobs_defined": jobs_defined,
            "stats_30d": stats_30d,
            "default_branch_streak": default_branch_streak,
            "schedule_status": schedule_status,
            "health": health,
            "has_alert": has_alert,
            "has_metrics": bool(metrics_list),
            "active_branches": active_branches,
            "last_run": last_run,
            "calendar_30d": calendar_30d,
            "calendar_overflow": calendar_overflow,
            "event_branch_summary": event_branch_summary,
            "shard": public_shard_href,
        }
        catalog_item["primary_group"] = _primary_group(catalog_item, observed_events)
        catalog_item["alert_tier"] = _alert_tier(catalog_item)
        catalog_entries.append(catalog_item)

        # Build independent per-workflow shard payload.
        all_events = sorted(
            {r["event"] for r in shard_runs if r.get("event")},
            key=lambda e: (event_priority.get(e, 9), e),
        )
        shards_by_relpath[rel_shard] = {
            "schema_version": 6,
            "generated_at": generated_at,
            "repository": repo,
            "line": line_key,
            "default_branch": line_ref,
            "calendar_zone": ZONE.key,
            "calendar_days": calendar_days,
            "workflow": {
                "key": key,
                "id": entry["id"],
                "name": entry["name"],
                "path": entry["path"],
                "filename": entry["filename"],
                "html_url": entry["html_url"],
                "yaml_url": entry["yaml_url"],
                "state": entry["state"],
                "reusable_only": reusable_only,
                "is_reusable": is_reusable,
                "required_gate": required_gate,
                "required_checks": matched_required,
                "parse_error": parse_error,
                "triggers": triggers,
                "declared_branches": declared_branches,
                "declared_tags": declared_tags,
                "declared_paths": declared_paths,
                "calls": calls_map[key],
                "called_by": called_by_map[key],
                "triggers_downstream": downstream_map[key],
                "triggered_by": triggered_by_map[key],
                "jobs_defined": jobs_defined,
                "schedule_status": shard_schedule_status,
                "health": health,
            },
            "branches": shard_branches,
            "events": all_events,
            "stats_30d": stats_30d,
            "default_branch_streak": default_branch_streak,
            "jobs_inspected": jobs_inspected,
            "job_health": job_health,
            "metrics": metrics_list,
            "runs": shard_runs,
        }

    # Deterministic, user-friendly sort order for catalog.
    group_order = {"pr_mq": 0, "push_release": 1, "schedule_chain": 2, "downstream": 3, "manual_other": 4, "reusable_disabled": 5}
    catalog_entries.sort(key=lambda w: (
        group_order.get(w["primary_group"], 9),
        not w["required_gate"],
        -w["default_branch_streak"]["failure_streak"],
        -w["stats_30d"]["total"],
        w["name"].lower(),
        w["key"],
    ))

    # Build independent per-workflow alerts with consistent priority tiers (gate -> scheduled -> other).
    alerts = []
    for w in catalog_entries:
        tier = w["alert_tier"]
        if w["state"] == "active" and w["default_branch_streak"]["failure_streak"] >= 1:
            alerts.append({
                "type": "branch_streak",
                "severity": "critical",
                "tier": tier,
                "workflow_key": w["key"],
                "workflow_id": w["id"],
                "workflow_name": w["name"],
                "branch": w["default_branch_streak"]["branch"],
                "streak": w["default_branch_streak"]["failure_streak"],
                "failing_jobs": w["default_branch_streak"]["failing_jobs"],
                "latest_run_url": w["default_branch_streak"]["latest_run_url"],
            })
        elif w["state"] == "disabled_inactivity":
            alerts.append({
                "type": "disabled_inactivity",
                "severity": "warn",
                "tier": "other",
                "workflow_key": w["key"],
                "workflow_id": w["id"],
                "workflow_name": w["name"],
                "reason": "60 天无触发暂停",
            })
        if w["schedule_status"]["overdue"]:
            alerts.append({
                "type": "schedule_overdue",
                "severity": "warn",
                "tier": tier,
                "workflow_key": w["key"],
                "workflow_id": w["id"],
                "workflow_name": w["name"],
                "hours_since_last_run": w["schedule_status"]["hours_since_last_run"],
                "expected_max_gap_hours": w["schedule_status"]["expected_max_gap_hours"],
                "cst_summary": w["schedule_status"]["cst_summary"],
            })
    alerts.sort(key=lambda a: (
        ALERT_TIER_ORDER.get(a.get("tier", "other"), 9),
        0 if a["severity"] == "critical" else 1,
        -(a.get("streak") or 0),
        a["workflow_name"].lower(),
    ))

    topology = _build_topology(catalog_entries)

    yaml_error_files = [
        {"path": p, "error": ym["parsed"].get("parse_error")}
        for p, ym in sorted(yaml_by_path.items())
        if ym["parsed"].get("parse_error")
    ]
    summary = {
        "total_workflows": len(catalog_entries),
        "active_workflows": sum(1 for w in catalog_entries if w["state"] == "active" and not w["reusable_only"]),
        "reusable_workflows": sum(1 for w in catalog_entries if w["reusable_only"] and w["state"] == "active"),
        "disabled_workflows": sum(1 for w in catalog_entries if w["state"] in DISABLED_STATES),
        "removed_workflows": sum(1 for w in catalog_entries if w["state"] in REMOVED_STATES),
        "yaml_count": len(yaml_by_path),
        "yaml_parse_errors": len(yaml_error_files),
        "yaml_error_files": yaml_error_files,
        "runs_30d": total_runs_30d,
        "alert_count": len(alerts),
        "gate_alert_count": sum(1 for a in alerts if a.get("tier") == "gate"),
        "scheduled_alert_count": sum(1 for a in alerts if a.get("tier") == "scheduled"),
        "other_alert_count": sum(1 for a in alerts if a.get("tier") == "other"),
        "scheduled_count": sum(1 for w in catalog_entries if w["state"] == "active" and w["schedule_status"]["is_scheduled"]),
        "gate_count": sum(1 for w in catalog_entries if w["state"] == "active" and w["required_gate"]),
    }

    panorama = {
        "calendar_zone": ZONE.key,
        "calendar_days": calendar_days,
        "summary": summary,
        "catalog": catalog_entries,
        "topology": topology,
        "alerts": alerts,
        "workflow_shards": workflow_shards_index,
    }
    return panorama, shards_by_relpath
