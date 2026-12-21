import { useState, type ReactNode } from 'react'
import { Link } from '@tanstack/react-router'
import { repoKey, useRepos } from '@/lib/monitor/data'
import { formatDelta, formatDateTime, formatExact } from '@/lib/monitor/format'
import type {
  DeliveryDwellSummary,
  DeliveryWeeklyPoint,
  PublicBoardObservability,
  RepoSummary,
} from '@/lib/monitor/types'
import { Badge } from '@/components/ui/badge'
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card'
import { LanguageSwitch } from '@/components/language-switch'
import { Header } from '@/components/layout/header'
import { Main } from '@/components/layout/main'
import { ThemeSwitch } from '@/components/theme-switch'
import { EmptyState, ErrorState, LoadingState } from './components/states'
import { TrendChart } from './components/trend-chart'

/** Aggregate percentage already expressed on a 0–100 scale. */
export function fmtPct(value: number | null | undefined, digits = 1): string {
  if (value == null || !Number.isFinite(value)) return '—'
  return `${value.toFixed(digits)}%`
}

export function fmtNum(value: number | null | undefined, digits = 1): string {
  if (value == null || !Number.isFinite(value)) return '—'
  return value.toFixed(digits)
}

export function fmtHours(value: number | null | undefined): string {
  if (value == null || !Number.isFinite(value)) return '—'
  if (value < 1) return `${Math.round(value * 60)} 分钟`
  if (value < 48) return `${value.toFixed(1)} 小时`
  return `${(value / 24).toFixed(1)} 天`
}

export function fmtHoursPair(summary: DeliveryDwellSummary): string {
  return `P50 ${fmtHours(summary.p50_hours)} / P90 ${fmtHours(summary.p90_hours)}`
}

function Tile({
  label,
  value,
  sub,
  testId,
}: {
  label: string
  value: string
  sub?: ReactNode
  testId?: string
}) {
  return (
    <div
      className='rounded-lg border bg-muted/20 p-3'
      data-testid={testId}
    >
      <div className='text-xs text-muted-foreground'>{label}</div>
      <div className='mt-1 text-lg font-semibold tabular-nums'>{value}</div>
      {sub ? (
        <div className='mt-1 text-[11px] text-muted-foreground'>{sub}</div>
      ) : null}
    </div>
  )
}

function SectionCard({
  title,
  subtitle,
  testId,
  children,
}: {
  title: string
  subtitle?: string
  testId: string
  children: ReactNode
}) {
  return (
    <Card data-testid={testId} className='min-w-0'>
      <CardHeader className='pb-3'>
        <div>
          <CardTitle className='text-base'>{title}</CardTitle>
          {subtitle ? (
            <p className='mt-1 text-xs text-muted-foreground'>{subtitle}</p>
          ) : null}
        </div>
      </CardHeader>
      <CardContent className='min-w-0'>{children}</CardContent>
    </Card>
  )
}

function UnavailableNote({ children }: { children: ReactNode }) {
  return (
    <p className='rounded-md border border-dashed p-3 text-xs text-muted-foreground'>
      {children}
    </p>
  )
}

function DwellTile({
  label,
  summary,
}: {
  label: string
  summary: DeliveryDwellSummary
}) {
  return (
    <Tile
      label={label}
      value={`P50 ${fmtHours(summary.p50_hours)}`}
      sub={`P90 ${fmtHours(summary.p90_hours)} · 样本 ${formatExact(summary.samples)}`}
    />
  )
}

function BarRow({
  label,
  value,
  max,
}: {
  label: string
  value: number
  max: number
}) {
  const width = max > 0 ? Math.max(2, Math.round((value / max) * 100)) : 0
  return (
    <div className='space-y-1'>
      <div className='flex items-center justify-between text-xs'>
        <span className='text-muted-foreground'>{label}</span>
        <span className='font-medium tabular-nums'>{formatExact(value)}</span>
      </div>
      <div className='h-2 overflow-hidden rounded-full bg-muted' aria-hidden='true'>
        <div
          className='h-full rounded-full bg-primary/70'
          style={{ width: `${width}%` }}
        />
      </div>
    </div>
  )
}

function FunnelSection({ obs }: { obs: PublicBoardObservability }) {
  const { funnel, wip } = obs
  const cohort = funnel.throughput_30d
  return (
    <SectionCard
      title='交付漏斗'
      subtitle='窗口内 PR 新建、默认分支合入、关闭未合入与净积压变化，并拆分人类与 Bot 作者'
      testId='public-delivery-funnel'
    >
      <div className='grid gap-3 sm:grid-cols-2 lg:grid-cols-4'>
        <Tile
          label='新建 PR'
          value={formatExact(funnel.opened)}
          sub={`默认分支新建 ${formatExact(funnel.opened_default)}`}
        />
        <Tile
          label='默认分支合入'
          value={formatExact(funnel.merged_default)}
          sub={`其他分支合入 ${formatExact(funnel.merged_other)}`}
        />
        {cohort && (
          <Tile
            label='有效合入（满 30 天）'
            value={cohort.samples ? `${cohort.effective} / ${cohort.samples}` : '暂无样本'}
            sub={cohort.samples ? `同批回滚率 ${cohort.revert_rate_per_1k}‰` : '暂无同批回滚率'}
          />
        )}
        <Tile
          label='关闭未合入'
          value={formatExact(funnel.closed_unmerged)}
          sub={`关闭未合入率 ${fmtPct(funnel.closed_unmerged_rate_pct)}`}
        />
        <Tile
          label='净积压变化'
          value={formatDelta(funnel.net_backlog_change)}
          sub={`开放 ${formatExact(wip.open_total)}（草稿 ${formatExact(wip.draft)} · 非草稿 ${formatExact(wip.non_draft)}）`}
        />
      </div>
      <div className='mt-4 w-full min-w-0 max-w-full overflow-x-auto'>
        <table className='w-full min-w-[520px] text-left text-xs'>
          <thead>
            <tr className='border-b text-muted-foreground'>
              <th className='py-2 pr-3 font-medium'>作者类型</th>
              <th className='py-2 pr-3 font-medium'>PR 数</th>
              <th className='py-2 pr-3 font-medium'>合入</th>
              <th className='py-2 pr-3 font-medium'>关闭未合入</th>
              <th className='py-2 pr-3 font-medium'>采纳率</th>
              <th className='py-2 pr-3 font-medium'>回退率</th>
              <th className='py-2 font-medium'>多轮采纳率</th>
            </tr>
          </thead>
          <tbody className='tabular-nums'>
            {(
              [
                ['人类', funnel.human],
                ['Bot', funnel.bot],
              ] as const
            ).map(([label, kind]) => (
              <tr key={label} className='border-b last:border-b-0'>
                <td className='py-2 pr-3 font-medium'>{label}</td>
                <td className='py-2 pr-3'>{formatExact(kind.prs)}</td>
                <td className='py-2 pr-3'>{formatExact(kind.merged)}</td>
                <td className='py-2 pr-3'>{formatExact(kind.closed_unmerged)}</td>
                <td className='py-2 pr-3'>{fmtPct(kind.adoption_rate_pct)}</td>
                <td className='py-2 pr-3'>
                  {kind.revert_rate_per_1k != null
                    ? `${kind.revert_rate_per_1k.toFixed(1)}‰`
                    : '—'}
                </td>
                <td className='py-2'>
                  {fmtPct(kind.multi_round_adoption_rate_pct)}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </SectionCard>
  )
}

function DwellSection({ obs }: { obs: PublicBoardObservability }) {
  const { dwell } = obs
  const ttfr = dwell.ttfr
  return (
    <SectionCard
      title='生命周期停留'
      subtitle='Draft → Ready → 首次有效反馈（TTFR）→ 正式批准 → 合入的分段耗时（R-7 分位数，取整 10 分钟）'
      testId='public-delivery-dwell'
    >
      <div className='grid gap-3 sm:grid-cols-2 lg:grid-cols-4'>
        <DwellTile label='Draft → Ready' summary={dwell.draft_to_ready} />
        <DwellTile label='准备就绪 → 首次有效反馈' summary={ttfr} />
        <DwellTile label='检视 → 正式批准' summary={dwell.review_to_approval} />
        <DwellTile label='获批 → 合入' summary={dwell.approval_to_merge} />
      </div>
      <div className='mt-4 grid gap-3 sm:grid-cols-2 lg:grid-cols-4'>
        <Tile
          label='TTFR ≤ 30 分钟'
          value={fmtPct(ttfr.within_30m_pct)}
          sub={`样本 ${formatExact(ttfr.samples)}`}
        />
        <Tile
          label='TTFR ≤ 1 小时'
          value={fmtPct(ttfr.within_1h_pct)}
          sub={`样本 ${formatExact(ttfr.samples)}`}
        />
        <Tile
          label='工作时段 TTFR'
          value={fmtHoursPair(ttfr.working_hours)}
          sub={`样本 ${formatExact(ttfr.working_hours.samples)}`}
        />
        <Tile
          label='非工作时段 TTFR'
          value={fmtHoursPair(ttfr.non_working_hours)}
          sub={`样本 ${formatExact(ttfr.non_working_hours.samples)}`}
        />
      </div>
      <div className='mt-4 flex flex-wrap gap-x-6 gap-y-1 text-xs text-muted-foreground'>
        <span>
          检视往返 P50 {fmtNum(dwell.review_rounds.p50)} 轮 / P95{' '}
          {fmtNum(dwell.review_rounds.p95)} 轮（样本{' '}
          {formatExact(dwell.review_rounds.samples)}）
        </span>
        <span>
          Changes requested 比率{' '}
          {fmtPct(dwell.changes_requested_rate_pct)}（样本{' '}
          {formatExact(dwell.changes_requested_samples)}）
        </span>
        <span>
          Ready → 合入 {fmtHoursPair(dwell.ready_to_merge)}（样本{' '}
          {formatExact(dwell.ready_to_merge.samples)}）
        </span>
      </div>
    </SectionCard>
  )
}

function AgingSection({ obs }: { obs: PublicBoardObservability }) {
  const { wip } = obs
  const buckets: Array<[string, number]> = [
    ['< 24 小时', wip.aging_buckets.lt_24h],
    ['1 ~ 3 天', wip.aging_buckets.d1_3],
    ['3 ~ 7 天', wip.aging_buckets.d3_7],
    ['> 7 天', wip.aging_buckets.gt_7d],
  ]
  const max = Math.max(1, ...buckets.map(([, count]) => count))
  return (
    <SectionCard
      title='开放 PR 老化与等待'
      subtitle='当前开放 PR 的老化分桶、等待对象与总量；不含 PR 标题或作者'
      testId='public-delivery-aging'
    >
      <div className='grid gap-5 lg:grid-cols-2'>
        <div className='space-y-3'>
          {buckets.map(([label, count]) => (
            <BarRow key={label} label={label} value={count} max={max} />
          ))}
        </div>
        <div className='grid grid-cols-2 gap-3'>
          <Tile
            label='开放 PR'
            value={formatExact(wip.open_total)}
            sub={`草稿 ${formatExact(wip.draft)} · 非草稿 ${formatExact(wip.non_draft)}`}
          />
          <Tile label='等待检视' value={formatExact(wip.waiting_review)} />
          <Tile label='等待作者' value={formatExact(wip.waiting_author)} />
          <Tile label='等待 CI' value={formatExact(wip.waiting_ci)} />
          <Tile label='存在冲突' value={formatExact(wip.conflicted)} />
        </div>
      </div>
    </SectionCard>
  )
}

function ConflictsSection({ obs }: { obs: PublicBoardObservability }) {
  const { conflicts } = obs
  return (
    <SectionCard
      title='冲突与解冲'
      subtitle='开放冲突率、合入前曾冲突占比与单 PR 解冲次数；热点文件仅展示数量'
      testId='public-delivery-conflicts'
    >
      <div className='grid gap-3 sm:grid-cols-2 lg:grid-cols-4'>
        <Tile
          label='开放 PR 冲突率'
          value={fmtPct(conflicts.open_conflict_ratio_pct)}
          sub={`${formatExact(conflicts.conflicted)}/${formatExact(conflicts.open_non_draft)} 开放非草稿`}
        />
        <Tile
          label='合入前曾经冲突率'
          value={fmtPct(conflicts.ever_conflicted_rate_pct)}
          sub={`样本 ${formatExact(conflicts.ever_conflicted_merged_samples)}`}
        />
        <Tile
          label='单 PR 解冲次数'
          value={`P50 ${fmtNum(conflicts.resolution_count.p50)} / P90 ${fmtNum(conflicts.resolution_count.p90)}`}
          sub={`样本 ${formatExact(conflicts.resolution_count.samples)}`}
        />
        <Tile
          label='冲突热点文件'
          value={
            conflicts.hotspots_available
              ? `${formatExact(conflicts.hotspots_count)} 个`
              : '暂不可用'
          }
          sub='仅展示数量，不含文件路径'
        />
      </div>
    </SectionCard>
  )
}

function QualitySection({ obs }: { obs: PublicBoardObservability }) {
  const { quality_review: q, ai_review: ai, ai_roi: roi } = obs
  return (
    <SectionCard
      title='审阅质量与 AI 投入'
      subtitle='默认分支合入 PR 的审阅覆盖、裸合、正式批准拆解、短期返工文件数与 AI 非工作时段占比'
      testId='public-delivery-quality'
    >
      <div className='grid gap-3 sm:grid-cols-2 lg:grid-cols-4'>
        <Tile
          label='审阅覆盖率'
          value={fmtPct(q.review_coverage_rate_pct)}
          sub={`合入样本 ${formatExact(q.merged_default_samples)}`}
        />
        <Tile
          label='零审阅裸合率'
          value={fmtPct(q.bare_merge_rate_pct)}
          sub={`裸合 ${formatExact(q.bare_merge_count)} 个`}
        />
        <Tile
          label='非作者正式批准率'
          value={fmtPct(q.formal_approved_rate_pct)}
          sub={`人类 ${fmtPct(q.human_approved_rate_pct)} · AI ${fmtPct(q.ai_approved_rate_pct)}`}
        />
        <Tile
          label='短期返工文件'
          value={`${formatExact(q.short_term_rework_files_count)} 个`}
          sub='仅展示文件数量，不含路径'
        />
      </div>
      <div className='mt-4 grid gap-3 sm:grid-cols-2'>
        <Tile
          label='AI 检视'
          value={
            ai.available
              ? `${formatExact(ai.findings_total)} 条发现`
              : '暂不可用'
          }
          sub={
            ai.available
              ? `必须修复 ${formatExact(ai.must_fix_total)}（已解决 ${formatExact(ai.must_fix_resolved_total)}）· 已解决 ${formatExact(ai.resolved_total)} · 驳回 ${formatExact(ai.dismissed_total)} · 修复率 ${fmtPct(ai.resolution_rate_pct)} · 必须修复修复率 ${fmtPct(ai.must_fix_resolution_rate_pct)} · 驳回率 ${fmtPct(ai.dismissed_rate_pct)} · 平均阻塞/PR ${fmtNum(ai.avg_blocking_per_pr)}（上下文 PR ${formatExact(ai.merged_context_prs)}）`
              : '暂未采集到 AI 检视发现数据'
          }
        />
        <Tile
          label='AI 非工作时段占比'
          value={fmtPct(roi.non_working_share_pct)}
          sub={`样本 ${formatExact(roi.non_working_samples)}`}
        />
      </div>
    </SectionCard>
  )
}

function IssuesSection({ obs }: { obs: PublicBoardObservability }) {
  const { issues } = obs
  return (
    <SectionCard
      title='Issue 生命周期'
      subtitle='Issue 新建、关闭、积压、首次响应覆盖率、TTFR 与关闭周期'
      testId='public-delivery-issues'
    >
      {!issues.available ? (
        <UnavailableNote>暂未采集到 Issue 生命周期观测数据。</UnavailableNote>
      ) : (
        <>
          <div className='grid gap-3 sm:grid-cols-2 lg:grid-cols-4'>
            <Tile label='新建 Issue' value={formatExact(issues.opened)} />
            <Tile label='关闭 Issue' value={formatExact(issues.closed)} />
            <Tile
              label='开放积压'
              value={formatExact(issues.open_backlog)}
              sub={`净变化 ${formatDelta(issues.net_change)}`}
            />
            <Tile
              label='首次响应覆盖率'
              value={fmtPct(issues.response_coverage_pct)}
            />
          </div>
          <div className='mt-4 grid gap-3 sm:grid-cols-2 lg:grid-cols-4'>
            <DwellTile label='Issue TTFR' summary={issues.ttfr} />
            <DwellTile label='Issue 关闭周期' summary={issues.close_cycle} />
            <DwellTile label='Issue Lead Time' summary={issues.lead_time} />
            <Tile
              label='等待人工决策'
              value={`均值 ${fmtHours(issues.waiting_human_avg_hours)}`}
              sub={`P90 ${fmtHours(issues.waiting_human_p90_hours)}`}
            />
          </div>
          <div className='mt-4 flex flex-wrap gap-x-6 gap-y-1 text-xs text-muted-foreground'>
            <span>
              TTFR ≤ 30 分钟 {fmtPct(issues.ttfr.within_30m_pct)} · ≤ 1 小时{' '}
              {fmtPct(issues.ttfr.within_1h_pct)}
            </span>
            <span>
              工作时段 TTFR {fmtHoursPair(issues.ttfr.working_hours)} · 非工作时段{' '}
              {fmtHoursPair(issues.ttfr.non_working_hours)}
            </span>
          </div>
        </>
      )}
    </SectionCard>
  )
}

function CiGateSection({ obs }: { obs: PublicBoardObservability }) {
  const { ci_gate: ci } = obs
  return (
    <SectionCard
      title='CI 门禁'
      subtitle='采集到的 PR 门禁 workflow_run 首次通过率、重跑浪费率与耗时'
      testId='public-delivery-ci-gate'
    >
      {!ci.available ? (
        <UnavailableNote>暂未采集到 PR 门禁 CI 运行数据。</UnavailableNote>
      ) : (
        <div className='grid gap-3 sm:grid-cols-2 lg:grid-cols-4'>
          <Tile
            label='首次通过率'
            value={fmtPct(ci.first_pass_rate_pct)}
            sub={`运行 ${formatExact(ci.runs)} 次`}
          />
          <Tile
            label='重跑浪费率'
            value={fmtPct(ci.rerun_waste_rate_pct)}
          />
          <DwellTile label='门禁耗时' summary={ci.duration} />
          <Tile
            label='合并队列出队率'
            value={
              ci.queue_exit_available
                ? fmtPct(ci.queue_exit_rate_pct)
                : '暂不可用'
            }
            sub={
              ci.queue_exit_available
                ? undefined
                : '需 Merge Queue 事件采集'
            }
          />
        </div>
      )}
    </SectionCard>
  )
}

function TrendSection({ trend }: { trend: DeliveryWeeklyPoint[] }) {
  const rows = trend.map((point) => ({
    week: point.week_start.slice(5),
    merged_count: point.merged_count,
    merge_p50_hours: point.merge_p50_hours,
    revert_rate_per_1k: point.revert_rate_per_1k,
    ci_first_pass_rate_pct: point.ci_first_pass_rate_pct,
  }))
  return (
    <SectionCard
      title='周度趋势'
      subtitle='近 12 周聚合序列（UTC 周起点，仅含汇总计数与比率）'
      testId='public-delivery-trend'
    >
      <div className='grid min-w-0 gap-6 lg:grid-cols-2'>
        <div className='min-w-0'>
          <p className='mb-2 text-xs font-medium text-muted-foreground'>
            合入数与合入耗时 P50
          </p>
          <div className='min-h-[220px] min-w-0 overflow-hidden'>
            <TrendChart
              data={rows}
              xKey='week'
              height={220}
              yFormatter={(value) => formatExact(value)}
              y2Formatter={(value) => `${value.toFixed(0)}h`}
              series={[
                {
                  key: 'merged_count',
                  label: '合入数',
                  color: 'var(--chart-1)',
                  type: 'bar',
                },
                {
                  key: 'merge_p50_hours',
                  label: '合入 P50（小时）',
                  color: 'var(--chart-2)',
                  type: 'line',
                  yAxis: 'right',
                },
              ]}
            />
          </div>
        </div>
        <div className='min-w-0'>
          <p className='mb-2 text-xs font-medium text-muted-foreground'>
            回退率与 CI 首次通过率
          </p>
          <div className='min-h-[220px] min-w-0 overflow-hidden'>
            <TrendChart
              data={rows}
              xKey='week'
              height={220}
              yFormatter={(value) => `${value.toFixed(1)}‰`}
              y2Formatter={(value) => `${value.toFixed(0)}%`}
              series={[
                {
                  key: 'revert_rate_per_1k',
                  label: '回退率（‰）',
                  color: 'var(--chart-3)',
                  type: 'line',
                },
                {
                  key: 'ci_first_pass_rate_pct',
                  label: 'CI 首次通过率（%）',
                  color: 'var(--chart-4)',
                  type: 'line',
                  yAxis: 'right',
                },
              ]}
            />
          </div>
        </div>
      </div>
    </SectionCard>
  )
}

function RepoDeliveryEfficiency({ repo }: { repo: RepoSummary }) {
  const health = repo.deliveryHealth!
  const obs = health.observability!
  const trend = health.weekly_trend ?? []
  return (
    <div
      className='min-w-0 space-y-4'
      data-testid='public-delivery-efficiency'
      data-repo={repo.fullName}
    >
      <div
        className='flex flex-wrap items-center gap-x-3 gap-y-1'
        data-testid='public-delivery-window'
      >
        <Badge variant='outline'>{obs.definitions_version}</Badge>
        <span className='text-xs text-muted-foreground'>
          统计窗口 {obs.window.from} ~ {obs.window.to}（{obs.window.days} 天）
          · 采样 {formatDateTime(health.sampled_at)}
        </span>
        <span className='rounded-md bg-muted px-2 py-0.5 text-xs font-medium'>
          {repo.fullName}（默认分支 {health.default_branch}）
        </span>
        <span className='text-xs text-muted-foreground'>
          仅含脱敏汇总计数与比率
        </span>
      </div>
      <FunnelSection obs={obs} />
      <DwellSection obs={obs} />
      <AgingSection obs={obs} />
      <ConflictsSection obs={obs} />
      <QualitySection obs={obs} />
      <IssuesSection obs={obs} />
      <CiGateSection obs={obs} />
      {trend.length > 0 ? <TrendSection trend={trend} /> : null}
      {obs.notes.length > 0 ? (
        <SectionCard title='口径说明' testId='public-delivery-notes'>
          <ul className='list-disc space-y-1 pl-4 text-xs text-muted-foreground'>
            {obs.notes.map((note, index) => (
              <li key={index}>{note}</li>
            ))}
          </ul>
        </SectionCard>
      ) : null}
    </div>
  )
}

export function DeliveryEfficiency({
  initialRepo,
}: {
  initialRepo?: string | undefined
} = {}) {
  const reposQuery = useRepos()
  const repos = reposQuery.data?.repos ?? []
  const eligible = repos.filter((repo) =>
    Boolean(repo.deliveryHealth?.observability)
  )
  const [selectedKey, setSelectedKey] = useState<string | null>(
    initialRepo ?? null
  )
  const active =
    eligible.find((repo) => repoKey(repo) === selectedKey) ?? eligible[0]

  const shell = (children: ReactNode) => (
    <>
      <Header>
        <div className='me-auto' />
        <LanguageSwitch />
        <ThemeSwitch />
      </Header>
      <Main
        className='flex flex-1 flex-col gap-6'
        data-testid='public-delivery-efficiency-page'
      >
        {children}
      </Main>
    </>
  )

  if (reposQuery.isLoading) return shell(<LoadingState />)
  if (reposQuery.isError) {
    return shell(<ErrorState onRetry={() => reposQuery.refetch()} />)
  }

  const heading = (
    <div className='flex flex-wrap items-start justify-between gap-3'>
      <div className='space-y-1'>
        <h1 className='text-2xl font-bold tracking-tight'>交付效能</h1>
        <p className='text-sm text-muted-foreground'>
          公开看板基于脱敏聚合口径展示各仓库的交付漏斗、生命周期停留、开放 PR
          老化、冲突、审阅质量、Issue 生命周期与 CI 门禁观测；仅含汇总计数与比率，不含标题、作者、文件路径或任务信息。
        </p>
      </div>
      <Link
        to='/'
        data-testid='public-delivery-cross-repo-link'
        className='shrink-0 text-xs font-medium text-primary underline-offset-4 hover:underline'
      >
        查看跨仓横评 →
      </Link>
    </div>
  )

  if (eligible.length === 0 || !active) {
    return shell(
      <>
        {heading}
        <EmptyState
          title='暂无交付效能观测数据'
          description='公开仓库尚未生成观测快照，或当前已发布快照早于观测口径版本。'
        />
      </>
    )
  }

  return shell(
    <>
      {heading}
      <div
        className='flex flex-wrap gap-2'
        role='group'
        aria-label='选择仓库'
        data-testid='public-delivery-repo-switcher'
      >
        {eligible.map((repo) => {
          const key = repoKey(repo)
          const isActive = repo === active
          return (
            <button
              key={key}
              type='button'
              aria-pressed={isActive}
              data-testid='public-delivery-repo-tab'
              data-repo={repo.fullName}
              onClick={() => setSelectedKey(key)}
              className={
                isActive
                  ? 'rounded-md border border-primary bg-primary px-3 py-1.5 text-sm font-medium text-primary-foreground'
                  : 'rounded-md border px-3 py-1.5 text-sm transition-colors hover:bg-muted'
              }
            >
              {repo.fullName}
            </button>
          )
        })}
      </div>
      <RepoDeliveryEfficiency repo={active} />
    </>
  )
}
