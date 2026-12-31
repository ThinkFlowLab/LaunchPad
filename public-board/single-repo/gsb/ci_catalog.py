"""Schema v6 CI catalog, trigger/dependency topology, alerts and per-workflow shards.

Combines GitHub's `/actions/workflows` metadata (`.sync/workflow-catalog.json`),
incrementally parsed `.github/workflows/*.yml` definitions (`.sync/workflow-defs.json`),
and stored Actions run/job/result history so every workflow's health, consecutive
failure streak, schedule overdue status, dynamic `event x branch` calendar and
exclusive job health are computed independently without cross-workflow washout.
"""
from __future__ import annotations

from collections import Counter
from datetime import datetime, time, timedelta
import hashlib
import re
import statistics

from .ci_capacity import build_ci_capacity
from .ci_lanes import ZONE, WINDOW
from .collectors import parse_ts
from .lines import PR_EVENTS
from .project import duration_seconds, normalize_runner_labels

FAILURE_CONCLUSIONS = ("failure", "timed_out", "startup_failure")
# Cancelled runs were mostly replaced by a newer commit; skipped runs did not meet a condition. Counted apart (#238).
CANCELLED_CONCLUSIONS = ("cancelled",)
SKIPPED_CONCLUSIONS = ("skipped",)
NO_RESULT_CONCLUSIONS = (*CANCELLED_CONCLUSIONS, *SKIPPED_CONCLUSIONS)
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
    r"(?:(?:^|[\s\-_/.(])(?:cleanup|clean[\s\-_]?up|maintenance|housekeeping|prune|purge|stale|sweeper|janitor)(?:$|[\s\-_/.):]))|清理|维护",
    re.IGNORECASE,
)
ALERT_TIER_ORDER = {"gate": 0, "scheduled": 1, "capacity": 2, "other": 3, "maintenance": 4}
MAX_CALENDAR_CELL_RUNS = 24

# Fixed rules behind the health overview and the problem list (#238, design 3.3/3.4). No model is involved:
# every problem names the numbers it is based on.
STUCK_MIN_HOURS = 6
STUCK_P90_FACTOR = 3
LOW_SUCCESS_RATE = 80
LOW_SUCCESS_MIN_FAILURES = 3
STREAK_PROBLEM_MIN = 2
SLOW_RATIO = 1.25
SLOW_MIN_P50_S = 60
SLOW_MIN_SAMPLES = 3
# PR wait: the runs a push to a PR head creates arrive within seconds; later runs on the same head were
# re-triggered (labels, reruns, reopen) and would not measure how long the push waited.
PR_WAIT_EVENTS = ("pull_request", "pull_request_target")
PR_WAVE_SECONDS = 30 * 60
SEVERITY_ORDER = {"critical": 0, "warn": 1, "info": 2}
PROBLEM_TYPE_ORDER = {"stuck": 0, "failure_streak": 1, "schedule_missed": 2, "queue_degraded": 3, "low_success": 4, "slow": 5}
WAITING_STATUS_TEXT = {"queued": "排队等 runner", "pending": "在并发组里等前一次", "waiting": "等待审批", "requested": "刚请求", "in_progress": "运行中"}
PR_DEFAULT_TYPES = frozenset(("opened", "synchronize", "reopened"))
PR_TYPE_TEXT = {
    "labeled": "加标签", "unlabeled": "去标签", "opened": "新建", "reopened": "重开", "synchronize": "推新提交",
    "ready_for_review": "转为可评审", "converted_to_draft": "转草稿", "edited": "编辑", "closed": "关闭",
    "assigned": "指派", "unassigned": "取消指派", "review_requested": "请求评审", "review_request_removed": "撤回评审请求",
    "auto_merge_enabled": "开启自动合并", "auto_merge_disabled": "关闭自动合并", "enqueued": "入队", "dequeued": "出队",
    "locked": "锁定", "unlocked": "解锁", "milestoned": "设里程碑", "demilestoned": "去里程碑",
    "submitted": "提交评审", "dismissed": "撤销评审", "created": "新建", "deleted": "删除", "completed": "完成",
    "requested": "请求", "published": "发布", "released": "发布", "prereleased": "预发布",
}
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


def _p50(values: list) -> int | None:
    return int(statistics.median(values)) if values else None


def _p90(values: list) -> int | None:
    if len(values) > 1:
        return int(statistics.quantiles(values, n=10, method="inclusive")[8])
    return int(values[0]) if values else None


def _success_durations(runs: list[dict]) -> list[int]:
    return [d for r in runs if r.get("conclusion") == "success" and (d := _run_duration(r)) is not None and d > 0]


def _window_stats(runs: list[dict]) -> dict:
    """Counts and success-run durations of one window; success rate excludes cancelled and skipped runs."""
    ok = sum(1 for r in runs if r.get("conclusion") == "success")
    fail = sum(1 for r in runs if r.get("conclusion") in FAILURE_CONCLUSIONS)
    durations = _success_durations(runs)
    return {
        "total": len(runs),
        "success": ok,
        "failure": fail,
        "cancelled": sum(1 for r in runs if r.get("conclusion") in CANCELLED_CONCLUSIONS),
        "skipped": sum(1 for r in runs if r.get("conclusion") in SKIPPED_CONCLUSIONS),
        "waiting": sum(1 for r in runs if r.get("status") != "completed"),
        "success_rate": round(ok * 100 / (ok + fail), 1) if ok + fail else None,
        "median_duration_s": _p50(durations),
        "p90_duration_s": _p90(durations),
    }


def _day_stats(runs: list[dict]) -> dict:
    """One day of one workflow from all its runs (#237): counts, success-run P50/P90, total run time.

    Zero counts are left out to keep the snapshot small; a missing key means 0."""
    if not runs:
        return {"total": 0}
    stats = _window_stats(runs)
    day = {
        "total": stats["total"], "success": stats["success"], "failure": stats["failure"],
        "cancelled": stats["cancelled"], "skipped": stats["skipped"], "waiting": stats["waiting"],
        "p50_s": stats["median_duration_s"], "p90_s": stats["p90_duration_s"],
        "duration_s": sum(d for r in runs if r.get("status") == "completed" and (d := _run_duration(r))),
    }
    return {k: v for k, v in day.items() if v or k == "total"}


def _rate_stats(runs: list[dict], now) -> dict:
    decided = [r for r in runs if r.get("conclusion") in ("success", *FAILURE_CONCLUSIONS)]
    ok = sum(1 for r in decided if r.get("conclusion") == "success")
    fail = len(decided) - ok
    cancelled = sum(1 for r in runs if r.get("conclusion") in CANCELLED_CONCLUSIONS)
    skipped = sum(1 for r in runs if r.get("conclusion") in SKIPPED_CONCLUSIONS)
    in_progress = sum(1 for r in runs if r.get("status") != "completed")
    ok_durations = _success_durations(runs)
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
        "skipped": skipped,
        "in_progress": in_progress,
        "success_rate": round(ok * 100 / len(decided), 1) if decided else None,
        "median_duration_s": _p50(durations),
        "p90_duration_s": _p90(durations),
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
        if latest_conclusion is None or latest_conclusion not in ("success", *FAILURE_CONCLUSIONS, *NO_RESULT_CONCLUSIONS):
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


def _tier(wf: dict, dispatched_by_schedule: bool = False) -> str:
    """Impact order of problems: required gate, core scheduled regression (including workflows a scheduled
    workflow dispatches, design 2.1 item 4), other CI, maintenance jobs."""
    if wf.get("state") != "active":
        return "other"
    if wf.get("required_gate"):
        return "gate"
    if _is_maintenance_workflow(wf.get("name", ""), wf.get("filename", "")):
        return "maintenance"
    if (wf.get("schedule_status") or {}).get("is_scheduled") or dispatched_by_schedule:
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


_CJK_RE = re.compile(r"[\u4e00-\u9fff）]")


def _cat(left: str, right: str) -> str:
    """Joins two phrases with a space, except between two Chinese characters."""
    if not left or not right:
        return left or right
    joint = "" if _CJK_RE.match(left[-1]) and _CJK_RE.match(right[0]) else " "
    return f"{left}{joint}{right}"


def _list_text(items: list[str], unit: str, limit: int = 2, sep: str = "、") -> str:
    """`a、b` or `a 等 N <unit>` for longer lists."""
    items = [str(x) for x in items if x]
    if len(items) <= limit:
        return sep.join(items)
    return f"{items[0]} 等 {len(items)} {unit}"


def _branch_text(branches: list[str]) -> str:
    return _list_text(branches, "个分支", sep="/")


def _types_text(types: list[str]) -> str:
    return "/".join(PR_TYPE_TEXT.get(t, t) for t in types)


def _pr_event_only(trigger: dict) -> bool:
    """A pull_request trigger limited to actions that are not pushes (labels, closing, review requests...)."""
    types = set(trigger.get("types") or [])
    return bool(types) and not types & {"opened", "synchronize"}


def _paths_suffix(trigger: dict) -> str:
    if trigger.get("paths"):
        return "，仅改动 " + _cat(_list_text(trigger["paths"], "类路径"), "时")
    if trigger.get("paths_ignore"):
        return "，只改 " + _cat(_list_text(trigger["paths_ignore"], "类路径"), "时不跑")
    return ""


OTHER_EVENT_TEXT = {
    "pull_request_review": "PR 收到评审时", "pull_request_review_comment": "PR 有评审评论时", "merge_group": "进入合并队列时",
    "issue_comment": "Issue/PR 有评论时", "issues": "Issue 变化时", "release": "发布版本时", "create": "新建分支或 tag 时",
    "delete": "删除分支或 tag 时", "repository_dispatch": "外部调用 API 时", "page_build": "Pages 构建时",
    "discussion": "Discussion 变化时", "discussion_comment": "Discussion 有评论时", "fork": "仓库被 fork 时",
    "watch": "仓库被加星时", "status": "提交状态变化时", "check_run": "检查运行变化时", "check_suite": "检查套件变化时",
    "deployment": "部署时", "deployment_status": "部署状态变化时", "registry_package": "发布包时", "label": "标签变化时",
    "milestone": "里程碑变化时", "gollum": "Wiki 更新时", "public": "仓库公开时", "branch_protection_rule": "分支保护规则变化时",
}


def _trigger_sentences(item: dict, dispatchers: list[dict], default_branch: str) -> dict:
    """The declaration layer (`on:`) in plain words (#238, design 3.5): primary conditions, secondary ones
    (manual / callable) and the job-level `if:` conditions the parser could translate."""
    main: list[str] = []
    extra: list[str] = []
    for d in dispatchers:
        cst = d.get("cst_summary")
        main.append(f"由 {d['name']}{' ' + cst if cst else ''} 派发")
    for t in item.get("triggers") or []:
        ev = t.get("event")
        if ev in ("pull_request", "pull_request_target"):
            text = "PR" + (f" → {_branch_text(t['branches'])}" if t.get("branches") else "")
            if t.get("branches_ignore"):
                text += f"（不含 → {_branch_text(t['branches_ignore'])}）"
            types = t.get("types") or []
            if _pr_event_only(t):
                text += f" {_types_text(types)}时"
            elif set(types) - PR_DEFAULT_TYPES - {"ready_for_review", "converted_to_draft", "edited"}:
                text += f"（含{_types_text([x for x in types if x not in PR_DEFAULT_TYPES])}）"
            main.append(text + _paths_suffix(t))
        elif ev == "push":
            br, tags = t.get("branches") or [], t.get("tags") or []
            if br and tags:
                text = f"推送到 {_branch_text(br)} 或打 tag {_list_text(tags, '种')}"
            elif tags:
                text = f"打 tag {_list_text(tags, '种')}"
            elif br:
                text = f"推送到 {_branch_text(br)}"
            elif t.get("branches_ignore"):
                text = f"推送到 {_branch_text(t['branches_ignore'])} 以外的分支"
            else:
                text = "任意推送"
            main.append(text + _paths_suffix(t))
        elif ev == "schedule":
            for s in t.get("schedules") or []:
                label = s.get("cst_label") or s.get("cron")
                if label and label not in main:
                    main.append(label)
        elif ev == "workflow_run":
            when = "开始后" if set(t.get("types") or []) == {"requested"} else "完成后"
            text = _cat(_list_text(t.get("workflows") or [], "个"), when)
            if t.get("branches"):
                text += f"（仅 {_branch_text(t['branches'])}）"
            main.append(text)
        elif ev == "workflow_dispatch":
            extra.append("可手动")
        elif ev == "workflow_call":
            callers = [c["name"] for c in item.get("called_by") or []]
            extra.append("被 " + _cat(_list_text(callers, "个流程"), "调用") if callers else "可被调用")
        elif ev:
            text = OTHER_EVENT_TEXT.get(ev) or str(ev)
            if t.get("types") and ev in ("issues", "release", "pull_request_review", "issue_comment", "discussion", "label"):
                text = text.removesuffix("时").removesuffix("变化").rstrip() + f"（{_types_text(t['types'])}）时"
            main.append(text)
    if not item.get("triggers") and not dispatchers:
        if item.get("source") == "dynamic":
            main.append("GitHub 托管的动态流程")
        elif item.get("id") is not None and not item.get("has_yaml"):
            events = list((item.get("stats_30d") or {}).get("by_event", {}))[:2]
            suffix = f"（{'/'.join(events)}）" if events else ""
            if item.get("scenario") == "branch_only":
                main.append(f"{default_branch} 上没有此 YAML，只在分支上运行过{suffix}")
            else:
                main.append(f"没有读到 {default_branch} 上的 YAML，按运行记录归类{suffix}")
    if not main and extra:
        # Only secondary triggers: the first one becomes the main condition, worded as such.
        first = {"可手动": "手动触发", "可被调用": "被其他流程调用"}.get(extra[0], extra[0])
        main, extra = [first], extra[1:]
    conditions: list[dict] = []
    for job in item.get("jobs_detail") or []:
        for cond in job.get("conditions") or []:
            text = cond.get("text") or f"条件 {cond.get('raw', '')}"
            hit = next((c for c in conditions if c["text"] == text), None)
            if hit:
                hit["jobs"].append(job.get("name") or job.get("id"))
            else:
                conditions.append({"text": text, "jobs": [job.get("name") or job.get("id")], "translated": bool(cond.get("text"))})
    return {"main": main, "extra": extra, "conditions": conditions[:6]}


def _job_summary(item: dict) -> str:
    """What the CI does in one line: job names, the reusable workflows it calls and what it dispatches."""
    jobs = [j for j in item.get("jobs_defined") or [] if "${{" not in (j.get("name") or "")]
    parts = []
    # Jobs often share a display name (one per platform), so list each name once.
    names = list(dict.fromkeys(j["name"] for j in jobs if not j.get("uses")))[:3]
    if names:
        parts.append(" · ".join(names) + (f" 等 {len(jobs)} 个 Job" if len(jobs) > len(names) else ""))
    calls = list(dict.fromkeys(c["target_name"] for c in item.get("calls") or [] if c.get("target_name")))
    if calls:
        parts.append("调用 " + _list_text(calls, "个流程"))
    remote = list(dict.fromkeys(f"{c['repo']} 的 {_filename(c.get('path') or '')}" for c in item.get("remote_calls") or [] if c.get("repo")))
    if remote:
        parts.append("调用 " + _list_text(remote, "个跨仓流程"))
    dispatches = list(dict.fromkeys(d["name"] for d in item.get("dispatches") or [] if d.get("name")))
    if dispatches:
        parts.append("派发 " + _list_text(dispatches, "个流程"))
    if not parts and item.get("jobs_defined"):
        parts.append(f"{len(item['jobs_defined'])} 个 Job（名称由输入参数决定）")
    return "；".join(parts)


def _scenario(item: dict, observed_events: set[str], dispatched_by_schedule: bool, ran_on_line: bool) -> str:
    """Trigger scenario of the CI list (#238, design 3.1): pr_all, pr_path, pr_event, downstream, push, schedule,
    manual, other, and the groups folded under the table: branch_only, dynamic, idle, disabled, removed, reusable.

    `ran_on_line` says whether the CI ran on the line's own branch in the window."""
    if item["state"] in REMOVED_STATES:
        return "removed"
    if item["state"] in DISABLED_STATES:
        return "disabled"
    if item["reusable_only"]:
        return "reusable"
    if not (item.get("stats_30d") or {}).get("total"):
        return "idle"
    if item.get("source") == "dynamic":
        return "dynamic"
    triggers = item.get("triggers") or []
    if not triggers:
        if item.get("id") is None or item.get("has_yaml"):
            return "manual"
        if not ran_on_line:
            return "branch_only"
        # No YAML was read, yet the CI runs on this branch: group it by the events it ran for.
        triggers = [{"event": ev} for ev in sorted(observed_events)]
    if dispatched_by_schedule:
        return "schedule"
    events = {t.get("event") for t in triggers}
    prs = [t for t in triggers if t.get("event") in ("pull_request", "pull_request_target")]
    if prs:
        if all(_pr_event_only(t) for t in prs):
            return "pr_event"
        if all(t.get("paths") for t in prs if not _pr_event_only(t)):
            return "pr_path"
        return "pr_all"
    if events & {"pull_request_review", "pull_request_review_comment"}:
        return "pr_event"
    if "merge_group" in events:
        return "pr_all"
    if "workflow_run" in events:
        return "downstream"
    if "schedule" in events:
        return "schedule"
    if events & {"push", "release", "create"}:
        return "push"
    if events <= {"workflow_dispatch", "workflow_call", "repository_dispatch"}:
        return "manual"
    return "other"


def _hours_text(hours: float) -> str:
    if hours >= 48:
        return f"{int(hours // 24)} 天"
    return f"{max(1, int(hours))} 小时"


def _dur_text(seconds) -> str:
    if seconds is None:
        return "—"
    s = int(seconds)
    if s < 60:
        return f"{s}s"
    if s < 3600:
        return f"{s // 60}m{s % 60:02d}s" if s < 600 and s % 60 else f"{s // 60}m"
    return f"{s // 3600}h{(s % 3600) // 60:02d}m"


def _stuck_runs(runs: list[dict], p90_s, now) -> tuple[list[dict], float]:
    """Unfinished runs older than max(6 h, 3 × the CI's P90) (design 3.3)."""
    threshold_h = max(STUCK_MIN_HOURS, STUCK_P90_FACTOR * (p90_s or 0) / 3600)
    stuck = []
    for r in runs:
        created = parse_ts(r.get("created_at"))
        if r.get("status") != "completed" and created and (now - created).total_seconds() / 3600 > threshold_h:
            stuck.append(r)
    return stuck, threshold_h


def _problems_for(item: dict, ctx: dict, now) -> list[dict]:
    """The five rules of design 3.4 for one active CI. `ctx` carries what the item itself does not:
    stuck runs, 7-day windows, the failure branches of the week and the trigger background."""
    if item["state"] != "active" or item["reusable_only"]:
        return []
    tier = item["tier"]
    serious = "info" if tier == "maintenance" else ("critical" if tier in ("gate", "scheduled") else "warn")
    mild = "info" if tier == "maintenance" else "warn"
    base = {"tier": tier, "workflow_key": item["key"], "workflow_id": item["id"], "workflow_name": item["name"],
            "context": ctx["context"]}
    out = []
    stuck, threshold_h = ctx["stuck"], ctx["stuck_threshold_h"]
    if stuck:
        first = min(stuck, key=lambda r: r.get("created_at") or "")
        first_ts = parse_ts(first.get("created_at"))
        kinds = Counter(r.get("status") or "queued" for r in stuck)
        detail = "，".join(f"{n} 次{WAITING_STATUS_TEXT.get(k, k)}" for k, n in kinds.most_common())
        since_text = first_ts.astimezone(ZONE).strftime("%m/%d") if first_ts else "—"
        text = f"自 {since_text} 起 {len(stuck)} 次运行超过 {_hours_text(threshold_h)}仍未结束（{detail}）"
        last_done = ctx.get("last_completed_at")
        if last_done and (now - last_done).total_seconds() > 86400:
            text += f"，已 {_hours_text((now - last_done).total_seconds() / 3600)}没有产出结果"
        out.append({**base, "type": "stuck", "severity": serious, "text": text, "url": first.get("url"),
                    "evidence": {"runs": len(stuck), "since": first.get("created_at"), "threshold_hours": round(threshold_h, 1),
                                 "statuses": dict(kinds)}})
    streak = item["default_branch_streak"]
    if streak["failure_streak"] >= STREAK_PROBLEM_MIN:
        text = f"{streak['branch']} 上连续失败 {streak['failure_streak']} 次，30 天成功率 {_rate_text(item['stats_30d']['success_rate'])}"
        if streak.get("failing_jobs"):
            text += f"，失败 Job：{_list_text(streak['failing_jobs'], '个')}"
        ok_dispatchers = [d["name"] for d in ctx["dispatchers"] if d.get("latest_conclusion") == "success"]
        if ok_dispatchers:
            text += f"；派发它的 {ok_dispatchers[0]} 显示成功，看不出这个失败"
        out.append({**base, "type": "failure_streak", "severity": serious, "text": text, "url": streak.get("latest_run_url"),
                    "evidence": {"streak": streak["failure_streak"], "branch": streak["branch"],
                                 "success_rate_30d": item["stats_30d"]["success_rate"]}})
    sched = item["schedule_status"]
    if sched.get("overdue"):
        if sched.get("hours_since_last_run") is not None:
            text = f"按 {sched.get('cst_summary') or '定时声明'}，最长间隔约 {_hours_text(sched['expected_max_gap_hours'])}，已 {_hours_text(sched['hours_since_last_run'])}没有定时运行"
        else:
            text = f"声明了定时（{sched.get('cst_summary') or '—'}），超过 {_hours_text(sched['overdue_threshold_hours'])}仍没有一次定时运行"
        out.append({**base, "type": "schedule_missed", "severity": mild, "text": text, "url": item.get("html_url"),
                    "evidence": {"hours_since_last_run": sched.get("hours_since_last_run"),
                                 "expected_max_gap_hours": sched.get("expected_max_gap_hours")}})
    week = item["stats_7d"]
    if (week["success_rate"] is not None and week["success_rate"] < LOW_SUCCESS_RATE
            and week["failure"] >= LOW_SUCCESS_MIN_FAILURES and streak["failure_streak"] < STREAK_PROBLEM_MIN):
        text = f"近 7 天成功率 {_rate_text(week['success_rate'])}（成功 {week['success']} 次，失败 {week['failure']} 次）"
        branches = ctx["failure_branches_7d"]
        if len(branches) > 1:
            text += f"，失败分散在 {len(branches)} 个分支，没有形成 {streak['branch']} 上的连续失败"
        out.append({**base, "type": "low_success", "severity": mild, "text": text, "url": ctx.get("last_failure_url"),
                    "evidence": {"success_rate_7d": week["success_rate"], "failure_7d": week["failure"], "success_7d": week["success"]}})
    prev = item["stats_prev_7d"]
    cur_p50, prev_p50 = week["median_duration_s"], prev["median_duration_s"]
    if (cur_p50 and prev_p50 and cur_p50 >= SLOW_MIN_P50_S and cur_p50 >= prev_p50 * SLOW_RATIO
            and ctx["success_samples_7d"] >= SLOW_MIN_SAMPLES and ctx["success_samples_prev_7d"] >= SLOW_MIN_SAMPLES):
        pct_slower = round((cur_p50 / prev_p50 - 1) * 100)
        text = f"近 7 天成功运行的耗时中位数 {_dur_text(cur_p50)}，比前 7 天的 {_dur_text(prev_p50)} 慢 {pct_slower}%"
        out.append({**base, "type": "slow", "severity": mild, "text": text, "url": ctx.get("last_success_url"),
                    "evidence": {"p50_7d_s": cur_p50, "p50_prev_7d_s": prev_p50, "slower_pct": pct_slower}})
    return out


def _rate_text(rate) -> str:
    return "—" if rate is None else f"{rate}%"


def _pr_wait(runs: list[dict], since, until) -> dict:
    """PR wait (design 3.3): per head commit, from the first PR-event run created to the last one finished.

    Only the first attempt of runs created within 30 minutes of the first one counts, and skipped runs are left
    out: label, rerun and reopen triggers come later on the same head and would not measure the push's wait.
    Heads with a run still unfinished are not counted yet. `since`/`until` bound the first run's creation."""
    by_sha: dict[str, list[dict]] = {}
    for r in runs:
        if r.get("event") in PR_WAIT_EVENTS and r.get("sha") and r.get("attempt", 1) == 1 and r.get("conclusion") not in SKIPPED_CONCLUSIONS:
            by_sha.setdefault(r["sha"], []).append(r)
    waits = []
    for group in by_sha.values():
        times = [(parse_ts(r.get("created_at")), r) for r in group]
        times = [(t, r) for t, r in times if t]
        if not times:
            continue
        first = min(t for t, _ in times)
        if not (since <= first < until):
            continue
        wave = [r for t, r in times if (t - first).total_seconds() <= PR_WAVE_SECONDS]
        if any(r.get("status") != "completed" for r in wave):
            continue
        ends = [parse_ts(r.get("updated_at")) for r in wave]
        ends = [e for e in ends if e]
        if ends:
            waits.append(max(0, int((max(ends) - first).total_seconds())))
    return {"pr_wait_p50_s": _p50(waits), "pr_wait_p90_s": _p90(waits), "pr_wait_samples": len(waits)}


def _overview_text(active: int, cur: dict, days: int, counts: Counter) -> str:
    if cur["total"]:
        head = f"{active} 个启用中的 CI 近 {days} 天共运行 {cur['total']:,} 次，成功率 {_rate_text(cur['success_rate'])}（不含取消/跳过）"
    else:
        head = f"{active} 个启用中的 CI 近 {days} 天没有运行"
    if counts["critical"] or counts["warn"]:
        tail = f"{counts['critical']} 项严重问题、{counts['warn']} 项需要关注"
    else:
        tail = "没有需要处理的问题"
    if counts["info"]:
        tail += f"，另有 {counts['info']} 项维护任务提醒"
    return f"{head}；{tail}。"


def _overview(items: list[dict], item_ctx: dict, problems: list[dict], first_day, since_date, now) -> dict:
    """Health overview (design 3.1/3.4): plain sums over the active CI for the last 7 and 30 days and the
    period before each, plus PR wait. `complete` is false when history does not reach back to the window start."""
    active = [w for w in items if w["state"] == "active" and not w["reusable_only"]]
    start = lambda offset: datetime.combine(first_day + timedelta(days=offset), time.min, tzinfo=ZONE)
    end = now + timedelta(seconds=1)
    bounds = {7: ((start(WINDOW - 7), end), (start(WINDOW - 14), start(WINDOW - 7))),
              30: ((start(0), end), (start(-WINDOW), start(0)))}
    counts = Counter(p["severity"] for p in problems)

    def pack(per_item: list[list[dict]], lo, hi) -> dict:
        runs = [r for rows in per_item for r in rows]
        stats = _window_stats(runs)
        total = stats["total"]
        return {
            **stats,
            "no_result_pct": round((stats["cancelled"] + stats["skipped"]) * 100 / total, 1) if total else None,
            "workflows_ran": sum(1 for rows in per_item if rows),
            "duration_s": sum(d for r in runs if r.get("status") == "completed" and (d := _run_duration(r))),
            **_pr_wait(runs, lo, hi),
            "complete": since_date is not None and since_date <= lo.date(),
        }

    windows = {}
    for days, ((cur_lo, cur_hi), (prev_lo, prev_hi)) in bounds.items():
        cur = pack([item_ctx[w["key"]]["windows"][f"{days}d"][0] for w in active], cur_lo, cur_hi)
        prev = pack([item_ctx[w["key"]]["windows"][f"{days}d"][1] for w in active], prev_lo, prev_hi)
        windows[f"{days}d"] = {"days": days, "current": cur, "previous": prev,
                               "summary_text": _overview_text(len(active), cur, days, counts)}
    return {
        "active_workflows": len(active),
        "problems": {"critical": counts["critical"], "warn": counts["warn"], "info": counts["info"], "total": len(problems)},
        "windows": windows,
    }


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
            # When the workflow appeared in Actions: a new schedule is not overdue before its first slot (#236).
            "api_created_at": w.get("created_at"),
            # GitHub-managed workflows (Dependency Graph, Copilot...) live under `dynamic/`, not in the repository.
            "source": "dynamic" if norm_p.startswith("dynamic/") else ("yaml" if ym else "runs"),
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
            "api_created_at": None,
            "source": "yaml",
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
            "api_created_at": None,
            "source": "yaml" if matched_ym else ("dynamic" if latest.get("event") == "dynamic" else "runs"),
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

    # Workflows a step starts with `gh workflow run` / `createWorkflowDispatch` (#238, design 2.1 item 4).
    # Targets are file names, workflow names or numeric IDs; those that match no workflow keep their text.
    by_filename = {}
    for e in merged.values():
        if e["filename"] and e["filename"] not in by_filename:
            by_filename[e["filename"]] = e
    by_id = {str(e["id"]): e for e in merged.values() if e["id"] is not None}
    dispatches_map: dict[str, list[dict]] = {k: [] for k in merged}
    dispatched_by_map: dict[str, list[dict]] = {k: [] for k in merged}
    remote_calls_map: dict[str, list[dict]] = {k: [] for k in merged}
    for key, entry in merged.items():
        parsed = entry["parsed"]
        for d in parsed.get("dispatches") or []:
            # Dispatches into another repository are not linked.
            if not isinstance(d, dict) or not isinstance(d.get("target"), str) or str(d.get("repo") or repo).lower() != repo.lower():
                continue
            raw_target = d["target"].strip()
            target = (by_filename.get(_filename(raw_target)) or by_id.get(raw_target)
                      or by_name_lower.get(raw_target.lower()))
            if target and target["key"] == key:
                continue
            name = target["name"] if target else raw_target
            if not any(x["name"] == name for x in dispatches_map[key]):
                dispatches_map[key].append({"key": target["key"] if target else None, "name": name,
                                            "path": target["path"] if target else "", "job_id": d.get("job_id") or ""})
            if target and not any(x["key"] == key for x in dispatched_by_map[target["key"]]):
                dispatched_by_map[target["key"]].append({"key": key, "name": entry["name"], "path": entry["path"]})
        for call in parsed.get("remote_calls") or []:
            if isinstance(call, dict) and call.get("repo") and call.get("path"):
                remote_calls_map[key].append({"job_id": call.get("job_id") or "", "repo": call["repo"],
                                              "path": call["path"], "ref": call.get("ref") or ""})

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
    item_ctx: dict[str, dict] = {}
    shard_paths: dict[str, str] = {}

    for key, entry in merged.items():
        parsed = entry["parsed"]
        triggers = parsed.get("triggers") if isinstance(parsed.get("triggers"), list) else []
        declared_branches = parsed.get("declared_branches") if isinstance(parsed.get("declared_branches"), list) else []
        declared_tags = parsed.get("declared_tags") if isinstance(parsed.get("declared_tags"), list) else []
        declared_paths = parsed.get("declared_paths") if isinstance(parsed.get("declared_paths"), list) else []
        jobs_full = [j for j in parsed.get("jobs") or [] if isinstance(j, dict)] if isinstance(parsed.get("jobs"), list) else []
        # The catalog keeps the job outline; runner, timeout and condition details go to the shard.
        jobs_defined = [{k: j.get(k) for k in ("id", "name", "needs", "uses")} for j in jobs_full]
        is_reusable = bool(parsed.get("is_reusable"))
        reusable_only = bool(parsed.get("reusable_only")) and not entry["runs"]
        parse_error = parsed.get("parse_error")

        # Runs deleted on GitHub never count (#235); the snapshot index already drops them.
        all_runs = [r for r in entry["runs"] if not r.get("deleted")]
        # Partition runs inside the 30-day Asia/Shanghai calendar window and load job/result details.
        runs_30d = []
        runs_prev_30d = []
        day_runs: list[list[dict]] = [[] for _ in range(WINDOW)]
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
            if -WINDOW <= col < 0:
                runs_prev_30d.append(r)
            if 0 <= col < WINDOW:
                runs_30d.append(r)
                day_runs[col].append(r)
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
                # Outcome-neutral sample (#237): the latest run of every event x branch pair, then the newest
                # other runs. The day's colour comes from `daily_30d`, which counts every run.
                kept_ids: set = set()
                seen_pairs: set = set()
                for c in reversed(cells):
                    pair = (c.get("event"), c.get("branch"))
                    if pair not in seen_pairs and len(kept_ids) < MAX_CALENDAR_CELL_RUNS:
                        seen_pairs.add(pair)
                        kept_ids.add(c["id"])
                for c in reversed(cells):
                    if len(kept_ids) >= MAX_CALENDAR_CELL_RUNS:
                        break
                    kept_ids.add(c["id"])
                trimmed = [c for c in cells if c["id"] in kept_ids]
                calendar_overflow[str(col_idx)] = len(cells) - len(trimmed)
                calendar_30d.append(trimmed)
            else:
                calendar_30d.append(cells)
        daily_30d = [_day_stats(runs) for runs in day_runs]

        # Build detailed shard runs (up to latest MAX_SHARD_RUNS) and workflow-exclusive job_health & metrics.
        shard_runs = []
        jobs_by_name: dict[str, dict] = {}
        jobs_inspected = 0
        metric_units: dict[str, str] = {}
        # Where the latest failures happen (design 3.2): failed job x failed step over the shard's runs.
        hotspots: dict[tuple, dict] = {}
        failed_runs_inspected = 0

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
                j_created = j.get("created_at")
                j_started = j.get("started_at")
                j_completed = j.get("completed_at")
                j_labels = normalize_runner_labels(j.get("labels"))
                j_queue_s = (
                    duration_seconds(j_created, j_started)
                    if j_created and j_started and j.get("conclusion") != "skipped"
                    else None
                )
                slim_job = {
                    "name": jname,
                    "status": j.get("status"),
                    "conclusion": j.get("conclusion"),
                    "duration_s": j.get("duration_s"),
                    "url": j.get("url"),
                    "failed_steps": j.get("failed_steps") or [],
                }
                if j_created:
                    slim_job["created_at"] = j_created
                if j_started:
                    slim_job["started_at"] = j_started
                if j_completed:
                    slim_job["completed_at"] = j_completed
                if j_labels:
                    slim_job["labels"] = j_labels
                if j_queue_s is not None:
                    slim_job["queue_s"] = j_queue_s
                slim_jobs.append(slim_job)
            if r.get("status") == "completed" and jobs_inspected < MAX_JOB_HEALTH_RUNS and (rec.get("jobs_status") == "available" or slim_jobs):
                jobs_inspected += 1
                for j in slim_jobs:
                    jname = j.get("name")
                    if not jname:
                        continue
                    slot = jobs_by_name.setdefault(jname, {
                        "name": jname, "runs": 0, "success": 0, "failure": 0,
                        "cancelled": 0, "skipped": 0, "durations": [], "ok_durations": [], "last": None, "failed_steps": Counter(),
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
                        if concl == "success":
                            slot["ok_durations"].append(j["duration_s"])
                    if slot["last"] is None:
                        slot["last"] = {"conclusion": concl, "url": j.get("url"), "run_id": r["id"], "created_at": r.get("created_at")}
                    for st in j.get("failed_steps", []):
                        slot["failed_steps"][st] += 1

            if r.get("conclusion") in FAILURE_CONCLUSIONS and slim_jobs:
                failed_runs_inspected += 1
                for j in slim_jobs:
                    if j.get("conclusion") not in FAILURE_CONCLUSIONS or not j.get("name"):
                        continue
                    for step in j.get("failed_steps") or [None]:
                        spot = hotspots.setdefault((j["name"], step), {"job": j["name"], "step": step, "count": 0,
                                                                       "last_at": None, "last_url": None})
                        spot["count"] += 1
                        if not spot["last_at"] or (r.get("created_at") or "") > spot["last_at"]:
                            spot["last_at"], spot["last_url"] = r.get("created_at"), j.get("url") or r.get("url")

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
                "success_median_duration_s": _p50(slot["ok_durations"]),
                "last": slot["last"],
                "top_failed_steps": [{"step": k, "count": v} for k, v in slot["failed_steps"].most_common(3)],
            })
        job_health.sort(key=lambda j: (j["success_rate"] if j["success_rate"] is not None else 101, j["name"]))

        metrics_list = [{"name": name, "unit": unit} for name, unit in metric_units.items()]

        stats_30d = _rate_stats(runs_30d, now)
        # Calendar weeks in Asia/Shanghai, today included: the last 7 days and the 7 before (#238).
        runs_7d = [r for col in range(WINDOW - 7, WINDOW) for r in day_runs[col]]
        runs_prev_7d = [r for col in range(WINDOW - 14, WINDOW - 7) for r in day_runs[col]]
        stats_7d, stats_prev_7d = _window_stats(runs_7d), _window_stats(runs_prev_7d)
        failure_hotspots = sorted(hotspots.values(), key=lambda h: (-h["count"], h["job"], h["step"] or ""))[:12]
        # Queue time of successful runs: created until started (waiting for a runner or a concurrency slot).
        queue_waits = [q for r in runs_30d if r.get("conclusion") == "success"
                       and (q := duration_seconds(r.get("created_at"), r.get("started_at"))) is not None]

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
        # Crons limited to some months, or to days of month and weekdays at once, have no fixed gap and are
        # never judged overdue; a schedule trigger without parsed crons keeps the daily assumption.
        expected_max_gap = min(gap_candidates) if gap_candidates else (24.0 if has_yaml_schedule and not yaml_schedules else None)
        cst_labels = [s["cst_label"] for s in yaml_schedules if isinstance(s.get("cst_label"), str) and s["cst_label"]]
        cst_summary = " · ".join(dict.fromkeys(cst_labels))[:60] if cst_labels else None
        last_sched_ts = parse_ts(sched_runs[0].get("created_at")) if sched_runs else None
        hours_since_sched = round((now - last_sched_ts).total_seconds() / 3600, 1) if last_sched_ts else None
        overdue = False
        threshold = _overdue_threshold_hours(expected_max_gap) if expected_max_gap is not None else None
        wf_created = parse_ts(entry.get("api_created_at"))
        if has_yaml_schedule and entry["state"] == "active" and threshold is not None:
            if hours_since_sched is not None and hours_since_sched > threshold:
                overdue = True
            elif last_sched_ts is None and backfill_runs_complete and since_dt is not None:
                # Grace for new workflows (#236): count from when Actions created the workflow, so a schedule
                # added today is not overdue before it had the chance to run.
                reference = max(since_dt, wf_created) if wf_created else since_dt
                if (now - reference).total_seconds() / 3600 > threshold:
                    overdue = True

        schedule_status = {
            "is_scheduled": is_scheduled,
            "overdue": overdue,
            "expected_max_gap_hours": expected_max_gap,
            "overdue_threshold_hours": threshold,
            "hours_since_last_run": hours_since_sched,
            "last_scheduled_run_at": sched_runs[0].get("created_at") if sched_runs else None,
            "workflow_created_at": entry.get("api_created_at"),
            "cst_summary": cst_summary,
        }
        shard_schedule_status = {k: v for k, v in schedule_status.items() if k != "hours_since_last_run"}

        matched_required = _match_required_checks(required_checks, entry["name"], jobs_defined, observed_job_names)
        required_gate = bool(matched_required)

        stuck, stuck_threshold_h = _stuck_runs(all_runs, stats_30d["p90_duration_s"], now)
        if entry["state"] in DISABLED_STATES:
            health = "disabled"
        elif reusable_only:
            health = "reusable"
        elif default_branch_streak["failure_streak"] >= 1:
            health = "bad"
        elif overdue or stuck:
            health = "warn"
        elif stats_30d["total"] == 0:
            health = "idle"
        elif stats_30d["success_rate"] is not None and stats_30d["success_rate"] < 80:
            health = "warn"
        else:
            health = "good"

        has_alert = (
            entry["state"] == "active"
            and (default_branch_streak["failure_streak"] >= 1 or overdue)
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
        catalog_item.update({
            "has_yaml": bool(entry["has_yaml"]),
            "source": "dynamic" if "dynamic" in observed_events else entry["source"],
            "remote_calls": remote_calls_map[key],
            "dispatches": dispatches_map[key],
            "dispatched_by": dispatched_by_map[key],
            "stats_7d": stats_7d,
            "stats_prev_7d": stats_prev_7d,
            "daily_30d": daily_30d,
        })
        catalog_entries.append(catalog_item)
        fail_7d = sorted((r for r in runs_7d if r.get("conclusion") in FAILURE_CONCLUSIONS), key=lambda r: r.get("created_at") or "")
        ok_7d = sorted((r for r in runs_7d if r.get("conclusion") == "success"), key=lambda r: r.get("created_at") or "")
        last_completed = next((r for r in all_runs if r.get("status") == "completed"), None)
        item_ctx[key] = {
            "observed_events": observed_events,
            "ran_on_line": any(r.get("branch") == line_ref for r in runs_30d),
            "jobs_full": jobs_full,
            "stuck": stuck,
            "stuck_threshold_h": stuck_threshold_h,
            "last_completed_at": parse_ts((last_completed or {}).get("updated_at") or (last_completed or {}).get("created_at")),
            "failure_branches_7d": sorted({r.get("branch") or "" for r in fail_7d}),
            "last_failure_url": fail_7d[-1].get("url") if fail_7d else None,
            "last_success_url": ok_7d[-1].get("url") if ok_7d else None,
            "success_samples_7d": len(_success_durations(runs_7d)),
            "success_samples_prev_7d": len(_success_durations(runs_prev_7d)),
            "windows": {
                "7d": (runs_7d, runs_prev_7d),
                "30d": (runs_30d, runs_prev_30d),
            },
        }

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
                # Runner, timeout, matrix and translated `if:` of every job, and the workflow's concurrency.
                "jobs_detail": jobs_full,
                "concurrency": parsed.get("concurrency") if isinstance(parsed.get("concurrency"), dict) else None,
                "remote_calls": remote_calls_map[key],
                "dispatches": dispatches_map[key],
                "dispatched_by": dispatched_by_map[key],
            },
            "branches": shard_branches,
            "events": all_events,
            "stats_30d": stats_30d,
            "stats_7d": stats_7d,
            "stats_prev_7d": stats_prev_7d,
            "daily_30d": daily_30d,
            "default_branch_streak": default_branch_streak,
            "jobs_inspected": jobs_inspected,
            "job_health": job_health,
            "failed_runs_inspected": failed_runs_inspected,
            "failure_hotspots": failure_hotspots,
            "queue_p50_s": _p50(queue_waits),
            "metrics": metrics_list,
            "runs": shard_runs,
        }
        shard_paths[key] = rel_shard

    # Scenario, tier, plain-language triggers and problems need the dispatching workflows' state as well.
    by_key_item = {w["key"]: w for w in catalog_entries}
    problems: list[dict] = []
    for w in catalog_entries:
        ctx = item_ctx[w["key"]]
        dispatchers = []
        for d in w["dispatched_by"]:
            src = by_key_item.get(d["key"])
            if not src:
                continue
            src_scheduled = src["state"] == "active" and src["schedule_status"]["is_scheduled"]
            dispatchers.append({
                "key": src["key"], "name": src["name"], "scheduled": src_scheduled,
                "maintenance": _is_maintenance_workflow(src["name"], src["filename"]),
                "cst_summary": src["schedule_status"]["cst_summary"] if src_scheduled else None,
                "latest_conclusion": (src["last_run"] or {}).get("conclusion"),
            })
        w["scenario"] = _scenario(w, ctx["observed_events"], any(d["scheduled"] for d in dispatchers), ctx["ran_on_line"])
        w["tier"] = _tier(w, any(d["scheduled"] and not d["maintenance"] for d in dispatchers))
        w["alert_tier"] = "other" if w["tier"] == "maintenance" else w["tier"]
        w["trigger_text"] = _trigger_sentences({**w, "jobs_detail": ctx["jobs_full"]}, dispatchers, line_ref)
        w["job_summary"] = _job_summary(w)
        sched = w["schedule_status"]
        context = (sched["cst_summary"] if sched["is_scheduled"] and sched["cst_summary"] else None) or next(iter(w["trigger_text"]["main"]), "")
        found = _problems_for(w, {**ctx, "dispatchers": dispatchers, "context": context}, now)
        w["problem_count"] = len(found)
        problems.extend(found)
        shards_by_relpath[shard_paths[w["key"]]]["workflow"].update(
            {k: w[k] for k in ("scenario", "tier", "trigger_text", "job_summary", "source", "has_yaml")})

    # Compute job-level concurrency & queue monitoring (sweep-line), per-workflow shard queue breakdowns,
    # and deterministic `queue_degraded` problems.
    capacity_payload, workflow_capacity, capacity_problems = build_ci_capacity(
        merged_workflows=merged,
        catalog_entries=catalog_entries,
        history=history,
        first_day=first_day,
        since_date=since_date,
        now=now,
        generated_at=generated_at,
    )
    for wf_key, wf_cap in workflow_capacity.items():
        shard_rel = shard_paths.get(wf_key)
        if not shard_rel or shard_rel not in shards_by_relpath:
            continue
        shard_doc = shards_by_relpath[shard_rel]
        shard_doc["peak_concurrency"] = wf_cap["peak_concurrency"]
        shard_doc["job_queue_p50_s"] = wf_cap["job_queue_p50_s"]
        shard_doc["job_queue_p90_s"] = wf_cap["job_queue_p90_s"]
        per_job = wf_cap["jobs"] or {}
        for jh in shard_doc.get("job_health") or []:
            jinfo = per_job.get(jh["name"])
            if jinfo:
                jh["runner_pool"] = jinfo["runner_pool"]
                jh["queue_p50_s"] = jinfo["queue_p50_s"]
                jh["queue_p90_s"] = jinfo["queue_p90_s"]
                jh["queue_share_pct"] = jinfo["queue_share_pct"]

    for cp in capacity_problems:
        wk = cp.get("workflow_key")
        if wk and wk in by_key_item:
            by_key_item[wk]["problem_count"] = (by_key_item[wk].get("problem_count") or 0) + 1
    problems.extend(capacity_problems)

    problems.sort(key=lambda p: (
        ALERT_TIER_ORDER.get(p["tier"], 9),
        SEVERITY_ORDER.get(p["severity"], 9),
        PROBLEM_TYPE_ORDER.get(p["type"], 9),
        -((p.get("evidence") or {}).get("streak") or 0),
        -((p.get("evidence") or {}).get("queue_p90_7d_s") or 0),
        p["workflow_name"].lower(),
    ))
    overview = _overview(catalog_entries, item_ctx, problems, first_day, since_date, now)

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

    # Build independent per-workflow alerts for ACTIVE workflows only, tiered gate -> scheduled -> other.
    alerts = []
    for w in catalog_entries:
        if w["state"] != "active":
            continue
        tier = w["alert_tier"]
        if w["default_branch_streak"]["failure_streak"] >= 1:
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
        "problem_count": len(problems),
    }

    panorama = {
        "calendar_zone": ZONE.key,
        "calendar_days": calendar_days,
        "summary": summary,
        "catalog": catalog_entries,
        "topology": topology,
        "alerts": alerts,
        # Health overview and problem list computed by fixed rules (#238); `alerts` stays for older pages.
        "overview": overview,
        "problems": problems,
        "capacity": capacity_payload,
        "workflow_shards": workflow_shards_index,
    }
    return panorama, shards_by_relpath
