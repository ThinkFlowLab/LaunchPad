/**
 * Job-level details of a GitHub Actions workflow for the public board CI view (#238, design 3.5):
 * runner, timeout, matrix, concurrency, the job `if:` condition in plain words, reusable workflow calls in
 * other repositories and the workflows a step dispatches.
 *
 * Conditions are translated by fixed rules only. The expression is split at top-level `&&`; every part
 * that matches a known pattern becomes one sentence, flow-control functions (`always()`, `failure()`...)
 * are dropped, and anything else is kept as the raw expression rather than guessed.
 */

import { parse as parseYaml } from 'yaml'

const MAX_CONDITIONS = 8
const MAX_RAW_CONDITION = 160
const MAX_CONDITION_TEXT = 80
const MAX_FILTER_PATHS = 30

const EVENT_TEXT = {
  pull_request: 'PR',
  pull_request_target: 'PR（target）',
  push: '推送',
  schedule: '定时',
  workflow_dispatch: '手动',
  workflow_call: '被调用',
  workflow_run: '上游完成',
  merge_group: '合并队列',
  issue_comment: '评论',
  release: '发布',
  repository_dispatch: '外部 API',
  pull_request_review: 'PR 评审',
}

// `left == value` comparisons that read as "<prefix> value".
const FIELD_TEXT = {
  'github.repository': ['仓库是', '仓库不是'],
  'github.repository_owner': ['仓库属于', '仓库不属于'],
  'github.base_ref': ['PR 目标是', 'PR 目标不是'],
  'github.event.pull_request.base.ref': ['PR 目标是', 'PR 目标不是'],
  'github.head_ref': ['PR 来源分支是', 'PR 来源分支不是'],
  'github.actor': ['触发人是', '触发人不是'],
  'github.triggering_actor': ['触发人是', '触发人不是'],
  'github.event.action': ['事件动作是', '事件动作不是'],
  'github.event.label.name': ['加的标签是', '加的标签不是'],
  'github.event.review.state': ['评审结论为', '评审结论不是'],
  'github.event.comment.author_association': ['评论人身份为', '评论人身份不是'],
  'github.event.workflow_run.conclusion': ['上游运行结果为', '上游运行结果不是'],
  'github.event.workflow_run.head_branch': ['上游分支是', '上游分支不是'],
  'github.event.workflow_run.name': ['上游是', '上游不是'],
  'github.workflow': ['流程名是', '流程名不是'],
}

// Boolean event fields: [text when true, text when false].
const BOOLEAN_FIELDS = {
  'github.event.pull_request.draft': ['PR 是草稿', 'PR 不是草稿'],
  'github.event.pull_request.head.repo.fork': ['PR 来自 fork', 'PR 来自本仓（不是 fork）'],
  'github.event.pull_request.merged': ['PR 已合入', 'PR 未合入'],
  'github.event.issue.pull_request': ['评论在 PR 上', '评论在 Issue 上'],
  'github.event.release.draft': ['是草稿发布', '不是草稿发布'],
  'github.event.release.prerelease': ['是预发布', '不是预发布'],
}

const WHO = { comment: '评论人', review: '评审人', issue: 'Issue 作者', pull_request: 'PR 作者', sender: '触发人' }
const TEXT_FIELDS = {
  'head_commit.message': '提交信息', 'comment.body': '评论', 'review.body': '评审内容', 'issue.title': 'Issue 标题', 'pull_request.title': 'PR 标题',
}

// Flow-control status functions decide whether a job runs after a failure; they are not a trigger condition.
const FLOW_CONTROL = new Set(['always()', 'success()', 'failure()', 'cancelled()', '!cancelled()', '!failure()', 'true'])

// Actions that dispatch another workflow and the input naming the target.
const DISPATCH_ACTIONS = {
  'benc-uk/workflow-dispatch': 'workflow',
  'the-actions-org/workflow-dispatch': 'workflow',
  'aurelien-baudet/workflow-dispatch': 'workflow',
  'convictional/trigger-workflow-and-wait': 'workflow_file_name',
  'lasith-kg/dispatch-workflow': 'workflow',
}

function stripExpression(value) {
  let text = String(value ?? '').trim()
  const wrapped = /^\$\{\{([\s\S]*)\}\}$/.exec(text)
  if (wrapped) text = wrapped[1].trim()
  return text.replace(/\s+/g, ' ')
}

/** Splits `expr` at top-level occurrences of `op`, respecting parentheses and quotes. */
function splitTopLevel(expr, op) {
  const parts = []
  let depth = 0
  let quote = null
  let start = 0
  for (let i = 0; i < expr.length; i += 1) {
    const ch = expr[i]
    if (quote) {
      if (ch === quote) quote = null
      continue
    }
    if (ch === "'" || ch === '"') quote = ch
    else if (ch === '(') depth += 1
    else if (ch === ')') depth -= 1
    else if (depth === 0 && expr.startsWith(op, i)) {
      parts.push(expr.slice(start, i).trim())
      start = i + op.length
      i += op.length - 1
    }
  }
  parts.push(expr.slice(start).trim())
  return parts.filter(Boolean)
}

/** Removes parentheses that wrap the whole expression. */
function unwrap(expr) {
  let text = expr.trim()
  while (text.startsWith('(') && text.endsWith(')')) {
    let depth = 0
    let closesEarly = false
    for (let i = 0; i < text.length - 1; i += 1) {
      if (text[i] === '(') depth += 1
      else if (text[i] === ')') depth -= 1
      if (depth === 0) {
        closesEarly = true
        break
      }
    }
    if (closesEarly) break
    text = text.slice(1, -1).trim()
  }
  return text
}

function literal(value) {
  const text = String(value ?? '').trim()
  const quoted = /^'(.*)'$/.exec(text) || /^"(.*)"$/.exec(text)
  if (quoted) return quoted[1]
  if (/^(true|false|null|-?\d+(\.\d+)?)$/.test(text)) return text
  return null
}

function eventText(name) {
  return EVENT_TEXT[name] || name
}

function refText(value) {
  return String(value).replace(/^refs\/heads\//, '').replace(/^refs\/tags\//, 'tag ')
}

/**
 * Translates one comparison or call; `ctx` resolves `needs.<job>.outputs.*`. Returns null when the
 * pattern is unknown.
 */
function translateAtom(atom, ctx) {
  let text = unwrap(atom)
  let negated = false
  if (text.startsWith('!') && !text.startsWith('!=')) {
    const inner = text.slice(1).trim()
    // `!(a == b)` or `!x`: a negated comparison flips its operator below.
    if ((inner.startsWith('(') && unwrap(inner) !== inner) || !/\s|==|!=/.test(inner.replace(/\([^()]*\)/g, ''))) {
      negated = true
      text = unwrap(inner)
    }
  }

  // Comparisons: `<left> == <right>` / `<left> != <right>`, either side may be the literal.
  const cmp = /^([^=!<>]+?)\s*(==|!=)\s*(.+)$/.exec(text)
  if (cmp) {
    let [, left, op, right] = cmp
    left = left.trim()
    right = right.trim()
    if (literal(left) !== null && literal(right) === null) [left, right] = [right, left]
    const value = literal(right)
    const eq = (op === '==') !== negated
    const fromThisRepo = new Set(['github.repository', 'github.event.pull_request.head.repo.full_name'])
    if (fromThisRepo.has(left) && fromThisRepo.has(right) && left !== right) {
      return eq ? 'PR 来自本仓（不是 fork）' : 'PR 来自 fork'
    }
    if (value === null) return needsOnly(text, ctx)
    if (left === 'github.ref' || left === 'github.ref_name') return `${eq ? '在' : '不在'} ${refText(value)} 上`
    const simple = FIELD_TEXT[left]
    if (simple) return `${eq ? simple[0] : simple[1]} ${left === 'github.ref' ? refText(value) : value}`
    if (left === 'github.event_name') return eq ? `${eventText(value)}触发时` : `不是${eventText(value)}触发时`
    if (left === 'github.event.workflow_run.event') return eq ? `上游由${eventText(value)}触发` : `上游不是${eventText(value)}触发`
    if (left === 'github.event.workflow_run.path') {
      const file = value.split('/').pop()
      return eq ? `上游是 ${file}` : `上游不是 ${file}`
    }
    if (left === 'github.run_attempt') {
      return (value === '1') === eq ? '首次运行（不是重跑）' : '重跑时'
    }
    if (left === 'github.ref_type') {
      const tag = (value === 'tag') === eq
      return tag ? '推送 tag 时' : '推送分支时'
    }
    const flag = BOOLEAN_FIELDS[left]
    if (flag && (value === 'true' || value === 'false')) return (value === 'true') === eq ? flag[0] : flag[1]
    let m = /^github\.event\.(comment|review|issue|pull_request|sender)(?:\.user)?\.type$/.exec(left)
    if (m) {
      const bot = (value === 'Bot') === eq
      return `${WHO[m[1]]}${bot ? '是' : '不是'}机器人`
    }
    m = /^github\.event\.(comment|review|issue|pull_request|sender)(?:\.user)?\.login$/.exec(left)
    if (m) return `${WHO[m[1]]}${eq ? '是' : '不是'} ${value}`
    m = /^vars\.([A-Za-z_][\w]*)$/.exec(left)
    if (m) {
      if (value === '' && !eq) return `已设置仓库变量 ${m[1]}`
      if (value === '' && eq) return `未设置仓库变量 ${m[1]}`
      if (value === 'true') return eq ? `仓库变量 ${m[1]} 打开` : `仓库变量 ${m[1]} 未打开`
      if (value === 'false') return eq ? `仓库变量 ${m[1]} 关闭` : `仓库变量 ${m[1]} 没有关闭`
      return eq ? `仓库变量 ${m[1]} = ${value}` : `仓库变量 ${m[1]} ≠ ${value}`
    }
    m = /^(?:github\.event\.)?inputs\.([\w-]+)$/.exec(left)
    if (m && value === '') return eq ? `未填输入 ${m[1]}` : `填了输入 ${m[1]}`
    if (m && (value === 'true' || value === 'false')) return (value === 'true') === eq ? `输入 ${m[1]} 已勾选` : `输入 ${m[1]} 未勾选`
    if (m) return eq ? `输入 ${m[1]} = ${value}` : `输入 ${m[1]} ≠ ${value}`
    m = /^needs\.([\w-]+)\.outputs\.([\w-]+)$/.exec(left)
    if (m) return needsText(m[1], m[2], eq === (value !== 'false' && value !== ''), ctx)
    m = /^needs\.([\w-]+)\.result$/.exec(left)
    if (m) return eq ? `Job ${jobName(m[1], ctx)} 结果为 ${value}` : `Job ${jobName(m[1], ctx)} 结果不是 ${value}`
    return needsOnly(text, ctx)
  }

  // Calls and bare references.
  const str = `('[^']*'|"[^"]*")`
  let m = new RegExp(`^contains\\(\\s*github\\.event\\.(pull_request|issue)\\.labels\\.\\*\\.name\\s*,\\s*${str}\\s*\\)$`).exec(text)
  if (m) {
    const who = m[1] === 'issue' ? 'Issue' : 'PR'
    return `${who} ${negated ? '没有' : '带'}标签 ${literal(m[2])}`
  }
  m = new RegExp(`^(contains|startsWith)\\(\\s*github\\.event\\.(head_commit\\.message|comment\\.body|review\\.body|issue\\.title|pull_request\\.title)\\s*,\\s*${str}\\s*\\)$`).exec(text)
  if (m) {
    const what = TEXT_FIELDS[m[2]]
    const how = m[1] === 'contains' ? (negated ? '不含' : '含') : (negated ? '不以' : '以')
    return `${what}${how} ${literal(m[3])}${m[1] === 'startsWith' ? ' 开头' : ''}`
  }
  m = new RegExp(`^contains\\(\\s*fromJSON\\(\\s*${str}\\s*\\)\\s*,\\s*github\\.event_name\\s*\\)$`, 'i').exec(text)
  if (m) {
    try {
      const events = JSON.parse(literal(m[1]))
      if (Array.isArray(events)) {
        const joined = events.map((e) => eventText(String(e))).join('/')
        return negated ? `不是${joined}触发时` : `${joined}触发时`
      }
    } catch {
      return null
    }
  }
  m = new RegExp(`^startsWith\\(\\s*github\\.event_name\\s*,\\s*${str}\\s*\\)$`).exec(text)
  if (m && literal(m[1]) === 'pull_request') return negated ? '不是 PR 类事件触发时' : 'PR 类事件触发时'
  m = new RegExp(`^startsWith\\(\\s*github\\.(ref|ref_name|head_ref)\\s*,\\s*${str}\\s*\\)$`).exec(text)
  if (m) {
    const prefix = literal(m[2])
    if (m[1] === 'ref' && prefix.startsWith('refs/tags/')) {
      const rest = prefix.slice('refs/tags/'.length)
      return `${negated ? '不是' : ''}推送 tag${rest ? ` ${rest}*` : ''} 时`
    }
    const what = m[1] === 'head_ref' ? 'PR 来源分支' : '分支'
    return `${what}${negated ? '不以' : '以'} ${refText(prefix)} 开头`
  }
  m = new RegExp(`^endsWith\\(\\s*github\\.(actor|triggering_actor|event\\.comment\\.user\\.login|event\\.sender\\.login)\\s*,\\s*${str}\\s*\\)$`).exec(text)
  if (m && literal(m[2]) === '[bot]') {
    const who = m[1].includes('comment') ? '评论人' : '触发人'
    return `${who}${negated ? '不是' : '是'}机器人`
  }
  const flag = BOOLEAN_FIELDS[text]
  if (flag) return negated ? flag[1] : flag[0]
  m = /^vars\.([A-Za-z_][\w]*)$/.exec(text)
  if (m) return negated ? `仓库变量 ${m[1]} 未设置` : `仓库变量 ${m[1]} 打开`
  m = /^(?:github\.event\.)?inputs\.([\w-]+)$/.exec(text)
  if (m) return negated ? `输入 ${m[1]} 未勾选` : `输入 ${m[1]} 已勾选`
  m = /^(?:fromJSON\(\s*)?needs\.([\w-]+)\.outputs\.([\w-]+)(?:\s*\))?$/i.exec(text)
  if (m) return needsText(m[1], m[2], !negated, ctx)
  return needsOnly(text, ctx)
}

/**
 * An expression whose only context values are outputs of one earlier job (`fromJSON(needs.x.outputs.y)[...]`,
 * two outputs compared...): the job decides, whatever the exact formula.
 */
function needsOnly(text, ctx) {
  const contexts = text.replace(/'[^']*'|"[^"]*"/g, '').match(/\b(github|vars|inputs|matrix|env|secrets|steps|needs|runner|job|strategy)\.[\w.*-]+/g) || []
  if (!contexts.length || !contexts.every((c) => c.startsWith('needs.'))) return null
  const refs = contexts.map((c) => /^needs\.([\w-]+)\.outputs\.([\w-]+)/.exec(c))
  if (!refs.every(Boolean) || new Set(refs.map((r) => r[1])).size !== 1) return null
  const keys = [...new Set(refs.map((r) => r[2]))]
  return `由 Job ${jobName(refs[0][1], ctx)} 的判断结果（${keys.join('、')}）决定`
}

function jobName(id, ctx) {
  const name = ctx.jobs.get(id)?.name
  return name && !name.includes('${{') ? name : id
}

/** `needs.<job>.outputs.<key>`: changed paths when the job runs dorny/paths-filter, a script otherwise. */
function needsText(jobId, key, positive, ctx) {
  const job = ctx.jobs.get(jobId)
  const paths = job?.paths_filter?.[key]
  const name = jobName(jobId, ctx)
  if (paths?.length) {
    const shown = paths.length <= 2 ? paths.join('、') : `${paths[0]} 等 ${paths.length} 类路径`
    const sep = /[\u4e00-\u9fff]$/.test(shown) ? '' : ' '
    return `${positive ? '改动' : '没改动'} ${shown}${sep}时（Job ${name} 判断）`
  }
  return `由 Job ${name} 的判断结果（${key}）决定`
}

function isFlowControl(expr) {
  return FLOW_CONTROL.has(unwrap(expr).replace(/\s+/g, ''))
}

/** Plain words for a whole expression, or null when any part is unknown. `||` binds looser than `&&`. */
function translateExpr(expr, ctx) {
  const group = (part) => {
    const text = translateExpr(part, ctx)
    // A nested and/or keeps its grouping, otherwise "A 且 B 或 C" would be ambiguous.
    return text && splitTopLevel(unwrap(part), '||').length + splitTopLevel(unwrap(part), '&&').length > 2 ? `（${text}）` : text
  }
  const alternatives = splitTopLevel(unwrap(expr), '||')
  if (alternatives.length > 1) {
    // `always() || x` keeps the job running after failures; dropping that side would change the meaning.
    if (alternatives.some(isFlowControl)) return null
    const texts = alternatives.map(group)
    return texts.every(Boolean) ? [...new Set(texts)].join(' 或 ') : null
  }
  const conjuncts = splitTopLevel(unwrap(expr), '&&').filter((c) => !isFlowControl(c))
  if (conjuncts.length > 1) {
    const texts = conjuncts.map(group)
    return texts.every(Boolean) ? texts.join(' 且 ') : null
  }
  return conjuncts.length ? translateAtom(conjuncts[0], ctx) : null
}

/** Spaces between Chinese and Latin text ("不是PR触发时" -> "不是 PR 触发时"). */
function spaceZh(text) {
  return text
    .replace(/([\u4e00-\u9fff])([A-Za-z0-9])/g, '$1 $2')
    .replace(/([A-Za-z0-9\]])([\u4e00-\u9fff])/g, '$1 $2')
}

/** One condition of a job as [{text, raw}]: one entry per top-level `&&` part, text null when no rule matched. */
export function translateCondition(rawIf, ctx) {
  if (rawIf === undefined || rawIf === null || rawIf === '') return []
  if (typeof rawIf === 'boolean') return rawIf ? [] : [{ text: '已关闭（if: false）', raw: 'false' }]
  const expr = unwrap(stripExpression(rawIf))
  if (!expr) return []
  const parts = splitTopLevel(expr, '||').length > 1 ? [expr] : splitTopLevel(expr, '&&')
  const out = []
  for (const part of parts) {
    if (isFlowControl(part)) continue
    const text = translateExpr(part, ctx)
    // A sentence longer than the expression helps nobody: long translations fall back to the raw form.
    out.push({ text: text && text.length <= MAX_CONDITION_TEXT ? spaceZh(text) : null, raw: unwrap(part).slice(0, MAX_RAW_CONDITION) })
    if (out.length >= MAX_CONDITIONS) break
  }
  return out
}

function runsOnText(value) {
  if (typeof value === 'string') return value.trim() || null
  if (Array.isArray(value)) return value.map((v) => String(v)).join(' · ')
  if (value && typeof value === 'object') {
    const parts = []
    if (value.group) parts.push(`runner 组 ${value.group}`)
    const labels = Array.isArray(value.labels) ? value.labels : (value.labels ? [value.labels] : [])
    parts.push(...labels.map((v) => String(v)))
    return parts.join(' · ') || null
  }
  return null
}

function concurrencyOf(value) {
  if (typeof value === 'string' && value.trim()) return { group: value.trim(), cancel_in_progress: false }
  if (value && typeof value === 'object' && !Array.isArray(value) && value.group != null) {
    const cancel = value['cancel-in-progress']
    return {
      group: String(value.group),
      cancel_in_progress: typeof cancel === 'boolean' ? cancel : (cancel == null ? false : String(cancel)),
    }
  }
  return null
}

function matrixOf(strategy) {
  if (!strategy || typeof strategy !== 'object') return null
  const matrix = strategy.matrix
  const maxParallel = strategy['max-parallel'] ?? null
  if (typeof matrix === 'string') return { size: null, keys: [], max_parallel: maxParallel, expression: stripExpression(matrix) }
  if (!matrix || typeof matrix !== 'object' || Array.isArray(matrix)) return null
  const keys = Object.keys(matrix).filter((k) => k !== 'include' && k !== 'exclude')
  let size = keys.length ? 1 : 0
  for (const k of keys) {
    if (Array.isArray(matrix[k])) size *= matrix[k].length
    else size = null
    if (size === null) break
  }
  if (size !== null) {
    const exclude = Array.isArray(matrix.exclude) ? matrix.exclude.length : 0
    const include = Array.isArray(matrix.include) ? matrix.include.length : 0
    size = Math.max(0, size - exclude) + (keys.length ? 0 : include)
  }
  return { size, keys, max_parallel: maxParallel }
}

/** Output name -> paths of a job whose outputs come from a dorny/paths-filter step with inline filters. */
function pathsFilterOf(job) {
  const steps = Array.isArray(job.steps) ? job.steps : []
  const filters = {}
  for (const step of steps) {
    if (!step || typeof step !== 'object' || typeof step.uses !== 'string') continue
    if (!/^dorny\/paths-filter@/i.test(step.uses.trim()) || !step.id) continue
    let spec = step.with?.filters
    if (typeof spec === 'string') {
      try {
        spec = parseYaml(spec)
      } catch {
        spec = null
      }
    }
    if (!spec || typeof spec !== 'object' || Array.isArray(spec)) continue
    for (const [name, value] of Object.entries(spec)) {
      const list = (Array.isArray(value) ? value : [value])
        .flatMap((v) => (v && typeof v === 'object' ? Object.values(v).flat() : [v]))
        .filter((v) => typeof v === 'string' && v.trim())
        .map((v) => v.trim())
      if (list.length) filters[`${step.id}.${name}`] = list.slice(0, MAX_FILTER_PATHS)
    }
  }
  if (!Object.keys(filters).length) return null
  const out = {}
  const outputs = job.outputs && typeof job.outputs === 'object' ? job.outputs : {}
  for (const [name, expr] of Object.entries(outputs)) {
    const m = /steps\.([\w-]+)\.outputs\.([\w-]+)/.exec(String(expr ?? ''))
    if (m && filters[`${m[1]}.${m[2]}`]) out[name] = filters[`${m[1]}.${m[2]}`]
  }
  return Object.keys(out).length ? out : null
}

// Expressions that name the current repository: a dispatch through them stays in this repository.
const SAME_REPO_RE = /github\.repository\b|GITHUB_REPOSITORY|github\.event\.repository\.name|github\.repository_owner/

// `gh workflow run` flags that take a value.
const GH_VALUE_FLAGS = new Set(['-R', '--repo', '-r', '--ref', '-f', '--raw-field', '-F', '--field', '--json'])

function ghWorkflowRuns(line) {
  const out = []
  for (const m of line.matchAll(/\bgh\s+workflow\s+run\b([^;|&\n]*)/g)) {
    const tokens = (m[1].match(/\$\{\{[^}]*\}\}|'[^']*'|"[^"]*"|\S+/g) || []).map((t) => t.replace(/^['"]|['"]$/g, ''))
    let target = null
    let repo = null
    for (let i = 0; i < tokens.length; i += 1) {
      const tok = tokens[i]
      const [flag, inline] = tok.split(/=(.*)/s)
      if (GH_VALUE_FLAGS.has(flag)) {
        const value = inline !== undefined ? inline : tokens[(i += 1)]
        if (flag === '-R' || flag === '--repo') repo = value ?? null
      } else if (!tok.startsWith('-') && target === null) {
        target = tok
      }
    }
    if (target) out.push({ target, repo })
  }
  return out
}

function cleanTarget(raw) {
  const text = String(raw ?? '').trim().replace(/^['"]|['"]$/g, '')
  if (!text || /[$`{}]/.test(text)) return null
  return text
}

/** Workflows a job dispatches from its steps: `gh workflow run`, REST dispatches, github-script, actions. */
function dispatchesOf(jobId, job) {
  const out = []
  const add = (target, via, repo = null) => {
    const clean = cleanTarget(target)
    if (!clean) return
    const otherRepo = repo && !SAME_REPO_RE.test(repo) ? repo : null
    const cleanRepo = otherRepo ? cleanTarget(otherRepo) : null
    // Another repository named through variables cannot be resolved and is never linked.
    if (otherRepo && !cleanRepo) return
    if (!out.some((d) => d.target === clean && d.repo === cleanRepo)) {
      out.push({ job_id: jobId, target: clean, via, ...(cleanRepo ? { repo: cleanRepo } : {}) })
    }
  }
  for (const step of Array.isArray(job.steps) ? job.steps : []) {
    if (!step || typeof step !== 'object') continue
    if (typeof step.run === 'string') {
      for (const line of step.run.replace(/\\\n/g, ' ').split('\n')) {
        for (const { target, repo } of ghWorkflowRuns(line)) add(target, 'gh', repo)
        for (const m of line.matchAll(/repos\/(\$\{\{[^}]*\}\}|[^\s'"]+?)\/actions\/workflows\/([^/\s'"]+)\/dispatches/g)) {
          add(m[2], 'api', m[1])
        }
      }
    }
    if (typeof step.uses !== 'string') continue
    const action = step.uses.trim().split('@')[0].toLowerCase()
    const inputs = step.with && typeof step.with === 'object' ? step.with : {}
    if (action === 'actions/github-script' && typeof inputs.script === 'string') {
      for (const m of inputs.script.matchAll(/createWorkflowDispatch\s*\(\s*\{([\s\S]*?)\}\s*\)/g)) {
        const body = m[1]
        const target = /workflow_id\s*:\s*(['"`])([^'"`]+)\1/.exec(body)?.[2]
        // `context.repo` spreads or variables mean this repository; only literal owner + repo name another one.
        const owner = /\bowner\s*:\s*(['"`])([^'"`]+)\1/.exec(body)?.[2]
        const repo = /\brepo\s*:\s*(['"`])([^'"`]+)\1/.exec(body)?.[2]
        add(target, 'github-script', owner && repo ? `${owner}/${repo}` : null)
      }
    } else if (Object.hasOwn(DISPATCH_ACTIONS, action)) {
      const owner = typeof inputs.owner === 'string' ? inputs.owner : null
      const repo = typeof inputs.repo === 'string' ? inputs.repo : null
      add(inputs[DISPATCH_ACTIONS[action]], 'action', owner && repo ? `${owner}/${repo}` : (repo && repo.includes('/') ? repo : null))
    }
  }
  return out
}

/** `org/repo/.github/workflows/x.yml@ref` -> {repo, path, ref}. */
export function remoteWorkflowCall(uses) {
  const m = /^([\w.-]+\/[\w.-]+)\/(\.github\/workflows\/[^@\s]+\.ya?ml)@(\S+)$/i.exec(String(uses ?? '').trim())
  return m ? { repo: m[1], path: m[2], ref: m[3] } : null
}

/**
 * Details of every job plus workflow-level concurrency, remote calls and dispatches.
 * `parsedJobs` is the raw `jobs:` mapping of the workflow.
 */
export function parseJobDetails(parsedJobs, workflowConcurrency) {
  const entries = parsedJobs && typeof parsedJobs === 'object' && !Array.isArray(parsedJobs) ? Object.entries(parsedJobs) : []
  const raw = new Map()
  for (const [jobId, jobDef] of entries) {
    const id = String(jobId).trim()
    if (!id) continue
    raw.set(id, jobDef && typeof jobDef === 'object' && !Array.isArray(jobDef) ? jobDef : {})
  }
  // First pass: names and change-detection outputs, which conditions of later jobs refer to.
  const ctx = { jobs: new Map() }
  for (const [id, job] of raw) {
    const name = typeof job.name === 'string' && job.name.trim() ? job.name.trim() : id
    ctx.jobs.set(id, { name, paths_filter: pathsFilterOf(job) })
  }
  const details = []
  const remoteCalls = []
  const dispatches = []
  for (const [id, job] of raw) {
    const info = ctx.jobs.get(id)
    const detail = { id }
    const runsOn = runsOnText(job['runs-on'])
    if (runsOn) detail.runs_on = runsOn
    if (job.if !== undefined && job.if !== null && job.if !== '') {
      detail.if = typeof job.if === 'string' ? stripExpression(job.if).slice(0, MAX_RAW_CONDITION) : String(job.if)
      const conditions = translateCondition(job.if, ctx)
      if (conditions.length) detail.conditions = conditions
    }
    if (job['timeout-minutes'] != null) {
      const t = job['timeout-minutes']
      detail.timeout_minutes = typeof t === 'number' ? t : stripExpression(t)
    }
    const matrix = matrixOf(job.strategy)
    if (matrix) detail.matrix = matrix
    const concurrency = concurrencyOf(job.concurrency)
    if (concurrency) detail.concurrency = concurrency
    if (info.paths_filter) detail.paths_filter = info.paths_filter
    if (typeof job.environment === 'string') detail.environment = job.environment
    else if (job.environment && typeof job.environment === 'object' && job.environment.name) detail.environment = String(job.environment.name)
    if (typeof job.uses === 'string') {
      const remote = remoteWorkflowCall(job.uses)
      if (remote) remoteCalls.push({ job_id: id, ...remote, raw_uses: job.uses.trim() })
    }
    dispatches.push(...dispatchesOf(id, job))
    details.push(detail)
  }
  return { details, remoteCalls, dispatches, concurrency: concurrencyOf(workflowConcurrency) }
}
