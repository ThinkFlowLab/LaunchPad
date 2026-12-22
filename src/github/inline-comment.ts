// The comment body is also read by later reviews. Keep the on-wire markers compatible with older comments.
interface FindingMeta {
  title?: string;
  severity?: 'low' | 'medium' | 'high';
}

type FindingFields = { title?: unknown; severity?: unknown };

function findingMeta(finding: FindingFields): FindingMeta {
  const meta: FindingMeta = {};
  if (typeof finding.title === 'string' && finding.title.trim()) meta.title = finding.title.trim();
  const severity = finding.severity;
  if (severity === 'low' || severity === 'medium' || severity === 'high') meta.severity = severity;
  return meta;
}

/**
 * The commit-suggestion block (#133): the replacement content a person can apply with GitHub's one-click
 * "Commit suggestion". The content is exact: only line endings normalize, leading/trailing blank lines stay (they
 * are part of the replacement) and a single trailing newline is just the final line's terminator. The fence grows
 * past the longest backtick run that starts a line — including runs behind up to three leading spaces, which
 * CommonMark still counts as a closing fence — so fenced content of its own (docs, nested or indented code
 * blocks) cannot close the suggestion block. Returns null when there is nothing to render; the caller then leaves
 * the comment body alone.
 */
export function suggestionBlock(replacement: unknown): string | null {
  if (typeof replacement !== 'string') return null;
  const content = replacement.replace(/\r\n?/g, '\n');
  if (!content.trim()) return null;
  let longest = 0;
  for (const line of content.split('\n')) {
    const ticks = /^ {0,3}(`+)/.exec(line)?.[1] ?? '';
    if (ticks.length > longest) longest = ticks.length;
  }
  const fence = '`'.repeat(Math.max(3, longest + 1));
  return `${fence}suggestion\n${content}${content.endsWith('\n') ? '' : '\n'}${fence}`;
}

export function inlineCommentBody(
  finding: FindingFields & { id: string; body: string; suggested_replacement?: unknown },
  kind: 'reply' | 'review',
): string {
  // A suggestion block only rides a review comment, where a real diff position makes it committable; the finding
  // marker stays the last marker on the wire so a replacement quoting another marker cannot win.
  const block = kind === 'review' ? suggestionBlock(finding.suggested_replacement) : null;
  const body = finding.body + (block ? `\n\n${block}` : '') + `\n\n<!-- dept-bot-finding:${finding.id} -->`;
  if (kind === 'reply') return body;
  const meta = findingMeta(finding);
  return meta.title || meta.severity ? body + `\n<!-- dept-bot-meta:${encodeURIComponent(JSON.stringify(meta))} -->` : body;
}

// The finding text can itself quote a marker. The publisher appends its ID last.
export function findingMarkerId(body: unknown): string | null {
  let id: string | null = null;
  for (const match of String(body || '').matchAll(/<!--\s*dept-bot-finding:(.*?)\s*-->/g)) id = match[1]?.trim() || id;
  return id;
}

function readCommentMeta(body: unknown): FindingMeta {
  const token = /<!--\s*dept-bot-meta:([^\s>]+)\s*-->/.exec(String(body || ''))?.[1];
  if (!token) return {};
  try {
    const value = JSON.parse(decodeURIComponent(token));
    return value && typeof value === 'object' ? findingMeta(value) : {};
  } catch {
    return {};
  }
}

export function pendingCommentMeta(finding: FindingFields, priorBody?: unknown): FindingMeta {
  const current = findingMeta(finding);
  return priorBody ? { ...readCommentMeta(priorBody), ...current } : current;
}

function firstLineTitle(body: string): string {
  const first = body.split('\n')
    .map(row => row.replace(/^\s*(?:#{1,6}\s+|>\s?)+/, '').replace(/\*+/g, '').trim())
    .find(Boolean) || '';
  return first.length > 160 ? first.slice(0, 159) + '…' : first;
}

// Only resolved findings use a first-line fallback when the original comment has no saved title.
export function resolvedCommentDetails(body: unknown) {
  const meta = readCommentMeta(body);
  const clean = String(body || '')
    .replace(/\n*<!--\s*dept-bot-finding:[^>]*-->/g, '')
    .replace(/\n*<!--\s*dept-bot-meta:[^>]*-->/g, '')
    .trim();
  const title = meta.title || firstLineTitle(clean);
  return { ...(title ? { title } : {}), ...(meta.severity ? { severity: meta.severity } : {}), ...(clean ? { body: clean } : {}) };
}
