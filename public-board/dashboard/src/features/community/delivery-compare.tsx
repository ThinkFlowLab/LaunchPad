import { Link } from '@tanstack/react-router'
import type { ReactNode } from 'react'
import { formatDelta, formatExact } from '@/lib/monitor/format'
import { repoKey } from '@/lib/monitor/data'
import type {
  DeliveryHealthSummary,
  DeliveryWeeklyPoint,
  RepoSummary,
} from '@/lib/monitor/types'
import { Badge } from '@/components/ui/badge'
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card'
import { fmtHours, fmtHoursPair, fmtNum, fmtPct } from './delivery'

type MetricRow = {
  id: string
  label: string
  cell: (health: DeliveryHealthSummary) => ReactNode
}

type MetricGroup = {
  title: string
  rows: MetricRow[]
}

function weeklyTotals(trend: DeliveryWeeklyPoint[] | undefined) {
  if (!trend || trend.length === 0) return null
  return trend.reduce(
    (acc, point) => ({
      weeks: acc.weeks + 1,
      merged: acc.merged + (point.merged_count ?? 0),
      reverts: acc.reverts + (point.reverts_count ?? 0),
    }),
    { weeks: 0, merged: 0, reverts: 0 }
  )
}

const METRIC_GROUPS: MetricGroup[] = [
  {
    title: '规模与吞吐',
    rows: [
      {
        id: 'window',
        label: '统计窗口',
        cell: (health) =>
          health.observability
            ? `${health.observability.window.days} 天`
            : '—',
      },
      {
        id: 'merged_default',
        label: '默认分支合入',
        cell: (health) =>
          health.observability
            ? formatExact(health.observability.funnel.merged_default)
            : '—',
      },
      {
        id: 'effective_merges_30d',
        label: '有效合入（满 30 天） / 同批回滚率',
        cell: (health) => {
          const cohort = health.observability?.funnel.throughput_30d
          return cohort?.samples
            ? `${cohort.effective} / ${cohort.samples} · ${cohort.revert_rate_per_1k}‰`
            : '—'
        },
      },
      {
        id: 'closed_unmerged',
        label: '关闭未合入率',
        cell: (health) =>
          fmtPct(health.observability?.funnel.closed_unmerged_rate_pct),
      },
      {
        id: 'net_backlog',
        label: '净积压变化',
        cell: (health) =>
          formatDelta(health.observability?.funnel.net_backlog_change),
      },
      {
        id: 'opened',
        label: '窗口内开启 PR',
        cell: (health) =>
          health.observability
            ? formatExact(health.observability.funnel.opened)
            : '—',
      },
    ],
  },
  {
    title: '停留与速度',
    rows: [
      {
        id: 'ready_to_merge',
        label: 'Ready → 合入',
        cell: (health) =>
          health.observability
            ? fmtHoursPair(health.observability.dwell.ready_to_merge)
            : '—',
      },
      {
        id: 'approval_to_merge',
        label: '获批 → 合入',
        cell: (health) =>
          health.observability
            ? fmtHoursPair(health.observability.dwell.approval_to_merge)
            : '—',
      },
      {
        id: 'ttfr',
        label: '首次有效响应 TTFR',
        cell: (health) =>
          health.observability
            ? fmtHoursPair(health.observability.dwell.ttfr)
            : '—',
      },
      {
        id: 'review_rounds',
        label: '审阅轮次 P50',
        cell: (health) =>
          fmtNum(health.observability?.dwell.review_rounds.p50),
      },
      {
        id: 'changes_requested',
        label: '变更请求率',
        cell: (health) =>
          fmtPct(health.observability?.dwell.changes_requested_rate_pct),
      },
    ],
  },
  {
    title: '开放 PR 与冲突',
    rows: [
      {
        id: 'open_non_draft',
        label: '开放非草稿 PR',
        cell: (health) =>
          health.observability
            ? formatExact(health.observability.wip.non_draft)
            : '—',
      },
      {
        id: 'aging_gt7d',
        label: '开放 >7 天',
        cell: (health) =>
          health.observability
            ? formatExact(health.observability.wip.aging_buckets.gt_7d)
            : '—',
      },
      {
        id: 'conflict_ratio',
        label: '开放 PR 冲突率',
        cell: (health) =>
          fmtPct(health.observability?.conflicts.open_conflict_ratio_pct),
      },
      {
        id: 'resolution_p50',
        label: '解冲耗时 P50',
        cell: (health) =>
          fmtHours(health.observability?.conflicts.resolution_count.p50),
      },
    ],
  },
  {
    title: '审阅与 AI 检视',
    rows: [
      {
        id: 'review_coverage',
        label: '审阅覆盖率',
        cell: (health) =>
          fmtPct(health.observability?.quality_review.review_coverage_rate_pct),
      },
      {
        id: 'formal_approved',
        label: '正式批准率',
        cell: (health) =>
          fmtPct(
            health.observability?.quality_review.formal_approved_rate_pct
          ),
      },
      {
        id: 'ai_resolution',
        label: 'AI 检视解决率',
        cell: (health) =>
          fmtPct(health.observability?.ai_review.resolution_rate_pct),
      },
      {
        id: 'non_working',
        label: '非工作耗时占比',
        cell: (health) =>
          fmtPct(health.observability?.ai_roi.non_working_share_pct),
      },
    ],
  },
  {
    title: 'Issue 与 CI 门禁',
    rows: [
      {
        id: 'issue_close_p50',
        label: 'Issue 关闭周期 P50',
        cell: (health) =>
          fmtHours(health.observability?.issues.close_cycle.p50_hours),
      },
      {
        id: 'issue_ttfr_p50',
        label: 'Issue 首响应 P50',
        cell: (health) =>
          fmtHours(health.observability?.issues.ttfr.p50_hours),
      },
      {
        id: 'ci_first_pass',
        label: 'CI 首次通过率',
        cell: (health) =>
          fmtPct(health.observability?.ci_gate.first_pass_rate_pct),
      },
      {
        id: 'ci_rerun',
        label: 'CI 重跑浪费率',
        cell: (health) =>
          fmtPct(health.observability?.ci_gate.rerun_waste_rate_pct),
      },
    ],
  },
  {
    title: '周度趋势（近 12 周）',
    rows: [
      {
        id: 'weekly_merged',
        label: '合入总数',
        cell: (health) => {
          const totals = weeklyTotals(health.weekly_trend)
          return totals ? formatExact(totals.merged) : '—'
        },
      },
      {
        id: 'weekly_reverts',
        label: '回退总数',
        cell: (health) => {
          const totals = weeklyTotals(health.weekly_trend)
          return totals ? formatExact(totals.reverts) : '—'
        },
      },
      {
        id: 'weekly_weeks',
        label: '趋势周数',
        cell: (health) => {
          const totals = weeklyTotals(health.weekly_trend)
          return totals ? `${totals.weeks} 周` : '—'
        },
      },
    ],
  },
]

function healthBadge(dh: DeliveryHealthSummary) {
  if (dh.health_status === 'breached') {
    return {
      variant: 'destructive' as const,
      label: `越线 (${dh.breaches.filter((b) => b.severity === 'breach').length})`,
    }
  }
  if (dh.health_status === 'attention') {
    return { variant: 'secondary' as const, label: '关注' }
  }
  return { variant: 'outline' as const, label: '健康' }
}

/**
 * Cross-repository delivery-efficiency comparison matrix for `/dashboard/`.
 *
 * Repositories run across the columns so their core delivery-efficiency metrics
 * line up side by side. It consumes only the sanitized `deliveryHealth`
 * (`observability` + `weekly_trend`) already embedded in `/dashboard/data/index.json`
 * and shares its metric definitions with the B2a single-repo `/delivery` view.
 */
export function CrossRepoDeliveryComparison({ repos }: { repos: RepoSummary[] }) {
  const withDelivery = repos.filter((r) => Boolean(r.deliveryHealth))
  if (withDelivery.length === 0) return null
  const comparable = withDelivery.filter((r) =>
    Boolean(r.deliveryHealth?.observability)
  )
  const missingObservability = withDelivery.filter(
    (r) => !r.deliveryHealth?.observability
  )

  return (
    <Card
      className='min-w-0'
      data-testid='dashboard-cross-repo-comparison'
    >
      <CardHeader className='flex flex-row flex-wrap items-center justify-between gap-2 pb-3'>
        <div>
          <CardTitle className='text-base'>跨仓交付效能横评</CardTitle>
          <p className='mt-1 text-xs text-muted-foreground'>
            与公开看板「交付效能」视图同一脱敏口径（observability + 近 12
            周聚合趋势），按仓库横向对比核心指标
          </p>
        </div>
        <div className='flex flex-wrap items-center gap-3'>
          {comparable.length > 0 ? (
            <Link
              to='/delivery'
              data-testid='dashboard-cross-repo-efficiency-link'
              className='text-xs font-medium text-primary underline-offset-4 hover:underline'
            >
              查看单仓交付效能 →
            </Link>
          ) : null}
          <Badge variant='outline' className='tabular-nums'>
            {comparable.length} 个仓库
          </Badge>
        </div>
      </CardHeader>
      <CardContent className='min-w-0 overflow-x-auto'>
        {comparable.length === 0 ? (
          <p
            className='text-xs text-muted-foreground'
            data-testid='cross-repo-comparison-empty'
          >
            当前已发布快照尚无交付效能观测数据（observability），请查看上方既有跨仓交付健康快照。
          </p>
        ) : (
          <>
            <table
              className='w-full min-w-[760px] text-left text-xs'
              data-testid='cross-repo-delivery-comparison-table'
            >
              <thead>
                <tr className='border-b text-muted-foreground'>
                  <th className='py-2 pr-4 align-top font-medium'>指标</th>
                  {comparable.map((repo) => {
                    const dh = repo.deliveryHealth!
                    const badge = healthBadge(dh)
                    return (
                      <th
                        key={repoKey(repo)}
                        data-repo={repo.fullName}
                        className='min-w-[180px] py-2 pr-4 align-top font-medium'
                      >
                        <Link
                          to='/delivery'
                          search={{ repo: repo.fullName }}
                          className='font-medium text-foreground underline-offset-4 hover:underline'
                        >
                          {repo.fullName}
                        </Link>
                        <div className='mt-1 flex flex-wrap items-center gap-1.5'>
                          <Badge variant={badge.variant}>{badge.label}</Badge>
                          <span className='text-[11px] font-normal text-muted-foreground'>
                            {dh.observability?.definitions_version}
                          </span>
                        </div>
                      </th>
                    )
                  })}
                </tr>
              </thead>
              {METRIC_GROUPS.map((group) => (
                <tbody key={group.title}>
                  <tr className='bg-muted/40'>
                    <th
                      scope='colgroup'
                      colSpan={comparable.length + 1}
                      className='py-1.5 pr-4 text-left text-[11px] font-medium text-muted-foreground'
                    >
                      {group.title}
                    </th>
                  </tr>
                  {group.rows.map((row) => (
                    <tr
                      key={row.id}
                      data-metric-id={row.id}
                      className='border-b border-border/50 last:border-b-0'
                    >
                      <th
                        scope='row'
                        className='whitespace-nowrap py-2 pr-4 text-left font-normal text-muted-foreground'
                      >
                        {row.label}
                      </th>
                      {comparable.map((repo) => (
                        <td
                          key={repoKey(repo)}
                          className='py-2 pr-4 align-top tabular-nums'
                        >
                          {row.cell(repo.deliveryHealth!)}
                        </td>
                      ))}
                    </tr>
                  ))}
                </tbody>
              ))}
            </table>
            {missingObservability.length > 0 ? (
              <p
                className='mt-3 text-[11px] text-muted-foreground'
                data-testid='cross-repo-comparison-missing'
              >
                尚无观测快照（仅保留上方既有快照指标）：
                {missingObservability.map((repo) => repo.fullName).join('、')}
              </p>
            ) : null}
          </>
        )}
      </CardContent>
    </Card>
  )
}
