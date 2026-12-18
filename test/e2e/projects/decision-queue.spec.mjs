// #55 (slice 2): the personal decision queue of #/inbox, the badge that follows it, and the read-only project backlog.
// Two SEs of one project: each is shown exactly what the rules routed to them, the badge is the server's count of their
// own items, answering an item ends it for everyone, and reading the backlog asks nobody to answer anything.
import { test, expect } from '@playwright/test';
import { harness, setup, account, repository, testPassword } from '../../fixtures/helpers.mjs';
import { syncProjectDecisions } from '../../../dist/decisions/projection.js';

const base = '/api/repositories/101/responsibilities';
const stamp = '2026-12-18T10:00:00.000Z';

/** A person of the project who may read it and answer its tasks. */
async function person(admin, store, username) {
  const password = testPassword();
  const created = await admin('/api/users', 'POST', { username, password, role: 'project_admin', repository_ids: ['101'] });
  if (created.status !== 201) throw new Error(JSON.stringify(created));
  const [principal] = await store.pg.sql`SELECT id FROM principals WHERE user_id = ${created.value.user.id}`;
  return { password, principal: String(principal.id) };
}

/** A task waiting for a person to decide, with the labels its Issue carried and the question its record asks. */
async function waiting(sql, id, question, labels = []) {
  // The values travel as text and PostgreSQL reads them as the jsonb the columns are.
  await sql`INSERT INTO tasks (id, repository_id, kind, status, summary, input, priority, created_at, updated_at)
    VALUES (${id}, '101', 'task.request', 'needs_help', ${'Decide ' + id},
      ${JSON.stringify(labels.length ? { object: { labels: labels.map(name => ({ name })) } } : {})}, 'P2', ${stamp}, ${stamp})`;
  await sql`INSERT INTO task_records (task_id, contract, acceptance, revision) VALUES (${id}, '{}', ${JSON.stringify({ reason: question })}, 1)`;
}

async function signIn(page, origin, username, password) {
  await page.goto(origin + '/#/inbox');
  await page.getByLabel('用户名', { exact: true }).fill(username);
  await page.getByLabel('密码', { exact: true }).fill(password);
  await page.getByRole('button', { name: '登录', exact: true }).click();
  await expect(page.locator('#console-inbox-link')).toBeVisible();
  // Signing in lands on the project list when the address was reset with the session; the queue is opened by its address.
  await page.goto(origin + '/#/inbox');
  await expect(page.getByRole('heading', { name: '待处理', exact: true })).toBeVisible();
}

test('the personal decision queue, its badge and the project backlog (#55 slice 2)', async ({ page }) => {
  test.setTimeout(120000);
  const manager = { call: async (_method, path) => ({ repository_id: path.split('/')[3], generation: 1, state: 'ready', desired: 'ready', revision: 1, computer: {} }) };
  const h = await harness(undefined, manager);
  const errors = [], cspViolations = [];
  page.on('pageerror', error => errors.push(error.message));
  page.on('console', message => { if (message.type() === 'error' && /Content Security Policy/i.test(message.text())) cspViolations.push(message.text()); });

  try {
    const { admin } = await setup(h);
    const acc = await account(admin);
    await repository(admin, acc.id, '101');
    const seA = await person(admin, h.store, 'dq-se-a'), seB = await person(admin, h.store, 'dq-se-b');

    // One component with an SE, one architect: the labelled item goes to the SE, the unlabelled one to the architect.
    const components = await admin(base + '/components', 'PUT', { revision: '0', components: [{ name: 'API', github_labels: ['api'], path_prefixes: [] }] });
    expect(components.status).toBe(200);
    const [api] = components.value.components;
    const roles = await admin(base + '/roles', 'PUT', { revision: components.value.revision, architects: [seB.principal], component_ses: [{ component_id: api.id, principal_ids: [seA.principal] }] });
    expect(roles.status).toBe(200);

    const sql = h.store.pg.sql;
    await waiting(sql, 't-dq-api', '接口退避用哪种策略？', ['api']);
    await waiting(sql, 't-dq-none', '这个项目用哪个数据库？');

    // 0. Before the projection has seen them, both sources are shown as not yet routed: an inbox never hides a decision
    // that waits for someone until the next sync, and no personal queue claims what is not routed yet.
    await signIn(page, h.admin, 'dq-se-a', seA.password);
    const unrouted = page.getByTestId('inbox-group-unrouted');
    await expect(unrouted.locator('.wb-decision-card')).toHaveCount(2);
    await expect(unrouted.locator('.wb-section-count')).toHaveText('2');
    await expect(page.getByTestId('inbox-group-decisions')).toHaveCount(0);
    // The projection is asked for this project directly: the queue is what it materialized, not what a page counted.
    expect(await syncProjectDecisions(h.store, '101')).toMatchObject({ items: 2, created: 2 });
    // The same address is read again: a reload is what asks for a new read here.
    await page.reload();
    await expect(page.getByRole('heading', { name: '待处理', exact: true })).toBeVisible();
    await expect(page.getByTestId('inbox-group-unrouted')).toHaveCount(0);

    // 1. The SE is shown their own item, with why it is theirs, and a badge that counts their items.
    const group = page.getByTestId('inbox-group-decisions');
    await expect(group).toBeVisible();
    await expect(group.locator('.wb-section-count')).toHaveText('1');
    const card = group.locator('.wb-decision-card');
    await expect(card).toHaveCount(1);
    await expect(card).toContainText('接口退避用哪种策略？');
    await expect(card).toContainText('组件 SE');
    await expect(card).toContainText('API');
    await expect(card).toContainText('dq-se-a');
    await expect(card.locator('[data-decision-due]')).toBeVisible();
    // The badge is a second pill on the same link: the link's text and the total-pending pill are untouched.
    await expect(page.locator('#console-inbox-link')).toHaveText('待处理');
    await expect(page.locator('#console-inbox-link')).toHaveAttribute('data-decision-count', '1');

    // 2. Answering ends the item for everyone: this reader's queue is empty and their badge is gone.
    await card.locator('[data-decision-respond-trigger="t-dq-api"]').click();
    const form = card.locator('[data-decision-reply-form="t-dq-api"]');
    await form.locator('textarea').fill('采用指数退避');
    await form.getByRole('button', { name: '回复并继续执行', exact: true }).click();
    await expect(page.locator('#console-inbox-link')).not.toHaveAttribute('data-decision-count', /\d/);
    await expect(group.locator('.wb-decision-card')).toHaveCount(0);
    // What the projects in scope still wait for is not this reader's queue; it is named, with a way to look at it.
    await expect(group).toContainText('当前范围还有 1 项待决定没有指派给你。');
    const backlogLink = group.locator('a[href="#/projects/101/decisions"]');
    await expect(backlogLink).toBeVisible();

    // 3. The project backlog is read-only, filterable, and asks nobody to answer anything.
    await backlogLink.click();
    const backlog = page.getByTestId('project-decisions');
    await expect(backlog).toBeVisible();
    await expect(backlog).toContainText('本页只读');
    await expect(page.getByTestId('decisions-summary')).toContainText('共 1 项');
    await expect(backlog.locator('.wb-decision-card')).toHaveCount(1);
    await expect(backlog.locator('.wb-decision-card')).toContainText('架构师');
    await expect(backlog.locator('.wb-decision-card')).toContainText('dq-se-b');
    await expect(page.getByTestId('decisions-filter-component')).toBeVisible();
    await expect(page.getByTestId('decisions-filter-principal')).toBeVisible();
    // A filter is a new read: the answered item's component holds nothing now.
    await page.getByTestId('decisions-filter-component').selectOption({ label: 'API' });
    await expect(page.getByTestId('decisions-summary')).toContainText('共 0 项');
    await expect(backlog).toContainText('当前筛选下没有待决定的事项');
    // Reading the backlog is not being asked to answer it: back on the inbox, this reader's queue and badge are unchanged.
    await page.goto(h.admin + '/#/inbox');
    await expect(page.locator('#console-inbox-link')).not.toHaveAttribute('data-decision-count', /\d/);
    await expect(page.getByTestId('inbox-group-decisions').locator('.wb-decision-card')).toHaveCount(0);

    // 4. Another person is another queue: the architect is shown their own item, and nothing of the previous reader.
    await page.locator('#logout').click();
    await signIn(page, h.admin, 'dq-se-b', seB.password);
    const otherGroup = page.getByTestId('inbox-group-decisions');
    await expect(otherGroup.locator('.wb-section-count')).toHaveText('1');
    await expect(otherGroup.locator('.wb-decision-card')).toHaveCount(1);
    await expect(otherGroup.locator('.wb-decision-card')).toContainText('这个项目用哪个数据库？');
    await expect(otherGroup.locator('.wb-decision-card')).toContainText('架构师');
    await expect(otherGroup.locator('.wb-decision-card')).toContainText('dq-se-b');
    await expect(page.locator('#console-inbox-link')).toHaveAttribute('data-decision-count', '1');

    expect(errors).toEqual([]);
    expect(cspViolations).toEqual([]);
  } finally {
    await h.stop();
  }
});
