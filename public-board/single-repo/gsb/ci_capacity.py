"""Job-level concurrency & queue monitoring computed via sweep-line over snapshot history.

Phase 1 scope: single-repository snapshot + sweep-line reconstruction using existing
`/attempts/{attempt}/jobs` timestamps (`created_at`, `started_at`, `completed_at`) and
normalized `labels`. Never reads or emits `runner_name` / `runner_id`.
"""
from __future__ import annotations

from collections import Counter, defaultdict
from datetime import datetime, time, timedelta, timezone
import math
import re
import statistics

from .ci_lanes import ZONE, WINDOW
from .collectors import parse_ts
from .project import normalize_runner_labels, runner_pool_key

LONG_QUEUE_THRESHOLD_S = 120
MAX_RUNNER_POOLS = 8
OTHER_POOL_KEY = "__other__"
OTHER_POOL_LABEL = "其他标签池"
UNKNOWN_POOL_KEY = "unknown"
UNKNOWN_POOL_LABEL = "未标注"
MAX_QUEUED_NOW_ITEMS = 20
MAX_TOP_JOBS = 10
ACTIVE_JOB_MAX_AGE_S = 24 * 3600
CLOCK_SKEW_TOLERANCE_S = 5

ACTIVE_RUN_STATUSES = frozenset(("queued", "in_progress", "waiting", "pending", "requested"))
ACTIVE_QUEUE_JOB_STATUSES = frozenset(("queued", "requested"))
LOGICAL_WAIT_JOB_STATUSES = frozenset(("waiting", "pending"))
LOGICAL_WAIT_PR_EVENTS = frozenset(("pull_request", "pull_request_target", "merge_group"))

# Fixed rules for queue_degraded problems (deterministic, no model calls).
QUEUE_DEGRADED_MIN_P90_S = 180
QUEUE_DEGRADED_RATIO = 1.5
QUEUE_DEGRADED_MIN_SAMPLES = 5
QUEUE_SEVERE_P90_S = 600
QUEUE_BACKLOG_ALERT_WAIT_S = 600
QUEUE_BACKLOG_ALERT_DEPTH = 10

_WEEKDAY_NAMES = ("周一", "周二", "周三", "周四", "周五", "周六", "周日")
_EXPR_RE = re.compile(r"\$\{\{.*?\}\}")


def _job_was_never_assigned(
    job: dict,
    c_s: float | None,
    s_s: float | None,
    e_s: float | None,
) -> bool:
    """True when a completed cancelled job never acquired a runner."""
    ra = job.get("runner_assigned")
    if isinstance(ra, bool):
        return not ra
    # Legacy records (pre-DETAILS_VERSION 7, lacking runner_assigned):
    if s_s is None:
        return True
    if e_s is not None and e_s <= s_s and not (job.get("duration_s") or 0):
        return True
    # GitHub returns started_at == created_at when a job is cancelled before runner assignment.
    if c_s is not None and abs(s_s - c_s) <= 1 and not job.get("failed_steps"):
        return True
    return False


def compute_job_queue_s(job: dict) -> int | None:
    """Compute settled runner queue wait seconds for one job record, or None when not applicable.

    Handles real GitHub REST API job timestamp shapes:
    - Active/unstarted (`queued`, `requested`, `waiting`, `pending`) and `skipped` jobs return None
      (GitHub reports `started_at == created_at` for queued jobs; live waits are computed vs `now`).
    - Jobs cancelled while still queued (`runner_assigned is False`) report `completed_at - created_at`
      when positive (bounded by `ACTIVE_JOB_MAX_AGE_S`), rather than 0s or running time.
    - Jobs carried over into a rerun attempt (`started_at < created_at - CLOCK_SKEW_TOLERANCE_S`)
      return None instead of clamping to a fake 0s sample.
    - Minor negative clock jitter within `CLOCK_SKEW_TOLERANCE_S` clamps to 0.
    """
    if not isinstance(job, dict):
        return None
    status = job.get("status") or ""
    concl = job.get("conclusion") or ""
    if concl == "skipped" or status in ACTIVE_QUEUE_JOB_STATUSES or status in LOGICAL_WAIT_JOB_STATUSES:
        return None
    c_dt = parse_ts(job.get("created_at"))
    s_dt = parse_ts(job.get("started_at"))
    e_dt = parse_ts(job.get("completed_at"))
    c_s = c_dt.timestamp() if c_dt else None
    s_s = s_dt.timestamp() if s_dt else None
    e_s = e_dt.timestamp() if e_dt else None

    if concl == "cancelled" and _job_was_never_assigned(job, c_s, s_s, e_s):
        if c_s is not None and e_s is not None and e_s > c_s:
            return int(min(e_s - c_s, ACTIVE_JOB_MAX_AGE_S))
        return None

    if c_s is None or s_s is None:
        return None
    raw_diff = s_s - c_s
    if raw_diff < -CLOCK_SKEW_TOLERANCE_S:
        return None
    return max(0, int(raw_diff))


def _p50(values: list[int]) -> int | None:
    return int(statistics.median(values)) if values else None


def _p90(values: list[int]) -> int | None:
    if len(values) > 1:
        return int(statistics.quantiles(values, n=10, method="inclusive")[8])
    return int(values[0]) if values else None


def _dur_text(seconds: int | None) -> str:
    if seconds is None:
        return "—"
    s = max(0, int(seconds))
    if s < 60:
        return f"{s}s"
    if s < 3600:
        return f"{s // 60}m {s % 60:02d}s" if s < 600 and s % 60 else f"{s // 60}m"
    return f"{s // 3600}h {(s % 3600) // 60:02d}m"


def _utc_iso(dt: datetime) -> str:
    return dt.astimezone(timezone.utc).isoformat(timespec="seconds").replace("+00:00", "Z")


def _parse_yaml_runs_on(raw: str | None) -> list[str]:
    if not isinstance(raw, str) or not raw.strip():
        return []
    cleaned = _EXPR_RE.sub("", raw).strip()
    if not cleaned:
        return []
    parts = [p.strip() for p in re.split(r"[·,]+", cleaned) if p.strip()]
    return normalize_runner_labels(parts)


def _weighted_p95(duration_by_level: dict[int, float]) -> int:
    total = sum(d for lvl, d in duration_by_level.items() if lvl > 0 and d > 0)
    if total <= 0:
        return 0
    target = total * 0.95
    acc = 0.0
    last_lvl = 0
    for lvl in sorted(k for k, v in duration_by_level.items() if k > 0 and v > 0):
        acc += duration_by_level[lvl]
        last_lvl = lvl
        if acc >= target:
            return lvl
    return last_lvl


def sweep_line(
    intervals: list[tuple[float, float]],
    axis_start_s: float,
    axis_end_s: float,
    step_s: int,
    bucket_count: int,
) -> tuple[int, int, list[int]]:
    """Exact half-open [start, end) sweep-line over [axis_start_s, axis_end_s).

    Returns ``(peak, active_weighted_p95, bucket_peaks)`` where ``bucket_peaks``
    has length ``bucket_count``.
    """
    bucket_peaks = [0] * bucket_count
    if bucket_count <= 0 or axis_end_s <= axis_start_s or not intervals:
        return 0, 0, bucket_peaks

    delta_map: dict[float, int] = defaultdict(int)
    has_valid = False
    for raw_s, raw_e in intervals:
        s = max(axis_start_s, raw_s)
        e = min(axis_end_s, raw_e)
        if e <= s:
            continue
        has_valid = True
        delta_map[s] += 1
        delta_map[e] -= 1

    if not has_valid:
        return 0, 0, bucket_peaks

    # Include every bucket boundary as a zero-delta probe so each [t0, t1) segment
    # sits cleanly inside a single bucket and long jobs spanning buckets are never missed.
    ts_set = set(delta_map.keys())
    ts_set.add(axis_end_s)
    for i in range(bucket_count):
        b_start = axis_start_s + i * step_s
        if axis_start_s <= b_start < axis_end_s:
            ts_set.add(b_start)

    ts_list = sorted(ts_set)
    cur = 0
    peak = 0
    dur_by_level: dict[int, float] = defaultdict(float)

    for idx_t in range(len(ts_list) - 1):
        t0 = ts_list[idx_t]
        t1 = ts_list[idx_t + 1]
        cur += delta_map.get(t0, 0)
        if cur <= 0 or t1 <= t0:
            continue
        if cur > peak:
            peak = cur
        dur_by_level[cur] += (t1 - t0)
        b_idx = int((t0 - axis_start_s) // step_s)
        if 0 <= b_idx < bucket_count and cur > bucket_peaks[b_idx]:
            bucket_peaks[b_idx] = cur

    return peak, _weighted_p95(dur_by_level), bucket_peaks


def _interval_overlap_s(s: float, e: float, lo: float, hi: float) -> float:
    cs = max(s, lo)
    ce = min(e, hi)
    return max(0.0, ce - cs)


def _format_hour_ranges(hours: list[int], hour_scores: list[int] | None = None, limit: int = 2) -> list[str]:
    if not hours:
        return []
    ordered = sorted(set(hours))
    ranges: list[tuple[int, int]] = []
    start = prev = ordered[0]
    for h in ordered[1:]:
        if h == prev + 1:
            prev = h
        else:
            ranges.append((start, prev + 1))
            start = prev = h
    ranges.append((start, prev + 1))
    if hour_scores and len(ranges) > limit:
        ranges.sort(
            key=lambda r: (
                -max(hour_scores[h] for h in range(r[0], r[1])),
                -sum(hour_scores[h] for h in range(r[0], r[1])),
                r[0],
            )
        )
        ranges = ranges[:limit]
    else:
        ranges = ranges[:limit]
    return [f"{a:02d}–{b:02d} 时" for a, b in ranges]


def _summarize_heatmap_peaks(heatmap: list[list[list[int | None] | None]]) -> str:
    """Summarize recurring congestion windows from a 7x24 Asia/Shanghai heatmap."""
    congested: list[list[bool]] = [[False] * 24 for _ in range(7)]
    scored_cells: list[tuple[int, int, int, int]] = []  # (score, wd, hr, p90_or_0)
    hour_scores: list[int] = [0] * 24

    for wd in range(7):
        for hr in range(24):
            cell = heatmap[wd][hr]
            if not cell:
                continue
            p90_s, max_q, _max_r, samples = cell
            p90_val = p90_s if isinstance(p90_s, int) else 0
            q_val = max_q if isinstance(max_q, int) else 0
            score = p90_val * 10 + q_val * 60
            if (p90_val >= LONG_QUEUE_THRESHOLD_S and (samples or 0) >= 1) or q_val >= 3:
                congested[wd][hr] = True
                hour_scores[hr] += score
            if p90_val >= 60 or q_val >= 2:
                scored_cells.append((score, wd, hr, p90_val))

    daily_hours = [hr for hr in range(24) if sum(1 for wd in range(7) if congested[wd][hr]) >= 5]
    workday_hours = [
        hr for hr in range(24)
        if hr not in daily_hours and sum(1 for wd in range(5) if congested[wd][hr]) >= 3
    ]
    weekend_hours = [
        hr for hr in range(24)
        if hr not in daily_hours and hr not in workday_hours and sum(1 for wd in (5, 6) if congested[wd][hr]) >= 2
    ]

    phrases: list[str] = []
    if workday_hours:
        phrases.append("工作日 " + "、".join(_format_hour_ranges(workday_hours, hour_scores, limit=2)))
    if daily_hours:
        phrases.append("每日 " + "、".join(_format_hour_ranges(daily_hours, hour_scores, limit=2)))
    if weekend_hours and len(phrases) < 2:
        phrases.append("周末 " + "、".join(_format_hour_ranges(weekend_hours, hour_scores, limit=1)))

    if phrases:
        return "、".join(phrases[:2])

    if scored_cells:
        scored_cells.sort(key=lambda item: (-item[0], item[1], item[2]))
        top_spots: list[str] = []
        for _, wd, hr, _ in scored_cells[:2]:
            top_spots.append(f"{_WEEKDAY_NAMES[wd]} {hr:02d}–{hr + 1:02d} 时")
        return "、".join(top_spots)

    return "暂未发现明显集中拥堵时段"


def _build_view_metrics(
    jobs: list[dict],
    logical_waits: dict[str, int],
    *,
    lo_s: float,
    hi_s: float,
    prev_lo_s: float,
    prev_hi_s: float,
    hour_count: int,
    step_s: int,
    current_running: int,
    current_queued: int,
    current_max_wait_s: int | None,
) -> dict:
    """Compute summary KPIs, sweep-line bucketed timeline and 7x24 heatmap for one scope (all or one pool)."""
    run_intervals: list[tuple[float, float]] = []
    queue_intervals: list[tuple[float, float]] = []
    cur_queue_waits: list[int] = []
    prev_queue_waits: list[int] = []
    cur_jobs_total = 0
    runner_seconds = 0.0
    hour_queue_samples: list[list[int]] = [[] for _ in range(hour_count)]

    for job in jobs:
        anchor = job["anchor_s"]
        q_start, q_end = job["queue_interval"]
        r_start, r_end = job["run_interval"]

        if q_start is not None and q_end is not None and q_end > lo_s and q_start < hi_s:
            queue_intervals.append((q_start, q_end))
        if r_start is not None and r_end is not None and r_end > lo_s and r_start < hi_s:
            run_intervals.append((r_start, r_end))
            runner_seconds += _interval_overlap_s(r_start, r_end, lo_s, hi_s)

        if lo_s <= anchor < hi_s:
            cur_jobs_total += 1
            if job["queue_s"] is not None:
                cur_queue_waits.append(job["queue_s"])
                h_idx = int((anchor - lo_s) // 3600)
                if 0 <= h_idx < hour_count:
                    hour_queue_samples[h_idx].append(job["queue_s"])
        elif prev_lo_s <= anchor < prev_hi_s:
            if job["queue_s"] is not None:
                prev_queue_waits.append(job["queue_s"])

    # Always sweep at 1-hour resolution so both 7d and 30d feed an exact hourly 7x24 heatmap.
    peak_c, p95_c, hour_peak_c = sweep_line(run_intervals, lo_s, hi_s, 3600, hour_count)
    peak_q, _p95_q, hour_peak_q = sweep_line(queue_intervals, lo_s, hi_s, 3600, hour_count)

    # Aggregate 7x24 Asia/Shanghai heatmap from hourly sweep-line buckets.
    hm_waits: list[list[list[int]]] = [[[] for _ in range(24)] for _ in range(7)]
    hm_max_q: list[list[int]] = [[0] * 24 for _ in range(7)]
    hm_max_c: list[list[int]] = [[0] * 24 for _ in range(7)]
    for h_idx in range(hour_count):
        b_dt = datetime.fromtimestamp(lo_s + h_idx * 3600, tz=timezone.utc).astimezone(ZONE)
        wd = b_dt.weekday()
        hr = b_dt.hour
        if hour_peak_q[h_idx] > hm_max_q[wd][hr]:
            hm_max_q[wd][hr] = hour_peak_q[h_idx]
        if hour_peak_c[h_idx] > hm_max_c[wd][hr]:
            hm_max_c[wd][hr] = hour_peak_c[h_idx]
        if hour_queue_samples[h_idx]:
            hm_waits[wd][hr].extend(hour_queue_samples[h_idx])

    heatmap: list[list[list[int | None] | None]] = [[None] * 24 for _ in range(7)]
    for wd in range(7):
        for hr in range(24):
            waits = hm_waits[wd][hr]
            mq = hm_max_q[wd][hr]
            mc = hm_max_c[wd][hr]
            if waits or mq > 0 or mc > 0:
                heatmap[wd][hr] = [_p90(waits), mq, mc, len(waits)]

    # Downsample hourly buckets into step_s buckets (1h for 7d, 6h for 30d) for compact timeline JSON.
    group_hours = max(1, step_s // 3600)
    bucket_count = math.ceil(hour_count / group_hours)
    timeline: list[list[int | None]] = []
    for b_idx in range(bucket_count):
        h0 = b_idx * group_hours
        h1 = min(hour_count, h0 + group_hours)
        c_max = max(hour_peak_c[h0:h1]) if h0 < h1 else 0
        q_max = max(hour_peak_q[h0:h1]) if h0 < h1 else 0
        samples = [val for h in range(h0, h1) for val in hour_queue_samples[h]]
        timeline.append([c_max, q_max, _p90(samples)])

    long_q_cnt = sum(1 for v in cur_queue_waits if v > LONG_QUEUE_THRESHOLD_S)
    prev_long_q_cnt = sum(1 for v in prev_queue_waits if v > LONG_QUEUE_THRESHOLD_S)
    long_q_pct = round(long_q_cnt * 100 / len(cur_queue_waits), 1) if cur_queue_waits else None
    prev_long_q_pct = round(prev_long_q_cnt * 100 / len(prev_queue_waits), 1) if prev_queue_waits else None

    conc_cancel = logical_waits.get("concurrency_cancelled", 0)
    conc_pending = logical_waits.get("concurrency_pending", 0)
    appr_wait = logical_waits.get("approval_waiting", 0)

    return {
        "summary": {
            "jobs_total": cur_jobs_total,
            "queue_samples": len(cur_queue_waits),
            "prev_queue_samples": len(prev_queue_waits),
            "current_running": current_running,
            "current_queued": current_queued,
            "current_max_wait_s": current_max_wait_s,
            "queue_p50_s": _p50(cur_queue_waits),
            "queue_p90_s": _p90(cur_queue_waits),
            "prev_queue_p50_s": _p50(prev_queue_waits),
            "prev_queue_p90_s": _p90(prev_queue_waits),
            "long_queue_count": long_q_cnt,
            "long_queue_pct": long_q_pct,
            "prev_long_queue_pct": prev_long_q_pct,
            "peak_concurrency": peak_c,
            "p95_concurrency": p95_c,
            "peak_queued": peak_q,
            "runner_hours": round(runner_seconds / 3600, 1),
            "logical_wait_total": conc_cancel + conc_pending + appr_wait,
            "concurrency_cancelled": conc_cancel,
            "concurrency_pending": conc_pending,
            "approval_waiting": appr_wait,
        },
        "timeline": timeline,
        "heatmap": heatmap,
        "peak_summary": _summarize_heatmap_peaks(heatmap),
    }


def _detect_capacity_problems(
    *,
    has_job_timestamps: bool,
    win7: dict,
    pools_meta: dict[str, dict],
    wf_queue_7d: dict[str, dict],
    catalog_by_key: dict[str, dict],
) -> list[dict]:
    """Produce deterministic `queue_degraded` problems for runner pools and core workflows."""
    if not has_job_timestamps:
        return []

    problems: list[dict] = []
    alerted_pools: set[str] = set()
    by_pool = win7.get("by_pool") or {}

    for row in win7.get("pool_rows") or []:
        pool_key = row["pool"]
        pool_label = row["label"]
        pview = (by_pool.get(pool_key) or {}).get("summary") or {}
        cur_p90 = pview.get("queue_p90_s")
        prev_p90 = pview.get("prev_queue_p90_s")
        cur_n = pview.get("queue_samples") or 0
        prev_n = pview.get("prev_queue_samples") or 0
        peak_q = pview.get("peak_queued") or 0
        cur_q = pview.get("current_queued") or 0
        cur_max_w = pview.get("current_max_wait_s") or 0

        # Rule A: 7d P90 degraded significantly vs previous 7d.
        if (
            cur_p90 is not None
            and cur_p90 >= QUEUE_DEGRADED_MIN_P90_S
            and cur_n >= QUEUE_DEGRADED_MIN_SAMPLES
            and prev_n >= QUEUE_DEGRADED_MIN_SAMPLES
            and prev_p90 is not None
            and ((prev_p90 > 0 and cur_p90 >= prev_p90 * QUEUE_DEGRADED_RATIO) or prev_p90 == 0)
        ):
            pct_up = round((cur_p90 / prev_p90 - 1) * 100) if prev_p90 > 0 else None
            severity = "critical" if (cur_p90 >= QUEUE_SEVERE_P90_S and peak_q >= QUEUE_BACKLOG_ALERT_DEPTH) else "warn"
            cmp_text = f"前 7 天 {_dur_text(prev_p90)}，+{pct_up}%" if pct_up is not None else "前 7 天 <1s"
            text = f"近 7 天排队 P90 升至 {_dur_text(cur_p90)}（{cmp_text}），高峰同时积压达 {peak_q} 个 Job"
            problems.append({
                "type": "queue_degraded",
                "severity": severity,
                "tier": "capacity",
                "workflow_key": None,
                "workflow_id": None,
                "workflow_name": f"Runner 池 {pool_label}",
                "runner_pool": pool_key,
                "runner_pool_label": pool_label,
                "context": f"Runner 池 · {pool_label}",
                "text": text,
                "url": None,
                "evidence": {
                    "runner_pool": pool_key,
                    "queue_p90_7d_s": cur_p90,
                    "queue_p90_prev_7d_s": prev_p90,
                    "increase_pct": pct_up,
                    "peak_queued_7d": peak_q,
                    "samples_7d": cur_n,
                    "samples_prev_7d": prev_n,
                },
            })
            alerted_pools.add(pool_key)
            continue

        # Rule B: Live severe backlog in current snapshot.
        if cur_q >= QUEUE_BACKLOG_ALERT_DEPTH or (cur_q >= 1 and cur_max_w >= QUEUE_BACKLOG_ALERT_WAIT_S):
            severity = "critical" if (cur_max_w >= 1200 or cur_q >= 15) else "warn"
            text = f"当前快照有 {cur_q} 个 Job 正在排队，最长已等待 {_dur_text(cur_max_w)}"
            problems.append({
                "type": "queue_degraded",
                "severity": severity,
                "tier": "capacity",
                "workflow_key": None,
                "workflow_id": None,
                "workflow_name": f"Runner 池 {pool_label}",
                "runner_pool": pool_key,
                "runner_pool_label": pool_label,
                "context": f"Runner 池 · {pool_label}",
                "text": text,
                "url": None,
                "evidence": {
                    "runner_pool": pool_key,
                    "current_queued": cur_q,
                    "current_max_wait_s": cur_max_w,
                },
            })
            alerted_pools.add(pool_key)
            continue

        # Rule C: Sustained severe 7d queue P90 (>=10m) even when previous 7d lacked history.
        if cur_p90 is not None and cur_p90 >= QUEUE_SEVERE_P90_S and cur_n >= QUEUE_DEGRADED_MIN_SAMPLES:
            text = f"近 7 天排队 P90 达 {_dur_text(cur_p90)}（覆盖 {cur_n} 个 Job），高峰同时积压达 {peak_q} 个 Job"
            problems.append({
                "type": "queue_degraded",
                "severity": "warn",
                "tier": "capacity",
                "workflow_key": None,
                "workflow_id": None,
                "workflow_name": f"Runner 池 {pool_label}",
                "runner_pool": pool_key,
                "runner_pool_label": pool_label,
                "context": f"Runner 池 · {pool_label}",
                "text": text,
                "url": None,
                "evidence": {
                    "runner_pool": pool_key,
                    "queue_p90_7d_s": cur_p90,
                    "peak_queued_7d": peak_q,
                    "samples_7d": cur_n,
                },
            })
            alerted_pools.add(pool_key)

    # Rule D: Core gate/scheduled workflow queue degradation when its main pool wasn't already alerted.
    for wf_key, stats in wf_queue_7d.items():
        wf = catalog_by_key.get(wf_key)
        if not wf or wf.get("state") != "active" or wf.get("reusable_only"):
            continue
        if wf.get("tier") not in ("gate", "scheduled"):
            continue
        main_pool = stats.get("main_pool")
        if main_pool and main_pool in alerted_pools:
            continue
        cur_waits = stats["cur_waits"]
        prev_waits = stats["prev_waits"]
        if len(cur_waits) < QUEUE_DEGRADED_MIN_SAMPLES or len(prev_waits) < QUEUE_DEGRADED_MIN_SAMPLES:
            continue
        cur_p90 = _p90(cur_waits)
        prev_p90 = _p90(prev_waits)
        if cur_p90 is None or prev_p90 is None or cur_p90 < QUEUE_DEGRADED_MIN_P90_S:
            continue
        if not ((prev_p90 > 0 and cur_p90 >= prev_p90 * QUEUE_DEGRADED_RATIO) or prev_p90 == 0):
            continue
        pct_up = round((cur_p90 / prev_p90 - 1) * 100) if prev_p90 > 0 else None
        cmp_text = f"前 7 天 {_dur_text(prev_p90)}，+{pct_up}%" if pct_up is not None else "前 7 天 <1s"
        pool_lbl = (pools_meta.get(main_pool) or {}).get("label") if main_pool else None
        text = f"近 7 天 Job 排队 P90 升至 {_dur_text(cur_p90)}（{cmp_text}）"
        if pool_lbl:
            text += f"，主要资源池：{pool_lbl}"
        problems.append({
            "type": "queue_degraded",
            "severity": "warn",
            "tier": wf["tier"],
            "workflow_key": wf_key,
            "workflow_id": wf.get("id"),
            "workflow_name": wf["name"],
            "runner_pool": main_pool,
            "runner_pool_label": pool_lbl,
            "context": wf.get("schedule_status", {}).get("cst_summary") or next(iter((wf.get("trigger_text") or {}).get("main") or []), ""),
            "text": text,
            "url": None,
            "evidence": {
                "runner_pool": main_pool,
                "queue_p90_7d_s": cur_p90,
                "queue_p90_prev_7d_s": prev_p90,
                "increase_pct": pct_up,
                "samples_7d": len(cur_waits),
                "samples_prev_7d": len(prev_waits),
            },
        })

    return problems


def build_ci_capacity(
    *,
    merged_workflows: dict[str, dict],
    catalog_entries: list[dict],
    history,
    first_day,
    since_date,
    now: datetime,
    generated_at: str,
) -> tuple[dict, dict[str, dict], list[dict]]:
    """Compute repository-level capacity monitoring, per-workflow job queue details, and queue_degraded problems.

    Returns ``(capacity_payload, workflow_capacity_by_key, capacity_problems)``.
    """
    now_s = now.timestamp()
    cur_7d_lo_dt = datetime.combine(first_day + timedelta(days=WINDOW - 7), time.min, tzinfo=ZONE)
    prev_7d_lo_dt = cur_7d_lo_dt - timedelta(days=7)
    cur_30d_lo_dt = datetime.combine(first_day, time.min, tzinfo=ZONE)
    prev_30d_lo_dt = cur_30d_lo_dt - timedelta(days=WINDOW)

    cur_7d_lo_s = cur_7d_lo_dt.timestamp()
    prev_7d_lo_s = prev_7d_lo_dt.timestamp()
    cur_30d_lo_s = cur_30d_lo_dt.timestamp()
    prev_30d_lo_s = prev_30d_lo_dt.timestamp()
    cur_hi_s = max(now_s, cur_7d_lo_s + 1)

    hour_count_7d = max(1, min(7 * 24, math.ceil((cur_hi_s - cur_7d_lo_s) / 3600)))
    hour_count_30d = max(1, min(WINDOW * 24, math.ceil((cur_hi_s - cur_30d_lo_s) / 3600)))

    # Map workflow YAML metadata for fallback runner labels and concurrency awareness.
    wf_has_concurrency: dict[str, bool] = {}
    wf_has_global_concurrency: dict[str, bool] = {}
    yaml_job_labels: dict[tuple[str, str], list[str]] = {}
    for key, entry in merged_workflows.items():
        parsed = entry.get("parsed") or {}
        has_conc = False
        has_global_conc = False
        top_conc = parsed.get("concurrency")
        if isinstance(top_conc, dict) and top_conc.get("group"):
            has_conc = True
            if "${{" not in str(top_conc.get("group")):
                has_global_conc = True
        for jdef in parsed.get("jobs") or []:
            if not isinstance(jdef, dict):
                continue
            j_conc = jdef.get("concurrency")
            if isinstance(j_conc, dict) and j_conc.get("group"):
                has_conc = True
                if "${{" not in str(j_conc.get("group")):
                    has_global_conc = True
            flabels = _parse_yaml_runs_on(jdef.get("runs_on"))
            if flabels:
                for field in ("name", "id"):
                    val = jdef.get(field)
                    if isinstance(val, str) and val.strip():
                        yaml_job_labels[(key, val.strip().lower())] = flabels
        wf_has_concurrency[key] = has_conc
        wf_has_global_concurrency[key] = has_global_conc

    # Pre-scan runs within the 60-day span [prev_30d_lo_s, cur_hi_s] (plus active runs).
    # Also index same (wf_key, branch) and per-workflow creation timestamps to distinguish
    # concurrency preemption from lone manual cancellations.
    branch_run_times: dict[tuple[str, str], list[float]] = defaultdict(list)
    wf_run_times: dict[str, list[float]] = defaultdict(list)
    candidate_runs: list[tuple[str, str, dict]] = []
    for key, entry in merged_workflows.items():
        wf_name = entry["name"]
        for r in entry.get("runs") or []:
            if r.get("deleted"):
                continue
            created = parse_ts(r.get("created_at"))
            is_active_run = r.get("status") in ACTIVE_RUN_STATUSES
            if not created and not is_active_run:
                continue
            c_s = created.timestamp() if created else now_s
            if not is_active_run and c_s < prev_30d_lo_s - 86400:
                continue
            candidate_runs.append((key, wf_name, r))
            wf_run_times[key].append(c_s)
            if r.get("branch"):
                branch_run_times[(key, r["branch"])].append(c_s)
    for ts_list in branch_run_times.values():
        ts_list.sort()
    for ts_list in wf_run_times.values():
        ts_list.sort()

    def _has_newer_branch_run(wf_key: str, branch: str | None, c_s: float) -> bool:
        if not branch:
            return False
        ts_list = branch_run_times.get((wf_key, branch))
        return bool(ts_list and ts_list[-1] > c_s)

    def _has_newer_wf_run(wf_key: str, c_s: float) -> bool:
        ts_list = wf_run_times.get(wf_key)
        return bool(ts_list and ts_list[-1] > c_s)

    job_samples: list[dict] = []
    logical_events: list[dict] = []  # {"ts": float, "kind": str, "pools": set[str]}
    queued_now_raw: list[dict] = []
    current_running_by_pool: Counter = Counter()
    current_queued_by_pool: Counter = Counter()
    current_max_wait_by_pool: dict[str, int] = {}
    has_job_timestamps = False
    backfilling_runs_7d = 0
    backfilling_runs_30d = 0

    for wf_key, wf_name, r in candidate_runs:
        hk = f"{r['id']}-{r['attempt']}"
        rec = history.get("runs", hk) or {}
        raw_jobs = rec.get("jobs") or []
        run_status = r.get("status") or ""
        run_concl = r.get("conclusion") or ""
        run_is_active = run_status in ACTIVE_RUN_STATUSES
        run_created_dt = parse_ts(r.get("created_at"))
        run_created_s = run_created_dt.timestamp() if run_created_dt else now_s

        # Detect runs whose job records predate DETAILS_VERSION = 6 (no created_at/started_at on any job).
        run_has_ts = any(
            isinstance(j, dict) and (j.get("created_at") or j.get("started_at"))
            for j in raw_jobs
        )
        if run_has_ts:
            has_job_timestamps = True
        elif run_status == "completed" and (raw_jobs or rec.get("jobs_status") != "available"):
            if run_created_s >= cur_30d_lo_s:
                backfilling_runs_30d += 1
            if run_created_s >= cur_7d_lo_s:
                backfilling_runs_7d += 1

        run_pools: set[str] = set()
        run_any_started = False
        run_has_waiting_job = False

        for j in raw_jobs:
            if not isinstance(j, dict):
                continue
            j_name = (j.get("name") or "").strip()
            j_status = j.get("status") or ""
            j_concl = j.get("conclusion") or ""

            # Filter skipped jobs unconditionally.
            if j_concl == "skipped":
                continue

            # Resolve normalized runner pool (strictly from labels or YAML fallback; never runner_name/runner_id).
            j_labels = normalize_runner_labels(j.get("labels"))
            if not j_labels and j_name:
                j_labels = yaml_job_labels.get((wf_key, j_name.lower()), [])
            raw_pool = runner_pool_key(j_labels) or UNKNOWN_POOL_KEY
            run_pools.add(raw_pool)

            if j_status == "waiting":
                run_has_waiting_job = True
                continue
            if j_status == "pending":
                continue

            c_dt = parse_ts(j.get("created_at"))
            s_dt = parse_ts(j.get("started_at"))
            e_dt = parse_ts(j.get("completed_at"))
            if not c_dt and not s_dt:
                continue

            c_s = c_dt.timestamp() if c_dt else None
            s_s = s_dt.timestamp() if s_dt else None
            e_s = e_dt.timestamp() if e_dt else None

            # Case 1: Actively queued job waiting for a runner in the current snapshot.
            # Classify strictly by status (GitHub returns started_at == created_at while queued).
            if j_status in ACTIVE_QUEUE_JOB_STATUSES:
                if not run_is_active or c_s is None:
                    continue
                wait_s = max(0, int(now_s - c_s))
                capped_end = min(now_s, c_s + ACTIVE_JOB_MAX_AGE_S)
                if wait_s <= ACTIVE_JOB_MAX_AGE_S:
                    current_queued_by_pool[raw_pool] += 1
                    prev_max = current_max_wait_by_pool.get(raw_pool)
                    if prev_max is None or wait_s > prev_max:
                        current_max_wait_by_pool[raw_pool] = wait_s
                    queued_now_raw.append({
                        "workflow_key": wf_key,
                        "workflow_name": wf_name,
                        "job_name": j_name or "(unnamed job)",
                        "raw_pool": raw_pool,
                        "wait_s": wait_s,
                        "created_at": j.get("created_at"),
                        "run_id": r["id"],
                        "url": j.get("url") or r.get("url"),
                    })
                job_samples.append({
                    "wf_key": wf_key,
                    "wf_name": wf_name,
                    "job_name": j_name or "(unnamed job)",
                    "raw_pool": raw_pool,
                    "labels": j_labels,
                    "anchor_s": c_s,
                    "queue_s": wait_s if wait_s <= ACTIVE_JOB_MAX_AGE_S else None,
                    "run_s": 0,
                    "queue_interval": (c_s, capped_end) if capped_end > c_s else (None, None),
                    "run_interval": (None, None),
                    "is_live_active": True,
                })
                continue

            if s_s is not None and e_s is None and j_status == "completed":
                dur_val = j.get("duration_s")
                if isinstance(dur_val, (int, float)) and dur_val >= 0:
                    e_s = s_s + float(dur_val)

            # Case 2: Cancelled while still queued (never assigned a runner).
            # GitHub returns started_at == created_at and completed_at = cancel time; never count as running.
            if j_concl == "cancelled" and _job_was_never_assigned(j, c_s, s_s, e_s):
                if c_s is not None and e_s is not None and e_s > c_s:
                    capped_end = min(e_s, c_s + ACTIVE_JOB_MAX_AGE_S)
                    wait_s = max(0, int(capped_end - c_s))
                    if wait_s > 0:
                        job_samples.append({
                            "wf_key": wf_key,
                            "wf_name": wf_name,
                            "job_name": j_name or "(unnamed job)",
                            "raw_pool": raw_pool,
                            "labels": j_labels,
                            "anchor_s": c_s,
                            "queue_s": wait_s,
                            "run_s": 0,
                            "queue_interval": (c_s, capped_end),
                            "run_interval": (None, None),
                            "is_live_active": False,
                        })
                continue

            # Case 3: Job that started running on a runner (either completed or actively in_progress).
            if s_s is None:
                continue
            run_any_started = True
            queue_s = compute_job_queue_s(j)
            q_interval = (c_s, s_s) if (queue_s is not None and c_s is not None and s_s > c_s) else (None, None)

            is_live_running = run_is_active and j_status == "in_progress" and e_s is None
            if is_live_running:
                capped_end = min(now_s, s_s + ACTIVE_JOB_MAX_AGE_S)
                if now_s - s_s <= ACTIVE_JOB_MAX_AGE_S:
                    current_running_by_pool[raw_pool] += 1
                r_interval = (s_s, capped_end) if capped_end > s_s else (None, None)
                run_s = max(0, int(capped_end - s_s)) if capped_end > s_s else 0
            else:
                if e_s is not None and e_s > s_s:
                    r_interval = (s_s, e_s)
                    run_s = max(0, int(e_s - s_s))
                else:
                    r_interval = (None, None)
                    run_s = 0

            job_samples.append({
                "wf_key": wf_key,
                "wf_name": wf_name,
                "job_name": j_name or "(unnamed job)",
                "raw_pool": raw_pool,
                "labels": j_labels,
                "anchor_s": s_s,
                "queue_s": queue_s,
                "run_s": run_s,
                "queue_interval": q_interval,
                "run_interval": r_interval,
                "is_live_active": is_live_running,
            })

        # Strip logical waits/interruptions apart from runner resource queuing.
        if run_status == "waiting" or run_has_waiting_job:
            logical_events.append({"ts": run_created_s, "kind": "approval_waiting", "pools": set(run_pools)})
        elif run_status == "pending":
            logical_events.append({"ts": run_created_s, "kind": "concurrency_pending", "pools": set(run_pools)})
        elif run_concl == "cancelled":
            has_newer_branch = _has_newer_branch_run(wf_key, r.get("branch"), run_created_s)
            has_newer_global = wf_has_global_concurrency.get(wf_key, False) and _has_newer_wf_run(wf_key, run_created_s)
            is_conc_cancel = (
                (wf_has_concurrency.get(wf_key, False) and (has_newer_branch or has_newer_global))
                or (r.get("event") in LOGICAL_WAIT_PR_EVENTS and has_newer_branch)
            )
            if is_conc_cancel:
                logical_events.append({"ts": run_created_s, "kind": "concurrency_cancelled", "pools": set(run_pools)})

    # Rank runner pools across the 30d window and cap long-tail pools into __other__.
    pool_activity: dict[str, list[float]] = defaultdict(lambda: [0.0, 0.0])  # [job_count, run_seconds]
    pool_labels_map: dict[str, list[str]] = {}
    for sample in job_samples:
        rp = sample["raw_pool"]
        if sample["labels"] and rp not in pool_labels_map:
            pool_labels_map[rp] = sample["labels"]
        if sample["anchor_s"] >= cur_30d_lo_s:
            pool_activity[rp][0] += 1
            pool_activity[rp][1] += sample["run_s"]
    for rp in set(current_running_by_pool) | set(current_queued_by_pool):
        pool_activity.setdefault(rp, [0.0, 0.0])

    ranked_raw_pools = sorted(
        pool_activity.keys(),
        key=lambda rp: (
            rp == UNKNOWN_POOL_KEY,
            -pool_activity[rp][0],
            -pool_activity[rp][1],
            rp,
        ),
    )

    if len(ranked_raw_pools) > MAX_RUNNER_POOLS:
        primary_pools = ranked_raw_pools[: MAX_RUNNER_POOLS - 1]
        merged_other = set(ranked_raw_pools[MAX_RUNNER_POOLS - 1:])
    else:
        primary_pools = ranked_raw_pools
        merged_other = set()

    def _map_pool(raw_pool: str) -> str:
        return OTHER_POOL_KEY if raw_pool in merged_other else raw_pool

    def _pool_label(pool_key: str) -> str:
        if pool_key == OTHER_POOL_KEY:
            return OTHER_POOL_LABEL
        if pool_key == UNKNOWN_POOL_KEY:
            return UNKNOWN_POOL_LABEL
        return pool_key

    # Normalize sample and live counters onto canonical pool keys.
    jobs_by_pool: dict[str, list[dict]] = defaultdict(list)
    for sample in job_samples:
        pk = _map_pool(sample["raw_pool"])
        sample["pool"] = pk
        jobs_by_pool[pk].append(sample)

    cur_run_pool: Counter = Counter()
    cur_queue_pool: Counter = Counter()
    cur_max_wait_pool: dict[str, int] = {}
    for rp, cnt in current_running_by_pool.items():
        cur_run_pool[_map_pool(rp)] += cnt
    for rp, cnt in current_queued_by_pool.items():
        cur_queue_pool[_map_pool(rp)] += cnt
    for rp, w_s in current_max_wait_by_pool.items():
        pk = _map_pool(rp)
        if pk not in cur_max_wait_pool or w_s > cur_max_wait_pool[pk]:
            cur_max_wait_pool[pk] = w_s

    ordered_pools = list(primary_pools) + ([OTHER_POOL_KEY] if merged_other else [])
    pools_list: list[dict] = []
    pools_meta: dict[str, dict] = {}
    for pk in ordered_pools:
        entry = {
            "key": pk,
            "label": _pool_label(pk),
            "labels": [] if pk in (OTHER_POOL_KEY, UNKNOWN_POOL_KEY) else pool_labels_map.get(pk, [pk]),
            "is_other": pk == OTHER_POOL_KEY,
            "current_running": cur_run_pool.get(pk, 0),
            "current_queued": cur_queue_pool.get(pk, 0),
            "current_max_wait_s": cur_max_wait_pool.get(pk),
        }
        if pk == OTHER_POOL_KEY:
            entry["merged_pool_count"] = len(merged_other)
        pools_list.append(entry)
        pools_meta[pk] = entry

    queued_now_sorted = sorted(queued_now_raw, key=lambda x: (-x["wait_s"], x["workflow_name"], x["job_name"]))
    queued_now = [
        {
            "workflow_key": item["workflow_key"],
            "workflow_name": item["workflow_name"],
            "job_name": item["job_name"],
            "pool": _map_pool(item["raw_pool"]),
            "pool_label": _pool_label(_map_pool(item["raw_pool"])),
            "wait_s": item["wait_s"],
            "created_at": item["created_at"],
            "run_id": item["run_id"],
            "url": item["url"],
        }
        for item in queued_now_sorted[:MAX_QUEUED_NOW_ITEMS]
    ]

    total_current_running = sum(cur_run_pool.values())
    total_current_queued = sum(cur_queue_pool.values())
    total_current_max_wait = max(cur_max_wait_pool.values()) if cur_max_wait_pool else None

    def _logical_counts(lo_s: float, hi_s: float, pool_filter: str | None = None) -> dict[str, int]:
        counts = {"concurrency_cancelled": 0, "concurrency_pending": 0, "approval_waiting": 0}
        for ev in logical_events:
            if not (lo_s <= ev["ts"] < hi_s):
                continue
            if pool_filter is not None:
                mapped = {_map_pool(p) for p in ev["pools"]}
                if pool_filter not in mapped:
                    continue
            counts[ev["kind"]] += 1
        return counts

    def _build_top_jobs(lo_s: float, hi_s: float) -> tuple[list[dict], list[dict]]:
        grouped: dict[tuple[str, str], dict] = {}
        for s in job_samples:
            if not (lo_s <= s["anchor_s"] < hi_s):
                continue
            key_pair = (s["wf_key"], s["job_name"])
            slot = grouped.get(key_pair)
            if slot is None:
                slot = {
                    "workflow_key": s["wf_key"],
                    "workflow_name": s["wf_name"],
                    "job_name": s["job_name"],
                    "pools": Counter(),
                    "waits": [],
                    "runner_s": 0.0,
                    "jobs_total": 0,
                }
                grouped[key_pair] = slot
            slot["jobs_total"] += 1
            slot["pools"][s["pool"]] += 1
            if s["queue_s"] is not None:
                slot["waits"].append(s["queue_s"])
            r_start, r_end = s["run_interval"]
            if r_start is not None and r_end is not None:
                slot["runner_s"] += _interval_overlap_s(r_start, r_end, lo_s, hi_s)

        rows = []
        for slot in grouped.values():
            main_pool = slot["pools"].most_common(1)[0][0] if slot["pools"] else UNKNOWN_POOL_KEY
            rows.append({
                "workflow_key": slot["workflow_key"],
                "workflow_name": slot["workflow_name"],
                "job_name": slot["job_name"],
                "pool": main_pool,
                "pool_label": _pool_label(main_pool),
                "queue_p50_s": _p50(slot["waits"]),
                "queue_p90_s": _p90(slot["waits"]),
                "runner_hours": round(slot["runner_s"] / 3600, 1),
                "jobs_total": slot["jobs_total"],
            })

        by_queue = sorted(
            [r for r in rows if r["queue_p90_s"] is not None],
            key=lambda r: (-(r["queue_p90_s"] or 0), -r["runner_hours"], r["workflow_name"].lower(), r["job_name"].lower()),
        )[:MAX_TOP_JOBS]
        by_hours = sorted(
            [r for r in rows if r["runner_hours"] > 0 or r["jobs_total"] > 0],
            key=lambda r: (-r["runner_hours"], -(r["queue_p90_s"] or 0), r["workflow_name"].lower(), r["job_name"].lower()),
        )[:MAX_TOP_JOBS]
        return by_queue, by_hours

    windows_out: dict[str, dict] = {}
    window_specs = (
        ("7d", 7, cur_7d_lo_dt, cur_7d_lo_s, prev_7d_lo_s, hour_count_7d, 3600),
        ("30d", WINDOW, cur_30d_lo_dt, cur_30d_lo_s, prev_30d_lo_s, hour_count_30d, 21600),
    )

    for win_key, days, lo_dt, lo_s, prev_lo_s, hour_count, step_s in window_specs:
        all_view = _build_view_metrics(
            job_samples,
            _logical_counts(lo_s, cur_hi_s),
            lo_s=lo_s,
            hi_s=cur_hi_s,
            prev_lo_s=prev_lo_s,
            prev_hi_s=lo_s,
            hour_count=hour_count,
            step_s=step_s,
            current_running=total_current_running,
            current_queued=total_current_queued,
            current_max_wait_s=total_current_max_wait,
        )

        by_pool_out: dict[str, dict] = {}
        pool_rows: list[dict] = []
        for pk in ordered_pools:
            pview = _build_view_metrics(
                jobs_by_pool.get(pk, []),
                _logical_counts(lo_s, cur_hi_s, pool_filter=pk),
                lo_s=lo_s,
                hi_s=cur_hi_s,
                prev_lo_s=prev_lo_s,
                prev_hi_s=lo_s,
                hour_count=hour_count,
                step_s=step_s,
                current_running=cur_run_pool.get(pk, 0),
                current_queued=cur_queue_pool.get(pk, 0),
                current_max_wait_s=cur_max_wait_pool.get(pk),
            )
            by_pool_out[pk] = pview
            ps = pview["summary"]
            pool_rows.append({
                "pool": pk,
                "label": _pool_label(pk),
                "is_other": pk == OTHER_POOL_KEY,
                "current_running": ps["current_running"],
                "current_queued": ps["current_queued"],
                "peak_concurrency": ps["peak_concurrency"],
                "peak_queued": ps["peak_queued"],
                "queue_p50_s": ps["queue_p50_s"],
                "queue_p90_s": ps["queue_p90_s"],
                "prev_queue_p90_s": ps["prev_queue_p90_s"],
                "long_queue_pct": ps["long_queue_pct"],
                "long_queue_count": ps["long_queue_count"],
                "jobs_total": ps["jobs_total"],
                "runner_hours": ps["runner_hours"],
            })

        pool_rows.sort(key=lambda r: (
            r["is_other"],
            r["pool"] == UNKNOWN_POOL_KEY,
            -(r["current_queued"]),
            -(r["queue_p90_s"] or 0),
            -r["runner_hours"],
            r["pool"],
        ))
        top_by_queue, top_by_hours = _build_top_jobs(lo_s, cur_hi_s)
        prev_lo_dt = datetime.fromtimestamp(prev_lo_s, tz=timezone.utc).astimezone(ZONE)
        windows_out[win_key] = {
            "days": days,
            "step_s": step_s,
            "axis_start": _utc_iso(lo_dt),
            "bucket_count": len(all_view["timeline"]),
            "complete": since_date is not None and since_date <= lo_dt.date(),
            "prev_complete": since_date is not None and since_date <= prev_lo_dt.date(),
            "all": all_view,
            "by_pool": by_pool_out,
            "pool_rows": pool_rows,
            "top_by_queue": top_by_queue,
            "top_by_hours": top_by_hours,
        }

    # Build per-workflow 30d job-level queue & concurrency details for wf-<key>.json shards
    # plus 7d vs prev-7d workflow queue waits for queue_degraded detection.
    wf_samples_30d: dict[str, list[dict]] = defaultdict(list)
    wf_queue_7d: dict[str, dict] = defaultdict(lambda: {"cur_waits": [], "prev_waits": [], "pools": Counter()})
    for s in job_samples:
        wk = s["wf_key"]
        if cur_30d_lo_s <= s["anchor_s"] < cur_hi_s or (
            s["run_interval"][0] is not None and s["run_interval"][1] is not None
            and s["run_interval"][1] > cur_30d_lo_s and s["run_interval"][0] < cur_hi_s
        ):
            wf_samples_30d[wk].append(s)
        if cur_7d_lo_s <= s["anchor_s"] < cur_hi_s:
            wf_queue_7d[wk]["pools"][s["pool"]] += 1
            if s["queue_s"] is not None:
                wf_queue_7d[wk]["cur_waits"].append(s["queue_s"])
        elif prev_7d_lo_s <= s["anchor_s"] < cur_7d_lo_s:
            if s["queue_s"] is not None:
                wf_queue_7d[wk]["prev_waits"].append(s["queue_s"])

    for wk, info in wf_queue_7d.items():
        info["main_pool"] = info["pools"].most_common(1)[0][0] if info["pools"] else None

    workflow_capacity: dict[str, dict] = {}
    for wf_key in merged_workflows:
        # Per-workflow shards use settled (completed) job samples so unchanged shards stay
        # byte-identical across collections and keep hard-link & CDN cache reuse intact.
        settled = [s for s in wf_samples_30d.get(wf_key, []) if not s.get("is_live_active")]
        if not settled:
            workflow_capacity[wf_key] = {
                "peak_concurrency": None,
                "job_queue_p50_s": None,
                "job_queue_p90_s": None,
                "jobs": {},
            }
            continue
        r_intervals = [
            s["run_interval"] for s in settled
            if s["run_interval"][0] is not None and s["run_interval"][1] is not None
        ]
        wf_peak_c, _, _ = sweep_line(r_intervals, cur_30d_lo_s, cur_hi_s, 3600, hour_count_30d)
        wf_waits = [s["queue_s"] for s in settled if cur_30d_lo_s <= s["anchor_s"] < cur_hi_s and s["queue_s"] is not None]
        per_job_acc: dict[str, dict] = defaultdict(lambda: {"pools": Counter(), "waits": [], "sum_q": 0, "sum_r": 0})
        for s in settled:
            if not (cur_30d_lo_s <= s["anchor_s"] < cur_hi_s):
                continue
            slot = per_job_acc[s["job_name"]]
            slot["pools"][s["raw_pool"]] += 1
            if s["queue_s"] is not None:
                slot["waits"].append(s["queue_s"])
                slot["sum_q"] += s["queue_s"]
                slot["sum_r"] += s["run_s"]
        per_job_out: dict[str, dict] = {}
        for jname, slot in per_job_acc.items():
            raw_pool = slot["pools"].most_common(1)[0][0] if slot["pools"] else UNKNOWN_POOL_KEY
            total_t = slot["sum_q"] + slot["sum_r"]
            share_pct = round(slot["sum_q"] * 100 / total_t, 1) if total_t > 0 and slot["waits"] else None
            per_job_out[jname] = {
                "runner_pool": None if raw_pool == UNKNOWN_POOL_KEY else raw_pool,
                "queue_p50_s": _p50(slot["waits"]),
                "queue_p90_s": _p90(slot["waits"]),
                "queue_share_pct": share_pct,
            }
        workflow_capacity[wf_key] = {
            "peak_concurrency": wf_peak_c,
            "job_queue_p50_s": _p50(wf_waits),
            "job_queue_p90_s": _p90(wf_waits),
            "jobs": per_job_out,
        }

    catalog_by_key = {w["key"]: w for w in catalog_entries}
    capacity_problems = _detect_capacity_problems(
        has_job_timestamps=has_job_timestamps,
        win7=windows_out["7d"],
        pools_meta=pools_meta,
        wf_queue_7d=wf_queue_7d,
        catalog_by_key=catalog_by_key,
    )

    capacity_payload = {
        "version": 1,
        "zone": ZONE.key,
        "generated_at": generated_at,
        "has_job_timestamps": has_job_timestamps,
        "backfilling_runs_7d": backfilling_runs_7d,
        "backfilling_runs_30d": backfilling_runs_30d,
        "long_queue_threshold_s": LONG_QUEUE_THRESHOLD_S,
        "pools": pools_list,
        "queued_now": queued_now,
        "queued_now_total": total_current_queued,
        "windows": windows_out,
    }
    return capacity_payload, workflow_capacity, capacity_problems
