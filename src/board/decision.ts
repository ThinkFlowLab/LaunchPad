export type HumanDecisionKind = 'decision' | 'missing_info' | 'confirmation' | 'escalation';

export interface HumanDecisionOption {
  id: string;
  title: string;
  summary?: string;
  pros?: string;
  cons?: string;
  recommended?: boolean;
}

export interface HumanDecisionCard {
  kind: HumanDecisionKind;
  question: string;
  context?: string;
  options?: HumanDecisionOption[];
  missing_items?: string[];
  resume_hint?: string;
  source_url?: string | null;
}

const VALID_KINDS = new Set<HumanDecisionKind>(['decision', 'missing_info', 'confirmation', 'escalation']);
const DEFAULT_OPTION_IDS = ['A', 'B', 'C', 'D'];

export function clipDecisionText(value: unknown, limit: number): string {
  const clean = String(value ?? '').replace(/\s+/g, ' ').trim();
  if (!clean) return '';
  return clean.length > limit ? clean.slice(0, limit - 1) + '…' : clean;
}

/** Shared English JSON Schema for optional structured human decisions across post_review, submit_report, and finish_coordination. */
export const humanDecisionSchema = {
  type: 'object',
  additionalProperties: false,
  required: ['kind', 'question'],
  description:
    'Optional structured card when a person must make a product/architecture decision, provide missing information, or confirm next steps. Keep question concise (one sentence <= 200 chars). When multiple viable paths exist, list up to 4 options with pros/cons and mark one recommended: true; omit options for single-path blockers or pure missing_info requests.',
  properties: {
    kind: {
      type: 'string',
      enum: ['decision', 'missing_info', 'confirmation', 'escalation'],
      description: 'decision: choose among approaches/trade-offs; missing_info: user must supply missing details; confirmation: confirm whether to proceed/close; escalation: blocked needing human intervention.',
    },
    question: {
      type: 'string',
      description: 'One concise sentence stating exactly what a person must decide or provide (<= 200 chars).',
    },
    context: {
      type: 'string',
      description: 'Brief background explaining why progress paused and the impact (<= 400 chars).',
    },
    options: {
      type: 'array',
      maxItems: 4,
      description: 'Up to 4 concrete candidate options when multiple viable approaches exist.',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['id', 'title'],
        properties: {
          id: { type: 'string', description: 'Short identifier such as "A" or "B" (<= 16 chars).' },
          title: { type: 'string', description: 'Short option label (<= 80 chars).' },
          summary: { type: 'string', description: 'Concise approach summary (<= 200 chars).' },
          pros: { type: 'string', description: 'Key advantages (<= 300 chars).' },
          cons: { type: 'string', description: 'Key trade-offs or costs (<= 300 chars).' },
          recommended: { type: 'boolean', description: 'Set true on the single AI-recommended option.' },
        },
      },
    },
    missing_items: {
      type: 'array',
      maxItems: 6,
      description: 'Up to 6 concrete missing details when kind is missing_info.',
      items: { type: 'string' },
    },
    resume_hint: {
      type: 'string',
      description: 'How work resumes once the person answers (<= 300 chars).',
    },
  },
};

export function validateHumanDecision(
  raw: unknown,
): { ok: true; value: HumanDecisionCard } | { ok: false; detail: string } {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, detail: 'human_decision must be an object with kind and question.' };
  }
  const obj = raw as Record<string, unknown>;
  const allowed = new Set(['kind', 'question', 'context', 'options', 'missing_items', 'resume_hint', 'source_url']);
  if (Object.keys(obj).some(k => !allowed.has(k))) {
    return { ok: false, detail: 'human_decision contains unknown fields.' };
  }
  const kind = typeof obj.kind === 'string' && VALID_KINDS.has(obj.kind as HumanDecisionKind)
    ? (obj.kind as HumanDecisionKind)
    : null;
  if (!kind) {
    return { ok: false, detail: 'human_decision.kind must be one of decision, missing_info, confirmation, escalation.' };
  }
  const question = typeof obj.question === 'string' ? clipDecisionText(obj.question, 200) : '';
  if (!question) {
    return { ok: false, detail: 'human_decision.question must be a non-empty string.' };
  }

  const card: HumanDecisionCard = { kind, question };
  if (obj.context !== undefined) {
    if (typeof obj.context !== 'string') return { ok: false, detail: 'human_decision.context must be a string.' };
    const ctx = clipDecisionText(obj.context, 400);
    if (ctx) card.context = ctx;
  }
  if (obj.resume_hint !== undefined) {
    if (typeof obj.resume_hint !== 'string') return { ok: false, detail: 'human_decision.resume_hint must be a string.' };
    const hint = clipDecisionText(obj.resume_hint, 300);
    if (hint) card.resume_hint = hint;
  }
  if (obj.source_url !== undefined && obj.source_url !== null) {
    if (typeof obj.source_url !== 'string') return { ok: false, detail: 'human_decision.source_url must be a string or null.' };
    const url = obj.source_url.trim().slice(0, 500);
    if (url) card.source_url = url;
  }
  if (obj.options !== undefined) {
    if (!Array.isArray(obj.options) || obj.options.length > 4) {
      return { ok: false, detail: 'human_decision.options must be an array of at most 4 options.' };
    }
    const optAllowed = new Set(['id', 'title', 'summary', 'pros', 'cons', 'recommended']);
    const options: HumanDecisionOption[] = [];
    const seenIds = new Set<string>();
    for (let i = 0; i < obj.options.length; i++) {
      const entry = obj.options[i];
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
        return { ok: false, detail: 'Each human_decision.options entry must be an object.' };
      }
      const rec = entry as Record<string, unknown>;
      if (Object.keys(rec).some(k => !optAllowed.has(k))) {
        return { ok: false, detail: 'human_decision.options entry contains unknown fields.' };
      }
      const title = typeof rec.title === 'string' ? clipDecisionText(rec.title, 80) : '';
      if (!title) return { ok: false, detail: 'Each human_decision option requires a non-empty title.' };
      const rawId = typeof rec.id === 'string' ? clipDecisionText(rec.id, 16) : '';
      let optId = rawId || DEFAULT_OPTION_IDS[i] || String(i + 1);
      if (seenIds.has(optId)) optId = `${optId}-${i + 1}`;
      seenIds.add(optId);
      const opt: HumanDecisionOption = { id: optId, title };
      if (typeof rec.summary === 'string') {
        const s = clipDecisionText(rec.summary, 200);
        if (s) opt.summary = s;
      }
      if (typeof rec.pros === 'string') {
        const p = clipDecisionText(rec.pros, 300);
        if (p) opt.pros = p;
      }
      if (typeof rec.cons === 'string') {
        const c = clipDecisionText(rec.cons, 300);
        if (c) opt.cons = c;
      }
      if (rec.recommended === true) opt.recommended = true;
      options.push(opt);
    }
    if (options.length) card.options = options;
  }
  if (obj.missing_items !== undefined) {
    if (!Array.isArray(obj.missing_items) || obj.missing_items.length > 6 || obj.missing_items.some(x => typeof x !== 'string')) {
      return { ok: false, detail: 'human_decision.missing_items must be an array of at most 6 strings.' };
    }
    const items = obj.missing_items.map(x => clipDecisionText(x, 160)).filter(Boolean);
    if (items.length) card.missing_items = items;
  }
  return { ok: true, value: card };
}

/** Lenient parser for stored projection JSON (drops malformed blobs instead of failing read queries). */
export function parseStoredHumanDecision(raw: unknown, sourceUrl?: string | null): HumanDecisionCard | null {
  if (!raw) return null;
  let parsed: unknown = raw;
  if (typeof raw === 'string') {
    try { parsed = JSON.parse(raw); } catch { return null; }
  }
  const checked = validateHumanDecision(parsed);
  if (!checked.ok) return null;
  if (sourceUrl && !checked.value.source_url) {
    return { ...checked.value, source_url: sourceUrl };
  }
  return checked.value;
}

export interface LegacyDecisionSources {
  humanDecisionJson?: unknown;
  conclusion?: unknown;
  humanAction?: unknown;
  recommendation?: unknown;
  stopped?: {
    reason?: unknown;
    human_action?: unknown;
    options?: Array<{ option?: unknown; recommended?: unknown; pros?: unknown; cons?: unknown }>;
  } | null;
  disposition?: {
    action?: unknown;
    reason?: unknown;
    help_from?: unknown;
    resume_condition?: unknown;
    human_decision?: unknown;
  } | null;
  taskStatus?: unknown;
  taskSummary?: unknown;
  acceptanceReason?: unknown;
  noChanges?: boolean;
  sourceUrl?: string | null;
}

/**
 * Deterministic projection from structured `human_decision` or legacy fields (`human_action`, `recommendation`,
 * `issue_development_progress.stopped`, `manager_disposition`, `no_changes`, `needs_replan`), so historical tasks
 * render rich human decision cards with zero migration gaps.
 */
export function synthesizeHumanDecision(sources: LegacyDecisionSources): HumanDecisionCard | null {
  const sourceUrl = sources.sourceUrl ?? null;

  // 1. Prefer explicit structured human_decision from disposition or task projection.
  const fromDisposition = parseStoredHumanDecision(sources.disposition?.human_decision, sourceUrl);
  if (fromDisposition) return fromDisposition;
  const fromProjection = parseStoredHumanDecision(sources.humanDecisionJson, sourceUrl);
  if (fromProjection) return fromProjection;

  // 2. Structured stopped milestone from issue_development_progress (already captures options/pros/cons).
  const stopped = sources.stopped;
  if (stopped && (stopped.human_action || stopped.reason)) {
    const rawOpts = Array.isArray(stopped.options) ? stopped.options : [];
    const options: HumanDecisionOption[] = [];
    for (let i = 0; i < Math.min(rawOpts.length, 4); i++) {
      const o = rawOpts[i];
      const title = clipDecisionText(o?.option, 80);
      if (!title) continue;
      const opt: HumanDecisionOption = { id: DEFAULT_OPTION_IDS[i] || String(i + 1), title };
      const pros = clipDecisionText(o?.pros, 300);
      const cons = clipDecisionText(o?.cons, 300);
      if (pros) opt.pros = pros;
      if (cons) opt.cons = cons;
      if (o?.recommended === true) opt.recommended = true;
      options.push(opt);
    }
    const question = clipDecisionText(stopped.human_action || stopped.reason, 200);
    const context = stopped.human_action && stopped.reason ? clipDecisionText(stopped.reason, 400) : undefined;
    if (question) {
      return {
        kind: options.length > 1 ? 'decision' : 'escalation',
        question,
        ...(context ? { context } : {}),
        ...(options.length ? { options } : {}),
        ...(sourceUrl ? { source_url: sourceUrl } : {}),
      };
    }
  }

  // 3. Manager needs_help disposition.
  const disp = sources.disposition;
  const taskStatus = String(sources.taskStatus ?? '');
  if (disp && String(disp.action ?? '') === 'needs_help') {
    const resumeHint = clipDecisionText(disp.resume_condition, 300);
    const reason = clipDecisionText(disp.reason, 400);
    const question = clipDecisionText(disp.resume_condition || disp.reason || sources.taskSummary || '任务请求人工协助与决策', 200);
    return {
      kind: 'escalation',
      question,
      ...(reason && reason !== question ? { context: reason } : {}),
      ...(resumeHint ? { resume_hint: resumeHint } : {}),
      ...(sourceUrl ? { source_url: sourceUrl } : {}),
    };
  }

  // 4. Task actively waiting in needs_help / needs_replan without structured disposition.
  if (taskStatus === 'needs_help' || taskStatus === 'needs_replan') {
    const reason = clipDecisionText(sources.acceptanceReason || sources.humanAction || sources.recommendation, 400);
    const question = clipDecisionText(
      sources.humanAction
        || sources.acceptanceReason
        || (taskStatus === 'needs_replan' ? '验收发现需要重新规划的问题，请确认下一步方向' : '执行过程需要人工协助或拍板，请查看任务并回复指示'),
      200,
    );
    return {
      kind: taskStatus === 'needs_replan' ? 'decision' : 'escalation',
      question,
      ...(reason && reason !== question ? { context: reason } : {}),
      resume_hint: '在卡片内填写决定或补充说明后，任务将立即重新入队续跑。',
      ...(sourceUrl ? { source_url: sourceUrl } : {}),
    };
  }

  // 5. Formal review conclusion / human_action fallback.
  const conclusion = String(sources.conclusion ?? '');
  const humanAction = clipDecisionText(sources.humanAction, 200);
  const recommendation = clipDecisionText(sources.recommendation, 400);
  if (conclusion === 'needs_information') {
    return {
      kind: 'missing_info',
      question: humanAction || clipDecisionText(recommendation, 200) || '缺少必要信息，暂无法自动开发，请补充上下文',
      ...(humanAction && recommendation && recommendation !== humanAction ? { context: recommendation } : {}),
      resume_hint: '在 GitHub 补充缺失信息后，系统将自动重新评估。',
      ...(sourceUrl ? { source_url: sourceUrl } : {}),
    };
  }
  if (conclusion === 'human_decision_required' || (humanAction && !['ready_for_development', 'no_code_change'].includes(conclusion))) {
    return {
      kind: 'decision',
      question: humanAction || clipDecisionText(recommendation, 200) || '检视指出需要人工拍板确认方案',
      ...(humanAction && recommendation && recommendation !== humanAction ? { context: recommendation } : {}),
      resume_hint: '确认方案后在 GitHub 回复（或加上开发标签），系统将按决定继续推进。',
      ...(sourceUrl ? { source_url: sourceUrl } : {}),
    };
  }

  // 6. Development completed with no_changes=1.
  if (sources.noChanges) {
    return {
      kind: 'confirmation',
      question: '开发执行结束但未产生代码改动，请确认是否补充需求或关闭处理',
      ...(recommendation ? { context: recommendation } : {}),
      ...(sourceUrl ? { source_url: sourceUrl } : {}),
    };
  }

  return null;
}
