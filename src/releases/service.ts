import type { Store } from '../storage/database.js';
import type { Actor } from '../app/auth.js';
import { repository } from '../app/auth.js';
import { fail, fields, randomId, type Json } from '../core/security.js';
import { stop, type Redactor } from '../agent/common.js';
import { lockReleaseProject, pollableReleaseStages, readRelease, releaseIdleDrafts, withReleaseLease } from './storage.js';
import { oldRow, oldRows } from '../tasks/repo/shape.js';
import { inspect, fingerprint, preflightToken } from './preflight.js';
import { enabled, releaseRedactor, withGitHub } from './github.js';
import { validVersion } from './version.js';
import { ReleaseWorker } from './worker.js';
import { requestObservation } from './observe.js';
import { authorize, resolvePrincipalActor } from '../identity/authorization.js';
// Release notes skill comes from the repository (.agents/skills/release-notes/SKILL.md) at preflight; otherwise built-in grouping applies.
const releaseNotesPrompt = (_store: Store, _id: string): string | null => null;

export class ReleaseService {
  readonly worker: ReleaseWorker;
  private timer?: ReturnType<typeof setInterval>;
  private processing?: Promise<void>;
  constructor(readonly store: Store, readonly apiUrl = 'https://api.github.com') { this.worker = new ReleaseWorker(this); }
  start() {
    const poll = () => { void this.tick().catch(() => console.error('[releases] poll tick did not finish')); };
    this.timer = setInterval(poll, 5000); this.timer.unref(); poll();
  }
  async close() { clearInterval(this.timer); await this.processing; }
  tick(): Promise<void> {
    if (this.processing) return this.processing;
    this.processing = (async () => {
      const now = Date.now();
      for (const row of await this.store.pg.sql`SELECT id FROM project_releases WHERE active=1
        AND stage IN ('tagging','waiting_run','running','preparing_notes','creating_draft','publishing')
        AND next_poll<=${now} AND lease_until<=${now} ORDER BY next_poll,id`)
        await this.worker.process(String(row.id));
    })().finally(() => { this.processing = undefined; });
    return this.processing;
  }
  async api(user: Actor, method: string, url: URL, input: Json): Promise<Json | undefined> {
    const match = /^\/api\/repositories\/([^/]+)\/releases(?:\/(.*))?$/.exec(url.pathname);
    if (!match) return undefined;
    const id = match[1]!, action = match[2] || ''; repository(this.store, user, id);
    if (method === 'GET' && action === 'preflight') {
      const version = url.searchParams.get('version') || '', redactor = await releaseRedactor(this.store, id);
      try {
        const preview = await withGitHub(this.store, id, this.apiUrl, { pull_requests: 'read' }, redactor, github => inspect(github, version, releaseNotesPrompt(this.store, id)));
        const token = preflightToken();
        await this.store.pg.transaction(async sql => {
          await sql`DELETE FROM release_preflights WHERE expires_at<${Date.now()}`;
          await sql`INSERT INTO release_preflights (token,repository_id,actor_id,fingerprint,data,expires_at)
            VALUES (${token},${id},${user.id},${fingerprint(preview)},${JSON.stringify(redactor.clean(preview))},${Date.now() + 10 * 60_000})`;
        });
        const { content, ...skill } = preview.skill;
        return redactor.clean({ ...preview, skill, credential: token });
      } catch (error) {
        const e = error as any;
        return { available: false, version, checks: [], error: String(e.code || 'release_check_failed'), detail: redactor.text('暂时无法检查：' + (e.detail || e.message || 'GitHub 连接失败')) };
      }
    }
    if (method === 'GET' && !action) {
      const redactor = await releaseRedactor(this.store, id);
      return { releases: oldRows(await this.store.pg.sql`SELECT * FROM project_releases WHERE repository_id=${id} ORDER BY created_at DESC`).map(row => this.view(row, redactor)) };
    }
    if (method === 'GET' && action && !action.includes('/')) return { release: this.view(await this.find(id, action), await releaseRedactor(this.store, id)) };
    if (method === 'POST' && !action) {
      fields(input, ['version', 'target_sha', 'credential']);
      if (typeof input.version !== 'string' || !validVersion(input.version)) return fail(400, 'release_invalid_version');
      await enabled(this.store, id);
      const version = input.version;
      const existing = await this.store.pg.transaction(async sql => {
        await lockReleaseProject(sql, id);
        await releaseIdleDrafts(sql, id, Date.now());
        const found = await this.current(id, version); if (found) return found;
        if ((await sql`SELECT id FROM project_releases WHERE repository_id=${id} AND active=1`).length) return fail(409, 'release_repository_busy');
      });
      if (existing) return { release: this.view(existing, await releaseRedactor(this.store, id)) };
      const credential = String(input.credential || '');
      const [saved] = await this.store.pg.sql`SELECT * FROM release_preflights WHERE token=${credential}
        AND repository_id=${id} AND actor_id=${user.id} AND expires_at>${Date.now()}`;
      if (!saved || input.target_sha !== JSON.parse(String(saved.data)).target_sha) return fail(409, 'release_preflight_expired');
      const redactor = await releaseRedactor(this.store, id);
      const preview = await withGitHub(this.store, id, this.apiUrl, { pull_requests: 'read' }, redactor, github => inspect(github, input.version as string, releaseNotesPrompt(this.store, id)));
      if (preview.target_sha !== input.target_sha || fingerprint(preview) !== saved.fingerprint) return fail(409, 'release_candidate_changed');
      if (preview.no_changes) return fail(409, 'release_no_changes');
      if (preview.version_behind) return fail(409, 'release_version_not_higher');
      if (!preview.available) return fail(409, 'release_preflight_failed');
      const row = await this.store.pg.transaction(async sql => {
        await lockReleaseProject(sql, id);
        await releaseIdleDrafts(sql, id, Date.now());
        const found = await this.current(id, version); if (found) return found;
        if ((await sql`SELECT 1 FROM project_releases WHERE repository_id=${id} AND active=1`).length) return fail(409, 'release_repository_busy');
        if (!(await sql`SELECT 1 FROM release_preflights WHERE token=${credential} AND repository_id=${id}
          AND actor_id=${user.id} AND fingerprint=${String(saved.fingerprint)} AND expires_at>${Date.now()}`).length)
          return fail(409, 'release_preflight_expired');
        const releaseId = randomId(), now = new Date().toISOString();
        const data = JSON.stringify(redactor.clean({ ...preview, body: '', body_revision: 0, failure_step: null }));
        const [inserted] = await sql`INSERT INTO project_releases (id,repository_id,version,target_sha,actor_id,stage,data,created_at,updated_at)
          VALUES (${releaseId},${id},${preview.version},${preview.target_sha},${user.id},'tagging',${data},${now},${now})
          ON CONFLICT DO NOTHING RETURNING *`;
        if (!inserted) return await this.current(id, version) ?? fail(409, 'release_repository_busy');
        this.store.audit(user.id, 'release.confirm', releaseId, id);
        return oldRow(inserted);
      });
      return { release: this.view(row, redactor) };
    }
    const operation = /^([^/]+)\/(rerun|resume)$/.exec(action);
    if (operation && method === 'POST') {
      fields(input, ['revision']); await this.find(id, operation[1]!); await enabled(this.store, id);
      if (!Number.isSafeInteger(input.revision)) return fail(400, 'release_revision_required');
      const row = await this.claim(operation[1]!, input.revision), redactor = await releaseRedactor(this.store, id);
      try {
        if (operation[2] === 'rerun') {
          this.store.audit(user.id, 'release.rerun', row.id, id);
          await withGitHub(this.store, id, this.apiUrl, { actions: 'write' }, redactor, github => this.worker.rerun(github, row, redactor), () => this.guard(row));
        } else {
          const data = JSON.parse(row.data);
          if (!['failed', 'write_unknown', 'waiting_permission'].includes(row.stage) || !['tagging', 'waiting_run', 'running', 'preparing_notes', 'creating_draft', 'rerun', 'save_draft', 'publishing'].includes(data.failure_step) || data.error === 'release_ci_unsuccessful') return fail(409, 'release_resume_unavailable');
          this.store.audit(user.id, 'release.resume', row.id, id);
          if (data.failure_step === 'rerun') await withGitHub(this.store, id, this.apiUrl, {}, redactor, github => this.worker.reconcileRerun(github, row), () => this.guard(row));
          else if (data.failure_step === 'save_draft') await withGitHub(this.store, id, this.apiUrl, {}, redactor, github => this.worker.reconcileSave(github, row, redactor), () => this.guard(row));
          else if (data.failure_step === 'publishing') await withGitHub(this.store, id, this.apiUrl, {}, redactor, github => this.worker.reconcilePublish(github, row, redactor), () => this.guard(row));
          else await this.save(row, { error: null, detail: '', failure_step: null }, data.failure_step);
          await this.defer(row, 0);
        }
      } catch (error) { if ((error as any).status) throw error; await this.worker.failed(row, error, redactor, operation[2] === 'rerun' ? 'rerun' : JSON.parse(row.data).failure_step || row.stage); }
      finally { await this.unlock(row); }
      return { release: this.view(row, redactor) };
    }
    const draft = /^([^/]+)\/draft$/.exec(action);
    if (draft && method === 'PATCH') {
      fields(input, ['revision', 'body_revision', 'body']); await this.find(id, draft[1]!); await enabled(this.store, id);
      if (!Number.isSafeInteger(input.revision) || !Number.isSafeInteger(input.body_revision) || typeof input.body !== 'string' || Buffer.byteLength(input.body) > 120000 || input.body.includes('\0')) return fail(400, 'release_invalid_draft');
      const row = await this.claim(draft[1]!, input.revision), redactor = await releaseRedactor(this.store, id);
      try {
        this.store.audit(user.id, 'release.save_draft', row.id, id);
        await withGitHub(this.store, id, this.apiUrl, { contents: 'write' }, redactor, github => this.worker.saveDraft(github, row, input.body as string, input.body_revision, redactor), () => this.guard(row));
      } catch (error) { if ((error as any).status) throw error; await this.worker.failed(row, error, redactor, 'save_draft'); }
      finally { await this.unlock(row); }
      return { release: this.view(row, redactor) };
    }
    const publication = /^([^/]+)\/publish$/.exec(action);
    if (publication && method === 'POST') {
      fields(input, ['revision', 'body_revision']); await enabled(this.store, id);
      const found = await this.find(id, publication[1]!);
      if (['published', 'externally_published'].includes(found.stage)) return { release: this.view(found, await releaseRedactor(this.store, id)) };
      if (!Number.isSafeInteger(input.revision) || !Number.isSafeInteger(input.body_revision)) return fail(400, 'release_revision_required');
      const row = await this.claim(found.id, input.revision), redactor = await releaseRedactor(this.store, id);
      try {
        this.store.audit(user.id, 'release.publish', row.id, id);
        await withGitHub(this.store, id, this.apiUrl, { contents: 'write' }, redactor, github => this.worker.publish(github, row, user.id, input.body_revision, redactor), () => this.guard(row));
      } catch (error) { if ((error as any).status) throw error; await this.worker.failed(row, error, redactor, row.stage === 'running' ? 'running' : 'publishing'); }
      finally { await this.unlock(row); }
      return { release: this.view(row, redactor) };
    }
    const observation = /^([^/]+)\/observe$/.exec(action);
    if (observation && method === 'POST') {
      fields(input, ['revision']); await this.find(id, observation[1]!); await enabled(this.store, id);
      if (!Number.isSafeInteger(input.revision)) return fail(400, 'release_revision_required');
      // The Manager decides on the request; the release page shows the analysis once its task is done.
      const row = await this.find(id, observation[1]!);
      if (row.revision !== input.revision) return fail(409, 'release_revision_conflict');
      if (!JSON.parse(row.data).run_id) return fail(409, 'release_no_bound_run');
      this.store.audit(user.id, 'release.observe', row.id, id);
      await requestObservation(this.store, row);
      return { release: this.view(await this.find(id, row.id), await releaseRedactor(this.store, id)) };
    }
    return fail(404, 'not_found');
  }
  async current(id: string, version: string) {
    const [row] = await this.store.pg.sql`SELECT * FROM project_releases WHERE repository_id=${id} AND version=${version}`;
    return row ? oldRow(row) : undefined;
  }
  async find(repositoryId: string, id: string) {
    return await readRelease(this.store, id, repositoryId) ?? fail(404, 'release_not_found');
  }
  /** The release as the console shows it, cleaned by the project's release redactor (`releaseRedactor`). */
  view(row: any, redactor: Redactor): Json {
    const data = JSON.parse(row.data); if (data.skill) delete data.skill.content;
    const initiator = this.store.directory.user(String(row.actor_id));
    return redactor.clean({ ...data, id: row.id, repository_id: row.repository_id, version: row.version, target_sha: row.target_sha, stage: row.stage, revision: row.revision, initiator: initiator ? { name: initiator.username } : null, created_at: row.created_at, updated_at: row.updated_at });
  }
  async save(row: any, patch: any, stage = row.stage, active = !['failed', 'published', 'externally_published'].includes(stage) && (stage !== 'draft' || !!row.lease), nextPoll?: number) {
    const saved = await withReleaseLease(this.store, row, async sql => {
      const [changed] = await sql`UPDATE project_releases SET data=(data::jsonb || ${JSON.stringify(patch)}::text::jsonb)::text,
        stage=${stage},active=${Number(active)},revision=revision+1,updated_at=${new Date().toISOString()},
        next_poll=coalesce(${nextPoll ?? null}::bigint,next_poll) WHERE id=${String(row.id)} RETURNING *`;
      return oldRow(changed!);
    });
    Object.assign(row, saved);
  }
  async defer(row: any, nextPoll: number): Promise<void> {
    await withReleaseLease(this.store, row, async sql => {
      await sql`UPDATE project_releases SET next_poll=${nextPoll} WHERE id=${String(row.id)}`;
    });
    row.next_poll = nextPoll;
  }
  async claim(id: string, revision?: unknown, polling = false): Promise<any> {
    return this.store.pg.transaction(async sql => {
      const [seen] = await sql`SELECT repository_id FROM project_releases WHERE id=${id}`;
      if (!seen) return fail(404, 'release_not_found');
      const repository = String(seen.repository_id);
      await lockReleaseProject(sql, repository);
      const now = Date.now();
      await releaseIdleDrafts(sql, repository, now);
      const [row] = await sql`SELECT * FROM project_releases WHERE id=${id} FOR UPDATE`;
      if (!row) return fail(404, 'release_not_found');
      if (revision !== undefined && row.revision !== revision) return fail(409, 'release_revision_conflict');
      if (Number(row.lease_until) > now) return fail(409, 'release_busy');
      if (polling && (row.active !== 1 || !pollableReleaseStages.includes(String(row.stage)) || Number(row.next_poll) > now))
        return fail(409, 'release_not_due');
      if ((await sql`SELECT 1 FROM project_releases WHERE repository_id=${repository} AND active=1 AND id<>${id}`).length)
        return fail(409, 'release_repository_busy');
      const [claimed] = await sql`UPDATE project_releases SET lease=${randomId()},lease_until=${now + 300_000},active=1
        WHERE id=${id} AND revision=${row.revision} AND lease IS NOT DISTINCT FROM ${row.lease} RETURNING *`;
      return claimed ? oldRow(claimed) : fail(409, 'release_busy');
    });
  }
  async guard(row: any) {
    const project = this.store.directory.project(row.repository_id);
    try {
      if (!project?.tenant_id) throw new Error('tenant_unknown');
      authorize(resolvePrincipalActor(this.store, row.actor_id, project.tenant_id, row.repository_id), 'release.manage');
    } catch { return stop('release_actor_permission_revoked', 'waiting_permission', '发起人的当前项目发布权限已失效，请由仍有权限的管理员处理。'); }
    await withReleaseLease(this.store, row, async sql => {
      await sql`UPDATE project_releases SET lease_until=${Date.now() + 300_000} WHERE id=${String(row.id)}`;
    });
  }
  async unlock(row: any): Promise<void> {
    await this.store.pg.sql`UPDATE project_releases SET lease=NULL,lease_until=0,
      active=CASE WHEN stage IN ('draft','failed','published','externally_published') THEN 0 ELSE active END
      WHERE id=${String(row.id)} AND revision=${Number(row.revision)} AND lease=${String(row.lease)} AND lease_until>${Date.now()}`;
  }
}
