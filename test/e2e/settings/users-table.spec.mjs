import { test, expect } from '@playwright/test';
import { harness, setup, testPassword } from '../../fixtures/helpers.mjs';
import { nextFrames } from '../helpers/settle.mjs';
import { identityFixture } from '../../fixtures/identity-fixture.mjs';

import { seed } from '../../fixtures/store.mjs';
import { copyGet } from '../../fixtures/identity-copies.mjs';
// #547: one platform user per row, with the login methods and the GitHub binding the server reports. A phone keeps the
// table readable: the wrapper scrolls on its own, the page does not, and every row's entries stay reachable.
// Playwright results and screenshots live under .tmp/ (CONTRIBUTING.md); nothing here writes into the tracked tree.
const identity = async (h, principal, login, status) => await seed(h.store, `INSERT INTO external_identities(id,principal_id,provider,host,
  connector,external_tenant,external_actor,display_name,status,verified_at) VALUES(?,?,'github','github.com','','',?,?,?,?)`,
  'ext-' + principal, principal, 'gh-' + principal, login, status, Date.now());
const widths = view => view.evaluate(() => {
  const wrap = document.querySelector('#settings-panel .rule-table-wrap');
  return wrap ? { scroll: wrap.scrollWidth, client: wrap.clientWidth } : null;
});
const create = async (admin, username) => {
  const created = await admin('/api/users', 'POST', { username, password: testPassword() });
  expect(created.status).toBe(201);
  return created.value.user;
};

test('the user list is one table: local, GitHub and both, with the binding state the server reports', async ({ page }) => {
  const h = await harness(), errors = []; page.on('pageerror', error => errors.push(error.message));
  try {
    const { admin, password } = await setup(h);
    const local = await create(admin, 'mike');
    const both = await create(admin, 'bob'); await identity(h, both.id, 'bob-dev', 'active');
    const pending = await create(admin, 'carol'); await identity(h, pending.id, 'carol-gh', 'pending_verification');
    const unbind = await create(admin, 'dave'); await identity(h, unbind.id, 'dave-old', 'revoked');
    await seed(h.store, "INSERT INTO users(id,username,password_hash,role) VALUES('gh-zen','github:9002:ef567890','!external-only','project_admin')");
    await identity(h, 'gh-zen', 'octozen', 'active');
    // Neither way in is left: no local password and the GitHub binding was revoked.
    await seed(h.store, "INSERT INTO users(id,username,password_hash,role) VALUES('gh-lost','github:9003:deadbeef','!external-only','project_admin')");
    await identity(h, 'gh-lost', 'lost-gh', 'revoked');
    expect(local.id).toBeTruthy(); expect(pending.id).toBeTruthy();

    await page.goto(h.admin + '/#/settings/users');
    await page.getByLabel('用户名', { exact: true }).fill('administrator');
    await page.getByLabel('密码', { exact: true }).fill(password);
    await page.getByRole('button', { name: '登录', exact: true }).click();
    const panel = page.locator('#settings-panel'), table = panel.getByRole('table');
    await expect(table).toBeVisible();
    for (const caption of ['用户', '登录方式', '本地账号', 'GitHub 账号', '绑定关系', '角色', '状态', '操作'])
      await expect(table.getByRole('columnheader', { name: caption, exact: true })).toBeVisible();

    const row = name => table.getByRole('row').filter({ hasText: name });
    await expect(row('mike')).toContainText('本地');
    await expect(row('mike')).toContainText('未绑定 GitHub');
    await expect(row('@bob-dev')).toContainText('本地 + GitHub');
    await expect(row('@bob-dev')).toContainText('bob');
    await expect(row('@bob-dev')).toContainText('同一用户，已绑定');
    await expect(row('@carol-gh')).toContainText('待验证');
    await expect(row('dave')).toContainText('已解绑');
    await expect(row('dave')).not.toContainText('dave-old');
    // A GitHub-only account: no local login, and the placeholder name is not shown as one.
    await expect(row('@octozen')).toContainText('仅 GitHub');
    await expect(row('@octozen')).toContainText('无本地登录');
    // Unbound on both sides: the account is named after its GitHub id, never after the opaque placeholder, and the two
    // columns that describe the binding both say 已解绑 instead of calling it a local login.
    const lost = row('账号 #9003');
    await expect(lost).toContainText('无可用登录');
    await expect(lost).toContainText('无本地登录');
    expect(((await lost.textContent()) || '').match(/已解绑/g) || []).toHaveLength(2);
    await expect(lost).not.toContainText('github:9003');
    // The row still carries the entries the list had: detail, grants where they apply, and removal.
    await expect(row('mike').getByRole('link', { name: '详情', exact: true })).toBeVisible();
    await expect(row('mike').getByRole('button', { name: '删除', exact: true })).toBeVisible();

    // The desktop reading and its screenshot are both taken at 1440, the width the file is named after.
    await page.setViewportSize({ width: 1440, height: 900 });
    await expect(row('mike')).toBeVisible();
    const desktop = await widths(page);
    expect(desktop, 'desktop keeps the table in a wrapper').not.toBeNull();
    expect(desktop.scroll, 'the desktop table fits its card').toBeLessThanOrEqual(desktop.client + 1);
    for (const width of [768, 390, 320]) {
      await page.setViewportSize({ width, height: 900 });
      await nextFrames(page, 2);
      // The table scrolls inside its wrapper; the page itself must not, and the actions stay reachable.
      await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
      const scrolls = await widths(page);
      expect(scrolls, `${width}px keeps the table in a wrapper`).not.toBeNull();
      if (width >= 760) {
        // 768 still draws the table, wider than its card: the wrapper is the element that scrolls, and its last cell
        // (the actions column with 删除) can be brought into view without moving the page sideways.
        expect(scrolls.scroll, 'the 768 table overflows its card').toBeGreaterThan(scrolls.client);
        const moved = await page.evaluate(() => {
          const wrap = document.querySelector('#settings-panel .rule-table-wrap');
          wrap.scrollLeft = wrap.scrollWidth;
          return { wrap: wrap.scrollLeft, page: document.documentElement.scrollLeft };
        });
        expect(moved.wrap, 'the wrapper scrolls sideways').toBeGreaterThan(0);
        expect(moved.page, 'the page itself does not').toBe(0);
        await expect(table.getByRole('row').filter({ hasText: 'mike' }).getByRole('button', { name: '删除', exact: true })).toBeVisible();
      } else {
        // Below 760 the rows are cards: nothing overflows, so there is nothing to scroll inside the wrapper.
        expect(scrolls.scroll, `${width}px cards fit their card`).toBeLessThanOrEqual(scrolls.client + 1);
        expect(await panel.getByRole('link', { name: '详情', exact: true }).first().isVisible()).toBe(true);
      }
    }
    // 200% zoom of a 1440px window is a 720 CSS px viewport: the card layout, with 详情 still reachable.
    await page.setViewportSize({ width: 720, height: 900 });
    await expect(panel.getByRole('link', { name: '详情', exact: true }).first()).toBeVisible();
    expect(errors).toEqual([]);
  } finally { await h.stop(); }
});

test.describe('settings-details', () => {
  // The settings pages address one installation and one user by id. A detail page has to keep the evidence honest: a
  // zero-repository installation says 无仓库, missing installation history never guesses a requester, an unverified
  // signature stands out, and disabling the last super administrator is refused in words, not as a bare error code.
  async function login(page, f, hash) {
    await page.goto(f.h.admin + hash);
    await page.getByLabel('用户名', { exact: true }).fill('administrator');
    await page.getByLabel('密码', { exact: true }).fill(f.password);
    await page.getByRole('button', { name: '登录', exact: true }).click();
  }

  test('installation and user detail pages address one record and keep missing evidence explicit', async ({ page }) => {
    const f = await identityFixture(), errors = []; page.on('pageerror', error => errors.push(error.message));
    try {
      const admin = copyGet(f.h.store, "SELECT id FROM users WHERE role='super_admin'").id;
      // A second installation on the same App with no repository at all: a real zero-repository installation.
      await seed(f.h.store, `INSERT INTO github_installations(ref,github_host,app_id,installation_id,account_id,target_id,target_type,
        target_login,repository_selection,status,completeness,revision,updated_at)
        VALUES('github.com/123/88','github.com','123','88',?,77,'Organization','empty-org','selected','active','complete',1,?)`,
        f.a.id, new Date().toISOString());
      // A delivery whose signature did not verify must not read as a normal event.
      // The event archive lives in PostgreSQL only.
      await f.h.store.pg.sql`INSERT INTO installation_events (id, installation_ref, account_id, endpoint_id, delivery_id, event, action, signature_verified,
        received_at, payload_hash, payload, sender, requester, evidence_type, result, revision)
        VALUES ('ev-bad', 'github.com/123/77', ${f.a.id}, ${f.a.endpoints[0].id}, 'd-bad', 'installation_repositories', 'added', false, now(),
          'hash-bad', '{}', NULL, NULL, 'unsigned', 'rejected', 2)`;

      await login(page, f, '/#/settings/installations/github.com/123/77');
      const panel = page.locator('#settings-panel');
      // The address reaches the installation itself, with a way back to the unified GitHub connections view.
      await expect(panel).toContainText('fixture · 安装 77');
      await expect(page.getByRole('link', { name: '返回 GitHub 接入' })).toBeVisible();
      // Missing history does not become "no requester".
      await expect(panel).toContainText('历史证据缺失');
      await expect(panel).toContainText('不能判断申请者');
      // The unverified delivery is marked in the events table.
      await expect(panel).toContainText('签名未验证');

      // A zero-repository installation reads 无仓库 instead of an empty table.
      await page.goto(f.h.admin + '/#/settings/installations/github.com/123/88');
      await expect(panel).toContainText('empty-org · 安装 88');
      await expect(panel).toContainText('无仓库');

      // The user detail page carries the same access projection and can disable the account.
      await page.goto(f.h.admin + '/#/settings/users/' + admin);
      await expect(panel).toContainText('本地账号');
      const disable = panel.getByRole('button', { name: '停用', exact: true });
      await expect(disable).toBeVisible();
      await disable.click();
      // The server refuses the only active super administrator; the page says why in words.
      await expect(panel.locator('[role=alert]').last()).toContainText('最后一名可管理全部项目的活跃管理员');
      await expect(panel).toContainText('已启用');

      // Both detail pages stay readable on a phone: nothing overflows the 390px viewport.
      for (const hash of ['/#/settings/installations/github.com/123/77', '/#/settings/users/' + admin]) {
        await page.setViewportSize({ width: 390, height: 844 });
        await page.goto(f.h.admin + hash);
        await expect(panel.getByRole('link', { name: /返回/ })).toBeVisible();
        expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
      }
      // Prototype names in the address must not reach settingsCards' prototype chain: they fall back to the first category (公网与外部接入), no crash.
      for (const hash of ['/#/settings/__proto__', '/#/settings/constructor']) {
        await page.goto(f.h.admin + hash);
        await expect(panel).toContainText('公网 HTTPS 地址');
        expect(errors).toEqual([]);
      }
      expect(errors).toEqual([]);
    } finally { await f.close(); }
  });
});

test.describe('settings-table-captions', () => {
  // #871: the settings data tables must be readable cell by cell. A table without a caption has no accessible name, and a
  // header cell without scope="col" does not tie its column to the cells under it, so a screen reader reads the values of a
  // seven-column table as isolated strings. The narrow layout keeps printing the column name from data-label; that is not a
  // substitute for the header, so this spec asserts both: the header semantics exist and data-label still matches it.
  async function login(page, f, hash) {
    await page.goto(f.h.admin + hash);
    await page.getByLabel('用户名', { exact: true }).fill('administrator');
    await page.getByLabel('密码', { exact: true }).fill(f.password);
    await page.getByRole('button', { name: '登录', exact: true }).click();
  }
  // The table that belongs to the section whose own heading starts with the given text. The heading is the section's direct
  // child, so its parent is that section and not the card above it, which also contains the heading.
  function tableIn(panel, heading) {
    return panel.getByRole('heading', { name: heading }).locator('..').locator('table.rule-table');
  }
  // One delivery: the widest of the three tables, and only rendered when a delivery was recorded. The event archive lives in
  // PostgreSQL only.
  async function recordDelivery(f) {
    await f.h.store.pg.sql`INSERT INTO installation_events (id, installation_ref, account_id, endpoint_id, delivery_id, event, action, signature_verified,
      received_at, payload_hash, payload, sender, requester, evidence_type, result, revision)
      VALUES ('ev-a11y', 'github.com/123/77', ${f.a.id}, ${f.a.endpoints[0].id}, 'd-a11y', 'installation_repositories', 'added', true, now(),
        'hash-a11y', '{}', NULL, NULL, 'signed', 'accepted', 1)`;
  }
  // The three tables this change covers, with the column names their headers already carry.
  const tables = [
    { heading: /^仓库（/, columns: ['仓库', '私有', '最近成功同步'] },
    { heading: /^最近安装事件（/, columns: ['时间', '事件', '动作', '发送者', '申请者', '证据类型', '签名'] },
    { heading: /^关联安装（/, columns: ['安装', '目标', '状态', '仓库', '缺什么', '会挡住什么'] },
  ];
  // The installation sync records which installation listed each repository; the console-side fixture starts without it, and
  // the account page's installation table only lists rows the sync bound to an installation.
  const bound = async f => await seed(f.h.store, "UPDATE installed_repositories SET installation_id='77', installed=1 WHERE account_id=? AND repository_id='101'", f.a.id);
  // The installation page carries the first two tables, the account page the third. The session survives navigation, so only
  // the first page of a test logs in.
  const hashes = f => ['/#/settings/installations/github.com/123/77', '/#/settings/installations/github.com/123/77', '/#/settings/accounts/' + encodeURIComponent(f.a.id)];
  async function openTable(page, f, index) {
    await page.goto(f.h.admin + hashes(f)[index]);
    return page.locator('#settings-panel');
  }

  test('every settings data table carries a caption that names it', async ({ page }) => {
    const f = await identityFixture(), errors = [];
    page.on('pageerror', error => errors.push(error.message));
    try {
      await recordDelivery(f); await bound(f);
      const seen = [];
      await login(page, f, hashes(f)[0]);
      for (const [index, table] of tables.entries()) {
        const panel = await openTable(page, f, index);
        const node = tableIn(panel, table.heading);
        await expect(node).toHaveCount(1);
        // A caption, exactly one, and it says something: an empty one is no accessible name at all.
        await expect(node.locator('caption')).toHaveCount(1);
        const caption = (await node.locator('caption').innerText()).trim();
        expect(caption.length).toBeGreaterThan(0);
        // The caption is a name for the table, not a second copy of one of its headers.
        for (const column of table.columns) expect(caption).not.toBe(column);
        seen.push(caption);
      }
      // Three different tables say three different things.
      expect(new Set(seen).size).toBe(3);
      expect(errors).toEqual([]);
    } finally { await f.close(); }
  });

  test('every settings data table scopes its headers and keeps the narrow data-label in step', async ({ page }) => {
    const f = await identityFixture(), errors = [];
    page.on('pageerror', error => errors.push(error.message));
    try {
      await recordDelivery(f); await bound(f);
      await login(page, f, hashes(f)[0]);
      for (const [index, table] of tables.entries()) {
        const panel = await openTable(page, f, index);
        const node = tableIn(panel, table.heading);
        await expect(node).toHaveCount(1);
        const heads = node.locator('thead th');
        await expect(heads).toHaveCount(table.columns.length);
        for (const [column, label] of table.columns.entries()) {
          // The header names the column and is scoped to it.
          await expect(heads.nth(column)).toHaveText(label);
          await expect(heads.nth(column)).toHaveAttribute('scope', 'col');
        }
        // Every body cell repeats its column's name for the narrow layout, so the header and the label cannot drift apart.
        const firstRow = node.locator('tbody tr').first();
        await expect(firstRow.locator('td')).toHaveCount(table.columns.length);
        for (const [column, label] of table.columns.entries()) await expect(firstRow.locator('td').nth(column)).toHaveAttribute('data-label', label);
      }

      // At 390 the header row is hidden and each cell prints its data-label instead; that layout is untouched by this change.
      await page.setViewportSize({ width: 390, height: 844 });
      for (const [index, table] of tables.entries()) {
        const panel = await openTable(page, f, index);
        const node = tableIn(panel, table.heading);
        await expect(node.locator('thead')).toBeHidden();
        const firstRow = node.locator('tbody tr').first();
        for (const [column, label] of table.columns.entries()) {
          if (column === table.columns.length - 1) continue; // the last column prints its value without a label (rule-table rule)
          const cell = firstRow.locator('td').nth(column);
          await expect(cell).toHaveAttribute('data-label', label);
          const printed = await cell.evaluate(cellNode => getComputedStyle(cellNode, '::before').content);
          expect(printed).toContain(label);
        }
        expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
      }
      expect(errors).toEqual([]);
    } finally { await f.close(); }
  });
});
