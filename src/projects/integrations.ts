import { boardLocation, effectiveBoardOrigin, independentBoardOrigin, publishedRepositories, boardStatus, boardStatuses, type BoardStatus } from '../public-board/state.js';
import type { Json } from '../core/security.js';
import type { Store, Row } from '../storage/database.js';
import { appJwt } from '../github/client.js';
import { appBucket, installationBucket, userBucket, type Bucket } from '../github/rate-limits.js';
import { GithubPacerBlockedError, GithubPacerDeferredError } from '../github/pacer.js';
import { GithubGatewayNetworkError, storeGithubGateway } from '../github/gateway.js';
import type { Queryable } from '../db/database.js';
import { oldRows } from '../tasks/repo/shape.js';
import { readAccount } from '../tasks/repo/reads.js';

/** How long a status stays fresh before the console re-checks it. */
const CACHE_MS = 10 * 60_000;
/** The checker only reads: a token minted for one repository never asks for a write permission. */
const READ_PERMISSIONS: Record<string, string> = { contents: 'read', actions: 'read', metadata: 'read' };

export type GateState = 'none' | 'configured' | 'live' | 'unknown';
export type DashboardState = 'none' | 'registered' | 'published' | 'unknown';

interface GitHubFile { text: string; sha: string }
type Credentials = { kind: 'bot_account'; token: string } | { kind: 'github_app'; appId: string; privateKey: string };

/** The name a public board link uses: the repository's name as an installation last listed it. Only the installed rows
 *  have an index by repository; the others are looked at for a repository no installation lists any more. */
const boardName = (sql: Queryable) => sql`coalesce(
  (SELECT i.full_name FROM installed_repositories i WHERE i.repository_id=repo_integrations.repository_id AND i.installed ORDER BY i.synced_at DESC LIMIT 1),
  (SELECT i.full_name FROM installed_repositories i WHERE i.repository_id=repo_integrations.repository_id ORDER BY i.synced_at DESC LIMIT 1))`;

/** A long-lived bot token or an App's sealed private key, read like every other GitHub caller reads accounts. */
export async function accountCredentials(store: Store, accountId: string): Promise<Credentials | null> {
  const account = await readAccount(store, accountId, true);
  if (!account) return null;
  const secrets = store.secrets.open(account.credentials, `account:${account.id}`);
  if (account.type === 'bot_account') return typeof secrets.token === 'string' && secrets.token
    ? { kind: 'bot_account', token: secrets.token } : null;
  if (account.type !== 'github_app' || !account.app_id) return null;
  return typeof secrets.private_key === 'string' && secrets.private_key
    ? { kind: 'github_app', appId: String(account.app_id), privateKey: secrets.private_key } : null;
}

/**
 * Drops the cached status of repositories no installation lists any more. Callers run it in the PostgreSQL transaction
 * that marks repositories as uninstalled; the check also runs it to clear rows an older version left behind.
 */
export async function dropUninstalledIntegrations(sql: Queryable): Promise<void> {
  await sql`DELETE FROM repo_integrations r WHERE NOT EXISTS (SELECT 1 FROM installed_repositories i WHERE i.repository_id = r.repository_id AND i.installed)`;
}

/**
 * Whether a repository is connected to the CI gates (CI-workflow) and to the public
 * dashboard. Read-only: it inspects source gate files and the latest CI run,
 * then combines them with local publication state.
 */
export class IntegrationChecker {
  constructor(readonly store: Store, readonly apiUrl = 'https://api.github.com') {}

  private async request(method: string, path: string, token: string, bucket: Bucket, body?: unknown): Promise<any | null> {
    let response: Response;
    try {
      ({ response } = await storeGithubGateway(this.store).request({
        apiUrl: this.apiUrl,
        method,
        path,
        token,
        bucket,
        body,
        timeoutMs: 15000,
      }));
    } catch (error) {
      if (error instanceof GithubPacerBlockedError || error instanceof GithubPacerDeferredError) {
        throw new Error('github_rate_limited');
      }
      if (error instanceof GithubGatewayNetworkError) {
        throw new Error('github_unavailable');
      }
      throw new Error('github_unavailable');
    }
    if (response.status === 404) return null;
    if (!response.ok) throw new Error('github_http_' + response.status);
    const text = await response.text(); return text ? JSON.parse(text) : {};
  }
  private get(path: string, token: string, bucket: Bucket): Promise<any | null> { return this.request('GET', path, token, bucket); }
  /** Resolves the App installation on the repository and mints a read-only token limited to it. */
  private async appToken(accountId: string, full: string, repositoryId: string, credentials: { appId: string; privateKey: string }): Promise<{ token: string; bucket: Bucket } | null> {
    const jwt = appJwt(credentials.appId, credentials.privateKey);
    const jwtBucket = appBucket(accountId);
    const installation = await this.get(`/repos/${full}/installation`, jwt, jwtBucket);
    if (!installation?.id) return null;
    const access = await this.request('POST', `/app/installations/${encodeURIComponent(String(installation.id))}/access_tokens`, jwt, jwtBucket,
      { repository_ids: [Number(repositoryId)], permissions: READ_PERMISSIONS });
    const token = typeof access?.token === 'string' ? access.token : '';
    if (!token) throw new Error('github_token_missing');
    const owner = typeof installation.account?.login === 'string' ? installation.account.login : null;
    return { token, bucket: installationBucket(accountId, String(installation.id), owner) };
  }
  private async file(repo: string, path: string, token: string, bucket: Bucket): Promise<GitHubFile | null> {
    const value = await this.get(`/repos/${repo}/contents/${path.split('/').map(encodeURIComponent).join('/')}`, token, bucket);
    if (!value || Array.isArray(value) || value.type !== 'file' || typeof value.content !== 'string') return null;
    return { text: Buffer.from(value.content, 'base64').toString('utf8'), sha: String(value.sha) };
  }

  private async gate(full: string, token: string, bucket: Bucket): Promise<{ state: GateState; detail: string }> {
    try {
      const config = await this.file(full, '.github/ci-gates.json', token, bucket);
      // A gate job in ci-gates.yml sits beside a repository's own ci.yml, so that file wins when both exist.
      const separate = await this.file(full, '.github/workflows/ci-gates.yml', token, bucket);
      const workflow = separate ?? await this.file(full, '.github/workflows/ci.yml', token, bucket);
      if (!config && !workflow) return { state: 'none', detail: '未见 ci-gates 配置和 CI workflow' };
      if (!config) return { state: 'none', detail: '有 CI workflow，但没有 ci-gates 配置' };
      if (!workflow) return { state: 'configured', detail: '有门禁配置，但没有 CI workflow 运行它' };
      const flows: any = await this.get(`/repos/${full}/actions/workflows`, token, bucket).catch(() => null);
      const flow = separate ? flows?.workflows?.find((w: any) => String(w.path) === '.github/workflows/ci-gates.yml')
        : flows?.workflows?.find((w: any) => w.name === 'CI' || /(?:^|\/)ci\.ya?ml$/.test(String(w.path)));
      if (!flow) return { state: 'configured', detail: '已配置，尚未看到 CI workflow' };
      const runs: any = await this.get(`/repos/${full}/actions/workflows/${flow.id}/runs?per_page=1`, token, bucket).catch(() => null);
      const run = runs?.workflow_runs?.[0];
      if (!run) return { state: 'configured', detail: '已配置，还没有运行记录' };
      const recent = Date.now() - Date.parse(String(run.created_at)) < 30 * 86400_000;
      if (run.conclusion === 'success' && recent) return { state: 'live', detail: `最近一次 CI 通过（${String(run.created_at).slice(0, 10)}）` };
      return { state: 'configured', detail: `已配置，最近一次 CI ${run.conclusion || run.status}` };
    } catch (error) { return { state: 'unknown', detail: (error as Error).message }; }
  }

  private async dashboard(full: string, _token: string): Promise<{ state: DashboardState; detail: string }> {
    const row = (await publishedRepositories(this.store)).find(row => String(row.full_name).toLowerCase() === full.toLowerCase());
    if (!row) return { state: 'none', detail: '看板已关闭' };
    if (!independentBoardOrigin(this.store)) return { state: 'none', detail: '需先配置公开看板独立域名' };
    return row.active_path
      ? { state: 'published', detail: '已由 bot 在独立公开看板域名托管' }
      : { state: 'registered', detail: '已由 bot 托管，等待首轮采集' };
  }

  /** Checks one installed repository; a repository no installation lists is not checked and loses its cached row. */
  async check(repositoryId: string): Promise<Json | null> {
    const [installed] = await this.store.pg.sql`SELECT full_name, account_id FROM installed_repositories
      WHERE repository_id=${repositoryId} AND installed ORDER BY account_id COLLATE "C" LIMIT 1`;
    if (!installed) { await this.store.pg.sql`DELETE FROM repo_integrations WHERE repository_id=${repositoryId}`; return null; }
    const source = this.store.directory.project(repositoryId) || installed;
    const full = String(source.full_name), now = new Date();
    const unknown = (detail: string) => ({ gate: { state: 'unknown' as GateState, detail }, dashboard: { state: 'unknown' as DashboardState, detail } });
    let result = unknown('账号没有保存可用的 GitHub 凭据');
    const accountId = String(source.account_id);
    const credentials = await accountCredentials(this.store, accountId);
    if (credentials?.kind === 'bot_account') {
      const bucket = userBucket(accountId);
      const [gate, dashboard] = await Promise.all([this.gate(full, credentials.token, bucket), this.dashboard(full, credentials.token)]);
      result = { gate, dashboard };
    } else if (credentials?.kind === 'github_app') {
      // An App token is minted for this repository alone and revoked as soon as the reads are done; a missing
      // installation or a refused token leaves both states unknown instead of failing the whole check.
      let issued: { token: string; bucket: Bucket } | null = null;
      try {
        issued = await this.appToken(accountId, full, repositoryId, credentials);
        if (!issued) result = unknown('GitHub App 没有安装到该仓库');
        else {
          const [gate, dashboard] = await Promise.all([this.gate(full, issued.token, issued.bucket), this.dashboard(full, issued.token)]);
          result = { gate, dashboard };
        }
      } catch (error) {
        result = unknown((error as Error).message);
      } finally {
        if (issued) await storeGithubGateway(this.store).revokeToken(this.apiUrl, issued.token, { bucket: issued.bucket }).catch(() => false);
      }
    }
    result.dashboard = await this.dashboard(full, '');
    return this.save(repositoryId, result, now);
  }

  private async save(repositoryId: string, result: { gate: { state: GateState; detail: string }; dashboard: { state: DashboardState; detail: string } }, now: Date): Promise<Json> {
    const { gate, dashboard } = result;
    const [row] = oldRows(await this.store.pg.sql`INSERT INTO repo_integrations(repository_id,gate_state,gate_detail,dashboard_state,dashboard_detail,checked_at)
      VALUES(${repositoryId},${gate.state},${gate.detail},${dashboard.state},${dashboard.detail},${now}) ON CONFLICT(repository_id) DO UPDATE SET gate_state=excluded.gate_state,
      gate_detail=excluded.gate_detail,dashboard_state=excluded.dashboard_state,dashboard_detail=excluded.dashboard_detail,checked_at=excluded.checked_at
      RETURNING *, ${boardName(this.store.pg.sql)} AS board_full_name`);
    return this.view(row as Row, await boardStatus(this.store, repositoryId));
  }

  private view(row: Row, publication: BoardStatus): Json {
    const repositoryId = String(row.repository_id);
    const origin = effectiveBoardOrigin(this.store);
    return { repository_id: row.repository_id, gate_state: row.gate_state, gate_detail: row.gate_detail,
      dashboard_state: publication.state === 'published' ? 'published' : publication.state === 'collecting' ? 'registered' : 'none',
      dashboard_detail: !publication.enabled
        ? '看板已关闭'
        : publication.state === 'origin_required'
          ? '需先配置公开看板独立域名'
          : publication.state === 'published'
            ? '已由 bot 在独立公开看板域名托管'
            : '已由 bot 托管，等待首轮采集', checked_at: row.checked_at,
      dashboard_url: origin ? origin + '/dashboard/' : null,
      board_url: origin ? boardLocation(origin, String(row.board_full_name)).url : null,
      stale: Date.now() - Date.parse(String(row.checked_at)) > CACHE_MS };
  }

  /** Cached status of installed repositories only; a repository without a row shows as not checked yet. */
  async cached(): Promise<Json[]> {
    const sql = this.store.pg.sql;
    const rows = oldRows(await sql`SELECT *, ${boardName(sql)} AS board_full_name FROM repo_integrations WHERE EXISTS (SELECT 1 FROM installed_repositories i
      WHERE i.repository_id = repo_integrations.repository_id AND i.installed) ORDER BY repository_id`);
    // Every row's publication state from one read.
    const publications = await boardStatuses(this.store, rows.map(row => String(row.repository_id)));
    return rows.map(row => this.view(row as Row, publications.get(String(row.repository_id))!));
  }
}
