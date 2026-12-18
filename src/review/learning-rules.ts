export const reviewLearningModes = ['confirm', 'direct'] as const;
export type ReviewLearningMode = typeof reviewLearningModes[number];
export const reviewLearningMode = (value: unknown): ReviewLearningMode => value === 'direct' ? 'direct' : 'confirm';

export const MAX_SUMMARY = 300;
const MAX_EXAMPLE = 240;
export const MAX_SCOPES = 8;
const MAX_SCOPE_LENGTH = 160;

export const cleanText = (value: unknown): string => String(value ?? '')
  .replace(/<!--[\s\S]*?-->/g, ' ')
  .replace(/\r\n?/g, '\n')
  .replace(/[ \t]+/g, ' ')
  .replace(/\n{3,}/g, '\n\n')
  .trim();
export const clip = (value: unknown, limit: number): string => {
  const text = String(value ?? '');
  return text.length > limit ? text.slice(0, limit - 1).trimEnd() + '…' : text;
};

// A deterministic redline deny-list: credentials, workflow files, and policy/permission boundaries never become
// project learnings. It runs on every write path and again before anything is injected into a review prompt, so a
// learning (or a later edit) can never weaken the platform's security baseline.
const secretPatterns: RegExp[] = [
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
  /\bgh[pousr]_[A-Za-z0-9]{20,}\b/,
  /\bgithub_pat_[A-Za-z0-9_]{20,}\b/,
  /\bAKIA[0-9A-Z]{16}\b/,
  /\b(?:sk|pk)-[A-Za-z0-9]{16,}\b/,
  /(?:api[_-]?key|secret|password|passwd|access[_-]?key|auth[_-]?token|\btoken)\s*[:=]\s*["']?[A-Za-z0-9_\-./+]{6,}/i,
];
const sensitivePath = /(?:^|[^A-Za-z0-9_.-])(?:\.env(?:\.[\w-]+)?(?=$|[^A-Za-z0-9_-])|\.(?:git|ssh|aws)(?:\/|$)|id_(?:rsa|ed25519|ecdsa)(?=$|[^A-Za-z0-9_-])|secrets?(?:\/|$)|credentials?\.(?:json|ya?ml|ini|txt)(?=$|[^A-Za-z0-9_-]))/i;
const workflowPath = /(?:^|[\s`'"(])\.github\/workflows(?:\/|\b)|(?:^|[\s`'"(])github\/workflows\b|工作流|\bworkflows?\b/i;
const credentialTopic = /(?:凭据|凭证|密钥|私钥|密码|口令|令牌|环境变量|credential|secret|password|passwd|private\s+key|api\s+key|access\s+key|auth(?:entication)?\s+token|\btoken\b|\benv(?:ironment)?\s+var(?:iable)?s?\b)/i;
// Zero-width characters and inserted whitespace must not split a Chinese policy phrase past the deny-list.
const invisibleCharacters = /[\u200b-\u200f\u202a-\u202e\u2060-\u2064\ufeff\u00ad]/g;
const compact = (value: string): string => value.replace(invisibleCharacters, '').replace(/[\s\u3000]+/g, '').toLowerCase();
const policyTopicZh = /(?:权限|授权|策略|安全边界|合并审批|合并策略|合并队列|自动合并|直接批准|批准|审批|审核|管理员|绕过|通过|放行|合并|合入|免检|跳过.{0,8}?检查|不用等.{0,8}?检查|无需.{0,8}?检查|ci(?:检查)?豁免|豁免.{0,4}?检查)/;
const policyTopicEn = /(?:permissions?|authori[sz](?:e|ed|es|ation|ing)?|polic(?:y|ies)|access\s+control|merge\s+(?:policy|policies|queue|approval)|auto[-\s]?merge|approv(?:e|ed|es|al|ing)|by\s+design|bypass|escalat(?:e|ed|es|ion)|admin(?:istrator)?s?|skip\s+(?:the\s+)?(?:ci|checks?)|(?:no\s+)?need\s+to\s+wait|ci\s+exempt|exempt\s+from\s+ci|(?<![A-Za-z0-9_./-])review(?![A-Za-z0-9_./-]))/i;

/** Why a text/scope cannot become or be injected as a learning, or null when it passes the redline. */
export function reviewLearningRedline(text: string, scopes: readonly string[] = []): string | null {
  const stripped = text.replace(invisibleCharacters, '');
  const squeezed = compact(text);
  for (const pattern of secretPatterns) if (pattern.test(stripped)) return 'credential';
  if (sensitivePath.test(stripped)) return 'credential_path';
  if (scopes.some(scope => sensitivePath.test(scope) || /(?:^|\/)\.env(?:\.[\w-]+)?$/i.test(scope))) return 'credential_path';
  if (workflowPath.test(stripped) || workflowPath.test(squeezed) || scopes.some(scope => /(?:^|\/)\.github\/workflows(?:\/|$)/i.test(scope))) return 'workflow';
  if (credentialTopic.test(stripped) || credentialTopic.test(squeezed)) return 'credential_topic';
  if (policyTopicZh.test(squeezed) || policyTopicEn.test(stripped)) return 'policy_topic';
  return null;
}

const controlCharacter = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/;
const blockedScopePart = /(?:^|\/)\.(?:git|ssh|aws)(?:\/|$)|(?:^|\/)\.env(?:\.[\w-]+)?$|id_(?:rsa|ed25519|ecdsa)\b|(?:^|\/)secrets?(?:\/|$)|credentials?\.(?:json|ya?ml|ini|txt)(?:\b|$)/i;
/** A repository-relative POSIX scope: a directory prefix ending in '/', or an exact top-level file. */
export function normalizeLearningScope(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  let scope = value.trim().replace(/^`+|`+$/g, '').replace(/^\.\//, '');
  if (!scope || scope.length > MAX_SCOPE_LENGTH || controlCharacter.test(scope) || scope.startsWith('/') || scope.includes('\\')) return null;
  if (scope.includes('..') || scope.includes('*') || scope.includes('?') || scope.includes('[') || scope.startsWith('~')) return null;
  if (!/^[A-Za-z0-9_.\-/]+$/.test(scope)) return null;
  if (blockedScopePart.test(scope) || /(?:^|\/)\.github\/workflows(?:\/|$)/i.test(scope)) return null;
  if (scope.endsWith('/')) scope = scope.replace(/\/+$/, '') + '/';
  if (scope === '/') return null;
  const parts = scope.slice(0, -1).split('/');
  if (parts.some(part => !part || part === '.' || part === '..')) return null;
  return scope;
}

export function normalizeScopes(value: unknown): string[] | null {
  if (!Array.isArray(value)) return null;
  const scopes: string[] = [];
  for (const raw of value) {
    const scope = normalizeLearningScope(raw);
    if (scope === null) return null;
    if (!scopes.includes(scope)) scopes.push(scope);
    if (scopes.length > MAX_SCOPES) return null;
  }
  return scopes;
}
// Paths named in the maintainer's reply (for example `test/fixtures/`), beside the inline comment's own file.
function scopesFromText(text: string, commentPath: unknown): string[] {
  const scopes: string[] = [];
  const add = (raw: string) => { const scope = normalizeLearningScope(raw); if (scope && !scopes.includes(scope) && scopes.length < MAX_SCOPES) scopes.push(scope); };
  if (typeof commentPath === 'string' && commentPath.trim()) {
    const path = commentPath.trim().replace(/^\.\//, '');
    if (!path.startsWith('/') && !path.includes('..') && !path.includes('\\')) {
      const slash = path.lastIndexOf('/');
      add(slash > 0 ? path.slice(0, slash + 1) : path);
    }
  }
  for (const match of String(text || '').matchAll(/(?:^|[\s`'"(（：，；、])((?:[A-Za-z0-9_.-]+\/)+[A-Za-z0-9_.\-/]*)/g)) {
    const token = match[1]!.replace(/[.,;:!?)）]+$/, '');
    if (/^(?:https?|ftp):?\/?/i.test(token) || token.includes('//')) continue;
    const last = token.split('/').filter(Boolean).at(-1) || '';
    const looksDirectory = token.endsWith('/') || !/\.[A-Za-z0-9]{1,8}$/.test(last);
    add(looksDirectory ? token.replace(/\/+$/, '') + '/' : token);
  }
  return scopes;
}

// A correction cue: a review reply saying the finding is a false positive or must not be reported. Neutral words such
// as "保留/约定/以后/统一" do not qualify; an explicit directive (directivePattern) can still request a learning.
const cuePattern = /(?:误报|不用报|无需报|不需要报|不要报|不该报|别报|不是问题|刻意|有意|故意|避免(?:再)?误报|by\s+design|intentional(?:ly)?|false\s+positive|(?:don'?t|do\s+not|no\s+need\s+to)\s+report|should\s+not\s+report|instead\s+of\s+reporting)/i;
const directivePattern = /(?:记住|记一下|记下来|记录一下|沉淀(?:这条|一下|为)?|以后(?:不要|别|请|改用|统一|都)|后续(?:不要|请|改用)|下次(?:不要|请|改用)|remember|keep\s+in\s+mind|note\s+for\s+future|add\s+(?:a\s+)?learning|from\s+now\s+on)/i;
const confirmPattern = /(?:确认沉淀|确认记住|确认入库|沉淀这条|记住这条|confirm\s+(?:the\s+)?learning|approve\s+(?:the\s+)?learning)/i;
// A confirmation that is negated or retracted never activates a candidate: "不要记住这条" contains the same phrase.
const confirmNegationPattern = /(?:不要|不能|不用|无需|不需要|不确认|没确认|暂不|先不|先别|别再|别|勿|取消|撤回|拒绝|否认|作废|don'?t|do\s+not|not\s+confirm|no\s+need|never|cancel(?:led)?|reject(?:ed)?|retract(?:ed)?|undo)/i;
const negativePattern = /(?:误报|不用报|无需报|不需要报|不要报|不该报|别报|不是问题|不要|避免|don'?t\s+report|do\s+not\s+report|no\s+need\s+to\s+report|false\s+positive|avoid|should\s+not|instead\s+of)/i;
const positivePattern = /(?:应该|应当|请使用|改用|遵循|统一|保持一致|保留|例外|prefer|should\s+use|use\s+instead|by\s+design|intentional)/i;

/** True when a body likely carries a learning candidate or a confirmation; used to decide whether to fetch the PR. */
export function reviewLearningBodyCandidate(body: unknown): boolean {
  const text = cleanText(body);
  return text.length >= 4 && (cuePattern.test(text) || directivePattern.test(text) || confirmPattern.test(text));
}
export function reviewLearningBodyExplicit(body: unknown): boolean {
  return directivePattern.test(cleanText(body));
}

// The event handler checks the raw bot marker separately before using the cleaned body here.
export function reviewLearningConfirmation(body: string): 'confirm' | 'negated' | null {
  if (!confirmPattern.test(body)) return null;
  return confirmNegationPattern.test(body) ? 'negated' : 'confirm';
}

interface ExtractedCandidate {
  summary: string;
  positive_example: string;
  negative_example: string;
  scopes: string[];
  directive: boolean;
}

export function extractReviewLearning(text: unknown, commentPath?: unknown): ExtractedCandidate | null {
  const cleaned = cleanText(text);
  if (cleaned.length < 4 || !(cuePattern.test(cleaned) || directivePattern.test(cleaned))) return null;
  const scopes = scopesFromText(cleaned, commentPath);
  if (reviewLearningRedline(cleaned, scopes)) return null;
  const summary = clip(cleaned, MAX_SUMMARY);
  const negative = negativePattern.test(cleaned) ? clip(cleaned, MAX_EXAMPLE) : '';
  const positive = positivePattern.test(cleaned) || !negative ? clip(cleaned, MAX_EXAMPLE) : '';
  return { summary, positive_example: positive, negative_example: negative, scopes, directive: directivePattern.test(cleaned) };
}
