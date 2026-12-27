import { groupIssueFindings, missingDetails } from './issue-missing.js';
import type { ReviewWalkthrough, IssueCompliance } from '../review/walkthrough.js';
import { renderDeliverySummaryMarkdown, type DeliverySummary } from '../tasks/delivery-summary.js';

// Titles and commit messages have their own contract, separate from review/comment templates.
export function shortTitle(value: string, limit = 160): string {
  const text = value.replace(/\s+/g, ' ').trim();
  if (text.length <= limit) return text;
  let end = text.slice(0, limit - 1);
  if (/[\p{L}\p{N}]/u.test((text[limit - 1] || '')) && /[\p{L}\p{N}]/u.test((text[limit - 2] || '')) && /[a-zA-Z0-9]/.test((text[limit - 2] || ''))) {
    const boundary = end.search(/\s+\S*$/); end = boundary > 0 ? end.slice(0, boundary) : '';
  }
  return (end.trimEnd() || 'Implementation update'.slice(0, limit - 1)) + '…';
}
export function testEvidence(candidate: any) {
  const validation=candidate.validation;
  return `Tests: ${candidate.test_command||validation.command}\n`+(validation.source==='agent'
    ? 'Reported by the agent; not rerun by the control plane.'
    : `${validation.source==='policy'?'Policy tests: '+validation.command+'\n':''}Exit code: ${validation.exit_code}`);
}
// Presentation-only routing reasons are retained in task results, never published as findings.
const normalize = (text: string) => text.replace(/[`*_#]/g, '').replace(/\s+/g, ' ').trim().toLowerCase();
const humanMarkPrefix = /^\*\*\[[^\]\n]+\]\*\*\s*/;
const findingText = (body: unknown) => String(body ?? '').replace(humanMarkPrefix, '');
export function reviewText(summary: string, findings: any[], inline: Set<string>) {
  const unique = findings.filter((finding, index) => findings.findIndex(f => (finding.id !== undefined && f.id === finding.id) || normalize(findingText(f.body)) === normalize(findingText(finding.body))) === index);
  // A verbatim finding embedded in a summary belongs at its selected location, once.
  let overview = summary;
  for (const finding of unique) if (inline.has(finding.id)) {
    overview = overview.replaceAll(finding.body, '');
    const plain = findingText(finding.body);
    if (plain !== finding.body) overview = overview.replaceAll(plain, '');
    overview = overview.trim();
  }
  const overviewKey = normalize(overview);
  const embedded = new Set<string>(), discussion: string[] = [];
  for (const finding of unique) {
    if (inline.has(finding.id)) continue;
    if (overviewKey.includes(normalize(findingText(finding.body)))) { if (finding.id !== undefined) embedded.add(String(finding.id)); }
    else discussion.push(finding.body);
  }
  return { overview, findings: unique, discussion, embedded };
}

// The summary comment's own words follow the repository's review language; for auto, the language the summary is in.
export function reviewLanguage(setting: unknown, summary: string): 'zh' | 'en' {
  return setting === 'zh' || setting === 'en' ? setting : /[㐀-鿿]/.test(summary) ? 'zh' : 'en';
}
/** What a person did that this review answers. */
export type Prompted = 'comment' | 'edit' | 'review' | 'review_comment' | 'label';
const link = (text: string, url: string) => url ? `[${text}](${url})` : text;
/** The kind of update a review trigger records, for the summary comment's first line. */
export function promptedBy(reason: unknown): Prompted {
  return ['issue_edited', 'pull_request_edited'].includes(String(reason)) ? 'edit' : ['review_submitted', 'review_edited'].includes(String(reason)) ? 'review'
    : ['review_comment', 'review_reply', 'review_comment_edited', 'review_reply_edited'].includes(String(reason)) ? 'review_comment' : reason === 'labeled' ? 'label' : 'comment';
}
const words = {
  zh: { review: (n: number, at: string, sha: string) => `第 ${n} 次检视，更新于 ${at}，检视提交 ${sha}`, reply: (actor: string, url: string, what: Prompted) => what === 'label' ? `；回应 @${actor} 加的标签` : `；回应 @${actor} 的${link({ comment: '评论', edit: '修改', review: '检视', review_comment: '行内评论' }[what], url)}`,
    alert: (n: number, items: string) => `需要人工处理 ${n} 项：${items}。`, inline: '行内意见', mark: '需要人工处理', nonBlockingMark: '非阻塞建议', nonBlocking: '非阻塞建议',
    resolved: (n: number, items: string) => `已关闭 ${n} 条后续提交已修复的行内意见：${items}。`, open: (n: number, items: string) => `之前的行内意见仍未解决 ${n} 条：${items}。`, join: '；', list: '、',
    pending: (n: number) => `待处理问题（${n}）`, resolvedGroup: (n: number) => `自上次检视后已解决（${n}）`, skipped: (n: number) => `未检视文件（${n}）`,
    walkthrough: (n: number) => `改动导读（${n} 层）`, impact: '影响面',
    complianceCoveredSummary: (n: number, covered: number, total: number) => `Issue #${n} 需求对照（${covered}/${total} 已覆盖）`,
    complianceMissingSummary: (n: number, missing: number, covered: number, total: number) => `Issue #${n} 需求对照（${missing} 项疑似遗漏，${covered}/${total} 已覆盖）`,
    complianceCovered: '已覆盖', complianceMissing: '疑似遗漏',
    paren: (text: string) => `（${text}）`,
    confirmed: (n: number) => `已确认依据（${n}）`, missing: (n: number) => `待补充（${n}）`,
    new: '本轮新增', carried: '上轮遗留', detail: '详情', nextStep: '建议下一步', needsInfo: '需要补充信息', needsDecision: '需要人工决定',
    background: '背景', option: '方案', recommended: '推荐', pros: '优点', cons: '缺点', colon: '：', sep: ' · ',
    footerCommit: (sha: string) => `检视提交 \`${sha}\``,
    footerEarlier: (heads: string[]) => `含前序提交 ${heads.map(head => `\`${head}\``).join('、')}`,
    footerCoverage: (scope: string) => `覆盖 ${scope}`,
    severity: { high: '高', medium: '中', low: '低' } as Record<string, string>,
    behavior: (files: string[]) => `这些文件改变了 bot 的行为，需要维护者决定是否接受：${files.join('、')}`,
    conclusions: {
      ready_for_development: '**自动开发状态**：可开发（问题清晰，条件满足时将进入自动开发）',
      needs_information: '**自动开发状态**：暂不可开发（需补充信息）',
      human_decision_required: '**自动开发状态**：暂不可开发（需人工决定）',
      no_code_change: '**自动开发状态**：无需改代码',
    } as Record<string, string>,
    dismissReason: {
      cleared: '最新一轮检视已通过，自动解除旧阻断评审。',
      deduplicated: '已清理早先重复的阻断评审，保留最新一条。',
      human_override: '人工已撤销阻断评审，同步清理其余历史阻断评审。',
    } },
  en: { review: (n: number, at: string, sha: string) => `Review ${n}, updated ${at}, reviewed commit ${sha}`, reply: (actor: string, url: string, what: Prompted) => what === 'label' ? `; responding to the label @${actor} added` : `; responding to @${actor}'s ${link({ comment: 'comment', edit: 'edit', review: 'review', review_comment: 'inline comment' }[what], url)}`,
    alert: (n: number, items: string) => `Needs a person (${n}): ${items}.`, inline: 'inline comment', mark: 'Needs a person', nonBlockingMark: 'Non-blocking', nonBlocking: 'non-blocking',
    resolved: (n: number, items: string) => `Resolved ${n} inline comment(s) fixed by later commits: ${items}.`, open: (n: number, items: string) => `Still open from earlier reviews (${n}): ${items}.`, join: '; ', list: ', ',
    pending: (n: number) => `Pending issues (${n})`, resolvedGroup: (n: number) => `Resolved since last review (${n})`, skipped: (n: number) => `Unreviewed files (${n})`,
    walkthrough: (n: number) => `Walkthrough (${n} ${n === 1 ? 'layer' : 'layers'})`, impact: 'Impact',
    complianceCoveredSummary: (n: number, covered: number, total: number) => `Issue #${n} compliance (${covered}/${total} covered)`,
    complianceMissingSummary: (n: number, missing: number, covered: number, total: number) => `Issue #${n} compliance (${missing} possibly missing, ${covered}/${total} covered)`,
    complianceCovered: 'Covered', complianceMissing: 'Possibly missing',
    paren: (text: string) => ` (${text})`,
    confirmed: (n: number) => `Confirmed basis (${n})`, missing: (n: number) => `Needed information (${n})`,
    new: 'new this round', carried: 'still open from earlier review', detail: 'Details', nextStep: 'Next step', needsInfo: 'More information needed', needsDecision: 'Human decision required',
    background: 'Background', option: 'Option', recommended: 'Recommended', pros: 'Pros', cons: 'Cons', colon: ': ', sep: ' · ',
    footerCommit: (sha: string) => `Reviewed commit \`${sha}\``,
    footerEarlier: (heads: string[]) => `Earlier heads: ${heads.map(head => `\`${head}\``).join(', ')}`,
    footerCoverage: (scope: string) => `Coverage: ${scope}`,
    severity: { high: 'high', medium: 'medium', low: 'low' } as Record<string, string>,
    behavior: (files: string[]) => `These files change the bot's behavior; a maintainer decides whether to accept them: ${files.join(', ')}`,
    conclusions: {
      ready_for_development: '**Auto-development status**: Ready for development',
      needs_information: '**Auto-development status**: Not ready — needs more information',
      human_decision_required: '**Auto-development status**: Not ready — human decision required',
      no_code_change: '**Auto-development status**: No code change needed',
    } as Record<string, string>,
    dismissReason: {
      cleared: 'Blocking review findings were cleared in the latest review.',
      deduplicated: 'Deduplicated earlier blocking review; one active blocking review remains.',
      human_override: 'Cleared residual blocking review after human review dismissal.',
    } },
};

export type BlockingReviewDismissReason = 'cleared' | 'deduplicated' | 'human_override';

export function blockingReviewDismissMessage(language: 'zh' | 'en', reason: BlockingReviewDismissReason): string {
  return words[language].dismissReason[reason];
}
// One line of a finding for the lists: the model's human_action, else the first line of the finding. Heading and quote
// markers at the start and bold or italic stars go. Code spans and underscores stay, so names such as `total_value` and
// `__init__.py` read as written; a code span the length limit cuts is closed again.
const line = (text: string, limit: number) => {
  const first = text.split('\n').map(part => part.replace(/^\s*(?:#{1,6}\s+|>\s?)+/, '').trim()).find(Boolean) || '';
  const value = first.split(/(`[^`\n]*`)/).map(part => /^`[^`]*`$/.test(part) ? part : part.replace(/\*+/g, '')).join('').trim();
  if (value.length <= limit) return value;
  const cut = value.slice(0, limit - 1);
  return cut + ((cut.match(/`/g) || []).length % 2 ? '`' : '') + '…';
};
export interface HumanItem { text: string, url?: string | null, full?: boolean }
// An inline comment on GitHub, as the summary comment links to it.
export interface Place { path: string, line: number | null, html_url: string }
// What a person has to decide or do: the findings the model marked, the bot behavior files a PR changes, and a requirement
// that needs confirming when no finding says so already.
export function humanItems(language: 'zh' | 'en', result: any, inlineUrls: Map<string, string>): HumanItem[] {
  const items: HumanItem[] = result.findings.filter((f: any) => f.requires_human_decision === true)
    .map((f: any) => ({ text: line(String(f.human_action || '').trim() || f.body, 300), url: inlineUrls.get(f.id) || null }));
  if (result.behavior_changes?.length) items.push({ text: words[language].behavior(result.behavior_changes), full: true });
  return items;
}
// A finding a person must handle says so where it stands, inline or in the summary comment.
// A body the model copied from an earlier comment may carry the mark already.
export const markHuman = (language: 'zh' | 'en', finding: any) => finding.requires_human_decision !== true
  || Object.values(words).some(w => String(finding.body).startsWith(`**[${w.mark}]**`)) ? finding.body : `**[${words[language].mark}]** ${finding.body}`;
// A non-blocking suggestion (`actionable: false`) marks itself clearly where it stands so readers know it does not block merge.
export const markNonBlocking = (language: 'zh' | 'en', finding: any) => finding.actionable !== false
  || finding.requires_human_decision === true
  || Object.values(words).some(w => String(finding.body).startsWith(`**[${w.nonBlockingMark}]**`) || String(finding.body).startsWith(`**[${w.mark}]**`))
  ? finding.body
  : `**[${words[language].nonBlockingMark}]** ${finding.body}`;
// A pending issue in the summary groups: inline findings link to their discussion; other findings expand here.
export interface PendingItem {
  id?: string; title?: string | null; body?: string | null; severity?: string | null; actionable?: boolean;
  status?: 'new' | 'carried' | string | null; url?: string | null; path?: string | null; line?: number | null;
  requires_human_decision?: boolean; human_action?: string | null;
}
export interface ResolvedItem extends Place { id?: number; title?: string | null; severity?: string | null; body?: string | null }
export interface SkippedItem { path: string; reason: string }
export interface SummaryHumanDecision {
  kind?: string; question?: string; context?: string;
  options?: Array<{ id?: string; title?: string; summary?: string; pros?: string; cons?: string; recommended?: boolean }>;
  missing_items?: string[]; resume_hint?: string;
}
const validSeverity = (value: unknown): 'low' | 'medium' | 'high' | null =>
  value === 'low' || value === 'medium' || value === 'high' ? value : null;
const severityBadge = (w: typeof words.zh | typeof words.en, value: unknown) => {
  const severity = validSeverity(value);
  return severity ? `\`${w.severity[severity]}\`` : '';
};
const plainTitle = (value: unknown, limit = 160) => line(String(value ?? '').trim(), limit);
const issueTitle = (item: { title?: unknown; human_action?: unknown; body?: unknown; path?: unknown; line?: unknown }, w: typeof words.zh | typeof words.en) =>
  plainTitle(item.title) || plainTitle(item.human_action) || plainTitle(item.body) || (item.path ? `${String(item.path)}${item.line ? ':' + item.line : ''}` : w.detail);
const detailLines = (w: typeof words.zh | typeof words.en, body: unknown, indent = '  ', summary = w.detail): string[] => {
  const text = String(body ?? '').trim();
  if (!text) return [];
  return [`${indent}<details>`, `${indent}<summary>${summary}</summary>`, '', ...text.split('\n').map(row => indent + row), '', `${indent}</details>`];
};
const bullet = (
  w: typeof words.zh | typeof words.en,
  item: { title?: unknown; body?: unknown; severity?: unknown; url?: unknown; path?: unknown; line?: unknown; human_action?: unknown },
  options: { showSeverity?: boolean; status?: string | null; nonBlocking?: boolean; url?: unknown; forceDetail?: boolean } = {},
): string[] => {
  const parts: string[] = [];
  if (options.showSeverity) { const badge = severityBadge(w, item.severity); if (badge) parts.push(badge); }
  const title = issueTitle(item, w);
  const url = typeof options.url === 'string' ? options.url : typeof item.url === 'string' && item.url ? item.url : '';
  if (title) parts.push(url ? `**[${title}](${url})**` : `**${title}**`);
  let lineText = `- ${parts.filter(Boolean).join(' ')}`.trimEnd();
  if (options.status) lineText += `${w.sep}${options.status}`;
  if (options.nonBlocking) lineText += `${w.sep}${w.nonBlocking}`;
  const rows = [lineText];
  const body = String(item.body ?? '').trim();
  const detail = (options.forceDetail || !url) && body && body !== String(item.title ?? '').trim() ? body : '';
  if (detail) rows.push('', ...detailLines(w, detail));
  return rows;
};
// Single-layer list formatting for Issue missing/confirmed groups so readers never have to click nested <details>.
const flatIssueItem = (
  w: typeof words.zh | typeof words.en,
  item: { title?: unknown; body?: unknown; url?: unknown; path?: unknown; line?: unknown; human_action?: unknown },
): string[] => {
  const title = issueTitle(item, w);
  const url = typeof item.url === 'string' && item.url ? item.url : '';
  const heading = url ? `**[${title}](${url})**` : `**${title}**`;
  const body = String(item.body ?? '').trim();
  const detail = body && body !== String(item.title ?? '').trim() && body !== title ? body : '';
  if (!detail) return [`- ${heading}`];
  if (!detail.includes('\n')) return [`- ${heading}${w.colon}${detail}`];
  return [`- ${heading}`, ...detail.split('\n').map(row => row ? `  ${row}` : '')];
};
const sortPending = (items: PendingItem[]) => {
  const rank = (severity: unknown) => ({ high: 0, medium: 1, low: 2 } as Record<string, number>)[String(severity)] ?? 9;
  return items.map((item, index) => ({ item, index })).sort((a, b) =>
    Number(b.item.actionable === true) - Number(a.item.actionable === true)
    || rank(a.item.severity) - rank(b.item.severity)
    || a.index - b.index).map(entry => entry.item);
};
const groupDetails = (label: string, body: string, open = false) =>
  `<details${open ? ' open' : ''}>\n<summary><strong>${label}</strong></summary>\n\n${body}\n\n</details>`;
const dedupeKey = (value: string) => value.replace(/[`*_#]/g, '').replace(/\s+/g, ' ').trim().toLowerCase();

export function shortCommitSha(value: unknown): string {
  const text = String(value ?? '').trim();
  return /^[0-9a-f]{8,40}$/i.test(text) ? text.slice(0, 7) : text;
}

/** Compact single-line localized metadata footer for review summary comments and inline reviews. */
export function reviewFooter(options: {
  language: 'zh' | 'en';
  reviewedSha?: string | null;
  earlierHeads?: readonly unknown[];
  coverage?: readonly unknown[];
}): string {
  const w = words[options.language];
  const fullSha = String(options.reviewedSha ?? '').trim();
  const commit = shortCommitSha(fullSha);
  const earlier = [...new Set(
    (options.earlierHeads ?? [])
      .map(head => String(head ?? '').trim())
      .filter(head => head && head !== fullSha)
      .map(shortCommitSha)
      .filter(head => head && head !== commit),
  )];
  const scope = (options.coverage ?? [])
    .map(item => String(item ?? '').replace(/\s+/g, ' ').trim())
    .filter(Boolean)
    .join(w.join);
  const parts: string[] = [];
  if (commit) parts.push(w.footerCommit(commit));
  if (earlier.length) parts.push(w.footerEarlier(earlier));
  if (scope) parts.push(w.footerCoverage(scope));
  return parts.length ? `*${parts.join(w.sep)}*` : '';
}

// The summary comment (#7, #81, #290): core conclusion and blocking actions first, auxiliary details collapsed, no
// repeated footer lists and no nested <details> inside Issue groups.
export function summaryComment(o: {
  language: 'zh' | 'en', kind?: 'pr' | 'issue', review?: { count: number, at: string, sha: string, actor?: string | null, url?: string | null, what?: Prompted },
  conclusion?: string | null, recommendation?: string | null, overview: string, discussion: string[], coverage: string, human: HumanItem[],
  resolved: Place[], open?: Place[], pending?: PendingItem[], skipped?: SkippedItem[], humanDecision?: SummaryHumanDecision | null,
  walkthrough?: ReviewWalkthrough | null, compliance?: IssueCompliance[] | null,
  deliverySummary?: DeliverySummary | null, progressCards?: string[],
}): string {
  const w = words[o.language], parts: string[] = [];
  const issue = o.kind === 'issue' || (o.kind === undefined && (o.conclusion !== undefined || o.humanDecision !== undefined));
  const decision = o.humanDecision ?? null;
  if (o.progressCards?.length) parts.push(...o.progressCards);
  if (o.review && o.review.count > 1) parts.push(`*${w.review(o.review.count, o.review.at, o.review.sha.slice(0, 7))}${o.review.actor ? w.reply(o.review.actor, o.review.url || '', o.review.what || 'comment') : ''}*`);
  const conclusionLine = o.conclusion && Object.hasOwn(w.conclusions, o.conclusion) ? w.conclusions[o.conclusion] : '';
  if (conclusionLine) parts.push(conclusionLine);
  // Items run together in one sentence here (no duplicate footer list), so keep full human actions up to a generous cap
  // and preserve complete behavior-change file lists (`full: true`) without mid-path truncation while stripping trailing punctuation.
  const brief = (item: HumanItem) => line(item.text, item.full ? Math.max(item.text.length, 500) : 500).replace(/[。．.；;，,、:：\s]+$/u, '');
  const inlineLink = (url: string) => o.language === 'zh' ? `（[${w.inline}](${url})）` : ` ([${w.inline}](${url}))`;
  const needsInfo = o.conclusion === 'needs_information' || decision?.kind === 'missing_info';
  if (o.human.length) parts.push(`> [!IMPORTANT]\n> ${w.alert(o.human.length, o.human.map(item => `${brief(item)}${item.url ? inlineLink(item.url) : ''}`).join(w.join))}`);
  else if (issue && decision?.question && (needsInfo || o.conclusion === 'human_decision_required' || decision.kind === 'decision' || decision.kind === 'confirmation' || decision.kind === 'escalation'))
    parts.push(`> [!IMPORTANT]\n> ${needsInfo ? w.needsInfo : w.needsDecision}${w.colon}${line(decision.question, 200)}`);

  // Core conclusion stays on the first screen, before pending issues and collapsed auxiliary sections.
  parts.push(o.overview);
  const questionVisible = issue && decision?.question && o.human.length && !o.human.some(item => dedupeKey(item.text).includes(dedupeKey(decision.question!)));
  if (questionVisible) parts.push(`**${needsInfo ? w.needsInfo : w.needsDecision}**${w.colon}${decision!.question}`);
  const nextStep = issue ? (o.recommendation || decision?.resume_hint || '') : '';
  if (nextStep) parts.push(`**${w.nextStep}**${w.colon}${nextStep}`);

  // Old callers without structured pending still get readable groups.
  const pending: PendingItem[] = o.pending !== undefined ? o.pending
    : [...(o.discussion || []).map(body => ({ body })), ...(o.open || []).map(place => ({ path: place.path, line: place.line, url: place.html_url, status: 'carried' }))];
  const seenIds = new Set<string>(), seenBodies = new Set<string>(), uniquePending: PendingItem[] = [];
  for (const item of pending) {
    const id = typeof item.id === 'string' && item.id ? item.id : '';
    const key = dedupeKey(String(item.body || item.title || item.human_action || item.path || ''));
    if (id && seenIds.has(id)) continue;
    if (key && seenBodies.has(key)) continue;
    if (id) seenIds.add(id);
    if (key) seenBodies.add(key);
    uniquePending.push(item);
  }
  const resolved: ResolvedItem[] = [];
  const resolvedKeys = new Set<string>();
  for (const item of (o.resolved || []) as ResolvedItem[]) {
    const key = dedupeKey(String(item.title || item.body || `${item.path}${item.line ? ':' + item.line : ''}`));
    if (key && resolvedKeys.has(key)) continue;
    if (key) resolvedKeys.add(key);
    resolved.push(item);
  }
  const skipped: SkippedItem[] = [];
  const skippedPaths = new Set<string>();
  for (const item of o.skipped || []) {
    const path = String(item?.path ?? '').trim(), reason = String(item?.reason ?? '').trim();
    if (!path || !reason || skippedPaths.has(path)) continue;
    skippedPaths.add(path);
    skipped.push({ path, reason });
  }

  const missingComplianceBlocks: string[] = [];
  const coveredComplianceBlocks: string[] = [];
  if (!issue) {
    for (const entry of o.compliance || []) {
      if (!entry?.requirements?.length) continue;
      const missingReqs = entry.requirements.filter(req => req.status === 'missing');
      const coveredReqs = entry.requirements.filter(req => req.status !== 'missing');
      const ordered = missingReqs.length ? [...missingReqs, ...coveredReqs] : entry.requirements;
      const rows = ordered.map(req => `- ${req.status === 'missing' ? w.complianceMissing : w.complianceCovered}${w.colon}${String(req.requirement || '').trim()}${req.evidence ? w.paren(String(req.evidence).trim()) : ''}`);
      const issueNumber = Number(entry.issue_number);
      const total = entry.requirements.length;
      if (missingReqs.length) {
        missingComplianceBlocks.push(groupDetails(w.complianceMissingSummary(issueNumber, missingReqs.length, coveredReqs.length, total), rows.join('\n'), true));
      } else {
        coveredComplianceBlocks.push(groupDetails(w.complianceCoveredSummary(issueNumber, coveredReqs.length, total), rows.join('\n'), false));
      }
    }
    if (uniquePending.length) {
      const rows = sortPending(uniquePending).flatMap(item => bullet(w, item, {
        showSeverity: true,
        url: item.url,
        status: item.status === 'new' ? w.new : item.status === 'carried' ? w.carried : undefined,
        nonBlocking: item.actionable === false,
      }));
      parts.push(groupDetails(w.pending(uniquePending.length), rows.join('\n'), true));
    }
    if (missingComplianceBlocks.length) parts.push(...missingComplianceBlocks);
    if (o.walkthrough?.layers?.length) {
      const rows = o.walkthrough.layers.map(layer => {
        const files = Array.isArray(layer.files) && layer.files.length ? w.paren(layer.files.map(file => `\`${file}\``).join(w.list)) : '';
        return `- **${plainTitle(layer.title)}**${w.colon}${String(layer.summary || '').trim()}${files}`;
      });
      const body = [...rows, '', `**${w.impact}**${w.colon}${String(o.walkthrough.impact || '').trim()}`].join('\n');
      parts.push(groupDetails(w.walkthrough(o.walkthrough.layers.length), body, false));
    }
    if (coveredComplianceBlocks.length) parts.push(...coveredComplianceBlocks);
    if (resolved.length) {
      const rows = resolved.map(item => {
        const lineItem = { ...item, url: item.html_url, body: undefined };
        const [row] = bullet(w, lineItem, { showSeverity: true });
        return row;
      });
      parts.push(groupDetails(w.resolvedGroup(resolved.length), rows.join('\n')));
    }
    if (skipped.length) {
      parts.push(groupDetails(w.skipped(skipped.length), skipped.map(item => `- \`${item.path}\`${w.sep}${item.reason}`).join('\n')));
    }
  } else {
    const { missingItems, confirmedFindings } = groupIssueFindings(uniquePending, decision?.missing_items || [], needsInfo);
    const confirmed: Array<{ title?: string; body?: string; url?: string; severity?: string }> = [];
    const confirmedKeys = new Set<string>();
    const pushConfirmed = (item: { title?: string; body?: string; url?: string; severity?: string }) => {
      const key = dedupeKey(String(item.body || item.title || ''));
      if (!key || confirmedKeys.has(key)) return;
      confirmedKeys.add(key);
      confirmed.push(item);
    };
    for (const item of confirmedFindings) {
      pushConfirmed({ title: issueTitle(item, w), body: String(item.body || '').trim() === issueTitle(item, w) ? '' : String(item.body || '').trim(), url: item.url || undefined, severity: item.severity || undefined });
    }
    if (decision?.context) pushConfirmed({ title: w.background, body: decision.context });
    for (const option of decision?.options || []) {
      const recommended = option.recommended ? (o.language === 'zh' ? `（${w.recommended}）` : ` (${w.recommended})`) : '';
      const label = `${option.id ? option.id + '. ' : ''}${option.title || ''}${recommended}`.trim();
      const body = [
        option.summary || '',
        option.pros ? `${w.pros}${w.colon}${option.pros}` : '',
        option.cons ? `${w.cons}${w.colon}${option.cons}` : '',
      ].filter(Boolean).join('\n');
      if (label) pushConfirmed({ title: label, body });
    }
    if (missingItems.length) {
      const rows = missingItems.flatMap(entry => {
        const firstItem = entry.items[0];
        if (!firstItem) return entry.text ? [`- ${entry.text}`] : [];
        const title = entry.items.map(item => plainTitle(item.title) || plainTitle(item.human_action)).find(Boolean) || entry.text || issueTitle(firstItem, w);
        return flatIssueItem(w, { ...firstItem, title, body: missingDetails(entry, title) || firstItem.body });
      });
      parts.push(groupDetails(w.missing(missingItems.length), rows.join('\n'), true));
    }
    if (confirmed.length) {
      const rows = confirmed.flatMap(item => flatIssueItem(w, item));
      parts.push(groupDetails(w.confirmed(confirmed.length), rows.join('\n')));
    }
  }
  if (o.deliverySummary) parts.push(...renderDeliverySummaryMarkdown(o.deliverySummary, o.language));
  if (o.coverage) parts.push(o.coverage);
  return parts.filter(Boolean).join('\n\n');
}
