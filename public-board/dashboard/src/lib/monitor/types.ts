/**
 * Shared data contract between the collection script (`scripts/collect.mjs`)
 * and the frontend. Every file lives under `public/data/`.
 *
 * Conventions:
 * - All timestamps are ISO-8601 strings in UTC.
 * - A `null` numeric value means "not available yet" (e.g. no sample),
 *   which is different from a real `0`.
 */

export type DataStatus = 'ok' | 'partial' | 'failed' | 'empty'

export type ContributionType = 'internal' | 'external' | 'unknown'

export type RepoRef = {
  owner: string
  name: string
  fullName: string
  htmlUrl: string
  description: string | null
  homepage: string | null
  defaultBranch: string
  createdAt: string
  license: string | null
  topics: string[]
}

export type CollectionError = {
  at: string
  scope: string
  message: string
}

/** `meta.json` — collection status and provenance. */
export type MonitorMeta = {
  schemaVersion: number
  repo: RepoRef
  /** When this monitor started persisting history (UTC ISO). */
  monitoringStart: string | null
  lastSuccessAt: string | null
  lastAttemptAt: string | null
  status: DataStatus
  errors: CollectionError[]
  tokenConfigured: boolean
  /** False when early history could not be reconstructed reliably. */
  historyComplete: boolean
  notes: string[]
}

export type PendingItem = {
  number: number
  title: string
  author: string
  createdAt: string
  waitingHours: number
  url: string
}

export type Composition = {
  internal: number
  external: number
  unknown: number
}

export type PullMetrics = {
  total: number
  open: number
  merged: number
  closedUnmerged: number
  composition: Composition
}

export type IssueMetrics = {
  total: number
  open: number
  closed: number
  composition: Composition
  longOpen: {
    thresholdDays: number
    count: number
    items: PendingItem[]
  }
}

export type ContributorMetrics = {
  total: number
  activeLast30d: number
  newLast30d: number
  composition: Composition
}

export type RepoCounters = {
  stars: number
  forks: number
  watchers: number
  openIssuesAndPrs: number
}

/** `latest.json` — cumulative / current snapshot. */
export type MetricSnapshot = {
  generatedAt: string
  repo: RepoCounters
  contributors: ContributorMetrics
  pulls: PullMetrics
  issues: IssueMetrics
}

/** `history.json` — one entry per collected day (UTC). */
export type HistoryPoint = {
  date: string
  /** Cumulative counters observed at `date`. */
  stars: number
  forks: number
  watchers: number
  openPulls: number
  openIssues: number
  totalPulls: number
  totalIssues: number
  /** Activity observed during that UTC day. */
  newPulls: number
  mergedPulls: number
  closedUnmergedPulls: number
  newIssues: number
  closedIssues: number
  activeContributors: number
  collectedAt: string
}

export type PullRecord = {
  number: number
  title: string
  author: string
  contributionType: ContributionType
  state: 'open' | 'merged' | 'closed'
  isDraft: boolean
  createdAt: string
  mergedAt: string | null
  closedAt: string | null
  /** Hours an open PR has been waiting. */
  waitingHours: number | null
  comments: number
  labels: string[]
  url: string
}

export type IssueRecord = {
  number: number
  title: string
  author: string
  contributionType: ContributionType
  state: 'open' | 'closed'
  isPullRequest: false
  createdAt: string
  closedAt: string | null
  /** Hours an open Issue has been waiting. */
  waitingHours: number | null
  comments: number
  labels: string[]
  url: string
}

export type ContributorRecord = {
  login: string
  contributionType: ContributionType
  isBot: boolean
  firstContributionAt: string | null
  lastContributionAt: string | null
  pulls: number
  issues: number
  reviews: number
}

/** `contributors.json` */
export type ContributorDataset = {
  generatedAt: string | null
  items: ContributorRecord[]
}

export type ChannelMetrics = {
  views: number | null
  likes: number | null
  comments: number | null
  shares: number | null
}

export type EcosystemItem = {
  id: string
  platform: string
  title: string
  url: string
  publishedAt: string | null
  metrics: ChannelMetrics
  collectedAt: string
  source: string
}

/** `ecosystem.json` — GitHub-external propagation. */
export type EcosystemDataset = {
  generatedAt: string | null
  available: boolean
  note: string
  items: EcosystemItem[]
}

/** `config.json` — public classification rules (never contains secrets). */
export type MonitorConfig = {
  /**
   * Internal contributor logins per repository, keyed by `owner/name`.
   * Every other (non-bot) login in that repository is external.
   */
  internalContributors: Record<string, string[]>
  bots: string[]
  /** Days an Issue may stay open before being flagged as long-unresolved. */
  longOpenIssueDays: number
}

/** Sanitized PR delivery & quality health summary published from control plane. */
export type DeliveryHealthSummary = {
  schema_version: 1
  sampled_at: string
  default_branch: string
  health_status: 'healthy' | 'attention' | 'breached'
  breaches: Array<{
    code: string
    severity: 'breach' | 'attention'
    label: string
    detail: string
    workflow_path?: string
  }>
  quality: {
    merged_7d_default: number
    merged_30d_default: number
    reverts_7d_count: number
    reverts_7d_rate_per_1k: number
    reverts_30d_count: number
    reverts_30d_rate_per_1k: number
    baseline_revert_rate_per_1k: number
    fix_forward_30d_count: number
    incident_30d_count: number
    attention: boolean
    breached: boolean
  }
  velocity: {
    merged_7d_count: number
    merged_30d_count: number
    merged_window_count: number
    merge_time_p50_hours: number | null
    merge_time_p90_hours: number | null
    review_rounds_p95: number | null
    wait_for_approval_p50_hours: number | null
    merge_p90_target_hours: number
    breached: boolean
  }
  nightly: {
    workflows: Array<{
      workflow_path: string
      workflow_name: string
      is_primary: boolean
      runs_7d_total: number
      runs_7d_passed: number
      pass_rate_7d: number | null
      distinct_days_7d: number
      consecutive_failures: number
      hours_since_last_run: number | null
      breached: boolean
    }>
    primary: {
      workflow_path: string
      workflow_name: string
      runs_7d_total: number
      runs_7d_passed: number
      pass_rate_7d: number | null
      distinct_days_7d: number
      consecutive_failures: number
      hours_since_last_run: number | null
      breached: boolean
    } | null
    breached_count: number
    breached: boolean
  }
  release: {
    cadence_days: number | null
    next_planned_release_at: string | null
    last_release_tag: string | null
    last_release_at: string | null
    overdue_days: number | null
    overdue_threshold_days: number
    breached: boolean
  }
  guardrails: {
    high_risk_stale: {
      count: number
      sla_hours: number
      breached: boolean
      pr_numbers: number[]
    }
    open_conflicts: {
      open_non_draft_count: number
      conflicted_count: number
      conflict_ratio_pct: number
      target_pct: number
      breached: boolean
      pr_numbers: number[]
    }
    main_ci: {
      status: 'healthy' | 'broken' | 'recovering' | 'unknown'
      broken_since: string | null
      failing_workflows: string[]
      last_green_at: string | null
      red_duration_hours: number
      sla_hours: number
      breached: boolean
    }
  }
  formal_approval: {
    report_only: true
    merged_7d_count: number
    formal_approved_7d_rate_pct: number | null
    human_approved_7d_rate_pct: number | null
    ai_approved_7d_rate_pct: number | null
  }
  /** Sanitized observability projection (#42); absent on snapshots older than the contract. */
  observability?: PublicBoardObservability
  /** Weekly aggregate delivery series (last 12 weeks); absent on older snapshots. */
  weekly_trend?: DeliveryWeeklyPoint[]
}

export type DeliveryDwellSummary = {
  samples: number
  p50_hours: number | null
  p90_hours: number | null
}

export type DeliveryTtfrSummary = DeliveryDwellSummary & {
  within_30m_pct: number | null
  within_1h_pct: number | null
  working_hours: DeliveryDwellSummary
  non_working_hours: DeliveryDwellSummary
}

export type DeliveryAuthorKindSummary = {
  prs: number
  share_pct: number | null
  merged: number
  closed_unmerged: number
  adoption_rate_pct: number | null
  multi_round_prs: number
  multi_round_adoption_rate_pct: number | null
  median_changed_lines: number | null
  reverts: number
  revert_rate_per_1k: number | null
}

export type DeliveryAgingBucketKey = 'lt_24h' | 'd1_3' | 'd3_7' | 'gt_7d'

/**
 * Counts-and-rates-only observability projection exposed on the public board.
 * Contains no PR/Issue titles, author logins, file paths, finding bodies or task ids.
 */
export type PublicBoardObservability = {
  definitions_version: string
  window: { from: string; to: string; days: number }
  funnel: {
    opened: number
    opened_default: number
    merged_default: number
    throughput_30d?: {
      merge_from: string
      merge_to: string
      samples: number
      effective: number | null
      reverted: number
      revert_rate_per_1k: number | null
    }
    merged_other: number
    closed_unmerged: number
    closed_unmerged_rate_pct: number | null
    net_backlog_change: number
    human: DeliveryAuthorKindSummary
    bot: DeliveryAuthorKindSummary
  }
  wip: {
    open_total: number
    draft: number
    non_draft: number
    waiting_review: number
    waiting_author: number
    waiting_ci: number
    conflicted: number
    aging_buckets: Record<DeliveryAgingBucketKey, number>
  }
  dwell: {
    draft_to_ready: DeliveryDwellSummary
    ready_to_merge: DeliveryDwellSummary
    ttfr: DeliveryTtfrSummary
    review_to_approval: DeliveryDwellSummary
    approval_to_merge: DeliveryDwellSummary
    review_rounds: { samples: number; p50: number | null; p95: number | null }
    changes_requested_rate_pct: number | null
    changes_requested_samples: number
  }
  conflicts: {
    open_non_draft: number
    conflicted: number
    open_conflict_ratio_pct: number | null
    ever_conflicted_merged_samples: number
    ever_conflicted_rate_pct: number | null
    resolution_count: { samples: number; p50: number | null; p90: number | null }
    hotspots_available: boolean
    hotspots_count: number
  }
  quality_review: {
    merged_default_samples: number
    review_coverage_rate_pct: number | null
    bare_merge_rate_pct: number | null
    bare_merge_count: number
    formal_approved_rate_pct: number | null
    human_approved_rate_pct: number | null
    ai_approved_rate_pct: number | null
    short_term_rework_files_count: number
  }
  ai_review: {
    available: boolean
    findings_total: number
    must_fix_total: number
    resolved_total: number
    must_fix_resolved_total: number
    dismissed_total: number
    resolution_rate_pct: number | null
    must_fix_resolution_rate_pct: number | null
    dismissed_rate_pct: number | null
    avg_blocking_per_pr: number | null
    merged_context_prs: number
  }
  issues: {
    available: boolean
    opened: number | null
    closed: number | null
    open_backlog: number | null
    net_change: number | null
    response_coverage_pct: number | null
    ttfr: DeliveryTtfrSummary
    close_cycle: DeliveryDwellSummary
    lead_time: DeliveryDwellSummary
    waiting_human_avg_hours: number | null
    waiting_human_p90_hours: number | null
    by_type?: {
      available: boolean
      label_coverage_pct: number | null
      uncollected_count: number
      feature: {
        opened: number | null
        closed: number | null
        open_backlog: number | null
        net_change: number | null
        response_coverage_pct: number | null
        ttfr: DeliveryTtfrSummary
        close_cycle: DeliveryDwellSummary
        lead_time: DeliveryDwellSummary
        waiting_human_avg_hours: number | null
        waiting_human_p90_hours: number | null
      }
      bug: {
        opened: number | null
        closed: number | null
        open_backlog: number | null
        net_change: number | null
        response_coverage_pct: number | null
        ttfr: DeliveryTtfrSummary
        close_cycle: DeliveryDwellSummary
        lead_time: DeliveryDwellSummary
        waiting_human_avg_hours: number | null
        waiting_human_p90_hours: number | null
      }
    }
  }
  ci_gate: {
    available: boolean
    first_pass_rate_pct: number | null
    rerun_waste_rate_pct: number | null
    duration: DeliveryDwellSummary
    runs: number
    queue_exit_rate_pct: number | null
    queue_exit_available: boolean
  }
  ai_roi: {
    non_working_share_pct: number | null
    non_working_samples: number
  }
  notes: string[]
}

/** One weekly bucket of the sanitized delivery timeseries (aggregate counts only). */
export type DeliveryWeeklyPoint = {
  week_start: string
  merged_count: number
  merge_p50_hours: number | null
  merge_p90_hours: number | null
  reverts_count: number
  revert_rate_per_1k: number
  fix_forward_count: number
  formal_approved_rate_pct: number | null
  human_approved_rate_pct: number | null
  ai_approved_rate_pct: number | null
  opened_count: number | null
  closed_unmerged_count: number | null
  ttfr_p50_hours: number | null
  ttfr_p90_hours: number | null
  feedback_within_30m_pct: number | null
  feedback_within_1h_pct: number | null
  conflict_ratio_pct: number | null
  ever_conflicted_rate_pct: number | null
  review_coverage_rate_pct: number | null
  bare_merge_rate_pct: number | null
  ai_resolution_rate_pct: number | null
  ai_dismissed_rate_pct: number | null
  issue_created_count: number | null
  issue_closed_count: number | null
  issue_close_p50_hours: number | null
  ci_first_pass_rate_pct: number | null
  ci_rerun_rate_pct: number | null
  ci_duration_p50_hours: number | null
}

/** One monitored repository as listed in `index.json`. */
export type RepoSummary = {
  owner: string
  name: string
  fullName: string
  htmlUrl: string
  description: string | null
  defaultBranch: string
  deliveryHealth?: DeliveryHealthSummary | null
}

/**
 * `index.json` — the set of repositories collected in one run. Per-repo files
 * live under `data/<owner>/<name>/`.
 */
export type ReposIndex = {
  generatedAt: string | null
  repos: RepoSummary[]
}

/** One published release (version) of a repository. */
export type ReleaseRecord = {
  /** Git tag backing this release (e.g. `v1.0.0`). */
  tag: string
  /** Human-readable release title. */
  name: string | null
  publishedAt: string | null
  prerelease: boolean
  /** Link to the README as of this release's tag. */
  readmeUrl: string
  /** Link to the release note / changelog entry. */
  releaseNoteUrl: string
  /** Manually curated promotional video URL, if any. */
  videoUrl: string | null
  /** Project homepage, taken from the repository metadata. */
  homepage: string | null
  /** Default branch of the repository. */
  branch: string
}

/** `releases.json` */
export type ReleaseDataset = {
  generatedAt: string | null
  items: ReleaseRecord[]
}
