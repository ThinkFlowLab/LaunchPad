import { test, expect } from '@playwright/test';
import { harness, setup, account, repository } from '../../fixtures/helpers.mjs';
import { identityFixture } from '../../fixtures/identity-fixture.mjs';
import { seed } from '../../fixtures/store.mjs';
import { copyGet } from '../../fixtures/identity-copies.mjs';

// #978: the settings project table gave 门禁 and 看板 columns less width than their chips need, and the table-scoped
// white-space:nowrap (static/views.css:211, a ≥1280 rule) let the shared ellipsis (:234) cut「发布检查未完成」down to
//「发布检…」— the administrator read half a state at 1280 and 1440. The rule this pins: a chip in this table wraps to
// another line instead of losing characters, the row grows with it (行高自适应), and below the 1280 breakpoint the
// two-column card layout — which already fits every chip — stays as it is.
// #1011 review: wrapping the chip alone left the 看板 sentence readable in the DOM and unreadable on screen. That cell
// also hosts the row's board switch, and the cell's nowrap squeezed the chip to a one-character-per-line column while
// the 96px switch parked on top of it and covered three characters. So readable now also means hit-testable — the
// topmost element at the centre and quarter points of every rendered line is the chip or its descendant — and a chip
// must never fold into a single-character column.
const row = (page, id) => page.locator(`#rows .project-list-row[data-repository-id="${id}"]`);

test('#978 项目列表：门禁与看板徽章在 1280/1440 完整可读，换行后行高自适应', async ({ page }) => {
  test.setTimeout(180000);
  const h = await harness(), { admin, password } = await setup(h), a = await account(admin), errors = [];
  page.on('pageerror', error => errors.push(error.message));
  // Whether the sentence survived is read from the rendered lines, not from scrollWidth: wrapping turns the chip into a
  // flex box whose centered text item can leave a ~2px scrollable extent while every glyph is still visible, so the
  // honest reading is「every rendered line lies inside the chip's own box」. A chip that keeps one line loses its tail
  // past the right edge; a row that refused to grow would clip the wrapped lines past the bottom.
  const fits = async (chip, label) => {
    const box = await chip.evaluate(el => {
      const chipBox = el.getBoundingClientRect(), range = document.createRange();
      range.selectNodeContents(el);
      const lines = [...range.getClientRects()].filter(rect => rect.width > 0 && rect.height > 0);
      const inside = lines.every(rect => rect.left >= chipBox.left - 0.5 && rect.right <= chipBox.right + 0.5
        && rect.top >= chipBox.top - 0.5 && rect.bottom <= chipBox.bottom + 0.5);
      return { inside, lines: lines.length, clippedDown: el.scrollHeight > el.clientHeight + 1 };
    });
    expect(box.lines, `${label} 有渲染文字`).toBeGreaterThan(0);
    expect(box.inside, `${label} 每一行都在徽章内`).toBe(true);
    expect(box.clippedDown, `${label} 高度不被裁剪`).toBe(false);
    return box;
  };
  // A line rect inside the chip's own box still proves nothing on screen: another element can paint over it — the
  // #1011 review measured the board switch sitting on three of the chip's five characters while every line rect was
  // inside. The topmost element at the centre and the quarter points of every rendered line must be the chip or one
  // of its descendants; anything else means the sentence is not what an administrator can actually read.
  const hittable = async (chip, label) => {
    const misses = await chip.evaluate(el => {
      const range = document.createRange();
      range.selectNodeContents(el);
      const misses = [];
      [...range.getClientRects()].filter(rect => rect.width > 0 && rect.height > 0).forEach((rect, line) => {
        for (const fx of [0.25, 0.5, 0.75]) {
          const hit = document.elementFromPoint(rect.left + rect.width * fx, rect.top + rect.height / 2);
          if (!hit || !el.contains(hit)) misses.push({ line, fx, hit: hit ? `${hit.tagName}.${hit.className}` : 'off-document' });
        }
      });
      return misses;
    });
    expect(misses, `${label} 每行命中测试（不得被开关等元素盖住）`).toEqual([]);
  };
  const readRow = async (id, width) => {
    const line = row(page, id);
    const gate = line.locator('.project-cell[data-label="gates"] [data-integration]');
    const board = line.locator('.project-cell[data-label="board"] [data-board-status]');
    // The exact sentences the columns used to lose: the gate chip has no integration to report (so it is the full
    // 发布检查未完成), and the board was just switched on (看板采集中).
    await expect(gate).toHaveText('发布检查未完成');
    await expect(board).toHaveText('看板采集中');
    const gateBox = await fits(gate, `${width} 门禁`);
    const boardBox = await fits(board, `${width} 看板`);
    await hittable(gate, `${width} 门禁`);
    await hittable(board, `${width} 看板`);
    // A chip squeezed to one character per line technically keeps every glyph inside its box, and that shape is what
    // the 看板 cell used to fold into while the switch covered it; a five-character sentence must not read as a
    // five-line column.
    expect(boardBox.lines, `${width} 看板不折叠成单字列`).toBeLessThanOrEqual(2);
    // 行高自适应：the row keeps its 84px floor and holds the wrapped chip inside itself, so the taller chip never
    // leans on the next row or the actions menu.
    const box = await line.evaluate(el => ({ height: el.getBoundingClientRect().height, cw: el.clientWidth, sw: el.scrollWidth, ch: el.clientHeight, sh: el.scrollHeight }));
    expect(box.height, `${width} 行高保底`).toBeGreaterThanOrEqual(48);
    expect(box.sw <= box.cw + 1, `${width} 行不横向溢出`).toBe(true);
    expect(box.sh <= box.ch + 1, `${width} 行内容不溢出行高`).toBe(true);
  };
  try {
    await h.store.settings.set('public_board.origin', { origin: 'https://boards.example.test', checked_at: new Date().toISOString() });
    for (const id of ['101', '202']) {
      await repository(admin, a.id, id);
      // A collecting board is a five-character state sentence, the same shape the issue saw truncated next to the
      // row's 看板 switch.
      await admin(`/api/installations/${id}/board`, 'PATCH', { enabled: true });
    }
    await page.goto(h.admin + '/#/projects');
    await page.getByLabel('用户名', { exact: true }).fill('administrator');
    await page.getByLabel('密码', { exact: true }).fill(password);
    await page.getByRole('button', { name: '登录', exact: true }).click();
    await expect(page.locator('#rows .project-list-row')).toHaveCount(2);
    for (const width of [1280, 1440]) {
      await page.setViewportSize({ width, height: 900 });
      await expect(page.locator('.project-table-head')).toBeVisible();
      for (const id of ['101', '202']) await readRow(id, width);
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), String(width)).toBe(true);
    }
    // Below the breakpoint the same cells become labelled pairs, and that card layout already fits every chip; the
    // wrapping rule must not follow it down there.
    for (const width of [1279, 1024, 390]) {
      await page.setViewportSize({ width, height: 900 });
      await expect(row(page, '101').locator('.project-cell[data-label="gates"]')).toBeVisible();
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), String(width)).toBe(true);
      for (const id of ['101', '202']) {
        await fits(row(page, id).locator('[data-integration]'), `${width} 门禁`);
        await fits(row(page, id).locator('[data-board-status]'), `${width} 看板`);
      }
    }
    expect(errors).toEqual([]);
  } finally { await h.stop(); }
});

test.describe('settings-project-permission', () => {
  // #977: 设置页的「权限」列用只画缺口的 permissionBadge 覆盖了会命名状态的单元格，无缺口的项目整格是空的
  // （DOM 里只剩一个 hidden 的空 span[data-permission]），与 #/projects 的「未检查」对不上；390 下 axe 还把这
  // 三个空单元格报成 aria-prohibited-attr（serious）—— 一个用 aria-labelledby 命名的 generic 单元格里没有可读内容。
  // 这里用一个固定读数覆盖三种状态：从未读取（未检查）、刚读到的空结果（正常）、读到的缺口（可点徽章）。
  const rows = [
    { id: 101, full_name: 'fixture/never-read', owner_id: 10, owner_login: 'fixture', private: true, registered: true, enabled: true,
      review_enabled: true, development_enabled: false, board_enabled: false, installed: true, model_id: 1, account_name: 'fixture',
      access_gaps: null, permissions_stale: false, running_tasks: 0, queued_tasks: 0 },
    { id: 202, full_name: 'fixture/fresh', owner_id: 10, owner_login: 'fixture', private: true, registered: true, enabled: true,
      review_enabled: true, development_enabled: false, board_enabled: false, installed: true, model_id: 1, account_name: 'fixture',
      access_gaps: [], permissions_stale: false, running_tasks: 0, queued_tasks: 0 },
    { id: 303, full_name: 'fixture/gap', owner_id: 10, owner_login: 'fixture', private: true, registered: true, enabled: true,
      review_enabled: true, development_enabled: true, board_enabled: false, installed: true, model_id: 1, account_name: 'fixture',
      access_gaps: [{ kind: 'permission', name: 'contents', required: 'write', current: 'read', features: ['development'] }],
      permissions_stale: false, running_tasks: 0, queued_tasks: 0 },
  ];
  const expects = { 101: '未检查', 202: '正常', 303: '权限不足' };
  // Each row's 权限 cell text, keyed by repository id; both pages draw that cell as the row's own direct child.
  const permissionTexts = (page, rowSelector) => page.evaluate(selector => Object.fromEntries([...document.querySelectorAll(selector)].map(row => {
    const cell = [...row.children].find(child => child.dataset.label === 'access');
    return [row.dataset.repositoryId, cell ? cell.innerText.trim() : '(missing)'];
  })), rowSelector);

  test('#977 项目列表权限列写出三种状态，无空 generic 单元格（1440 与 390）', async ({ page }) => {
    test.setTimeout(180000);
    const h = await harness();
    const errors = []; page.on('pageerror', error => errors.push(error.message));
    try {
      const { password } = await setup(h);
      await page.setViewportSize({ width: 1440, height: 1000 });
      await page.goto(h.admin + '/');
      await page.getByLabel('用户名', { exact: true }).fill('administrator');
      await page.getByLabel('密码', { exact: true }).fill(password);
      await page.getByRole('button', { name: '登录', exact: true }).click();
      await expect(page.locator('body.console-ready')).toHaveCount(1);

      await page.route(url => url.pathname === '/api/installations' && url.search.includes('limit=51'),
        route => route.fulfill({ json: { repositories: rows } }));
      await page.route(url => url.pathname === '/api/integrations', route => route.fulfill({ json: { integrations: [] } }));
      await page.route(url => url.pathname === '/api/integrations/check', route => route.fulfill({ json: { integrations: [] } }));

      for (const width of [1440, 390]) {
        await page.setViewportSize({ width, height: 1000 });
        await page.goto(h.admin + '/#/projects');
        await expect(page.locator('.project-list-row')).toHaveCount(3);
        const projects = await permissionTexts(page, '.project-list-row');
        expect(projects).toEqual(expects);
        await expect(page.locator('.project-list-row [data-label="access"] [data-permission]')).toHaveCount(3);
        expect(await page.evaluate(() => [...document.querySelectorAll('.project-list-row [data-label="access"]')]
          .filter(cell => !cell.innerText.trim()).map(cell => cell.closest('[data-repository-id]').dataset.repositoryId))).toEqual([]);
        expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
      }
      expect(errors).toEqual([]);
    } finally { await h.stop(); }
  });
});

test.describe('trusted-organizations', () => {
  // #848: a super administrator trusts an organization in 全局设置 → 项目管理; its repository administrators then start their
  // own repositories from the project list.
  const installed = async (f, id, owner = '10', login = 'fixture') => {
    const now = new Date().toISOString();
    await seed(f.h.store, `INSERT INTO installed_repositories(account_id,repository_id,installation_id,full_name,owner_id,owner_login,private,installed,synced_at)
      VALUES(?,?,'77',?,?,?,1,1,?)`, f.a.id, id, login + '/project-' + id, owner, login, now);
    if (owner === '10') await seed(f.h.store, "INSERT OR REPLACE INTO installation_repositories VALUES('github.com/123/77',?,?,'10','fixture',1,1,?)", id, 'fixture/project-' + id, now);
  };
  async function login(page, f, path) {
    await page.goto(f.h.admin + path);
    await page.getByLabel('用户名', { exact: true }).fill('administrator');
    await page.getByLabel('密码', { exact: true }).fill(f.password);
    await page.getByRole('button', { name: '登录', exact: true }).click();
  }

  test('a trusted organization lets its repository administrator start a repository; others still wait for a super administrator', async ({ page, browser }) => {
    const f = await identityFixture(), errors = []; page.on('pageerror', error => errors.push(error.message));
    try {
      await installed(f, '103'); await installed(f, '105', '30', 'other-org'); f.state.accessible = ['101', '103'];
      const model = (await f.admin('/api/models', 'POST', { model_name: '共享模型 A', api_url: 'http://127.0.0.1:9/v1', api_key: 'fixture-key' })).value.model;
      // A GitHub repository admin (not an owner) sees 103 waiting for a super administrator.
      Object.assign(f.state, { id: 42, login: 'repo-admin', owner: false, permission: 'admin' });
      const member = await (await browser.newContext()).newPage();
      await member.goto(f.h.admin); await member.getByRole('link', { name: '使用 GitHub 登录' }).click();
      await expect(member.getByRole('button', { name: '退出登录' })).toBeVisible();
      await member.goto(f.h.admin + '/#/projects');
      await expect(member.getByRole('heading', { name: '待接入的仓库' })).toBeVisible();
      await expect(member.locator('[data-key="pending:103"]')).toContainText('启动需超级管理员同意');
      await expect(member.locator('[data-key="pending:103"]').getByRole('link', { name: '开始接入 fixture/project-103' })).toHaveAttribute('href', '#/management');

      // The super administrator trusts fixture in System Settings -> 组织与用户, with the shared model and the develop ceiling.
      await login(page, f, '/#/settings/organizations');
      const card = page.locator('section.side-card', { has: page.getByRole('heading', { name: '受信任的组织' }) });
      await expect(card).toContainText('还没有受信任的组织');
      await card.getByLabel('要信任的组织', { exact: true }).selectOption('10');
      await card.getByLabel('新组织 的默认模型', { exact: true }).selectOption({ label: '共享模型 A · 127.0.0.1:9' });
      await card.getByRole('group', { name: '新组织 的默认能力上限', exact: true }).getByLabel('可开 PR', { exact: true }).check();
      await card.getByRole('button', { name: '信任', exact: true }).click();
      await expect(card.locator('.trusted-organization')).toContainText('由 administrator 于');
      await expect(card.getByLabel('fixture 的默认模型', { exact: true })).toHaveValue(model.id);
      await expect(card.getByRole('group', { name: 'fixture 的默认能力上限', exact: true }).getByLabel('可开 PR', { exact: true })).toBeChecked();

      // The repository administrator now starts 103 themselves, with the organization's defaults.
      await member.reload();
      const row = member.locator('[data-key="pending:103"]');
      await expect(member.getByRole('heading', { name: '待接入的仓库' })).toBeVisible();
      await expect(row).toContainText('可自行启动');
      await expect(row).toContainText('所属组织已受信任，在管理助手确认后可以直接启动');
      // #934, #1133: 开始接入 opens the management assistant with the repository onboarding prompt prefilled.
      await row.getByRole('link', { name: '开始接入 fixture/project-103' }).click();
      await expect(member).toHaveURL(/#\/management$/);
      await expect(member.getByLabel('管理消息', { exact: true })).toHaveValue(/fixture\/project-103/);
      // The start itself is #848's: the same call the wizard's start item makes for a trusted organization.
      await member.evaluate(() => api('/api/installations/103/activate', 'POST', {}));
      await member.goto(f.h.admin + '/#/projects');
      await expect(member.locator('[data-key="103"]').first()).toContainText('fixture/project-103');
      expect({ ...copyGet(f.h.store, "SELECT enabled,capability_ceiling,development_enabled,model_id FROM policies WHERE repository_id='103'") }).toEqual({ enabled: 1, capability_ceiling: 'develop', development_enabled: 1, model_id: model.id });

      // An untrusted owner's repository: the super administrator's start dialog offers to trust it.
      await page.goto(f.h.admin + '/#/projects');
      await page.locator('[data-key="105"]').first().getByRole('button', { name: '启动', exact: true }).click();
      await expect(page.locator('#activation-trust')).toContainText('信任 other-org');
      // The start chooses the project's capability ceiling; it reviews and writes Issues by default (#1540).
      const ceiling = page.locator('#activation-form').getByRole('group', { name: /^能力上限：/ });
      await expect(ceiling.getByLabel('可提 Issue', { exact: true })).toBeChecked();
      await expect(ceiling.locator('.automation-ladder-title')).toHaveText(['只读', '可评论', '可提 Issue', '可开 PR', '可合并']);
      await ceiling.getByLabel('只读', { exact: true }).check();
      await expect(page.locator('#activation-ceiling-detail')).toContainText('不在 GitHub 上写任何内容');
      await page.locator('#activation-trust').getByRole('checkbox').check();
      await page.locator('#activation-form').getByRole('button', { name: '启动', exact: true }).click();
      await expect(page.locator('#activation-view')).not.toBeVisible();
      expect({ ...copyGet(f.h.store, "SELECT owner_login,capability_ceiling FROM trusted_organizations WHERE owner_id='30'") }).toEqual({ owner_login: 'other-org', capability_ceiling: 'read' });
      expect(copyGet(f.h.store, "SELECT capability_ceiling FROM policies WHERE repository_id='105'")?.capability_ceiling).toBe('read');
      expect(errors).toEqual([]);
    } finally { await f.close(); }
  });
});
