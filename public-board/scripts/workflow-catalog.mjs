/**
 * Incremental `.github/workflows/*.yml` static catalog & trigger/topology parser.
 *
 * Reuses the repository's existing `yaml` (2.9.0) package — zero extra dependencies,
 * zero extra GitHub App permissions (`contents: read` + `metadata: read`).
 * Caches parsed definitions by Git blob SHA in `<state>/.sync/workflow-defs.json`
 * so unchanged workflow files require zero content fetches or re-parsing.
 */

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { parseDocument } from 'yaml'
import { RateLimitError } from './lib/github.mjs'
import { parseJobDetails } from './lib/workflow-jobs.mjs'

export const WORKFLOW_DEFS_SCHEMA = 1
// 2: job runner/condition/matrix details, concurrency, dispatches, remote calls, month-limited crons (#238).
export const PARSER_VERSION = 2

const MAX_YAML_BYTES = 512 * 1024
const MAX_BRANCH_REFS = 20
const CST_OFFSET_HOURS = 8

const DOW_MAP = {
  sun: 0,
  mon: 1,
  tue: 2,
  wed: 3,
  thu: 4,
  fri: 5,
  sat: 6,
}
const DOW_ZH = ['周日', '周一', '周二', '周三', '周四', '周五', '周六']
const MONTH_MAP = {
  jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6, jul: 7, aug: 8, sep: 9, oct: 10, nov: 11, dec: 12,
}

function pad2(value) {
  return String(value).padStart(2, '0')
}

function uniqueStrings(values) {
  const out = []
  const seen = new Set()
  for (const item of values) {
    if (typeof item !== 'string') continue
    const clean = item.trim()
    if (!clean || seen.has(clean)) continue
    seen.add(clean)
    out.push(clean)
  }
  return out
}

function asStringArray(value) {
  if (typeof value === 'string') {
    const clean = value.trim()
    return clean ? [clean] : []
  }
  if (Array.isArray(value)) {
    return uniqueStrings(value.map((v) => (v == null ? '' : String(v))))
  }
  return []
}

function parseCronField(expr, min, max, { mapDow = false, names = null } = {}) {
  const raw = String(expr ?? '').trim()
  if (!raw) return null
  if (raw === '*') return { kind: 'all', values: null, step: null }

  const normalizeToken = (tok) => {
    const lower = tok.toLowerCase()
    if (mapDow && Object.hasOwn(DOW_MAP, lower)) return DOW_MAP[lower]
    if (names && Object.hasOwn(names, lower)) return names[lower]
    if (!/^\d+$/.test(tok)) return null
    let num = Number(tok)
    if (mapDow && num === 7) num = 0
    if (num < min || num > max) return null
    return num
  }

  // Pure wildcard step: */N
  const wildStep = /^\*\/(\d+)$/.exec(raw)
  if (wildStep) {
    const step = Number(wildStep[1])
    if (!Number.isInteger(step) || step <= 0 || step > max - min + 1) return null
    const values = []
    for (let v = min; v <= max; v += step) values.push(v)
    return { kind: 'step', values, step }
  }

  const values = new Set()
  for (const part of raw.split(',')) {
    const piece = part.trim()
    if (!piece) return null
    const [rangePart, stepPart, ...extra] = piece.split('/')
    if (extra.length > 0) return null
    let step = 1
    if (stepPart !== undefined) {
      if (!/^\d+$/.test(stepPart)) return null
      step = Number(stepPart)
      if (!Number.isInteger(step) || step <= 0) return null
    }
    if (rangePart === '*') {
      for (let v = min; v <= max; v += step) values.add(v)
      continue
    }
    if (rangePart.includes('-')) {
      const [loRaw, hiRaw, ...more] = rangePart.split('-')
      if (more.length > 0) return null
      const lo = normalizeToken(loRaw)
      const hi = normalizeToken(hiRaw)
      if (lo === null || hi === null) return null
      if (lo <= hi) {
        for (let v = lo; v <= hi; v += step) values.add(v)
      } else if (mapDow) {
        // Wrap-around weekday range like FRI-MON (5..6, 0..1)
        for (let offset = 0; offset <= (7 - lo + hi); offset += step) {
          values.add((lo + offset) % 7)
        }
      } else {
        return null
      }
    } else {
      const single = normalizeToken(rangePart)
      if (single === null) return null
      if (stepPart !== undefined) {
        for (let v = single; v <= max; v += step) values.add(v)
      } else {
        values.add(single)
      }
    }
  }
  const sorted = [...values].sort((a, b) => a - b)
  if (!sorted.length) return null
  return { kind: 'list', values: sorted, step: null }
}

function roundHours(value) {
  return Math.round(value * 100) / 100
}

function formatCstDowGroup(days) {
  const sorted = [...new Set(days)].sort((a, b) => a - b)
  if (sorted.length === 7) return '每日'
  if (sorted.length === 1) return `每${DOW_ZH[sorted[0]]}`
  if (sorted.length === 5 && sorted.every((d, i) => d === i + 1)) return '周一至周五'
  if (sorted.length === 2 && sorted[0] === 0 && sorted[1] === 6) return '每周末'
  return `每${sorted.map((d) => DOW_ZH[d]).join('、')}`
}

/**
 * Converts a 5-field UTC GitHub Actions cron expression to an Asia/Shanghai (UTC+8)
 * readable label, average interval (hours), and maximum expected gap (hours).
 */
export function describeCronCst(rawCron) {
  const cron = String(rawCron ?? '').trim().replace(/\s+/g, ' ')
  const fallback = {
    cron,
    cst_label: cron ? `${cron} (UTC)` : '',
    interval_hours: null,
    max_gap_hours: null,
  }
  if (!cron) return fallback
  const fields = cron.split(' ')
  if (fields.length !== 5) return fallback

  const [minRaw, hourRaw, domRaw, monthRaw, dowRaw] = fields
  const minF = parseCronField(minRaw, 0, 59)
  const hourF = parseCronField(hourRaw, 0, 23)
  const domF = parseCronField(domRaw, 1, 31)
  const monthF = parseCronField(monthRaw, 1, 12, { names: MONTH_MAP })
  const dowF = parseCronField(dowRaw, 0, 6, { mapDow: true })
  if (!minF || !hourF || !domF || !monthF || !dowF) return fallback

  // Sub-hourly / hourly patterns on every day
  if (domF.kind === 'all' && monthF.kind === 'all' && dowF.kind === 'all') {
    if (hourF.kind === 'all') {
      if (minF.kind === 'all') {
        return { cron, cst_label: '每分钟', interval_hours: roundHours(1 / 60), max_gap_hours: roundHours(1 / 60) }
      }
      if (minF.kind === 'step' && minF.step) {
        const hrs = roundHours(minF.step / 60)
        return { cron, cst_label: `每 ${minF.step} 分钟`, interval_hours: hrs, max_gap_hours: hrs }
      }
      if (minF.values?.length) {
        const mins = minF.values
        let maxGapMin = 0
        for (let i = 0; i < mins.length; i += 1) {
          const next = i + 1 < mins.length ? mins[i + 1] : mins[0] + 60
          maxGapMin = Math.max(maxGapMin, next - mins[i])
        }
        const label = mins.length === 1
          ? `每小时 :${pad2(mins[0])}`
          : `每小时 :${mins.map(pad2).join('/')}`
        return {
          cron,
          cst_label: label,
          interval_hours: roundHours(1 / mins.length),
          max_gap_hours: roundHours(maxGapMin / 60),
        }
      }
    }

    if (hourF.kind === 'step' && hourF.step && minF.values?.length === 1) {
      const m = minF.values[0]
      const suffix = m === 0 ? '' : ` :${pad2(m)}`
      return {
        cron,
        cst_label: `每 ${hourF.step} 小时${suffix}`,
        interval_hours: hourF.step,
        max_gap_hours: hourF.step,
      }
    }

    // Fixed hours every day
    if (hourF.values?.length && minF.values?.length) {
      const slots = []
      for (const h of hourF.values) {
        const cstH = (h + CST_OFFSET_HOURS) % 24
        for (const m of minF.values) {
          slots.push(cstH * 60 + m)
        }
      }
      const uniqueSlots = [...new Set(slots)].sort((a, b) => a - b)
      let maxGapMin = 0
      for (let i = 0; i < uniqueSlots.length; i += 1) {
        const next = i + 1 < uniqueSlots.length ? uniqueSlots[i + 1] : uniqueSlots[0] + 1440
        maxGapMin = Math.max(maxGapMin, next - uniqueSlots[i])
      }
      const times = uniqueSlots.map((t) => `${pad2(Math.floor(t / 60))}:${pad2(t % 60)}`)
      const timeSummary = times.length <= 3 ? times.join(' / ') : `${times.slice(0, 2).join(' / ')} 等 ${times.length} 次`
      return {
        cron,
        cst_label: `每日 ${timeSummary}`,
        interval_hours: roundHours(24 / uniqueSlots.length),
        max_gap_hours: roundHours(maxGapMin / 60),
      }
    }
  }

  // Weekly / specific weekdays (dom == * and month == *)
  if (domF.kind === 'all' && monthF.kind === 'all' && dowF.values?.length && hourF.values?.length && minF.values?.length) {
    const weekSlots = []
    const cstDays = new Set()
    const cstTimes = new Set()
    for (const d of dowF.values) {
      for (const h of hourF.values) {
        const totalH = h + CST_OFFSET_HOURS
        const dayShift = Math.floor(totalH / 24)
        const cstH = totalH % 24
        const cstD = (d + dayShift) % 7
        cstDays.add(cstD)
        for (const m of minF.values) {
          cstTimes.add(`${pad2(cstH)}:${pad2(m)}`)
          weekSlots.push(cstD * 1440 + cstH * 60 + m)
        }
      }
    }
    const uniqueWeek = [...new Set(weekSlots)].sort((a, b) => a - b)
    let maxGapMin = 0
    for (let i = 0; i < uniqueWeek.length; i += 1) {
      const next = i + 1 < uniqueWeek.length ? uniqueWeek[i + 1] : uniqueWeek[0] + 7 * 1440
      maxGapMin = Math.max(maxGapMin, next - uniqueWeek[i])
    }
    const sortedTimes = [...cstTimes].sort()
    const timeSummary = sortedTimes.length <= 2 ? sortedTimes.join('/') : `${sortedTimes[0]} 等 ${sortedTimes.length} 次`
    return {
      cron,
      cst_label: `${formatCstDowGroup([...cstDays])} ${timeSummary}`,
      interval_hours: roundHours(168 / uniqueWeek.length),
      max_gap_hours: roundHours(maxGapMin / 60),
    }
  }

  // Monthly on specific days of month (month == * and dow == *)
  if (domF.values?.length && monthF.kind === 'all' && dowF.kind === 'all' && hourF.values?.length && minF.values?.length) {
    const cstTimes = new Set()
    let wrapsDay = false
    for (const h of hourF.values) {
      if (h + CST_OFFSET_HOURS >= 24) wrapsDay = true
      const cstH = (h + CST_OFFSET_HOURS) % 24
      for (const m of minF.values) cstTimes.add(`${pad2(cstH)}:${pad2(m)}`)
    }
    const domList = wrapsDay
      ? domF.values.map((d) => (d < 31 ? d + 1 : 1))
      : domF.values
    const sortedDom = [...new Set(domList)].sort((a, b) => a - b)
    const sortedTimes = [...cstTimes].sort()
    const domLabel = sortedDom.length <= 3 ? `${sortedDom.join('/')} 日` : `${sortedDom.slice(0, 2).join('/')} 等 ${sortedDom.length} 天`
    return {
      cron,
      cst_label: `每月 ${domLabel} ${sortedTimes.slice(0, 2).join('/')}`,
      interval_hours: roundHours(744 / Math.max(1, sortedDom.length * sortedTimes.length)),
      max_gap_hours: 744,
    }
  }

  // Limited to some months, or to days of month and weekdays at once (cron fires when either matches):
  // readable label, but no fixed gap, so these are never judged overdue.
  if (hourF.values?.length && minF.values?.length && (monthF.kind !== 'all' || (domF.kind !== 'all' && dowF.kind !== 'all'))) {
    const wraps = hourF.values.map((h) => h + CST_OFFSET_HOURS >= 24)
    // Hours on both sides of CST midnight would shift only some slots to the next day.
    if (wraps.some(Boolean) && !wraps.every(Boolean)) return fallback
    const shift = wraps[0] ? 1 : 0
    const times = [...new Set(hourF.values.flatMap((h) => minF.values.map((m) => `${pad2((h + CST_OFFSET_HOURS) % 24)}:${pad2(m)}`)))].sort()
    const timeSummary = times.length <= 2 ? times.join('/') : `${times[0]} 等 ${times.length} 次`
    const dayParts = []
    if (domF.kind !== 'all') {
      const doms = [...new Set(domF.values.map((d) => (d + shift > 31 ? 1 : d + shift)))].sort((a, b) => a - b)
      dayParts.push(doms.length <= 3 ? `${doms.join('/')} 日` : `${doms.slice(0, 2).join('/')} 等 ${doms.length} 天`)
    }
    if (dowF.kind !== 'all') dayParts.push(formatCstDowGroup(dowF.values.map((d) => (d + shift) % 7)))
    let monthPart = ''
    if (monthF.kind === 'step') monthPart = `每 ${monthF.step} 个月`
    else if (monthF.kind === 'list') monthPart = `${monthF.values.join('/')} 月`
    const dayPart = dayParts.length ? dayParts.join('或') : '每日'
    return {
      cron,
      cst_label: `${monthPart ? `${monthPart}${dayParts.length ? ' ' : '的'}` : ''}${dayPart} ${timeSummary}`,
      interval_hours: null,
      max_gap_hours: null,
    }
  }

  return fallback
}

function normalizeTriggerConfig(event, cfg) {
  const trigger = { event }
  if (event === 'schedule') {
    const list = Array.isArray(cfg) ? cfg : (cfg ? [cfg] : [])
    const schedules = []
    for (const item of list) {
      const cronStr = typeof item === 'string'
        ? item
        : (item && typeof item === 'object' && typeof item.cron === 'string' ? item.cron : '')
      if (!cronStr.trim()) continue
      schedules.push(describeCronCst(cronStr))
    }
    if (schedules.length) trigger.schedules = schedules
    return trigger
  }

  if (!cfg || typeof cfg !== 'object' || Array.isArray(cfg)) {
    return trigger
  }

  const branches = asStringArray(cfg.branches)
  const branchesIgnore = asStringArray(cfg['branches-ignore'] ?? cfg.branches_ignore)
  const tags = asStringArray(cfg.tags)
  const tagsIgnore = asStringArray(cfg['tags-ignore'] ?? cfg.tags_ignore)
  const paths = asStringArray(cfg.paths)
  const pathsIgnore = asStringArray(cfg['paths-ignore'] ?? cfg.paths_ignore)
  const types = asStringArray(cfg.types)
  const workflows = asStringArray(cfg.workflows)

  if (branches.length) trigger.branches = branches
  if (branchesIgnore.length) trigger.branches_ignore = branchesIgnore
  if (tags.length) trigger.tags = tags
  if (tagsIgnore.length) trigger.tags_ignore = tagsIgnore
  if (paths.length) trigger.paths = paths
  if (pathsIgnore.length) trigger.paths_ignore = pathsIgnore
  if (types.length) trigger.types = types
  if (workflows.length) trigger.workflows = workflows
  return trigger
}

function normalizeLocalWorkflowCall(uses) {
  if (typeof uses !== 'string') return null
  const trimmed = uses.trim()
  if (!trimmed) return null
  const withoutRef = trimmed.split('@')[0]
  if (/^\.\/\.github\/workflows\/[^/]+\.(?:ya?ml)$/i.test(withoutRef)) {
    return { path: withoutRef.slice(2), raw_uses: trimmed, local: true }
  }
  if (/^\.github\/workflows\/[^/]+\.(?:ya?ml)$/i.test(withoutRef)) {
    return { path: withoutRef, raw_uses: trimmed, local: true }
  }
  return { path: null, raw_uses: trimmed, local: false }
}

/**
 * Parses a single GitHub Actions workflow YAML file with fault isolation.
 * Never throws; invalid YAML returns `parse_error` while preserving file metadata.
 */
export function parseWorkflowYaml(rawText, meta = {}) {
  const filePath = typeof meta.path === 'string' ? meta.path : ''
  const base = {
    parser_version: PARSER_VERSION,
    path: filePath,
    sha: typeof meta.sha === 'string' ? meta.sha : null,
    name: null,
    triggers: [],
    declared_branches: [],
    declared_tags: [],
    declared_paths: [],
    calls: [],
    workflow_run_sources: [],
    jobs: [],
    remote_calls: [],
    dispatches: [],
    concurrency: null,
    is_reusable: false,
    reusable_only: false,
    parse_error: null,
  }

  if (typeof rawText !== 'string' || !rawText.trim()) {
    return { ...base, parse_error: 'Workflow YAML file is empty.' }
  }
  if (Buffer.byteLength(rawText, 'utf8') > MAX_YAML_BYTES) {
    return { ...base, parse_error: `Workflow YAML exceeds ${MAX_YAML_BYTES} byte limit.` }
  }

  let doc
  try {
    doc = parseDocument(rawText, { prettyErrors: false })
  } catch (error) {
    return { ...base, parse_error: String(error?.message ?? error).slice(0, 240) }
  }
  if (doc.errors?.length) {
    return { ...base, parse_error: String(doc.errors[0]?.message ?? 'YAML syntax error').slice(0, 240) }
  }

  let parsed
  try {
    parsed = doc.toJS({ maxAliasCount: 50 })
  } catch (error) {
    return { ...base, parse_error: String(error?.message ?? error).slice(0, 240) }
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { ...base, parse_error: 'Workflow YAML root must be a mapping object.' }
  }

  const name = typeof parsed.name === 'string' && parsed.name.trim() ? parsed.name.trim() : null

  // `on` is a string in YAML 1.2; tolerate YAML 1.1 boolean `true` key defensively.
  const rawOn = Object.hasOwn(parsed, 'on')
    ? parsed.on
    : (Object.hasOwn(parsed, 'true') ? parsed.true : parsed[true])

  const triggers = []
  if (typeof rawOn === 'string') {
    const ev = rawOn.trim()
    if (ev) triggers.push({ event: ev })
  } else if (Array.isArray(rawOn)) {
    for (const ev of uniqueStrings(rawOn.map((v) => (v == null ? '' : String(v))))) {
      triggers.push({ event: ev })
    }
  } else if (rawOn && typeof rawOn === 'object') {
    for (const [evKey, cfg] of Object.entries(rawOn)) {
      const ev = String(evKey).trim()
      if (!ev) continue
      triggers.push(normalizeTriggerConfig(ev, cfg))
    }
  }

  const declaredBranches = uniqueStrings(triggers.flatMap((t) => t.branches ?? []))
  const declaredTags = uniqueStrings(triggers.flatMap((t) => t.tags ?? []))
  const declaredPaths = uniqueStrings(triggers.flatMap((t) => t.paths ?? []))
  const workflowRunSources = uniqueStrings(
    triggers.filter((t) => t.event === 'workflow_run').flatMap((t) => t.workflows ?? [])
  )

  const jobs = []
  const calls = []
  const extra = parseJobDetails(parsed.jobs, parsed.concurrency)
  const detailById = new Map(extra.details.map((d) => [d.id, d]))
  if (parsed.jobs && typeof parsed.jobs === 'object' && !Array.isArray(parsed.jobs)) {
    for (const [jobId, jobDef] of Object.entries(parsed.jobs)) {
      const id = String(jobId).trim()
      if (!id) continue
      const obj = jobDef && typeof jobDef === 'object' && !Array.isArray(jobDef) ? jobDef : {}
      const jobName = typeof obj.name === 'string' && obj.name.trim() ? obj.name.trim() : id
      const needs = asStringArray(obj.needs)
      const uses = typeof obj.uses === 'string' && obj.uses.trim() ? obj.uses.trim() : null
      jobs.push({ ...detailById.get(id), id, name: jobName, needs, uses })
      if (uses) {
        const call = normalizeLocalWorkflowCall(uses)
        if (call?.local && call.path) {
          calls.push({ job_id: id, path: call.path, raw_uses: call.raw_uses })
        }
      }
    }
  }

  const isReusable = triggers.some((t) => t.event === 'workflow_call')
  const reusableOnly = triggers.length > 0 && triggers.every((t) => t.event === 'workflow_call')

  return {
    ...base,
    name,
    triggers,
    declared_branches: declaredBranches,
    declared_tags: declaredTags,
    declared_paths: declaredPaths,
    calls,
    workflow_run_sources: workflowRunSources,
    jobs,
    remote_calls: extra.remoteCalls,
    dispatches: extra.dispatches,
    concurrency: extra.concurrency,
    is_reusable: isReusable,
    reusable_only: reusableOnly,
    parse_error: null,
  }
}

function readJsonSafe(filePath, fallback) {
  if (!filePath || !existsSync(filePath)) return fallback
  try {
    const parsed = JSON.parse(readFileSync(filePath, 'utf8'))
    return parsed && typeof parsed === 'object' ? parsed : fallback
  } catch {
    return fallback
  }
}

function writeJsonAtomic(filePath, value) {
  mkdirSync(path.dirname(filePath), { recursive: true })
  const tmp = `${filePath}.${process.pid}.tmp`
  writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, 'utf8')
  renameSync(tmp, filePath)
}

function encodeContentPath(filePath) {
  return String(filePath).split('/').map((seg) => encodeURIComponent(seg)).join('/')
}

async function fetchRawWorkflowText(client, fullName, filePath, ref) {
  const apiPath = `/repos/${fullName}/contents/${encodeContentPath(filePath)}?ref=${encodeURIComponent(ref)}`
  const res = await client.request(apiPath, {
    accept: 'application/vnd.github.raw+json',
    allow404: true,
  })
  if (res === null) return null
  const contentType = (res.headers.get('content-type') || '').toLowerCase()
  const text = await res.text()
  if (contentType.includes('application/json')) {
    try {
      const parsed = JSON.parse(text)
      if (parsed && typeof parsed === 'object' && typeof parsed.content === 'string') {
        return parsed.encoding === 'base64'
          ? Buffer.from(parsed.content.replace(/\s+/g, ''), 'base64').toString('utf8')
          : parsed.content
      }
    } catch {
      // Fall through to raw text.
    }
  }
  return text
}

/**
 * Single non-retrying fetch for optional branch protection + GitHub Rulesets required status checks.
 * Returns string[] when at least one endpoint is readable, or null when both fail (403/404/network);
 * propagates RateLimitError on 429 / exhausted quota.
 */
async function fetchOptionalJson(client, fullName, url, label) {
  let res
  try {
    res = await fetch(url, { headers: client.headers('application/vnd.github+json') })
  } catch {
    return { ok: false, status: 0, body: null }
  }
  if (res.status === 429 || (res.status === 403 && res.headers.get('x-ratelimit-remaining') === '0')) {
    throw new RateLimitError(`Rate limit hit fetching ${label} for ${fullName}`)
  }
  if (!res.ok) return { ok: false, status: res.status, body: null }
  try {
    return { ok: true, status: res.status, body: await res.json() }
  } catch {
    return { ok: false, status: res.status, body: null }
  }
}

function extractRulesetRequiredChecks(rules) {
  if (!Array.isArray(rules)) return []
  const found = []
  for (const rule of rules) {
    if (!rule || typeof rule !== 'object' || rule.type !== 'required_status_checks') continue
    const list = rule.parameters?.required_status_checks
    if (!Array.isArray(list)) continue
    for (const item of list) {
      const ctx = typeof item === 'string' ? item : (item && typeof item === 'object' ? item.context : '')
      if (typeof ctx === 'string' && ctx.trim()) found.push(ctx.trim())
    }
  }
  return uniqueStrings(found)
}

async function fetchRequiredStatusChecks(client, fullName, branch, prev = {}) {
  const encodedBranch = encodeURIComponent(branch)
  const protUrl = `${client.apiBase}/repos/${fullName}/branches/${encodedBranch}/protection/required_status_checks`
  const rulesUrl = `${client.apiBase}/repos/${fullName}/rules/branches/${encodedBranch}`

  const protRes = await fetchOptionalJson(client, fullName, protUrl, 'required status checks')
  const rulesRes = await fetchOptionalJson(client, fullName, rulesUrl, 'branch rulesets')

  const hasPrevSources = Boolean(prev?.required_checks_sources && typeof prev.required_checks_sources === 'object')
  const prevProtection = hasPrevSources
    ? asStringArray(prev.required_checks_sources.protection)
    : asStringArray(prev?.required_checks)
  const prevRulesets = hasPrevSources
    ? asStringArray(prev.required_checks_sources.rulesets)
    : []

  let nextProtection = prevProtection
  if (protRes.ok && protRes.body && typeof protRes.body === 'object') {
    const contexts = asStringArray(protRes.body.contexts)
    const checks = Array.isArray(protRes.body.checks)
      ? protRes.body.checks.map((c) => (c && typeof c === 'object' ? c.context : ''))
      : []
    nextProtection = uniqueStrings([...contexts, ...checks])
  } else if (protRes.status === 404 && hasPrevSources) {
    nextProtection = []
  }

  let nextRulesets = prevRulesets
  if (rulesRes.ok) {
    nextRulesets = extractRulesetRequiredChecks(rulesRes.body)
  } else if (rulesRes.status === 404 && hasPrevSources) {
    nextRulesets = []
  }

  if (!protRes.ok && !rulesRes.ok) {
    return {
      checks: uniqueStrings([...prevProtection, ...prevRulesets]),
      sources: hasPrevSources ? { protection: prevProtection, rulesets: prevRulesets } : null,
    }
  }

  // If upgrading from a legacy cache (no per-source breakdown) and one source failed non-404,
  // retain the previous combined checks so transient partial errors never drop cached gates.
  const combined = (!hasPrevSources && (!protRes.ok && protRes.status !== 404 || !rulesRes.ok && rulesRes.status !== 404))
    ? uniqueStrings([...prevProtection, ...nextProtection, ...nextRulesets])
    : uniqueStrings([...nextProtection, ...nextRulesets])

  return {
    checks: combined,
    sources: { protection: nextProtection, rulesets: nextRulesets },
  }
}

/**
 * Collects `.github/workflows/*.yml` definitions incrementally by Git blob SHA
 * and persists the result to `<stateDir>/.sync/workflow-defs.json`.
 */
export async function collectWorkflowDefs({
  fullName,
  stateDir,
  client,
  boardConfig = {},
  now = new Date(),
  defaultBranch = null,
}) {
  const defsFile = path.join(stateDir, '.sync', 'workflow-defs.json')
  const prev = readJsonSafe(defsFile, {})
  const prevBlobs =
    prev.schema === WORKFLOW_DEFS_SCHEMA &&
    String(prev.repository || '').toLowerCase() === fullName.toLowerCase() &&
    prev.blobs && typeof prev.blobs === 'object'
      ? prev.blobs
      : {}

  let resolvedDefaultBranch = typeof defaultBranch === 'string' && defaultBranch.trim()
    ? defaultBranch.trim()
    : null
  let htmlUrlBase = `https://github.com/${fullName}`

  if (!resolvedDefaultBranch) {
    const repoMeta = await client.getJson(`/repos/${fullName}`, { allow404: true })
    resolvedDefaultBranch = repoMeta?.default_branch || prev.default_branch || 'main'
    if (typeof repoMeta?.html_url === 'string' && repoMeta.html_url) {
      htmlUrlBase = repoMeta.html_url.replace(/\/+$/, '')
    }
  }

  const configuredRefs = Array.isArray(boardConfig?.branch_lines)
    ? boardConfig.branch_lines
        .map((line) => (line && typeof line === 'object' ? String(line.ref || '').trim() : ''))
        .filter(Boolean)
    : []
  const refs = uniqueStrings([resolvedDefaultBranch, ...configuredRefs]).slice(0, MAX_BRANCH_REFS)

  const nextBlobs = {}
  const defaultFiles = {}
  const branchFiles = {}
  const errors = {}
  let blobsFetched = 0
  let blobsReused = 0

  for (const ref of refs) {
    const targetMap = ref === resolvedDefaultBranch ? defaultFiles : (branchFiles[ref] = {})
    let listing
    try {
      listing = await client.getJson(
        `/repos/${fullName}/contents/.github/workflows?ref=${encodeURIComponent(ref)}`,
        { allow404: true }
      )
    } catch (error) {
      if (error instanceof RateLimitError) throw error
      errors[`list:${ref}`] = String(error?.message ?? error).slice(0, 200)
      // Preserve previous known file mapping for this ref on transient error.
      const fallbackPrev = ref === resolvedDefaultBranch
        ? (prev.files && typeof prev.files === 'object' ? prev.files : {})
        : (prev.branch_files?.[ref] && typeof prev.branch_files[ref] === 'object' ? prev.branch_files[ref] : {})
      for (const [p, meta] of Object.entries(fallbackPrev)) {
        targetMap[p] = meta
        if (meta?.sha && prevBlobs[meta.sha]) {
          nextBlobs[meta.sha] = prevBlobs[meta.sha]
        }
      }
      continue
    }

    if (!Array.isArray(listing)) continue
    const workflowEntries = listing
      .filter((entry) => entry && entry.type === 'file' && typeof entry.path === 'string' && /\.(?:ya?ml)$/i.test(entry.name || entry.path))
      .sort((a, b) => String(a.path).localeCompare(String(b.path), 'en'))

    for (const entry of workflowEntries) {
      const filePath = entry.path
      const sha = typeof entry.sha === 'string' && entry.sha ? entry.sha : null
      const htmlUrl = typeof entry.html_url === 'string' && /^https:\/\//.test(entry.html_url)
        ? entry.html_url
        : `${htmlUrlBase}/blob/${encodeURIComponent(ref)}/${filePath}`

      targetMap[filePath] = { path: filePath, sha, ref, html_url: htmlUrl }

      if (sha && nextBlobs[sha]) {
        continue
      }
      const cached = sha ? prevBlobs[sha] : null
      if (cached && cached.parser_version === PARSER_VERSION) {
        nextBlobs[sha] = { ...cached, path: filePath, sha }
        blobsReused += 1
        continue
      }

      try {
        const rawText = await fetchRawWorkflowText(client, fullName, filePath, ref)
        if (rawText === null) {
          const parsed = {
            ...parseWorkflowYaml('', { path: filePath, sha }),
            parse_error: 'Workflow file not found.',
          }
          if (sha) nextBlobs[sha] = parsed
          else targetMap[filePath].inline = parsed
        } else {
          const parsed = parseWorkflowYaml(rawText, { path: filePath, sha })
          if (sha) nextBlobs[sha] = parsed
          else targetMap[filePath].inline = parsed
          blobsFetched += 1
        }
      } catch (error) {
        if (error instanceof RateLimitError) throw error
        const errParsed = {
          ...parseWorkflowYaml('', { path: filePath, sha }),
          parse_error: `Failed to fetch workflow YAML: ${String(error?.message ?? error).slice(0, 180)}`,
        }
        if (sha) nextBlobs[sha] = errParsed
        else targetMap[filePath].inline = errParsed
        errors[`file:${filePath}`] = errParsed.parse_error
      }
    }
  }

  const requiredResult = await fetchRequiredStatusChecks(client, fullName, resolvedDefaultBranch, prev)
  const requiredChecks = requiredResult.checks

  const output = {
    schema: WORKFLOW_DEFS_SCHEMA,
    parser_version: PARSER_VERSION,
    repository: fullName,
    default_branch: resolvedDefaultBranch,
    collected_at: now.toISOString(),
    required_checks: requiredChecks,
    ...(requiredResult.sources ? { required_checks_sources: requiredResult.sources } : {}),
    files: defaultFiles,
    branch_files: branchFiles,
    blobs: nextBlobs,
    errors,
  }
  writeJsonAtomic(defsFile, output)
  return { output, blobsFetched, blobsReused }
}
