import { createSign } from 'node:crypto';
import { type Store, type Row } from '../storage/database.js';
import { digest } from '../core/security.js';
import { appBucket, blockedUntil, bucketName, clearSecondaryStrikes, installationBucket, rateLimitOwner, refused, userBucket, utcTime, type Bucket } from './rate-limits.js';
import { GithubPacerBlockedError, GithubPacerDeferredError, pacingReasonLabel } from './pacer.js';
import { GithubGatewayNetworkError, revokeInstallationToken, revokedByBot, storeGithubGateway, type GithubGatewayResult } from './gateway.js';
import { errorBody, networkReason, Redactor, safePath, stop, TaskError } from '../agent/common.js';
import { installationExecutionDenied } from '../installations/archive.js';
import { recordAccountActor } from '../app/accounts.js';
import { readAccount } from '../tasks/repo/reads.js';

export { revokeInstallationToken };

type SnapshotTree = {tree:any[],directory_fallback:boolean};
const treeCache=new WeakMap<object,Map<string,Promise<SnapshotTree>>>();
const commitTreeCache=new WeakMap<object,Map<string,Promise<SnapshotTree>>>();
const MAX_ERROR_DETAIL_LENGTH = 320;
const MAX_ERROR_BASE_WITH_ITEMS_LENGTH = 160;
const MAX_ERROR_ITEMS = 8;

function formatGithubErrorItem(item: unknown): string {
  if (typeof item === 'string') return item.trim();
  if (!item || typeof item !== 'object' || Array.isArray(item)) return '';
  const entry = item as Record<string, unknown>;
  const fieldText = (key: string) => (typeof entry[key] === 'string' ? entry[key].trim() : '');
  const resource = fieldText('resource');
  const field = fieldText('field');
  const code = fieldText('code');
  const message = fieldText('message');
  const target = [resource, field].filter(Boolean).join('.');
  const reason = message
    ? (code && code !== 'custom' && !message.toLowerCase().includes(code.toLowerCase()) ? `${message} (${code})` : message)
    : code;
  if (target && reason) return `${target}: ${reason}`;
  return reason || target;
}

export function errorDetail(error: unknown, redactor: Redactor, token: string, status: number): string {
  const clean = (raw: string): string => {
    const withoutToken = token ? raw.replaceAll(token, '[REDACTED]') : raw;
    return redactor.text(withoutToken).replace(/\s+/g, ' ').trim();
  };
  const payload = error && typeof error === 'object' && !Array.isArray(error) ? (error as Record<string, unknown>) : null;
  const rawMessage = typeof error === 'string' ? error : typeof payload?.message === 'string' ? payload.message : '';
  const base = rawMessage ? clean(rawMessage) : '';
  const items: string[] = [];
  if (Array.isArray(payload?.errors)) {
    const seen = new Set<string>();
    for (const rawItem of payload.errors) {
      const formatted = formatGithubErrorItem(rawItem);
      if (!formatted) continue;
      const cleaned = clean(formatted);
      if (!cleaned || cleaned === base || seen.has(cleaned)) continue;
      seen.add(cleaned);
      items.push(cleaned);
      if (items.length >= MAX_ERROR_ITEMS) break;
    }
  }
  let detail: string;
  if (base && items.length) {
    const clippedBase = base.length > MAX_ERROR_BASE_WITH_ITEMS_LENGTH
      ? `${base.slice(0, MAX_ERROR_BASE_WITH_ITEMS_LENGTH - 1).trimEnd()}…`
      : base;
    detail = `${clippedBase} (${items.join('; ')})`;
  } else {
    detail = base || items.join('; ');
  }
  if (!detail) return `GitHub HTTP ${status}`;
  detail = clean(detail);
  if (!detail) return `GitHub HTTP ${status}`;
  return detail.length > MAX_ERROR_DETAIL_LENGTH
    ? `${detail.slice(0, MAX_ERROR_DETAIL_LENGTH - 1).trimEnd()}…`
    : detail;
}
// Rule preflight and workspace preparation share the same complete listing for an immutable tree.
export function repositoryTree(github:Pick<GitHub,'request'|'path'>,sha:string):Promise<SnapshotTree>{
  let cache=treeCache.get(github);if(!cache){cache=new Map();treeCache.set(github,cache);}
  const saved=cache.get(sha);if(saved)return saved;
  const load=async():Promise<SnapshotTree>=>{
    const recursive=await github.request('GET',github.path('/git/trees/'+sha+'?recursive=1'));
    if(!recursive.truncated){
      if(!Array.isArray(recursive.tree))stop('repository_tree_invalid','waiting_environment',`Missing tree entries: ${sha}`);
      for(const entry of recursive.tree)safePath(entry.path);
      return {tree:recursive.tree,directory_fallback:false};
    }
    // Discard the partial recursive response and walk each directory from the fixed tree.
    const tree:any[]=[],pending=[{path:'',sha}];
    while(pending.length){
      const dir=pending.pop()!,part=await github.request('GET',github.path('/git/trees/'+dir.sha));
      if(part.truncated||!Array.isArray(part.tree))stop('repository_tree_invalid','waiting_environment',`Incomplete directory listing: ${dir.path||'/'} (${dir.sha})`);
      for(const entry of part.tree){
        safePath(entry.path);if(entry.path.includes('/'))stop('unsafe_repository_path',undefined,`Invalid directory entry: ${dir.path}/${entry.path}`);
        const path=dir.path?dir.path+'/'+entry.path:entry.path;safePath(path);tree.push({...entry,path});
        if(entry.type==='tree')pending.push({path,sha:entry.sha});
      }
    }
    return {tree,directory_fallback:true};
  };
  const result=load();cache.set(sha,result);result.catch(()=>cache!.delete(sha));return result;
}

/** Resolves a commit SHA to its immutable tree listing once per GitHub client instance. */
export function repositoryTreeForCommit(github:Pick<GitHub,'request'|'path'>,commitSha:string):Promise<SnapshotTree>{
  const key=String(commitSha||'').toLowerCase();
  let cache=commitTreeCache.get(github);if(!cache){cache=new Map();commitTreeCache.set(github,cache);}
  const saved=cache.get(key);if(saved)return saved;
  const load=async():Promise<SnapshotTree>=>{
    const commit=await github.request('GET',github.path('/git/commits/'+key));
    return repositoryTree(github,String(commit.tree.sha));
  };
  const result=load();cache.set(key,result);result.catch(()=>cache!.delete(key));return result;
}

// A GitHub App JWT signed in the control plane; it never leaves this process.
export function appJwt(appId: string, privateKey: string): string {
  const now = Math.floor(Date.now()/1000), encode = (v: unknown) => Buffer.from(JSON.stringify(v)).toString('base64url');
  const unsigned = encode({ alg: 'RS256', typ: 'JWT' }) + '.' + encode({ iat: now-60, exp: now+540, iss: appId });
  return unsigned + '.' + createSign('RSA-SHA256').update(unsigned).sign(privateKey).toString('base64url');
}
// The baseline permissions a GitHub App needs for review and development: the permission check compares existing Apps
// and installations with these, while onboarding and org-App manifests ask for `allPermissions` (app/access.ts) so new
// Apps cover every feature with zero gaps. Runtime tokens still request only what each use needs.
// A development pull request whose candidate actually modifies .github/workflows/ requests workflows: write on demand
// right before pushing its bot branch; see github/publisher.ts and tasks/pull-request.ts. github_write never does.
export const appPermissions: Record<string,string> = { contents:'write', issues:'write', pull_requests:'write', statuses:'write', actions:'write', checks:'write', metadata:'read' };
// The webhook events those Apps subscribe to: opened and updated Issues and PRs, their comments, reviews and review comments.
// installation and installation_repositories reach every App without a subscription. The permission check compares with these too.
export const appEvents = ['issues', 'pull_request', 'issue_comment', 'pull_request_review', 'pull_request_review_comment'];
export function missingEvents(subscribed: unknown, required: string[] = appEvents) { const have = Array.isArray(subscribed) ? subscribed.map(String) : []; return required.filter(name => !have.includes(name)); }
const permissionRank: Record<string,number> = { read:1, write:2, admin:3 };
export function missingPermissions(granted: unknown, required: Record<string,string> = appPermissions) {
  const have = granted && typeof granted === 'object' ? granted as Record<string,unknown> : {};
  return Object.entries(required).filter(([name, level]) => (permissionRank[String(have[name])] || 0) < permissionRank[level]!)
    .map(([name, level]) => ({ permission: name, required: level, current: typeof have[name] === 'string' ? have[name] as string : null }));
}
// What a task agent may read with its own token. Every value is read; installations that lack one simply omit it.
export const agentReadPermissions: Record<string,string> = { metadata:'read', contents:'read', issues:'read', pull_requests:'read', actions:'read', checks:'read', statuses:'read' };
// The account's actor (an App's bot user, or the bot account's user) rarely changes, so connect looks it up once an hour per
// account and credential rather than on every task. Bounded LRU + TTL eviction prevents unbounded growth across token rotations.
const DEFAULT_MAX_ACTOR_CACHE = 512;
let maxActorCache = DEFAULT_MAX_ACTOR_CACHE;
const actors = new Map<string, { at: number, id: string, login: string }>();
const actorTtlMs = 3600_000;

function pruneExpiredActors(now = Date.now()): void {
  for (const [key, entry] of actors) {
    if (now - entry.at >= actorTtlMs) actors.delete(key);
  }
}

function getCachedActor(key: string, now = Date.now()): { at: number, id: string, login: string } | undefined {
  const entry = actors.get(key);
  if (!entry) return undefined;
  if (now - entry.at >= actorTtlMs) {
    actors.delete(key);
    return undefined;
  }
  actors.delete(key);
  actors.set(key, entry);
  return entry;
}

function setCachedActor(accountId: string, key: string, entry: { at: number, id: string, login: string }): void {
  const accountPrefix = `${accountId}:`;
  for (const existingKey of [...actors.keys()]) {
    if (existingKey !== key && existingKey.startsWith(accountPrefix)) {
      actors.delete(existingKey);
    }
  }
  pruneExpiredActors(entry.at);
  actors.delete(key);
  actors.set(key, entry);
  while (actors.size > maxActorCache) {
    const oldest = actors.keys().next().value;
    if (oldest === undefined) break;
    actors.delete(oldest);
  }
}

/** Diagnostic and test helpers for the bounded GitHub actor lookup cache. */
export function getGithubActorCacheSizeForTest(): number {
  pruneExpiredActors();
  return actors.size;
}

export function setGithubActorCacheLimitForTest(limit: number | null): void {
  maxActorCache = limit === null ? DEFAULT_MAX_ACTOR_CACHE : Math.max(1, Math.floor(limit));
  while (actors.size > maxActorCache) {
    const oldest = actors.keys().next().value;
    if (oldest === undefined) break;
    actors.delete(oldest);
  }
}

export function clearGithubActorCacheForTest(): void {
  actors.clear();
}
// An App client mints a new installation token once its current one has less than this left. It is longer than the ten
// minutes after which a Pi session asks for its read token again (runner/token-exchange.mjs), so that request gets a new one.
export const renewBeforeMs = 15 * 60_000;
export class GitHub {
  // What the App installation itself grants and receives, read on connect; null for a bot account.
  installationEvents: string[] | null = null; installationPermissions: Record<string,string> | null = null;
  token = ''; actorId = ''; actorLogin = ''; fullName = ''; defaultBranch = ''; expiresAt = ''; permissions: Record<string,string> = {};
  // The repository's HTTPS clone URL as GitHub reports it; the Git cache fetches from it without putting the token in it.
  cloneUrl = '';
  // A publication fence runs after guards and quota checks, immediately before a write is sent.
  beforeWrite?: () => void | Promise<void>;
  // The HTTP status of the latest answer (github_write records it for audit).
  status = 0;
  // The rate-limit windows this client's credentials count against: the App's JWT, and the installation (or the bot
  // account's user) for the token.
  private jwt = ''; private jwtAt = 0; private installationId = ''; private appWindow?: Bucket; private tokenWindow?: Bucket;
  // Who holds this client, named when GitHub refuses one of its tokens (#711).
  purpose = 'control_plane';
  // Request priority against the unified GitHub gateway quota bucket ('background' yields low-watermark quota to interactive work).
  priority: 'interactive' | 'background' = 'interactive';
  // Every installation token this client minted, oldest first: an App client renews its token, and whoever revokes the
  // client's tokens at the end revokes all of them. The permissions the tokens are minted with stay the same.
  readonly minted: { token: string, at: number, expiresAt: string, reason: string, revoked?: boolean }[] = [];
  private tokenRequest?: Record<string,string>;
  // Checks each token right after it is minted (a read-only token's permissions); a failure stops before the token is used.
  checkToken?: () => void;
  constructor(readonly store: Store, readonly repository: Row, readonly redactor: Redactor,
    readonly guard: () => Promise<void>, readonly apiUrl = 'https://api.github.com') {}
  path(suffix = ''): string { return '/repos/' + this.fullName.split('/').map(encodeURIComponent).join('/') + suffix; }
  // The App's JWT lives nine minutes; a client that outlives it signs a new one with the account's current key.
  private async appToken(): Promise<string> {
    if (this.jwt && Date.now() - this.jwtAt < 5 * 60_000) return this.jwt;
    const account = await readAccount(this.store, String(this.repository.account_id), true);
    const key = account?.type === 'github_app' ? this.store.secrets.open(account.credentials, `account:${account.id}`).private_key : null;
    if (!key) return stop('github_credentials_missing', 'waiting_configuration', 'GitHub App 账号未保存私钥，请重新配置凭据。');
    this.redactor.add(String(key));
    this.jwt = appJwt(String(account!.app_id), String(key)); this.jwtAt = Date.now(); this.redactor.add(this.jwt);
    return this.jwt;
  }
  private async mint(reason: string) {
    const access = await this.request('POST', `/app/installations/${this.installationId}/access_tokens`, { repository_ids:[Number(this.repository.id)], permissions:this.tokenRequest }, false, await this.appToken());
    const token = String(access?.token || ''); if (!token) stop('github_token_missing', 'waiting_permission', `GitHub 未返回安装 ${this.installationId} 的访问令牌。`); this.redactor.add(token);
    this.token = token; this.expiresAt = String(access.expires_at || '');
    this.permissions = access.permissions && typeof access.permissions === 'object' ? access.permissions : { ...this.tokenRequest };
    this.minted.push({ token, at: Date.now(), expiresAt: this.expiresAt, reason });
    this.checkToken?.();
  }
  /**
   * An installation token lives an hour, and a review attempt often runs longer than that. An App client replaces its token
   * once less than renewBeforeMs remain, before using it: every request does this, and so does a caller that hands the token
   * on. The earlier token is not revoked here; whoever holds it may still finish with it before it expires.
   */
  async fresh() {
    if (this.installationId && this.tokenRequest && Date.parse(this.expiresAt) - Date.now() < renewBeforeMs) await this.renew('expiring');
    return this;
  }
  // Concurrent requests that find the token expiring or refused share one new token.
  private renewing?: Promise<void>;
  private renew(reason: string) { return this.renewing ??= this.mint(reason).finally(() => { this.renewing = undefined; }); }
  // When and why one of this client's tokens was minted, and whether the bot revoked it; never the token itself.
  private describe(token: string) {
    const entry = this.minted.find(m => m.token === token), revoked = revokedByBot(token);
    if (!entry) return `${this.purpose} 客户端未登记的令牌`;
    return `${this.purpose} 客户端 ${new Date(entry.at).toISOString()} 签发（${entry.reason}），${entry.expiresAt || '到期时间未知'} 到期，`
      + (revoked ? `已由 bot 的 ${revoked.by} 在 ${new Date(revoked.at).toISOString()} 吊销` : '未被 bot 吊销');
  }
  /** Revokes every installation token this client minted, once each; a Token account's own token is left alone. */
  async revokeTokens(by: string) {
    for (const entry of this.minted) if (!entry.revoked) { entry.revoked = true; await storeGithubGateway(this.store).revokeToken(this.apiUrl, entry.token, { by, bucket: this.tokenWindow }).catch(() => false); }
  }
  /** The active quota bucket for this client's installation or user token. */
  get bucket(): Bucket | undefined { return this.tokenWindow; }
  // replaced: the token a first 401 replaced. GitHub answers 401 for a token that expired or was revoked; an installation
  // token this client minted is then minted again and the request sent once more. Only a second 401 stops the task.
  async request(method: string, path: string, body?: unknown, allow404 = false, token = this.token, allowEmptyRepository = false, snapshotBlob = false, jobLogs = false, replaced?: string, artifactMaxBytes?: number, accept = 'application/vnd.github+json'): Promise<any> {
    // Sent with the client's own token: a concurrent request may renew it while the checks below wait for PostgreSQL.
    const own = token === this.token;
    await this.guard();
    this.store?.checkAuthorization();
    if (this.store && await installationExecutionDenied(this.store, String(this.repository.account_id), String(this.repository.id)))
      stop('github_installation_access_revoked', 'waiting_permission', 'GitHub App 安装已暂停、卸载或正在核实范围，等待安装同步确认。');
    if (own) token = this.token;
    const renewable = !!token && token === this.token && !!this.installationId && !!this.tokenRequest;
    if (renewable) { await this.fresh(); token = this.token; }
    // Short-lived tokens minted via `withPermissions()` belong to the same installation bucket as `this.token`.
    const window = !token ? undefined : token === this.jwt ? this.appWindow : this.tokenWindow;
    const redirectedDownload = jobLogs || artifactMaxBytes !== undefined;
    let gatewayResult: GithubGatewayResult;
    try {
      gatewayResult = await storeGithubGateway(this.store).request({
        apiUrl: this.apiUrl,
        method,
        path,
        token,
        bucket: window,
        body,
        headers: { Accept: accept },
        redirect: redirectedDownload ? 'manual' : 'error',
        timeoutMs: 30000,
        guard: this.guard,
        beforeWrite: this.beforeWrite,
        clearStrikes: path !== '/graphql',
        checkBlocked: !!window,
        observeRateLimit: !!window,
        recordRefusal: !!window,
        priority: this.priority,
      });
    } catch (error) {
      if (error instanceof GithubPacerBlockedError) {
        const targetBucket = window ?? { key: error.bucketKey, kind: 'anonymous', account_id: '__anonymous__' } as Bucket;
        stop('github_rate_limited', 'retry_wait', `GitHub 流控：${bucketName(targetBucket)}本小时的请求额度已用完，${utcTime(error.until)} 重置后继续（${method} ${path} 未发送）。`, error.until - Date.now(), targetBucket.key);
      }
      if (error instanceof GithubPacerDeferredError) {
        const targetBucket = window ?? { key: error.bucketKey, kind: 'anonymous', account_id: '__anonymous__' } as Bucket;
        const until = Date.now() + error.waitMs;
        stop('github_rate_limited', 'retry_wait', `GitHub 平台排队限流（${pacingReasonLabel(error.reason)}）：${bucketName(targetBucket)}需等待至 ${utcTime(until)} 后继续（${method} ${path} 未发送）。`, error.waitMs, targetBucket.key);
      }
      if (error instanceof GithubGatewayNetworkError) {
        return stop(method === 'GET' ? 'github_unavailable' : 'github_response_unknown', 'retry_wait',
          this.redactor.text(`GitHub 请求 ${method} ${path} 失败：${networkReason(error.causeError, 30000)}${method==='GET'?'':'，写入结果尚未确认'}。`));
      }
      throw error;
    }
    let response = gatewayResult.response;
    this.status = response.status;
    if (redirectedDownload && response.status === 302) {
      // Only a fixed Actions job-log or artifact-zip endpoint can enter this branch. The URL is supplied by GitHub,
      // never by a model; signed storage requests deliberately carry no GitHub authorization header.
      const location = response.headers.get('location'); await response.body?.cancel().catch(() => {});
      const redirectErr = jobLogs ? 'github_log_redirect_invalid' : 'github_artifact_redirect_invalid';
      const downloadErr = jobLogs ? 'github_log_download_failed' : 'github_artifact_download_failed';
      const label = jobLogs ? '日志' : '构建产物';
      let address: URL;
      try { address = new URL(location || ''); } catch { return stop(redirectErr, undefined, `GitHub ${label}下载没有返回有效地址。`); }
      if (address.username || address.password || address.hash || (address.protocol !== 'https:' && !(address.protocol === 'http:' && address.origin === new URL(this.apiUrl).origin)))
        return stop(redirectErr, undefined, `GitHub ${label}下载返回了不安全的地址，已拒绝读取。`);
      await this.guard();
      try { response = await fetch(address, { method: 'GET', redirect: 'error', signal: AbortSignal.timeout(30000) }); }
      catch { return stop(downloadErr, 'retry_wait', `GitHub ${label}下载失败，未转发 GitHub 令牌或记录临时下载地址。`); }
      if (!response.ok) { await response.body?.cancel().catch(() => {}); return stop(downloadErr, 'retry_wait', `GitHub ${label}存储返回 HTTP ${response.status}，可稍后重试读取。`); }
    }
    // A followed redirect that fails has already stopped above, so a 401 here is GitHub's answer to the token.
    if (response.status === 401 && renewable && !replaced) {
      await response.body?.cancel().catch(() => {});
      // Another request of this client may already have replaced the refused token.
      if (this.token === token) await this.renew('after_401'); else await this.renewing;
      return this.request(method, path, body, allow404, this.token, allowEmptyRepository, snapshotBlob, jobLogs, token, artifactMaxBytes, accept);
    }
    if (response.status === 404 && allow404) {
      await response.body?.cancel().catch(() => {});
      return null;
    }
    if (!response.ok) {
      const error=await errorBody(response),detail=errorDetail(error,this.redactor,token,response.status);
      // Ref reads report an empty repository as 409; writes and other conflicts must still fail.
      if(response.status===409&&allowEmptyRepository&&['Git Repository is empty.','Git Repository is empty'].includes(error?.message))return null;
      if(snapshotBlob&&[403,413,422].includes(response.status)){
        // Do not mistake denied permissions or rate limiting for a file-size exclusion.
        if(error?.errors?.some?.((e:any)=>e.code==='too_large')||/\b(?:blob|file)\b.*\btoo large\b/i.test(error?.message||''))
          return {skipped:true,status:response.status,size:error?.size,message:error?.message?errorDetail(error.message,this.redactor,token,response.status):'Blob too large for GitHub API'};
      }
      const retryAfter=response.headers.get('retry-after'),limited=[403,429].includes(response.status)&&
        (retryAfter!==null||response.headers.get('x-ratelimit-remaining')==='0'||/rate[\s_-]*limit|abuse[\s_-]*(?:detection|detected)/i.test(String(error?.message||'')+' '+String(error?.documentation_url||'')));
      // GitHub's own message is often only "Server Error": name the request and status too. A 5xx also keeps
      // GitHub's request ID, the only handle GitHub has for tracing that response.
      const said=detail===`GitHub HTTP ${response.status}`?'':detail;
      const requestId=response.status>=500?response.headers.get('x-github-request-id')?.match(/^[A-Za-z0-9:._-]{1,80}$/)?.[0]:undefined;
      const explain=(message:string,note='')=>this.redactor.text(`GitHub 请求 ${method} ${path} 返回 HTTP ${response.status}${note}`
        +(message?'：'+message:'')+(requestId?`（GitHub 请求 ID：${requestId}）`:''));
      // Without a time from GitHub the task backs off on its own (a minute, doubling up to 15 minutes).
      if(limited){const now=Date.now(),{until,reported}=gatewayResult.rateLimited ?? await refused(this.store,window,response.headers,now,gatewayResult.spec.resource);
        stop('github_rate_limited','retry_wait',explain(said||'rate limit exceeded',reported?`，${utcTime(until)} 后重试`:'，GitHub 未给出恢复时间，稍后重试（每次等待加倍）'),reported?until-now:undefined,window?.key);}
      // The second 401 in a row says which tokens GitHub refused, so a person can tell a revoked installation from a bot fault.
      const again = response.status === 401 && replaced ? this.redactor.text(
        `。bot 签发的安装令牌被拒绝后已重新签发并重试一次，仍返回 401。被拒的令牌：${this.describe(replaced)}；重新签发的令牌：${this.describe(token)}。`) : '';
      if ([401,403,404].includes(response.status)) stop('github_permission_' + response.status, 'waiting_permission',explain(said) + again);
      if (response.status >= 500 && method !== 'GET') stop('github_response_unknown', 'retry_wait',explain(said,'，写入结果尚未确认'));
      stop('github_http_' + response.status, response.status === 429 || response.status >= 500 ? 'retry_wait' : 'failed',explain(said));
    }
    // The 30-second timeout also covers reading the body. A body that stalls or is cut off fails like the request
    // itself: retried later, and for a write the outcome stays unconfirmed. Without this the abort escaped as an unknown
    // runtime error and failed the task (a publication whose bot was blocked while GitHub's answer arrived).
    const unread = (error: unknown): never => {
      if (error instanceof TaskError) throw error;
      return stop(jobLogs ? 'github_log_download_failed' : artifactMaxBytes !== undefined ? 'github_artifact_download_failed' : method === 'GET' ? 'github_unavailable' : 'github_response_unknown', 'retry_wait',
        this.redactor.text(`GitHub 请求 ${method} ${path} 读取响应失败：${networkReason(error,30000)}${method==='GET'?'':'，写入结果尚未确认'}。`));
    };
    if (jobLogs || artifactMaxBytes !== undefined) {
      const limit = jobLogs ? 8 * 1024 * 1024 : artifactMaxBytes!;
      const reader = response.body?.getReader(), chunks: Uint8Array[] = []; let size = 0;
      try {
        if (reader) for (;;) {
          const { done, value } = await reader.read(); if (done) break;
          size += value.length;
          if (size > limit) return stop(jobLogs ? 'github_log_too_large' : 'github_artifact_too_large', undefined,
            jobLogs ? '该 job 日志超过 8 MiB，未返回不完整内容；请在 Actions 查看完整日志。' : `该构建产物压缩包超过 ${Math.floor(limit / (1024 * 1024))} MiB 上限，已拒绝下载。`);
          chunks.push(value);
        }
      } catch (error) { unread(error); } finally { await reader?.cancel().catch(() => {}); }
      return jobLogs ? Buffer.concat(chunks).toString('utf8') : Buffer.concat(chunks);
    }
    let value: string;
    try { value = await response.text(); } catch (error) { return unread(error); }
    if (!snapshotBlob && value.length > 48 * 1024 * 1024) stop('github_response_too_large',undefined,`GitHub 请求 ${method} ${path} 的响应长度 ${value.length}，超过 48 MiB 上限。`);
    try { return value ? JSON.parse(value) : {}; } catch { return stop('github_invalid_response',undefined,`GitHub 请求 ${method} ${path} 返回无效 JSON，HTTP ${response.status}。`); }
  }
  async jobLog(jobId: number): Promise<string> {
    if (!Number.isSafeInteger(jobId) || jobId < 1) return stop('github_log_job_invalid', undefined, 'Actions job ID 无效。');
    return this.request('GET', this.path(`/actions/jobs/${jobId}/logs`), undefined, false, this.token, false, false, true);
  }
  async artifactArchive(artifactId: number, maxBytes = 32 * 1024 * 1024): Promise<Buffer> {
    if (!Number.isSafeInteger(artifactId) || artifactId < 1) return stop('github_artifact_invalid', undefined, 'Actions artifact ID 无效。');
    return this.request('GET', this.path(`/actions/artifacts/${artifactId}/zip`), undefined, false, this.token, false, false, false, undefined, maxBytes);
  }
  /** GET with rendered HTML (`body_html`) so the control plane can resolve signed attachment URLs for private repos. */
  async requestHtml(path: string, allow404 = true): Promise<any> {
    return this.request('GET', path, undefined, allow404, this.token, false, false, false, undefined, undefined, 'application/vnd.github.html+json');
  }
  /**
   * Opens a raw file stream from the current repository via the Contents API (`Accept: application/vnd.github.raw+json`)
   * with manual redirects so callers strip Authorization before following external storage redirects.
   */
  async openRawContent(filePath: string, ref?: string, replaced?: string): Promise<Response> {
    await this.guard();
    this.store?.checkAuthorization();
    if (this.store && await installationExecutionDenied(this.store, String(this.repository.account_id), String(this.repository.id)))
      stop('github_installation_access_revoked', 'waiting_permission', 'GitHub App 安装已暂停、卸载或正在核实范围，等待安装同步确认。');
    let token = this.token;
    const renewable = !!token && !!this.installationId && !!this.tokenRequest;
    if (renewable) { await this.fresh(); token = this.token; }
    const window = this.tokenWindow;
    const encodedPath = filePath.split('/').map(encodeURIComponent).join('/');
    const query = ref ? `?ref=${encodeURIComponent(ref)}` : '';
    const apiPath = this.path(`/contents/${encodedPath}${query}`);
    let response: Response;
    try {
      const result = await storeGithubGateway(this.store).request({
        apiUrl: this.apiUrl,
        method: 'GET',
        path: apiPath,
        token,
        bucket: window,
        headers: { Accept: 'application/vnd.github.raw+json' },
        redirect: 'manual',
        timeoutMs: 30000,
        guard: this.guard,
        checkBlocked: !!window,
        observeRateLimit: !!window,
        recordRefusal: !!window,
        priority: this.priority,
      });
      response = result.response;
    } catch (error) {
      if (error instanceof GithubPacerBlockedError) {
        const targetBucket = window ?? { key: error.bucketKey, kind: 'anonymous', account_id: '__anonymous__' } as Bucket;
        stop('github_rate_limited', 'retry_wait', `GitHub 流控：${bucketName(targetBucket)}本小时的请求额度已用完，${utcTime(error.until)} 重置后继续。`, error.until - Date.now(), targetBucket.key);
      }
      if (error instanceof GithubPacerDeferredError) {
        const targetBucket = window ?? { key: error.bucketKey, kind: 'anonymous', account_id: '__anonymous__' } as Bucket;
        const until = Date.now() + error.waitMs;
        stop('github_rate_limited', 'retry_wait', `GitHub 平台排队限流（${pacingReasonLabel(error.reason)}）：${bucketName(targetBucket)}需等待至 ${utcTime(until)} 后继续。`, error.waitMs, targetBucket.key);
      }
      if (error instanceof GithubGatewayNetworkError) {
        return stop('github_unavailable', 'retry_wait', this.redactor.text(`GitHub 请求 GET ${apiPath} 失败：${networkReason(error.causeError, 30000)}。`));
      }
      throw error;
    }
    this.status = response.status;
    if (response.status === 401 && renewable && !replaced) {
      await response.body?.cancel().catch(() => {});
      if (this.token === token) await this.renew('after_401'); else await this.renewing;
      return this.openRawContent(filePath, ref, token);
    }
    return response;
  }
  get isAppInstallation(): boolean { return !!this.installationId; }
  // A short-lived token of the App installation with permissions the task token was not given, for one control-plane write
  // (for example resolving a review thread or pushing a bot branch that modifies .github/workflows/). It covers this
  // repository only and is revoked after use; GitHub refuses it (422) when the installation does not grant those
  // permissions. A Token account uses its own token.
  async withPermissions<T>(permissions:Record<string,string>,use:(token:string,granted:Record<string,string>)=>Promise<T>):Promise<T>{
    if(!this.installationId)return use(this.token,this.permissions);
    const access=await this.request('POST',`/app/installations/${this.installationId}/access_tokens`,{repository_ids:[Number(this.repository.id)],permissions},false,await this.appToken());
    const token=String(access?.token||'');if(!token)stop('github_token_missing','waiting_permission',`GitHub 未返回安装 ${this.installationId} 的访问令牌。`);this.redactor.add(token);
    const granted=access.permissions&&typeof access.permissions==='object'?access.permissions:{...permissions};
    try{return await use(token,granted);}finally{await storeGithubGateway(this.store).revokeToken(this.apiUrl,token,{bucket:this.tokenWindow}).catch(()=>false);}
  }
  // Serializes an out-of-band GitHub write (such as HTTPS git push) through the same per-bucket write queue.
  async paceWrite<T>(work: () => Promise<T>, label = 'git push'): Promise<T> {
    const window = this.tokenWindow;
    try {
      return await storeGithubGateway(this.store).paceOperation(window, { lane: 'write', points: 5, countTowardsWriteCaps: true, resource: 'core' }, work, {
        guard: this.guard,
      });
    } catch (error) {
      if (error instanceof GithubPacerBlockedError) {
        const targetBucket = window ?? { key: error.bucketKey, kind: 'anonymous', account_id: '__anonymous__' } as Bucket;
        stop('github_rate_limited', 'retry_wait', `GitHub 流控：${bucketName(targetBucket)}处于流控窗口，${utcTime(error.until)} 后继续（${label} 未发送）。`, error.until - Date.now(), targetBucket.key);
      }
      if (error instanceof GithubPacerDeferredError) {
        const targetBucket = window ?? { key: error.bucketKey, kind: 'anonymous', account_id: '__anonymous__' } as Bucket;
        const until = Date.now() + error.waitMs;
        stop('github_rate_limited', 'retry_wait', `GitHub 平台排队限流（${pacingReasonLabel(error.reason)}）：${bucketName(targetBucket)}需等待至 ${utcTime(until)} 后继续（${label} 未发送）。`, error.waitMs, targetBucket.key);
      }
      throw error;
    }
  }
  // A GraphQL request; GitHub answers 200 with errors for a refused or invalid one.
  async graphql(query:string,variables:Record<string,unknown>,token=this.token):Promise<any>{
    const value=await this.request('POST','/graphql',{query,variables},false,token);
    const window=!token?undefined:token===this.jwt?this.appWindow:this.tokenWindow;
    if(Array.isArray(value?.errors)&&value.errors.length){
      // A used-up or secondary-limited GraphQL window answers 200 with RATE_LIMITED or secondary/abuse messages.
      const secondaryErr = value.errors.some((e:any)=>/secondary[\s_-]*rate[\s_-]*limit|abuse[\s_-]*(?:detection|detected)/i.test(String(e?.message||'')));
      if(value.errors.some((e:any)=>String(e?.type)==='RATE_LIMITED') || secondaryErr){
        let until=window?await blockedUntil(this.store,window,Date.now(),'graphql'):null;
        if(secondaryErr && !until){ until = (await refused(this.store, window, new Headers(), Date.now(), 'graphql')).until; }
        stop('github_rate_limited','retry_wait',`GitHub 流控：${window?bucketName(window):'GitHub '}的 GraphQL 额度已用完${until?`，${utcTime(until)} 重置后继续`:'，稍后重试'}。`,until?until-Date.now():undefined,window?.key);
      }
      const denied=value.errors.some((e:any)=>['FORBIDDEN','INSUFFICIENT_SCOPES'].includes(String(e?.type)));
      stop(denied?'github_permission_graphql':'github_graphql_failed',denied?'waiting_permission':'failed',this.redactor.text(`GitHub GraphQL 请求失败：${value.errors.map((e:any)=>String(e?.message||e?.type||'error')).join('; ').slice(0,500)}`));
    }
    if (window) clearSecondaryStrikes(this.store, window, 'graphql');
    return value?.data;
  }
  async snapshotBlob(sha:string):Promise<any>{
    if(!/^[a-f0-9]{40}$/.test(sha))stop('repository_blob_invalid',undefined,`Invalid blob SHA: ${sha}`);
    return this.request('GET',this.path('/git/blobs/'+sha),undefined,false,this.token,false,true);
  }
  async pages(path: string): Promise<any[]> {
    const rows: any[] = [];
    for (let page = 1; page <= 100; page++) {
      const result = await this.request('GET', path + (path.includes('?') ? '&' : '?') + `per_page=100&page=${page}`);
      if (!Array.isArray(result)) stop('github_invalid_page',undefined,`GitHub 分页 ${path} 的第 ${page} 页未返回数组。`); rows.push(...result);
      if (result.length < 100) return rows;
    }
    return stop('github_pagination_limit', 'waiting_configuration', `GitHub 分页 ${path} 已读取 100 页，仍未结束，无法确认完整结果。`);
  }
  // requiredPermissions must all be granted; requestedPermissions are taken where the installation has them.
  // Read-only webhook preflight can skip actor identity; task publication keeps the default identity checks.
  async connect(development: boolean, requiredPermissions?: Record<string,string>, requestedPermissions?: Record<string,string>, identifyActor = true): Promise<any> {
    const account = await readAccount(this.store, String(this.repository.account_id), true);
    if (!account) stop('github_account_missing', 'waiting_configuration', `仓库 ${this.repository.id} 关联的 GitHub 账号不存在，请重新配置账号。`);
    const secrets = this.store.secrets.open(account!.credentials, `account:${account!.id}`);
    this.fullName = this.repository.full_name;
    if (account!.type === 'bot_account') {
      if (!secrets.token) stop('github_credentials_missing', 'waiting_configuration', 'GitHub 机器人账号未保存访问令牌，请重新配置凭据。'); this.token = String(secrets.token); this.redactor.add(this.token);
      // The login seen last time names the window until GET /user answers, so a used-up window that stops that very
      // request still says whose it is.
      this.tokenWindow = userBucket(account!.id, await rateLimitOwner(this.store, String(account!.id)));
      if (identifyActor) {
        const key = account!.id + ':' + digest(this.token), known = getCachedActor(key);
        if (known) Object.assign(this, { actorId: known.id, actorLogin: known.login });
        else { const actor = await this.request('GET','/user'); this.actorId = String(actor.id); this.actorLogin = String(actor.login || ''); setCachedActor(String(account!.id), key, { at: Date.now(), id: this.actorId, login: this.actorLogin }); }
        // The window is the token's user's; naming it lets the console show whose quota this is.
        this.tokenWindow = userBucket(account!.id, this.actorLogin || this.tokenWindow.owner);
      }
    } else {
      if (!secrets.private_key) stop('github_credentials_missing', 'waiting_configuration', 'GitHub App 账号未保存私钥，请重新配置凭据。');
      this.redactor.add(secrets.private_key);
      const jwt = this.jwt = appJwt(String(account!.app_id), String(secrets.private_key)); this.jwtAt = Date.now(); this.redactor.add(jwt); this.appWindow = appBucket(account!.id);
      const actorKey = account!.id + ':' + String(account!.app_id), known = getCachedActor(actorKey), fresh = !!known;
      const app = identifyActor && !fresh ? await this.request('GET','/app', undefined, false, jwt) : null;
      const installation = await this.request('GET',this.path('/installation'), undefined, false, jwt);
      this.installationEvents = Array.isArray(installation.events) ? installation.events.map(String) : null;
      this.installationPermissions = installation.permissions && typeof installation.permissions === 'object' ? { ...installation.permissions } : null;
      this.installationId = String(installation.id);
      this.tokenWindow = installationBucket(account!.id, String(installation.id), installation.account?.login ? String(installation.account.login) : null);
      if (String(installation.account?.id) !== this.repository.owner_id) stop('github_installation_owner_changed','waiting_permission', `GitHub App 安装 ${installation.id} 的所属账号与仓库登记的所有者不一致。`);
      let requested: Record<string,string>;
      if (requiredPermissions || requestedPermissions) {
        requested = { ...(requestedPermissions || {}) };
        for (const [key, value] of Object.entries(requiredPermissions || {})) {
          if (!requested[key] || (permissionRank[value] || 0) > (permissionRank[requested[key]] || 0)) {
            requested[key] = value;
          }
        }
      } else {
        requested = { contents: development ? 'write':'read', issues:'write', pull_requests:'write' };
      }
      if(requiredPermissions&&Object.entries(requiredPermissions).some(([key,value])=>!installation.permissions?.[key]||value==='write'&&installation.permissions[key]!=='write'))stop('github_permissions_insufficient','waiting_permission', `GitHub App 安装 ${installation.id} 缺少本次操作所需的权限，请检查安装授权。`);
      const permissions: Record<string,string> = {};
      for (const [key,value] of Object.entries(requested)) if (installation.permissions?.[key]) permissions[key] = installation.permissions[key] === 'read' ? 'read':value;
      this.tokenRequest = permissions; await this.mint('connect');
      if (identifyActor && fresh) Object.assign(this, { actorId: known!.id, actorLogin: known!.login });
      else if (identifyActor) {
        const actor = await this.request('GET','/users/' + encodeURIComponent(app.slug + '[bot]'));
        this.actorId = String(actor.id); this.actorLogin = String(actor.login || app.slug + '[bot]'); setCachedActor(String(account!.id), actorKey, { at: Date.now(), id: this.actorId, login: this.actorLogin });
      }
    }
    const repo = await this.request('GET','/repositories/' + this.repository.id);
    if (String(repo.id) !== this.repository.id || String(repo.owner?.id) !== this.repository.owner_id) stop('github_repository_scope_changed','waiting_permission', `GitHub 返回的仓库身份或所有者与登记仓库 ${this.repository.id} 不一致。`);
    this.fullName = repo.full_name; this.defaultBranch = repo.default_branch; this.cloneUrl = typeof repo.clone_url === 'string' ? repo.clone_url : '';
    if ((identifyActor && !this.actorId) || !this.defaultBranch || !/^[\w.-]+\/[\w.-]+$/.test(this.fullName)) stop('github_repository_invalid',undefined,`GitHub 仓库 ${this.repository.id} 缺少有效的机器人身份、默认分支或仓库全名。`);
    // Remember whom this account acts as (#1104), written only when it changes: a webhook that arrives before the bot's pull
    // request is recorded compares its author with it.
    if (identifyActor && this.actorId) await recordAccountActor(this.store, String(account!.id), this.actorLogin, this.actorId);
    return repo;
  }
  authorEmail(): string {
    // The installation token's actor, not a hard-coded user or organization.
    if (!/^[1-9]\d*$/.test(this.actorId) || !/^[a-zA-Z0-9-]+(?:\[bot\])?$/.test(this.actorLogin)) stop('github_actor_invalid','waiting_configuration','生成提交作者邮箱时发现 GitHub 账号 ID 或登录名格式无效。');
    return `${this.actorId}+${this.actorLogin}@users.noreply.github.com`;
  }
  async object(kind: string, number: number): Promise<any> { return this.request('GET',this.path(`/${kind.endsWith('.pr') ? 'pulls':'issues'}/${number}`)); }
  async ref(branch: string): Promise<any> { return this.request('GET',this.path('/git/ref/heads/' + encodeURIComponent(branch)), undefined, true, this.token, true); }
}
