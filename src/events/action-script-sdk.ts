import type { Json } from '../core/security.js';
import type { GithubPermissionGrant } from '../projects/permission-grant.js';

/**
 * Single source of truth for the QuickJS WASM deterministic automation script SDK contract (#423).
 * Shared across `GET /api/events/automation-script-sdk`, management query `describe_automation_script_sdk`,
 * Agent API v1, assistant prompts, Web Console, and script fallback `dev` tasks.
 */
export const AUTOMATION_SCRIPT_SDK_VERSION = '1' as const;

export const AUTOMATION_SCRIPT_LIMITS = {
  max_script_bytes: 32 * 1024,
  memory_limit_bytes: 16 * 1024 * 1024,
  max_stack_bytes: 512 * 1024,
  max_cpu_ms: 500,
  max_wall_ms: 30_000,
  max_github_reads: 20,
  max_writes: 5,
  max_logs: 50,
  max_log_message_chars: 500,
  max_event_bytes: 128 * 1024,
  max_read_response_bytes: 256 * 1024,
  max_reason_chars: 1_000,
  max_data_bytes: 32 * 1024,
  max_hints_bytes: 8 * 1024,
  max_dry_run_events: 50,
  dry_run_total_budget_ms: 25_000,
} as const;

export const AUTOMATION_SCRIPT_OUTCOMES = ['done', 'skip', 'escalate'] as const;
export type AutomationScriptOutcome = (typeof AUTOMATION_SCRIPT_OUTCOMES)[number];
export const AUTOMATION_SCRIPT_OUTCOME_SET: ReadonlySet<string> = new Set(AUTOMATION_SCRIPT_OUTCOMES);

export type AutomationScriptErrorCode =
  | 'syntax_error'
  | 'script_too_large'
  | 'forbidden_api'
  | 'missing_run_function'
  | 'event_too_large'
  | 'timeout'
  | 'wall_timeout'
  | 'memory_limit'
  | 'runtime_error'
  | 'invalid_return'
  | 'unresolved_promise'
  | 'unhandled_api_error'
  | 'read_limit_exceeded'
  | 'write_limit_exceeded'
  | 'sandbox_error';

export type AutomationScriptLogLevel = 'debug' | 'info' | 'warn' | 'error';

export interface AutomationScriptLogEntry {
  level: AutomationScriptLogLevel;
  message: string;
  meta?: Json;
}

export interface AutomationScriptPlannedWrite {
  kind: 'github.write' | 'workflow.dispatch' | 'board.write';
  allowed: boolean;
  error?: string;
  detail?: string;
  method?: string;
  path?: string;
  key?: string;
  workflow?: string;
  ref?: string;
  rule_id?: string;
  needed_tier?: string;
  body_preview?: Json;
}

export interface AutomationScriptRuleContext {
  id: string;
  name: string;
  revision: number;
  script_revision: number;
  dry_run: boolean;
  project_id: string;
  repository: string;
  permissions: GithubPermissionGrant;
}

export interface AutomationScriptValidation {
  valid: boolean;
  bytes: number;
  error_code?: AutomationScriptErrorCode;
  reason?: string;
  line?: number | null;
  column?: number | null;
  forbidden_apis?: Array<{ api: string; line: number }>;
}

export interface AutomationScriptRunResult {
  ok: boolean;
  outcome: AutomationScriptOutcome | 'error';
  summary?: string;
  reason?: string;
  data?: Json;
  hints?: Json;
  error_code?: AutomationScriptErrorCode;
  line?: number | null;
  column?: number | null;
  stack?: string | null;
  fingerprint?: string | null;
  duration_ms: number;
  logs: AutomationScriptLogEntry[];
  reads_count: number;
  writes_count: number;
  planned_writes: AutomationScriptPlannedWrite[];
}

export const FORBIDDEN_SCRIPT_APIS = [
  'fetch',
  'XMLHttpRequest',
  'WebSocket',
  'setTimeout',
  'setInterval',
  'setImmediate',
  'clearTimeout',
  'clearInterval',
  'process',
  'require',
  'Buffer',
  'eval',
  'Function',
  'import()',
  'Deno',
  'Bun',
] as const;

const FORBIDDEN_IDENTIFIERS = [
  'fetch',
  'XMLHttpRequest',
  'WebSocket',
  'setTimeout',
  'setInterval',
  'setImmediate',
  'clearTimeout',
  'clearInterval',
  'process',
  'require',
  'Buffer',
  'eval',
  'Function',
  'Deno',
  'Bun',
] as const;

const FORBIDDEN_IDENTIFIER_SET = new Set<string>(FORBIDDEN_IDENTIFIERS);
const FORBIDDEN_GLOBAL_PROPS = new Set<string>([
  ...FORBIDDEN_IDENTIFIERS,
  'fs',
  'child_process',
  'http',
  'https',
  'net',
  'dgram',
  'worker_threads',
]);

/**
 * Strips comments and string/template literals while preserving line breaks so static API checks
 * report exact 1-indexed source lines without false positives inside strings or comments.
 */
function stripCommentsAndStringsPreservingLines(source: string): string {
  const out: string[] = [];
  let i = 0;
  const len = source.length;
  while (i < len) {
    const ch = source[i]!;
    const next = source[i + 1];
    // Line comment
    if (ch === '/' && next === '/') {
      out.push('  ');
      i += 2;
      while (i < len && source[i] !== '\n') {
        out.push(' ');
        i++;
      }
      continue;
    }
    // Block comment
    if (ch === '/' && next === '*') {
      out.push('  ');
      i += 2;
      while (i < len) {
        if (source[i] === '*' && source[i + 1] === '/') {
          out.push('  ');
          i += 2;
          break;
        }
        out.push(source[i] === '\n' ? '\n' : ' ');
        i++;
      }
      continue;
    }
    // Single or double quoted string
    if (ch === "'" || ch === '"') {
      const quote = ch;
      out.push(' ');
      i++;
      while (i < len) {
        const c = source[i]!;
        if (c === '\\') {
          out.push(' ');
          i++;
          if (i < len) {
            out.push(source[i] === '\n' ? '\n' : ' ');
            i++;
          }
          continue;
        }
        if (c === quote) {
          out.push(' ');
          i++;
          break;
        }
        out.push(c === '\n' ? '\n' : ' ');
        i++;
      }
      continue;
    }
    // Template literal: blank static text, keep `${ ... }` expressions visible for scanning
    if (ch === '`') {
      out.push(' ');
      i++;
      while (i < len) {
        const c = source[i]!;
        if (c === '\\') {
          out.push(' ');
          i++;
          if (i < len) {
            out.push(source[i] === '\n' ? '\n' : ' ');
            i++;
          }
          continue;
        }
        if (c === '`') {
          out.push(' ');
          i++;
          break;
        }
        if (c === '$' && source[i + 1] === '{') {
          out.push('  ');
          i += 2;
          let depth = 1;
          while (i < len && depth > 0) {
            const inner = source[i]!;
            if (inner === '{') depth++;
            else if (inner === '}') depth--;
            if (depth > 0) out.push(inner);
            else out.push(' ');
            i++;
          }
          continue;
        }
        out.push(c === '\n' ? '\n' : ' ');
        i++;
      }
      continue;
    }
    out.push(ch);
    i++;
  }
  return out.join('');
}

/**
 * Static pre-check for forbidden ambient APIs (`fetch`, `process`, `require`, `setTimeout`, `eval`, `Function`,
 * dynamic `import()`, `globalThis.<forbidden>`). Complements QuickJS WASM sandbox isolation.
 */
export function detectForbiddenScriptApis(script: string): Array<{ api: string; line: number }> {
  const cleaned = stripCommentsAndStringsPreservingLines(script);
  const lines = cleaned.split('\n');
  const hits: Array<{ api: string; line: number }> = [];
  const seen = new Set<string>();
  const push = (api: string, line: number) => {
    const key = `${api}:${line}`;
    if (!seen.has(key)) {
      seen.add(key);
      hits.push({ api, line });
    }
  };

  for (let idx = 0; idx < lines.length; idx++) {
    const lineNo = idx + 1;
    const text = lines[idx]!;

    // Dynamic import(...)
    if (/\bimport\s*\(/.test(text)) {
      push('import()', lineNo);
    }

    // globalThis.<prop> or self.<prop>
    const globalPropRe = /\b(?:globalThis|global|self)\s*\.\s*([A-Za-z_$][A-Za-z0-9_$]*)/g;
    let gm: RegExpExecArray | null;
    while ((gm = globalPropRe.exec(text)) !== null) {
      const prop = gm[1]!;
      if (FORBIDDEN_GLOBAL_PROPS.has(prop)) {
        push(`globalThis.${prop}`, lineNo);
      }
    }

    // Standalone forbidden identifiers (skip property access `.foo` and object literal keys `foo:`)
    const identRe = /(\.?)\b([A-Za-z_$][A-Za-z0-9_$]*)\b(\s*:)?/g;
    let m: RegExpExecArray | null;
    while ((m = identRe.exec(text)) !== null) {
      const prefix = m[1] ?? '';
      const ident = m[2]!;
      const colonSuffix = m[3] ?? '';
      if (!FORBIDDEN_IDENTIFIER_SET.has(ident)) continue;
      if (prefix === '.') continue;
      if (colonSuffix) continue;
      push(ident, lineNo);
    }
  }
  return hits;
}

export interface AutomationScriptTemplate {
  id: string;
  title: string;
  description: string;
  recommended_event: string;
  recommended_permissions: GithubPermissionGrant;
  code: string;
}

export const AUTOMATION_SCRIPT_TEMPLATES: readonly AutomationScriptTemplate[] = [
  {
    id: 'pr_gate_auto_merge',
    title: 'Commit Status 绿灯锁 SHA 自动合入 PR（零 LLM，兼容个人 Fork PR）',
    description: '监听 status 事件（如 context = "Gate / Merge" 且 state = "success"），优先通过只读 GraphQL（单仓 GitHub App）与 /search/issues 兜底解析该 SHA 关联的唯一开放非草稿 PR（完整兼容主仓分支 PR 与个人 Fork PR），校验 head SHA 一致后调用受控 PUT /pulls/<N>/merge（按项目自动合并策略与 merge queue 策略执行）。',
    recommended_event: 'status',
    recommended_permissions: {
      github_write_tier: 'merge',
      capabilities: [],
    },
    code: [
      'async function run(event, ctx) {',
      '  const d = event.data || {};',
      '  if (d.state !== "success") {',
      '    return { outcome: "skip", reason: "Commit status state is " + String(d.state || "unknown") + ", not success." };',
      '  }',
      '  const sha = ctx.helpers.str(d.head_sha || d.sha);',
      '  if (!sha) {',
      '    return { outcome: "skip", reason: "Missing commit SHA on status event." };',
      '  }',
      '  const repoFull = ctx.helpers.str(ctx.rule && ctx.rule.repository);',
      '  const slashIdx = repoFull.indexOf("/");',
      '  if (slashIdx <= 0 || slashIdx === repoFull.length - 1) {',
      '    return { outcome: "escalate", reason: "Invalid rule repository name: " + repoFull };',
      '  }',
      '  const owner = repoFull.slice(0, slashIdx);',
      '  const name = repoFull.slice(slashIdx + 1);',
      '',
      '  // REST GET /commits/<sha>/pulls returns [] for unmerged personal Fork PRs.',
      '  // Prefer read-only GraphQL (single-repo GitHub App token) with /search/issues fallback.',
      '  let openPrs = [];',
      '  let needSearchFallback = false;',
      '  const gqlQuery = [',
      '    "query($owner: String!, $name: String!) {",',
      '    "  repository(owner: $owner, name: $name) {",',
      '    "    pullRequests(states: [OPEN], first: 100, orderBy: { field: UPDATED_AT, direction: DESC }) {",',
      '    "      pageInfo { hasNextPage }",',
      '    "      nodes { number state isDraft headRefOid }",',
      '    "    }",',
      '    "  }",',
      '    "}",',
      '  ].join("\\n");',
      '',
      '  const gqlRes = await ctx.github.graphql(gqlQuery, { owner, name });',
      '  if (gqlRes.ok) {',
      '    const prConn = gqlRes.data && gqlRes.data.repository && gqlRes.data.repository.pullRequests;',
      '    const nodes = ctx.helpers.arr(prConn && prConn.nodes);',
      '    openPrs = nodes',
      '      .filter(pr => pr && pr.state === "OPEN" && !pr.isDraft && ctx.helpers.lower(pr.headRefOid) === ctx.helpers.lower(sha))',
      '      .map(pr => ({ number: pr.number, headSha: pr.headRefOid }));',
      '    if (openPrs.length === 0 && prConn && prConn.pageInfo && prConn.pageInfo.hasNextPage) {',
      '      needSearchFallback = true;',
      '    }',
      '  } else if (gqlRes.error === "github_proxy_graphql_forbidden") {',
      '    // bot_account tokens reject GraphQL fail-closed; fall back to repository-scoped /search/issues.',
      '    needSearchFallback = true;',
      '  } else {',
      '    return {',
      '      outcome: "escalate",',
      '      reason: "Failed to query open PRs for commit " + sha.slice(0, 8) + ": " + String(gqlRes.detail || gqlRes.error),',
      '      hints: { sha, status: gqlRes.status, error: gqlRes.error },',
      '    };',
      '  }',
      '',
      '  if (needSearchFallback) {',
      '    const searchQuery = "repo:" + repoFull + " is:pr is:open " + sha;',
      '    const searchRes = await ctx.github.read("GET", "/search/issues?q=" + encodeURIComponent(searchQuery) + "&per_page=10");',
      '    if (!searchRes.ok) {',
      '      return {',
      '        outcome: "escalate",',
      '        reason: "Failed to search open PRs for commit " + sha.slice(0, 8) + ": " + String(searchRes.detail || searchRes.error),',
      '        hints: { sha, status: searchRes.status, error: searchRes.error },',
      '      };',
      '    }',
      '    const items = ctx.helpers.arr(searchRes.data && searchRes.data.items);',
      '    const seen = {};',
      '    for (let i = 0; i < items.length; i++) {',
      '      const item = items[i];',
      '      const num = item && Number(item.number);',
      '      if (!num || seen[num]) continue;',
      '      seen[num] = true;',
      '      const detailRes = await ctx.github.read("GET", "/pulls/" + num);',
      '      if (!detailRes.ok) {',
      '        return { outcome: "escalate", reason: "Failed to read PR #" + num + ": " + String(detailRes.detail || detailRes.error) };',
      '      }',
      '      const detail = detailRes.data || {};',
      '      const headSha = ctx.helpers.str(detail.head && detail.head.sha);',
      '      if (detail.state === "open" && !detail.draft && ctx.helpers.lower(headSha) === ctx.helpers.lower(sha)) {',
      '        openPrs.push({ number: num, headSha });',
      '      }',
      '    }',
      '    if (openPrs.length === 0 && items.length === 0) {',
      '      const prsRes = await ctx.github.read("GET", "/commits/" + sha + "/pulls?per_page=10");',
      '      if (!prsRes.ok) {',
      '        return { outcome: "escalate", reason: "Failed to list PRs for commit " + sha.slice(0, 8) + ": " + String(prsRes.detail || prsRes.error), hints: { sha, status: prsRes.status } };',
      '      }',
      '      openPrs = ctx.helpers.arr(prsRes.data)',
      '        .filter(pr => pr && pr.state === "open" && !pr.draft && ctx.helpers.lower(pr.head && pr.head.sha) === ctx.helpers.lower(sha))',
      '        .map(pr => ({ number: pr.number, headSha: pr.head && pr.head.sha }));',
      '    }',
      '  }',
      '',
      '  if (openPrs.length === 0) {',
      '    return { outcome: "skip", reason: "No open non-draft PR found for commit " + sha.slice(0, 8) + "." };',
      '  }',
      '  if (openPrs.length > 1) {',
      '    return { outcome: "escalate", reason: "Multiple open PRs share commit " + sha.slice(0, 8) + "; needs human or dev inspection.", hints: { pr_numbers: openPrs.map(p => p.number) } };',
      '  }',
      '',
      '  const pr = openPrs[0];',
      '  ctx.log("info", "Merging PR #" + pr.number + " at SHA " + sha.slice(0, 8), { pr_number: pr.number, sha });',
      '  const mergeRes = await ctx.github.write({',
      '    method: "PUT",',
      '    path: "/pulls/" + pr.number + "/merge",',
      '    key: "gate-merge-pr-" + pr.number + "-" + sha,',
      '    body: { sha, merge_method: "squash" },',
      '  });',
      '  if (!mergeRes.ok) {',
      '    if (mergeRes.status === 405 || mergeRes.status === 409) {',
      '      return { outcome: "escalate", reason: "PR #" + pr.number + " is not mergeable (HTTP " + mergeRes.status + "): " + String(mergeRes.detail || mergeRes.error), hints: { pr_number: pr.number, sha, error: mergeRes.error } };',
      '    }',
      '    return { outcome: "escalate", reason: "Merge failed for PR #" + pr.number + ": " + String(mergeRes.detail || mergeRes.error), hints: { pr_number: pr.number, sha, error: mergeRes.error } };',
      '  }',
      '',
      '  return {',
      '    outcome: "done",',
      '    summary: (mergeRes.dry_run ? "[dry-run] Would merge PR #" : "Merged/enqueued PR #") + pr.number + " at " + sha.slice(0, 8),',
      '    data: { pr_number: pr.number, sha, via: mergeRes.data && mergeRes.data.via ? mergeRes.data.via : "merge", dry_run: !!mergeRes.dry_run },',
      '  };',
      '}',
    ].join('\n'),
  },
  {
    id: 'check_run_comment_or_escalate',
    title: 'Check Run 失败回评或升级 dev 排查',
    description: '监听 check_run completed 事件，对已知瞬时检查结论做评论标注，对关键检查失败主动 escalate 到 dev 任务排查。',
    recommended_event: 'check_run',
    recommended_permissions: {
      github_write_tier: 'comment',
      capabilities: [],
    },
    code: [
      'async function run(event, ctx) {',
      '  const d = event.data || {};',
      '  const conclusion = ctx.helpers.lower(d.conclusion || d.check_conclusion);',
      '  if (conclusion === "success" || conclusion === "neutral" || conclusion === "skipped") {',
      '    return { outcome: "skip", reason: "Check " + String(d.check_name || "unknown") + " finished with " + conclusion + "." };',
      '  }',
      '  const prNumber = typeof d.pr_number === "number" ? d.pr_number : null;',
      '  if (!prNumber) {',
      '    return { outcome: "escalate", reason: "Check " + String(d.check_name || "unknown") + " failed (" + conclusion + ") without a linked PR.", hints: { check_name: d.check_name, head_sha: d.head_sha } };',
      '  }',
      '  const commentRes = await ctx.github.write({',
      '    method: "POST",',
      '    path: "/issues/" + prNumber + "/comments",',
      '    key: "check-failed-" + String(d.check_run_id || event.dedup_key),',
      '    body: { body: "Check `" + String(d.check_name || "unknown") + "` finished with `" + conclusion + "`." },',
      '  });',
      '  if (!commentRes.ok) {',
      '    return { outcome: "escalate", reason: "Failed to post check failure comment: " + String(commentRes.detail || commentRes.error) };',
      '  }',
      '  return { outcome: "done", summary: "Posted check failure comment on PR #" + prNumber };',
      '}',
    ].join('\n'),
  },
];

export interface DescribeAutomationScriptSdkOptions {
  include_templates?: boolean;
}

/**
 * Single-source-of-truth contract document for LaunchPad QuickJS deterministic automation scripts.
 * Consumed by HTTP API, Management Assistant, Feishu Group Assistant, Agent API, Web Console, and script fallback `dev` tasks.
 */
export function describeAutomationScriptSdk(options: DescribeAutomationScriptSdkOptions = {}) {
  const includeTemplates = options.include_templates !== false;
  return {
    sdk_version: AUTOMATION_SCRIPT_SDK_VERSION,
    runtime: {
      engine: 'QuickJS-NG WASM (ES2020+) in unprivileged Node.js worker_threads (env: {})',
      isolation: 'Fresh QuickJSRuntime and QuickJSContext per execution; zero host filesystem, network, env, or timers.',
      entry_signature: 'async function run(event, ctx)',
      notes: [
        'Define top-level `async function run(event, ctx)` (or `function run(event, ctx)` / `const run = async (event, ctx) => ...`).',
        '`event` is the deep-frozen CanonicalEventEnvelope (schema_version "1"); inspect available fields via describe_event_schemas.',
        'All host I/O goes strictly through the async `ctx` Host Capability Bridge.',
        'Never ignore `{ ok: false }` results from `ctx.github.read` / `ctx.github.graphql` / `ctx.github.write` / `ctx.workflow.dispatch` / `ctx.board.write`: inspect `res.ok` or `res.error` and explicitly handle, skip, throw, or return `{ outcome: "escalate", reason }`. Unchecked failed API calls are automatically caught as `unhandled_api_error` and routed to the fallback dev task.',
      ],
    },
    limits: { ...AUTOMATION_SCRIPT_LIMITS },
    return_contract: {
      outcomes: [...AUTOMATION_SCRIPT_OUTCOMES],
      schema: {
        oneOf: [
          {
            type: 'object',
            required: ['outcome', 'summary'],
            additionalProperties: false,
            properties: {
              outcome: { const: 'done' },
              summary: { type: 'string', minLength: 1, maxLength: AUTOMATION_SCRIPT_LIMITS.max_reason_chars },
              data: { description: 'Optional JSON-serializable structured summary (<= 32 KiB).' },
            },
          },
          {
            type: 'object',
            required: ['outcome', 'reason'],
            additionalProperties: false,
            properties: {
              outcome: { const: 'skip' },
              reason: { type: 'string', minLength: 1, maxLength: AUTOMATION_SCRIPT_LIMITS.max_reason_chars },
            },
          },
          {
            type: 'object',
            required: ['outcome', 'reason'],
            additionalProperties: false,
            properties: {
              outcome: { const: 'escalate' },
              reason: { type: 'string', minLength: 1, maxLength: AUTOMATION_SCRIPT_LIMITS.max_reason_chars },
              hints: { description: 'Optional JSON-serializable diagnostic hints (<= 8 KiB) passed to the fallback dev task.' },
            },
          },
        ],
      },
      semantics: {
        done: 'Deterministic handling succeeded (zero LLM calls).',
        skip: 'Event inspected and intentionally skipped (zero LLM calls).',
        escalate: 'Explicitly hand off to the direct fallback execution task (default role: dev) with original rule permissions (<= rule grant, never expanded) and script_fallback_context.',
      },
    },
    ctx_sdk: {
      helpers: {
        description: 'Pure synchronous helper utilities (linear-time ReDoS-safe glob matching, label/text utilities).',
        methods: [
          { name: 'ctx.helpers.glob(value, pattern, caseInsensitive?)', returns: 'boolean' },
          { name: 'ctx.helpers.pathGlob(filePath, pattern)', returns: 'boolean' },
          { name: 'ctx.helpers.anyPathMatch(paths, patterns)', returns: 'boolean' },
          { name: 'ctx.helpers.hasLabel(labels, name)', returns: 'boolean' },
          { name: 'ctx.helpers.hasAnyLabel(labels, names)', returns: 'boolean' },
          { name: 'ctx.helpers.includesAny(text, keywords)', returns: 'boolean' },
          { name: 'ctx.helpers.lower(value)', returns: 'string' },
          { name: 'ctx.helpers.str(value)', returns: 'string' },
          { name: 'ctx.helpers.arr(value)', returns: 'unknown[]' },
        ],
      },
      github: {
        read: {
          signature: 'await ctx.github.read(method, path)',
          parameters: {
            method: 'Must be "GET".',
            path: 'Repository-relative GitHub REST API path starting with "/", e.g. "/pulls/123", "/issues/12/comments?per_page=50", OR a repository-scoped Search API path ("/search/issues", "/search/code", or "/search/commits") whose query parameter `q` strictly includes `repo:<owner>/<repo>` (e.g. "/search/issues?q=repo%3Aowner%2Frepo+is%3Apr+is%3Aopen+<sha>&per_page=10"). Note: GitHub REST `GET /commits/<sha>/pulls` returns `[]` for unmerged personal Fork PRs — prefer `ctx.github.graphql` (for GitHub App repositories) or `/search/issues` scoped with `repo:<owner>/<repo>` instead. Cross-repo paths, non-repository-scoped search endpoints (e.g. `/search/labels`, `/search/users`), and unscoped search queries are rejected fail-closed.',
          },
          returns: '{ ok: boolean, status: number, data?: unknown, error?: string, detail?: string }',
          security_enforcement: 'Reuses unified control-plane read-only proxy validation (src/github/gateway.ts validateProxyTarget): enforces GET-only single-repository scope, strict `repo:<owner>/<repo>` search scoping (rejecting competing `repo:`/`org:`/`user:`/`owner:` qualifiers and top-level `OR`), and search response repository verification.',
          limits: `Shares the ${AUTOMATION_SCRIPT_LIMITS.max_github_reads}-read cap per invocation with ctx.github.graphql; responses > ${AUTOMATION_SCRIPT_LIMITS.max_read_response_bytes} bytes are rejected; all secrets are redacted.`,
          dry_run_behavior: 'Performs real read-only GET (with session-local cache to avoid duplicate calls) and never mutates GitHub.',
          error_codes: [
            'invalid_arguments',
            'read_limit_exceeded',
            'github_proxy_invalid_path',
            'github_proxy_repository_forbidden',
            'github_proxy_path_forbidden',
            'github_search_repository_mismatch',
            'github_read_failed',
            'github_response_too_large',
          ],
        },
        graphql: {
          signature: 'await ctx.github.graphql(query, variables?)',
          parameters: {
            query: 'Read-only GitHub GraphQL query document (<= 32 KiB). Mutations and subscriptions (including multi-operation or fragment-preceded documents) are rejected fail-closed. Every root selection must target `repository(owner, name)` for the current repository or `search(query)` strictly scoped with `repo:<owner>/<repo>`.',
            variables: 'Optional plain JSON object of GraphQL variables (total request payload <= 64 KiB).',
          },
          returns: '{ ok: boolean, status: number, data?: unknown, error?: string, detail?: string }',
          security_enforcement: 'Reuses unified control-plane read-only proxy validation (src/github/gateway.ts validateProxyTarget): requires a single-repository GitHub App installation token (`bot_account` user-level tokens are rejected fail-closed with `github_proxy_graphql_forbidden`; fall back to repository-scoped `ctx.github.read("GET", "/search/issues?q=repo:<owner>/<repo> ...")`), forbids mutations/subscriptions, and enforces single-repository root query scoping.',
          limits: `Shares the ${AUTOMATION_SCRIPT_LIMITS.max_github_reads}-read cap per invocation with ctx.github.read; responses > ${AUTOMATION_SCRIPT_LIMITS.max_read_response_bytes} bytes are rejected; session-local cache keyed by (project, query, variables); all secrets are redacted.`,
          dry_run_behavior: 'Performs real read-only GraphQL query (with session-local cache) and never mutates GitHub.',
          error_codes: [
            'invalid_arguments',
            'read_limit_exceeded',
            'github_proxy_graphql_forbidden',
            'github_proxy_write_forbidden',
            'github_proxy_repository_forbidden',
            'github_proxy_invalid_graphql',
            'github_graphql_failed',
            'github_permission_graphql',
            'github_response_too_large',
          ],
        },
        write: {
          signature: 'await ctx.github.write({ method, path, body?, key, merge_request? })',
          parameters: {
            method: '"POST" | "PATCH" | "PUT" | "DELETE"',
            path: 'Repository-relative GitHub REST API path without query string (e.g. "/issues/12/comments", "/pulls/7/merge").',
            body: 'Optional JSON object REST request body.',
            key: 'Required stable idempotency key (<= 120 chars). Reusing the same key within the same trigger+event scope returns the prior confirmed receipt instead of writing twice.',
            merge_request: 'Optional maintainer comment/review URL when project auto_merge_policy requires an explicit maintainer merge request.',
          },
          returns: '{ ok: boolean, status?: number, data?: unknown, replayed?: boolean, dry_run?: boolean, error?: string, detail?: string }',
          security_enforcement: '100% delegates to control-plane src/github/write.ts: enforces min(project capability_ceiling, rule permissions.github_write_tier), auto_merge_policy, .github/workflows/ redline, direct_branch_writes guard, GraphQL mergeQueue auto-adaptation, and github_writes ledger persistence.',
          limits: `Combined write calls (github.write + workflow.dispatch + board.write) capped at ${AUTOMATION_SCRIPT_LIMITS.max_writes} per invocation.`,
          dry_run_behavior: 'Never calls GitHub write endpoints; validates route, ceiling, rule github_write_tier, .github/workflows/ redline, and direct_branch_writes, and records the call in planned_writes returning { ok: true, dry_run: true, status: 200, data: { planned: true } } (or { ok: false, error, detail } if blocked by policy).',
          error_codes: [
            'invalid_arguments',
            'write_limit_exceeded',
            'capability_ceiling',
            'github_write_tier_insufficient',
            'github_write_route_unsupported',
            'github_workflow_write_forbidden',
            'auto_merge_not_allowed',
            'direct_branch_writes_disabled',
            'github_write_key_conflict',
            'merge_queue_unknown',
          ],
        },
      },
      workflow: {
        dispatch: {
          signature: 'await ctx.workflow.dispatch({ workflow, ref, inputs?, key, reason? })',
          parameters: {
            workflow: 'Workflow filename or path in the rule workflow_dispatch_policy.allowed_workflows whitelist.',
            ref: 'Target branch or tag (must satisfy allowed_refs when configured).',
            inputs: 'Optional string-valued workflow_dispatch inputs object (<= 20 keys).',
            key: 'Required stable idempotency key (<= 120 chars).',
            reason: 'Optional human-readable audit reason.',
          },
          returns: '{ ok: boolean, run_id?: number | null, html_url?: string | null, dispatched_at?: string, dry_run?: boolean, error?: string, detail?: string }',
          security_enforcement: 'Requires rule permissions.capabilities to include "workflow_dispatch", project capability_ceiling >= issue, and rule workflow_dispatch_policy whitelist.',
          dry_run_behavior: 'Validates capability, ceiling, and policy whitelist without calling GitHub; appends to planned_writes.',
          error_codes: ['capability_missing', 'capability_ceiling', 'workflow_dispatch_policy_missing', 'workflow_not_allowed', 'ref_not_allowed', 'write_limit_exceeded'],
        },
      },
      board: {
        write: {
          signature: 'await ctx.board.write({ rule_id, path, content, encoding? })',
          parameters: {
            rule_id: 'Task Board Data Rule ID bound in rule board_data_rule_ids.',
            path: 'Relative data file path under the rule path_prefix with allowed data extension.',
            content: 'File content string (UTF-8 by default, or base64 when encoding === "base64").',
            encoding: '"utf8" (default) | "base64"',
          },
          returns: '{ ok: boolean, upload_id?: string, path?: string, bytes?: number, dry_run?: boolean, error?: string, detail?: string }',
          security_enforcement: 'Requires rule permissions.capabilities to include "board_data" and rule_id in board_data_rule_ids; enforces path prefix, allowed data extension, size cap, and fail-closed secret scanning.',
          dry_run_behavior: 'Validates capability, rule binding, path, extension, size, and secret scan without writing disk; appends to planned_writes.',
          error_codes: ['capability_missing', 'board_data_rule_not_allowed', 'invalid_board_data_path', 'secret_detected', 'write_limit_exceeded'],
        },
      },
      log: {
        signature: 'ctx.log(level, message, meta?)',
        parameters: {
          level: '"debug" | "info" | "warn" | "error"',
          message: `String message (truncated to ${AUTOMATION_SCRIPT_LIMITS.max_log_message_chars} chars, secrets redacted).`,
          meta: 'Optional small JSON metadata object.',
        },
        limits: `At most ${AUTOMATION_SCRIPT_LIMITS.max_logs} log entries per run; stored with run diagnostics and passed to fallback dev task on error/escalate.`,
      },
      rule: {
        description: 'Frozen metadata about the active trigger rule: { id, name, revision, script_revision, dry_run, project_id, repository, permissions: { github_write_tier, capabilities } }.',
      },
    },
    forbidden_apis: [...FORBIDDEN_SCRIPT_APIS],
    error_codes: {
      syntax_error: 'JavaScript parse error in script source.',
      script_too_large: `Script exceeds ${AUTOMATION_SCRIPT_LIMITS.max_script_bytes} bytes (32 KiB).`,
      forbidden_api: 'Script references a disallowed ambient API (fetch/process/require/setTimeout/eval/Function/import()).',
      missing_run_function: 'Script does not define a top-level function run(event, ctx).',
      event_too_large: `Event JSON exceeds ${AUTOMATION_SCRIPT_LIMITS.max_event_bytes} bytes (128 KiB).`,
      timeout: `Pure JS execution exceeded ${AUTOMATION_SCRIPT_LIMITS.max_cpu_ms} ms CPU limit.`,
      wall_timeout: `Total script wall time (including host I/O) exceeded ${AUTOMATION_SCRIPT_LIMITS.max_wall_ms} ms (30 s).`,
      memory_limit: `Script exceeded ${AUTOMATION_SCRIPT_LIMITS.memory_limit_bytes} bytes (16 MiB) heap or ${AUTOMATION_SCRIPT_LIMITS.max_stack_bytes} bytes (512 KiB) stack.`,
      runtime_error: 'Uncaught exception thrown by script.',
      invalid_return: 'run(event, ctx) returned an object violating the done/skip/escalate contract.',
      unresolved_promise: 'run(event, ctx) returned a Promise that never settled with no pending host calls.',
      unhandled_api_error: 'A host API call returned { ok: false } and the script returned done/skip without inspecting res.ok / res.error or escalating.',
      read_limit_exceeded: `Script exceeded ${AUTOMATION_SCRIPT_LIMITS.max_github_reads} GitHub read calls (ctx.github.read + ctx.github.graphql).`,
      write_limit_exceeded: `Script exceeded ${AUTOMATION_SCRIPT_LIMITS.max_writes} combined write calls.`,
      sandbox_error: 'Worker terminated unexpectedly or watchdog tripped.',
    },
    ...(includeTemplates ? { templates: AUTOMATION_SCRIPT_TEMPLATES } : {}),
  };
}
