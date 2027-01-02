import { test, expect } from '@playwright/test';
import { taskTab } from '../../helpers/task-page.mjs';
import { openTaskFromRow } from '../../helpers/project-tasks.mjs';
import { rmSync } from 'node:fs';
import { nextFrames } from '../../helpers/settle.mjs';
import { harness, setup, account, repository } from '../../../fixtures/helpers.mjs';
import { seedInstallation } from '../../../fixtures/identity-fixture.mjs';
import { channelFixture, privateChat, registerDestination } from '../../../fixtures/channel-fixture.mjs';
import { seed } from '../../../fixtures/store.mjs';
import { copyGet } from '../../../fixtures/identity-copies.mjs';

// #1039: axe is not a dependency of this repository, so these assertions are the two axe rules that found the defect,
// written as structure: page-has-heading-one (exactly one visible h1 starts the page) and heading-order (no level is
// skipped). Headings inside a hidden panel and the board's display:none page title do not count, exactly as the audit
// measured them in a real browser.
//
// The issue accepts heading-order 0 on settings, not on the four audited list routes, so nothing here is a hand-written
// route list: the settings categories are read from the page's own registry (static/settings/nav.js populates
// `settingsSections`, the same array the navigation bar is built from), and the detail addresses are read from the
// detail links the list cards render. A category or a detail page added later is covered without editing this file.
async function visibleHeadings(page) {
  return page.evaluate(() => [...document.querySelectorAll('h1, h2, h3, h4, h5, h6')]
    .filter(node => {
      if (node.closest('[hidden]') || node.closest('[aria-hidden="true"]')) return false;
      const style = getComputedStyle(node);
      if (style.display === 'none' || style.visibility === 'hidden') return false;
      const box = node.getBoundingClientRect();
      return box.width > 0 && box.height > 0;
    })
    .map(node => ({ level: Number(node.tagName.slice(1)), text: node.textContent.trim() })));
}
// Every page is judged at once so one red run names every route that fails, not just the first.
async function outlineProblems(page, route) {
  const headings = await visibleHeadings(page), problems = [];
  const h1s = headings.filter(heading => heading.level === 1);
  if (!headings.length) problems.push(`${route}: no visible heading`);
  else {
    if (headings[0].level !== 1) problems.push(`${route}: first heading is h${headings[0].level} "${headings[0].text}"`);
    if (h1s.length !== 1) problems.push(`${route}: ${h1s.length} visible h1 (${h1s.map(heading => `"${heading.text}"`).join(', ') || 'none'})`);
    for (let index = 1; index < headings.length; index++) {
      if (headings[index].level - headings[index - 1].level > 1) {
        problems.push(`${route}: h${headings[index - 1].level} "${headings[index - 1].text}" jumps to h${headings[index].level} "${headings[index].text}"`);
      }
    }
  }
  return { headings, problems };
}
// Settings cards load after the shell. Wait deterministically for the real outline instead of a fixed delay: sample the
// headings inside the panel until the signature is non-empty and unchanged across two consecutive samples, so a slow
// page is never judged while only the page title exists (that outline would pass silently). Exhausting the attempts is a
// failure, not a "use the last sample anyway" success: an outline that never settles cannot be asserted green.
async function settledHeadings(page, attempts = 200) {
  const sample = () => page.evaluate(() => [...document.querySelectorAll('#settings-panel h1, #settings-panel h2, #settings-panel h3, #settings-panel h4, #settings-panel h5, #settings-panel h6')]
    .map(node => `${node.tagName} ${node.textContent.trim()}`).join('\n'));
  let previous = await sample();
  for (let attempt = 1; attempt <= attempts; attempt++) {
    await nextFrames(page, 2);
    const current = await sample();
    if (current && current === previous) return current;
    previous = current;
  }
  return { settled: false, signature: previous };
}
async function openSettings(page, base, route) {
  await page.goto(base + '/' + route);
  const content = page.locator('#settings-panel .project-content');
  await expect(content).toBeVisible();
  await expect(content).not.toContainText('正在加载…');
  // The settled signature is what openSettings guarantees; outlineProblems re-reads the viewport-visible headings.
  const settled = await settledHeadings(page);
  expect(typeof settled, `${route}: the settings panel headings never settled (last sample: ${JSON.stringify(settled)})`).toBe('string');
  expect(settled.length, `${route}: the settings panel rendered no heading`).toBeGreaterThan(0);
  return content;
}

const viewports = [[390, 844], [768, 1024], [1440, 900]];

for (const [width, height] of viewports) {
  test(`#1039 board, every settings route and identity keep one h1 and an unbroken heading order at ${width}px`, async ({ page }) => {
    test.setTimeout(240000);
    const h = await harness(), { admin, password } = await setup(h);
    try {
      const a = await account(admin);
      await repository(admin, a.id, '101');
      // The installation list only renders a detail link for an installation the deployment knows about.
      await seedInstallation(h, a.id, { type: 'Organization', selection: 'selected' });
      const errors = []; page.on('pageerror', error => errors.push(error.message));
      await page.setViewportSize({ width, height });
      await page.goto(h.admin);
      await page.getByLabel('用户名', { exact: true }).fill('administrator');
      await page.getByLabel('密码', { exact: true }).fill(password);
      await page.getByRole('button', { name: '登录', exact: true }).click();
      await expect(page.locator('#workspace')).toBeVisible();
      await page.goto(h.admin + '/#/projects');
      await expect(page.getByRole('heading', { level: 1, name: '项目', exact: true })).toBeVisible();
      const problems = [], checked = [], detail = [];

      // 任务 and 项目体检 (also by their old overview addresses) keep one visible h1 and an unbroken heading order.
      await page.goto(h.admin + '/#/projects/101/overview/prs');
      await expect(page.locator('.work-page')).toBeVisible();
      await expect(page.locator('.work-rows .console-state-loading')).toHaveCount(0);
      problems.push(...(await outlineProblems(page, '#/projects/101/tasks/all')).problems);
      await page.goto(h.admin + '/#/projects/101/overview/health');
      await expect(page.getByTestId('project-caretaking-overview')).toBeVisible();
      problems.push(...(await outlineProblems(page, '#/projects/101/health')).problems);
      checked.push('#/projects/101/tasks/all', '#/projects/101/health');

      // The categories come from the registry the settings shell itself uses (10 unified pages across 3 groups),
      // plus every in-page subtab and every detail page their list cards link to.
      const sections = await page.evaluate(() => {
        location.hash = '#/settings/access';
        return settingsSections.map(([key]) => key);
      });
      expect(sections.length).toBe(10);
      const collectDetails = async content => {
        const links = await content.locator('a[href]').evaluateAll(nodes => nodes.map(node => node.getAttribute('href'))
          .filter(href => href && /^#\/settings\/(accounts|installations|users|feedback|projects)\/.+/.test(href)));
        for (const href of links) {
          const kind = href.split('/')[2];
          if (!detail.some(existing => existing.split('/')[2] === kind)) detail.push(href);
        }
      };
      for (const key of sections) {
        const route = '#/settings/' + key, content = await openSettings(page, h.admin, route);
        // A category that cannot read its data still renders its own card or its error card, never a blank page.
        await expect(content.locator('.side-card, .console-state').first()).toBeVisible();
        problems.push(...(await outlineProblems(page, route)).problems);
        checked.push(route);
        if (key === 'github') {
          const toggleAll = content.getByTestId('github-toggle-all');
          if (await toggleAll.isVisible() && await toggleAll.isEnabled()) {
            await toggleAll.click();
            await settledHeadings(page);
            problems.push(...(await outlineProblems(page, route + ' (expanded)')).problems);
          }
        }
        await collectDetails(content);
        // Walk every non-default in-page subtab of composite pages as well so zero tabs escape heading-order checks.
        const subtabHrefs = await content.locator('.project-subtabs a[href]').evaluateAll(nodes =>
          nodes.filter(n => n.getAttribute('aria-current') !== 'page').map(n => n.getAttribute('href')));
        for (const subRoute of subtabHrefs) {
          const subContent = await openSettings(page, h.admin, subRoute);
          await expect(subContent.locator('.side-card, .console-state').first()).toBeVisible();
          problems.push(...(await outlineProblems(page, subRoute)).problems);
          checked.push(subRoute);
          await collectDetails(subContent);
        }
      }
      // The address without a section falls back to the first registered category (static/settings/nav.js), so that
      // page is covered by the loop above; this only proves the fallback still points at it.
      await openSettings(page, h.admin, '#/settings');
      const fallback = await page.evaluate(() => [...document.querySelectorAll('#console-secondary-nav [aria-current="page"]')]
        .map(node => node.getAttribute('href')).find(href => href?.startsWith('#/settings/')));
      if (fallback !== '#/settings/' + sections[0]) problems.push(`#/settings: falls back to ${fallback}, not #/settings/${sections[0]}`);

      // The three detail pages the issue names must be among them.
      for (const section of ['users', 'installations', 'accounts']) {
        if (!detail.some(route => route.split('/')[2] === section)) problems.push(`#/settings/${section}: its detail page was not found`);
      }
      for (const route of detail) {
        const content = await openSettings(page, h.admin, route);
        await expect(content.locator('.side-card').first()).toBeVisible();
        problems.push(...(await outlineProblems(page, route)).problems);
        checked.push(route);
      }

      // The identity overview and separated personal assistant memory page both keep one h1 and h2 cards.
      await page.goto(h.admin + '/#/identity');
      await expect(page.locator('.identity-overview')).toBeVisible();
      const identity = await outlineProblems(page, '#/identity');
      problems.push(...identity.problems);
      checked.push('#/identity');
      if (identity.headings[1] && identity.headings[1].level !== 2) {
        problems.push(`#/identity: the overview card is h${identity.headings[1].level}, not h2`);
      }
      await page.goto(h.admin + '/#/identity/memory');
      await expect(page.locator('.identity-personal-memory')).toBeVisible();
      const personalMem = await outlineProblems(page, '#/identity/memory');
      problems.push(...personalMem.problems);
      checked.push('#/identity/memory');

      expect(checked.length).toBeGreaterThanOrEqual(sections.length + detail.length + 3);
      expect(problems).toEqual([]);
      expect(errors).toEqual([]);
    } finally { await h.stop(); }
  });
}

// #756: both static dialogs had a visible `<h2>` but no `aria-labelledby`, so a screen reader announced only "对话框" and
// the reader lost the one thing that says what the dialog is for. The name must come from that same heading — the title
// the page already shows — without touching showModal(), Escape or focus restoration.
test('#756: #editor and #detail take their accessible name from their visible titles', async ({ page }) => {
  const h = await harness(), { admin, password } = await setup(h), a = await account(admin);
  await repository(admin, a.id, '101');
  await h.hook(a.path, a.secret, 'dialog-name-1', { repository: { id: 101, full_name: 'fixture/project-101' }, action: 'opened', issue: { number: 1, title: 'Review' } });
  const event = copyGet(h.store, "SELECT id FROM deliveries WHERE delivery_id='dialog-name-1'");
  await seed(h.store, "INSERT INTO tasks(id,repository_id,kind,status,summary,object_number,phase,source_delivery_id,created_at,updated_at) VALUES('dialog-task','101','review.issue','failed','Review from webhook',1,'complete',?, '2026-10-01T12:00:00.000Z','2026-10-01T12:00:00.000Z')", event.id);
  try {
    await page.goto(h.admin + '/#/projects/101/tasks');
    await page.getByLabel('用户名', { exact: true }).fill('administrator');
    await page.getByLabel('密码', { exact: true }).fill(password);
    await page.getByRole('button', { name: '登录', exact: true }).click();
    await expect(page.locator('#workspace')).toBeVisible({ timeout: 15000 });

    // The credential/user editor's title is written per kind and per row; here it is the fixed "新增用户" heading.
    await page.getByRole('link', { name: '系统设置', exact: true }).click();
    await page.locator('.project-nav').getByRole('link', { name: '组织与用户', exact: true }).click();
    await page.getByTestId('settings-tab-organizations-users').click();
    await page.getByRole('button', { name: '新增用户', exact: true }).click();
    const editor = page.locator('#editor');
    await expect(editor).toBeVisible();
    await expect(editor.getByRole('heading', { name: '新增用户', exact: true })).toBeVisible();
    await expect(editor).toHaveAccessibleName('新增用户');
    await page.keyboard.press('Escape');
    await expect(editor).toBeHidden();

    // The delivery dialog names itself after the heading the reader sees: 投递详情. The task page opens that same dialog.
    await page.goto(h.admin + '/#/projects/101/tasks');
    await openTaskFromRow(page, 'dialog-task');
    await taskTab(page, '记录'); await page.locator('#task-side').getByRole('button', { name: '查看投递', exact: true }).click();
    const detail = page.locator('#detail');
    await expect(detail.getByRole('heading', { name: '投递详情', exact: true })).toBeVisible();
    await expect(detail).toHaveAccessibleName('投递详情');
    // Escape still closes it as before; no focus or open/close behaviour is changed by the labelling.
    await page.keyboard.press('Escape');
    await expect(detail).toBeHidden();
  } finally { await h.stop(); }
});

// #886: both preview boxes are named with aria-label but carried no role, so they map to `generic`, where an author name
// is prohibited — axe reports `aria-prohibited-attr` (serious) and a reader may never hear "计划预览" or
// "事件订阅时间预览". The name stays; the box gets the house idiom for a named substructure (role="group", as the
// event-type box and the board controls already do).
test('#886 计划预览与事件订阅预览都有角色，名字不再挂在 generic 上', async ({ page }) => {
  test.setTimeout(90000);
  const unnamedGenerics = view => view.evaluate(() => [...document.querySelectorAll('div[aria-label]:not([role]), span[aria-label]:not([role]), pre[aria-label]:not([role]), p[aria-label]:not([role])')]
    .map(node => (node.getAttribute('class') || node.tagName.toLowerCase()) + ' · ' + node.getAttribute('aria-label')));
  const f = await channelFixture(undefined, { schedules: { automatic: false, clock: () => Date.now() } });
  f.destination = await registerDestination(f.admin, await privateChat(f));
  await f.service.tick();
  const errors = []; page.on('pageerror', e => errors.push(e.message));
  try {
    await page.setViewportSize({ width: 1440, height: 1000 });
    await page.goto(f.h.admin + '/#/projects/101/schedules');
    await page.getByLabel('用户名', { exact: true }).fill('administrator');
    await page.getByLabel('密码', { exact: true }).fill(f.password);
    await page.getByRole('button', { name: '登录', exact: true }).click();
    await page.getByRole('button', { name:'新建计划', exact:true }).click();
    await expect(page.getByRole('group', { name: '计划预览', exact: true })).toHaveCount(1);
    expect(await unnamedGenerics(page)).toEqual([]);
    await page.keyboard.press('Escape');
    await page.getByRole('button', { name:'飞书通知', exact:true }).click();
    await page.getByRole('button', { name:'新建订阅', exact:true }).click();
    await expect(page.getByLabel('订阅名称', { exact: true })).toBeEnabled();
    await expect(page.getByRole('group', { name: '事件订阅时间预览', exact: true })).toHaveCount(1);
    expect(await unnamedGenerics(page)).toEqual([]);
    // The subscription preview keeps naming the times it computes, through the same box.
    await page.getByRole('button', { name: '预览事件订阅时间', exact: true }).click();
    await expect(page.getByRole('group', { name: '事件订阅时间预览', exact: true })).toContainText('假设此刻收到一条事件');
    // No visual change: the same boxes, at each width, without horizontal overflow.
    for (const width of [1440, 768, 390]) {
      await page.setViewportSize({ width, height: 1000 });
      expect(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth)).toBe(0);
      await page.getByRole('group', { name: '事件订阅时间预览', exact: true }).scrollIntoViewIfNeeded();
    }
    expect(errors).toEqual([]);
  } finally { await f.close(); rmSync(f.h.directory, { recursive: true, force: true }); }
});
