// One-shot Issue review & triage via post_review: controlled assignees and remove_labels with
// capability_ceiling enforcement, non-overwriting assignee guard, protected-label guard, 404 idempotency,
// fault tolerance, audit records, and preserved by_bot claim attribution.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { randomBytes } from 'node:crypto';
import { openStore, seed, seedRoleHead } from '../../../fixtures/store.mjs';
import { copyGet, auditAll } from '../../../fixtures/identity-copies.mjs';
import { Redactor } from '../../../../dist/agent/common.js';
import { GitHub } from '../../../../dist/github/client.js';
import { liveRoleConfiguration } from '../../../../dist/roles/definition.js';
import { setGrant } from '../../../../dist/tasks/grants.js';
import { grantedTaskWrite, publishReviewDelivery } from '../../../../dist/tasks/github-write.js';
import { issueClaims } from '../../../../dist/review/claims.js';
import { queueDevelopment } from '../../../../dist/review/development.js';

async function issueTriageFixture(t, options = {}) {
  const store = await openStore(':memory:', randomBytes(32));
  t.after(() => store.close());
  await seed(
    store,
    "INSERT INTO accounts(id,name,type,app_id,credentials,created_at) VALUES('a','fixture-bot','bot_account',NULL,?,'now')",
    store.secrets.seal({ token: 'fixture-bot-token' }, 'account:a'),
  );
  await seed(store, "INSERT INTO repositories VALUES('101','fixture/project','1','a')");
  await seed(
    store,
    "INSERT INTO policies(repository_id,enabled,review_enabled,development_enabled,capability_ceiling,event_filters) VALUES('101',1,1,1,?,?)",
    options.ceiling ?? 'issue',
    JSON.stringify({ 'review.published.issue': true }),
  );
  const cfg = await liveRoleConfiguration(store, '101');
  cfg.enabled = true;
  await seedRoleHead(store, '101', cfg);

  const state = {
    botLogin: 'fixture-bot',
    issues: new Map(
      Object.entries(options.issues ?? {
        12: {
          number: 12,
          state: 'open',
          title: 'Bug in parser',
          body: 'Parser crashes on empty input.',
          html_url: 'https://github.invalid/fixture/project/issues/12',
          user: { id: 9, login: 'reporter' },
          labels: [{ name: 'priority:P1' }, { name: 'priority:P2' }, { name: 'priority/medium' }, { name: 'bot-develop' }, { name: 'gate/hold' }],
          assignees: [],
        },
      }).map(([k, v]) => [Number(k), structuredClone(v)]),
    ),
    repoLabels: (options.repoLabels ?? ['priority:P1', 'priority:P2', 'priority/high', 'priority/medium', 'type/bug', 'bot-reviewed', 'bot-develop', 'bot-developed', 'gate/hold']).map(name => ({ name, description: '' })),
    comments: [],
    assignedEvents: [],
    requests: [],
    unassignableLogins: new Set((options.unassignableLogins ?? []).map(s => s.toLowerCase())),
    assignStatus: options.assignStatus ?? 201,
    onIssueRead: options.onIssueRead ?? null,
    issueReadCounts: new Map(),
  };

  const server = createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    const url = new URL(req.url, 'http://fixture');
    const path = url.pathname;
    const body = raw ? JSON.parse(raw) : null;
    state.requests.push({ method: req.method, path, body });
    const send = (value, status = 200) => {
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(value));
    };

    if (path === '/user') return send({ id: 999, login: state.botLogin });
    if (path === '/repositories/101') return send({ id: '101', owner: { id: '1' }, full_name: 'fixture/project', default_branch: 'main' });
    if (path === '/repos/fixture/project/labels' && req.method === 'GET') return send(state.repoLabels);

    const issueMatch = /^\/repos\/fixture\/project\/issues\/(\d+)$/.exec(path);
    if (issueMatch && req.method === 'GET') {
      const n = Number(issueMatch[1]);
      const count = (state.issueReadCounts.get(n) ?? 0) + 1;
      state.issueReadCounts.set(n, count);
      const issue = state.issues.get(n);
      if (!issue) return send({ message: 'Not Found' }, 404);
      state.onIssueRead?.({ number: n, count, issue, state });
      return send(issue);
    }

    const commentMatch = /^\/repos\/fixture\/project\/issues\/(\d+)\/comments$/.exec(path);
    if (commentMatch && req.method === 'POST') {
      const n = Number(commentMatch[1]);
      const created = {
        id: 500 + state.comments.length + 1,
        issue_number: n,
        body: body.body,
        user: { id: 999, login: state.botLogin },
        html_url: `https://github.invalid/fixture/project/issues/${n}#issuecomment-${500 + state.comments.length + 1}`,
      };
      state.comments.push(created);
      return send(created, 201);
    }
    if (commentMatch && req.method === 'GET') {
      const n = Number(commentMatch[1]);
      return send(state.comments.filter(c => c.issue_number === n));
    }

    const labelsMatch = /^\/repos\/fixture\/project\/issues\/(\d+)\/labels$/.exec(path);
    if (labelsMatch) {
      const n = Number(labelsMatch[1]);
      const issue = state.issues.get(n);
      if (!issue) return send({ message: 'Not Found' }, 404);
      if (req.method === 'GET') return send(issue.labels);
      if (req.method === 'POST') {
        for (const name of body.labels ?? []) {
          if (!issue.labels.some(l => l.name.toLowerCase() === String(name).toLowerCase())) {
            issue.labels.push({ name: String(name) });
          }
        }
        return send(issue.labels, 200);
      }
    }

    const deleteLabelMatch = /^\/repos\/fixture\/project\/issues\/(\d+)\/labels\/(.+)$/.exec(path);
    if (deleteLabelMatch && req.method === 'DELETE') {
      const n = Number(deleteLabelMatch[1]);
      const labelName = decodeURIComponent(deleteLabelMatch[2]);
      const issue = state.issues.get(n);
      if (!issue) return send({ message: 'Not Found' }, 404);
      const idx = issue.labels.findIndex(l => l.name.toLowerCase() === labelName.toLowerCase());
      if (idx === -1) return send({ message: 'Label does not exist' }, 404);
      issue.labels.splice(idx, 1);
      return send(issue.labels, 200);
    }

    const assigneesMatch = /^\/repos\/fixture\/project\/issues\/(\d+)\/assignees$/.exec(path);
    if (assigneesMatch && req.method === 'POST') {
      const n = Number(assigneesMatch[1]);
      const issue = state.issues.get(n);
      if (!issue) return send({ message: 'Not Found' }, 404);
      if (state.assignStatus !== 201) {
        return send({ message: 'Assignees cannot be set on this repository' }, state.assignStatus);
      }
      for (const login of body.assignees ?? []) {
        if (state.unassignableLogins.has(String(login).toLowerCase())) continue;
        if (!issue.assignees.some(a => a.login.toLowerCase() === String(login).toLowerCase())) {
          issue.assignees.push({ login: String(login) });
        }
        state.assignedEvents.push({
          issue_number: n,
          actor: { login: state.botLogin },
          assignee: { login: String(login) },
        });
      }
      return send(issue, 201);
    }

    if (path === '/graphql' && req.method === 'POST') {
      const n = Number(body?.variables?.number);
      const nodes = state.assignedEvents.filter(e => e.issue_number === n).map(({ actor, assignee }) => ({ actor, assignee }));
      return send({
        data: {
          repository: {
            issue: {
              closedByPullRequestsReferences: { nodes: [] },
              timelineItems: { nodes: [] },
              assigned: { nodes },
            },
          },
        },
      });
    }

    return send({ message: 'Not Found', path }, 404);
  });

  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); server.close(); });
  const apiUrl = 'http://127.0.0.1:' + server.address().port;

  const makeTask = async (id, target = { type: 'issue', number: 12 }, extra = {}) => {
    await seed(
      store,
      "INSERT INTO tasks(id,repository_id,kind,status,summary,object_number,input) VALUES(?,'101','task.request','running',?,?,?)",
      id,
      `Review ${target.type} #${target.number}`,
      target.number,
      JSON.stringify({ target, intent: 'review', ...extra }),
    );
    const taskRow = copyGet(store, 'SELECT * FROM tasks WHERE id=?', id);
    await setGrant(store, taskRow, ['review'], 'fixture', null);
    return copyGet(store, 'SELECT * FROM tasks WHERE id=?', id);
  };

  return { store, state, apiUrl, makeTask };
}

test('Issue post_review atomically removes conflicting labels (ignoring 404 and guarding protected labels), applies replacements, assigns unassigned Issue with audit, and replays idempotently', async t => {
  const f = await issueTriageFixture(t, { ceiling: 'issue' });
  const task = await f.makeTask('t-issue-triage-1');
  const delivery = {
    target: { type: 'issue', number: 12 },
    key: 'triage-1',
    summary: 'Confirmed parser bug; cleaned up conflicting priority labels and assigned module owner alice.',
    findings: [],
    resolved_comments: [],
    labels: ['priority:P1', 'priority/high', 'type/bug'],
    // Includes: removable conflict (priority:P2, priority/medium), nonexistent (priority:P3 -> 404),
    // protected platform/reserved labels (bot-reviewed, bot-develop, bot-developed, gate/hold), and co-added label (priority:P1).
    remove_labels: ['priority:P2', 'priority/medium', 'priority:P3', 'bot-reviewed', 'bot-develop', 'bot-developed', 'gate/hold', 'priority:P1'],
    assignees: ['alice'],
    conclusion: 'ready_for_development',
  };

  const out = await publishReviewDelivery(f.store, task, delivery, new Redactor(), async () => {}, () => {}, f.apiUrl);
  assert.equal(out.ok, true);
  assert.equal(f.state.comments.length, 1);

  // Conflicting priority labels removed; priority/high added after priority/medium axis was freed; 404 ignored; protected skipped.
  assert.deepEqual(out.labels_removed, ['priority:P2', 'priority/medium']);
  assert.deepEqual(out.labels_remove_not_found, ['priority:P3']);
  assert.deepEqual(
    out.labels_remove_skipped.map(item => [item.name, item.reason]),
    [
      ['bot-reviewed', 'protected'],
      ['bot-develop', 'protected'],
      ['bot-developed', 'protected'],
      ['gate/hold', 'protected'],
      ['priority:P1', 'in_added_labels'],
    ],
  );
  assert.deepEqual(out.labels_applied, ['bot-reviewed', 'priority/high', 'type/bug']);
  assert.deepEqual(out.assignees_applied, ['alice']);
  assert.equal(out.assignees_skipped, undefined);
  assert.equal(out.skipped_existing_assignees, undefined);

  const issue = f.state.issues.get(12);
  const labelNames = issue.labels.map(l => l.name);
  assert.ok(labelNames.includes('priority:P1'));
  assert.ok(!labelNames.includes('priority:P2'));
  assert.ok(labelNames.includes('priority/high'));
  assert.ok(!labelNames.includes('priority/medium'));
  assert.ok(labelNames.includes('type/bug'));
  assert.ok(labelNames.includes('bot-reviewed'));
  assert.ok(labelNames.includes('bot-develop'));
  assert.ok(labelNames.includes('gate/hold'));
  assert.deepEqual(issue.assignees.map(a => a.login), ['alice']);

  // Verify audit trail recorded remove_labels and assignees writes.
  const audits = (await auditAll(f.store, "SELECT action, resource_id FROM audit WHERE repository_id='101' ORDER BY id")).map(r => r.action);
  assert.ok(audits.includes('review.remove_labels.applied'));
  assert.ok(audits.includes('review.remove_labels.skipped'));
  assert.ok(audits.includes('review.assignees.applied'));

  // Verify review.published channel event reflects post-removal labels.
  const [channelEv] = await f.store.pg.sql`SELECT payload FROM channel_event_feed WHERE event_type='review.published' ORDER BY id DESC LIMIT 1`;
  const evPayload = typeof channelEv.payload === 'string' ? JSON.parse(channelEv.payload) : channelEv.payload;
  assert.ok(evPayload.labels.includes('priority/high'));
  assert.ok(!evPayload.labels.includes('priority:P2'));
  assert.ok(!evPayload.labels.includes('priority/medium'));

  // Replaying the same scope after completion replays the sent assignees receipt without false skipped_existing_assignees.
  const postAssignCallsBefore = f.state.requests.filter(r => r.method === 'POST' && r.path.endsWith('/assignees')).length;
  const replay = await publishReviewDelivery(f.store, task, delivery, new Redactor(), async () => {}, () => {}, f.apiUrl);
  assert.equal(replay.ok, true);
  assert.deepEqual(replay.assignees_applied, ['alice']);
  assert.equal(replay.skipped_existing_assignees, undefined);
  assert.equal(f.state.requests.filter(r => r.method === 'POST' && r.path.endsWith('/assignees')).length, postAssignCallsBefore);
});

test('Issue post_review never overwrites existing assignees (both pre-existing and raced before write) and records skipped_existing_assignees', async t => {
  // Case A: Issue already has a human assignee before review publication starts.
  const f1 = await issueTriageFixture(t, {
    ceiling: 'issue',
    issues: {
      12: {
        number: 12,
        state: 'open',
        title: 'Assigned issue',
        body: 'Already owned.',
        html_url: 'https://github.invalid/fixture/project/issues/12',
        user: { id: 9, login: 'reporter' },
        labels: [],
        assignees: [{ login: 'human-owner' }],
      },
    },
  });
  const t1 = await f1.makeTask('t-existing-1');
  const out1 = await publishReviewDelivery(f1.store, t1, {
    target: { type: 'issue', number: 12 },
    key: null,
    summary: 'Reviewed issue.',
    findings: [],
    resolved_comments: [],
    labels: [],
    assignees: ['alice'],
  }, new Redactor(), async () => {}, () => {}, f1.apiUrl);
  assert.equal(out1.ok, true);
  assert.equal(f1.state.comments.length, 1);
  assert.deepEqual(out1.assignees_applied, []);
  assert.deepEqual(out1.skipped_existing_assignees, ['human-owner']);
  assert.equal(out1.assignees_skipped.reason, 'skipped_existing_assignees');
  assert.deepEqual(f1.state.issues.get(12).assignees.map(a => a.login), ['human-owner']);
  assert.equal(f1.state.requests.filter(r => r.method === 'POST' && r.path.endsWith('/assignees')).length, 0);
  assert.ok((await auditAll(f1.store, "SELECT action, resource_id FROM audit WHERE action='review.assignees.skipped'")).some(r => r.resource_id.includes('skipped_existing_assignees')));

  // Case B: Issue was unassigned on initial read, then a human claimed it before the live pre-write check.
  const f2 = await issueTriageFixture(t, {
    ceiling: 'issue',
    onIssueRead({ count, issue }) {
      if (count === 2) issue.assignees = [{ login: 'raced-maintainer' }];
    },
  });
  const t2 = await f2.makeTask('t-raced-1');
  const out2 = await publishReviewDelivery(f2.store, t2, {
    target: { type: 'issue', number: 12 },
    key: null,
    summary: 'Reviewed issue.',
    findings: [],
    resolved_comments: [],
    labels: [],
    assignees: ['alice'],
  }, new Redactor(), async () => {}, () => {}, f2.apiUrl);
  assert.equal(out2.ok, true);
  assert.deepEqual(out2.assignees_applied, []);
  assert.deepEqual(out2.skipped_existing_assignees, ['raced-maintainer']);
  assert.equal(f2.state.requests.filter(r => r.method === 'POST' && r.path.endsWith('/assignees')).length, 0);
});

test('Issue post_review blocks assignees and remove_labels when capability_ceiling < issue or source tier < issue without breaking review publication', async t => {
  // Case A: project capability_ceiling = 'comment'
  const f = await issueTriageFixture(t, { ceiling: 'comment' });
  const task = await f.makeTask('t-ceiling-comment');
  const out = await publishReviewDelivery(f.store, task, {
    target: { type: 'issue', number: 12 },
    key: null,
    summary: 'Review published under comment ceiling.',
    findings: [],
    resolved_comments: [],
    labels: ['priority/high'],
    remove_labels: ['priority:P2', 'priority/medium'],
    assignees: ['alice'],
  }, new Redactor(), async () => {}, () => {}, f.apiUrl);
  assert.equal(out.ok, true);
  assert.equal(f.state.comments.length, 1, 'main review comment still publishes');
  assert.deepEqual(out.assignees_applied, []);
  assert.equal(out.assignees_skipped.reason, 'capability_ceiling');
  assert.equal(out.assignees_skipped.needed, 'issue');
  assert.equal(out.assignees_skipped.ceiling, 'comment');
  assert.equal(out.labels_removed, undefined);
  assert.deepEqual(out.labels_remove_skipped.map(s => [s.name, s.reason]), [['priority:P2', 'capability_ceiling'], ['priority/medium', 'capability_ceiling']]);
  assert.equal(f.state.requests.filter(r => r.method === 'DELETE' && r.path.includes('/labels/')).length, 0);
  assert.equal(f.state.requests.filter(r => r.method === 'POST' && r.path.endsWith('/assignees')).length, 0);
  // Because priority/medium was not removed, priority/high was not added on top of it (no duplicate priority axis).
  assert.ok(!f.state.issues.get(12).labels.some(l => l.name === 'priority/high'));
  assert.ok(f.state.issues.get(12).labels.some(l => l.name === 'priority/medium'));

  // Case B: project capability_ceiling = 'develop', but source role tier is narrowed to 'comment'
  const f2 = await issueTriageFixture(t, { ceiling: 'develop' });
  const cfg = await liveRoleConfiguration(f2.store, '101');
  const managerRole = cfg.roles.find(r => r.role_id === 'manager');
  managerRole.permissions.github_write = 'comment';
  await seedRoleHead(f2.store, '101', cfg);
  const t2 = await f2.makeTask('t-source-comment');
  await seed(
    f2.store,
    "INSERT INTO task_origins(task_id,source_kind,project_id,source_role,owner_key,permissions,config_revision,created_at) VALUES(?,'role','101','manager','role:manager',?,1,'now')",
    t2.id,
    JSON.stringify(managerRole.permissions),
  );
  const out2 = await publishReviewDelivery(f2.store, t2, {
    target: { type: 'issue', number: 12 },
    key: null,
    summary: 'Review from comment-tier source.',
    findings: [],
    resolved_comments: [],
    labels: [],
    remove_labels: ['priority:P2'],
    assignees: ['alice'],
  }, new Redactor(), async () => {}, () => {}, f2.apiUrl);
  assert.equal(out2.ok, true);
  assert.equal(f2.state.comments.length, 1);
  assert.equal(out2.assignees_skipped.reason, 'source_write_tier_insufficient');
  assert.equal(out2.labels_remove_skipped[0].reason, 'source_write_tier_insufficient');
  assert.equal(f2.state.requests.filter(r => r.method === 'POST' && r.path.endsWith('/assignees')).length, 0);
  assert.equal(f2.state.requests.filter(r => r.method === 'DELETE' && r.path.includes('/labels/')).length, 0);
});

test('Issue post_review tolerates partial unassignable logins and GitHub 422 without breaking published review comment', async t => {
  // Partial unassignable login (GitHub 201 drops unknown/non-collaborator login)
  const f1 = await issueTriageFixture(t, { ceiling: 'issue', unassignableLogins: ['ghost-user'] });
  const t1 = await f1.makeTask('t-partial-assign');
  const out1 = await publishReviewDelivery(f1.store, t1, {
    target: { type: 'issue', number: 12 },
    key: null,
    summary: 'Assigned valid owner and reported unassignable login.',
    findings: [],
    resolved_comments: [],
    labels: [],
    assignees: ['alice', 'ghost-user'],
  }, new Redactor(), async () => {}, () => {}, f1.apiUrl);
  assert.equal(out1.ok, true);
  assert.equal(f1.state.comments.length, 1);
  assert.deepEqual(out1.assignees_applied, ['alice']);
  assert.deepEqual(out1.assignees_unassignable, ['ghost-user']);

  // GitHub returns 422 on POST /assignees
  const f2 = await issueTriageFixture(t, { ceiling: 'issue', assignStatus: 422 });
  const t2 = await f2.makeTask('t-assign-422');
  const out2 = await publishReviewDelivery(f2.store, t2, {
    target: { type: 'issue', number: 12 },
    key: null,
    summary: 'Main review comment remains published despite 422 assign failure.',
    findings: [],
    resolved_comments: [],
    labels: [],
    assignees: ['alice'],
  }, new Redactor(), async () => {}, () => {}, f2.apiUrl);
  assert.equal(out2.ok, true);
  assert.equal(f2.state.comments.length, 1);
  assert.deepEqual(out2.assignees_applied, []);
  assert.equal(out2.assignees_failed.code, 'github_http_422');
  assert.ok((await auditAll(f2.store, "SELECT action FROM audit WHERE action='review.assignees.failed'")).length >= 1);
});

test('grantedTaskWrite post_review rejects PR assignees/remove_labels before opening any GitHub request, and publishReviewDelivery rejects issue_number pointing to a live PR before any write', async t => {
  const f = await issueTriageFixture(t, {
    ceiling: 'develop',
    issues: {
      7: {
        number: 7,
        state: 'open',
        title: 'A real Pull Request',
        body: 'PR body',
        html_url: 'https://github.invalid/fixture/project/pull/7',
        pull_request: { url: 'https://api.github.invalid/repos/fixture/project/pulls/7' },
        user: { id: 9, login: 'author' },
        labels: [{ name: 'priority:P2' }],
        assignees: [],
      },
    },
  });
  const prTask = await f.makeTask('t-pr-reject', { type: 'pr', number: 7 });
  const write = grantedTaskWrite(f.store, prTask, new Redactor(), async () => {}, f.apiUrl);
  const r1 = await write('post_review', { pull_number: 7, summary: 'PR review', assignees: ['alice'] });
  const r2 = await write('post_review', { pull_number: 7, summary: 'PR review', remove_labels: ['priority:P2'] });
  assert.equal(r1.error, 'invalid_arguments');
  assert.equal(r2.error, 'invalid_arguments');
  assert.equal(f.state.requests.length, 0);

  // Bypassing pull_number by passing issue_number for a Pull Request must also be rejected before any write hits GitHub.
  const spoof1 = await write('post_review', { issue_number: 7, summary: 'Spoofed PR as issue', assignees: ['alice'] });
  assert.equal(spoof1.error, 'invalid_arguments');
  assert.match(spoof1.message, /is a Pull Request/);
  const spoof2 = await write('post_review', { issue_number: 7, summary: 'Spoofed PR as issue', remove_labels: ['priority:P2'] });
  assert.equal(spoof2.error, 'invalid_arguments');
  assert.match(spoof2.message, /is a Pull Request/);
  assert.equal(f.state.comments.length, 0, 'no review comment was written for rejected spoofed PR');
  assert.equal(f.state.requests.filter(r => r.method !== 'GET').length, 0, 'zero GitHub writes occurred');
});

test('post_review bot-executed assignees remain attributed as by_bot=true in issueClaims and auto-development offers', async t => {
  const f = await issueTriageFixture(t, { ceiling: 'develop' });
  const task = await f.makeTask('t-by-bot-1');
  const out = await publishReviewDelivery(f.store, task, {
    target: { type: 'issue', number: 12 },
    key: null,
    summary: 'Confirmed bug and auto-triaged to alice.',
    findings: [],
    resolved_comments: [],
    labels: ['type/bug'],
    remove_labels: ['priority:P2'],
    assignees: ['alice'],
    conclusion: 'ready_for_development',
  }, new Redactor(), async () => {}, () => {}, f.apiUrl);
  assert.equal(out.ok, true);
  assert.deepEqual(out.assignees_applied, ['alice']);

  // Read claims via the real GitHub client (just as TaskEngine.onReviewPublished does).
  const repo = copyGet(f.store, "SELECT * FROM repositories WHERE id='101'");
  const gh = new GitHub(f.store, repo, new Redactor(), async () => {}, f.apiUrl);
  await gh.connect(false);
  const liveIssue = await gh.object('review.issue', 12);
  const claims = await issueClaims(gh, f.store, liveIssue, { comments: true });
  assert.deepEqual(claims.assignees, [{ login: 'alice', assigned_by: 'fixture-bot', by_bot: true }]);

  // Feed into queueDevelopment: because alice was assigned by the bot (by_bot: true),
  // facts.development.claims.assignees marks by_bot=true and development option default stays true (not blocked as human claim).
  await queueDevelopment(
    { store: f.store, owned: () => assert.fail('not a PR'), label: () => 'bot-develop' },
    gh,
    task,
    { target: { type: 'issue', number: 12 }, object: liveIssue, object_hash: 'h1' },
    { summary: 'Confirmed bug', conclusion: 'ready_for_development', findings: [] },
    { label: 'bot-develop', labeled_by: 'maintainer', assignees: ['alice'], claims },
  );
  const [ev] = await f.store.pg.sql`SELECT facts, options FROM dispatch_events WHERE type='review.published' ORDER BY seq DESC LIMIT 1`;
  const facts = typeof ev.facts === 'string' ? JSON.parse(ev.facts) : ev.facts;
  const options = typeof ev.options === 'string' ? JSON.parse(ev.options) : ev.options;
  assert.deepEqual(facts.development.claims.assignees, [{ login: 'alice', assigned_by: 'fixture-bot', by_bot: true }]);
  assert.equal(options[0].default, true, 'bot-assigned triage owner must not block development offer as a human claim');

  // Contrast: if a human later re-assigns alice, by_bot flips to false and blocks default development.
  f.state.assignedEvents.push({ issue_number: 12, actor: { login: 'alice' }, assignee: { login: 'alice' } });
  const humanClaims = await issueClaims(gh, f.store, liveIssue, { comments: true });
  assert.deepEqual(humanClaims.assignees, [{ login: 'alice', assigned_by: 'alice', by_bot: false }]);
  await queueDevelopment(
    { store: f.store, owned: () => assert.fail('not a PR'), label: () => 'bot-develop' },
    gh,
    task,
    { target: { type: 'issue', number: 12 }, object: liveIssue, object_hash: 'h1' },
    { summary: 'Confirmed bug', conclusion: 'ready_for_development', findings: [] },
    { label: 'bot-develop', labeled_by: 'maintainer', assignees: ['alice'], claims: humanClaims },
  );
  const [ev2] = await f.store.pg.sql`SELECT options FROM dispatch_events WHERE type='review.published' ORDER BY seq DESC LIMIT 1`;
  const options2 = typeof ev2.options === 'string' ? JSON.parse(ev2.options) : ev2.options;
  assert.equal(options2[0].default, false, 'human assignment must still count as a human claim');
});
