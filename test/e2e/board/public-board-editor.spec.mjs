import { test, expect } from '@playwright/test';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { publicBoardFixture } from '../../fixtures/public-board-fixtures.mjs';
import { scriptedServiceAssistants, withLentSessionWorkspaces } from '../../fixtures/scripted-roles.mjs';
import { testPassword } from '../../fixtures/helpers.mjs';
import { defaultManagedBoardDocument } from '../../../dist/public-board/managed-schema.js';
import { seed } from '../../fixtures/store.mjs';

const isTitleReq = body => body.messages?.[0]?.content?.startsWith('Generate a short conversation title');

async function createEditorHarness(cleanup) {
  const modelRequests = [];
  const modelState = { respond: null };
  const modelServer = createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    if (isTitleReq(body)) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: '公开看板编辑会话' } }], usage: { prompt_tokens: 10, completion_tokens: 5 } }));
      return;
    }
    modelRequests.push(body);
    if (modelState.respond) {
      await modelState.respond(body, res);
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: '已收到请求。' } }], usage: { prompt_tokens: 10, completion_tokens: 5 } }));
  });
  modelServer.listen(0, '127.0.0.1');
  await once(modelServer, 'listening');
  cleanup.push(() => new Promise(r => { modelServer.close(r); modelServer.closeAllConnections?.(); }));

  const f = await publicBoardFixture(
    { after: fn => cleanup.push(fn) },
    undefined,
    { independentOrigin: true },
    withLentSessionWorkspaces({}),
  );
  await scriptedServiceAssistants(f.h.store);
  const activated = await f.admin('/api/installations/101/activate', 'POST', { account_id: f.owner.id });
  expect(activated.status).toBe(201);

  const modelUrl = `http://127.0.0.1:${modelServer.address().port}/v1`;
  const createdModel = (await f.admin('/api/models', 'POST', {
    model_name: 'Board Editor Fixture Model',
    api_url: modelUrl,
    api_key: 'fixture-key',
  })).value.model;
  const mgmtRole = (await f.admin('/api/service-roles')).value.service_roles.find(r => r.id === 'management-assistant');
  await f.admin('/api/service-roles/management-assistant', 'PATCH', {
    expected_revision: mgmtRole.revision,
    model_id: createdModel.id,
  });

  // Ensure board is enabled & initial snapshot built.
  await f.admin('/api/repositories/101/board', 'PATCH', { enabled: true });
  await f.boards.drain();

  return { f, modelRequests, modelState };
}

test('public board visual editor: multi-viewport layout, sandbox preview, component palette, AI refresh steps, and live publish', async ({ page }) => {
  test.setTimeout(90000);
  const cleanup = [];
  const errors = [];
  page.on('pageerror', err => errors.push(err.message));

  try {
    const { f } = await createEditorHarness(cleanup);
    await page.setViewportSize({ width: 1440, height: 960 });
    await page.goto(`${f.h.admin}/#/projects/101/integrations?tab=board`);
    await page.getByLabel('用户名', { exact: true }).fill('administrator');
    await page.getByLabel('密码', { exact: true }).fill(f.password);
    await page.getByRole('button', { name: '登录', exact: true }).click();

    // Open visual board editor from project board settings CTA.
    const openEditorBtn = page.getByTestId('project-board-open-editor');
    await expect(openEditorBtn).toBeVisible({ timeout: 15000 });
    await openEditorBtn.click();
    await expect(page).toHaveURL(/#\/projects\/101\/board-editor$/);
    await expect(page.getByTestId('board-editor-split')).toBeVisible({ timeout: 15000 });
    await expect(page.getByTestId('board-editor-canvas-root')).toBeVisible();
    await expect(page.getByTestId('board-editor-assistant')).toBeVisible();

    // Switch across 390 / 768 / 1024 / 1440px preview presets AND browser widths: zero horizontal overflow.
    for (const vp of ['390', '768', '1024', '1440']) {
      await page.getByTestId(`board-viewport-${vp}`).click();
      await expect(page.getByTestId('board-editor-viewport-frame')).toHaveAttribute('data-viewport', vp);
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), `preset ${vp}`).toBe(true);
    }
    for (const width of [390, 768, 1024, 1440]) {
      await page.setViewportSize({ width, height: 900 });
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), `viewport ${width}`).toBe(true);
      const overlap = await page.evaluate(() => {
        const blocks = [...document.querySelectorAll('.mb-canvas-root > .mb-block-wrap')];
        if (blocks.length < 2) return null;
        const hero = blocks[0].querySelector('.mb-hero');
        const next = blocks[1];
        if (!hero || !next) return null;
        return { heroBottom: hero.getBoundingClientRect().bottom, nextTop: next.getBoundingClientRect().top };
      });
      if (overlap) expect(overlap.heroBottom, `hero must not overlap next block at ${width}px`).toBeLessThanOrEqual(overlap.nextTop + 1);
    }
    await page.setViewportSize({ width: 1440, height: 960 });
    await page.getByTestId('board-viewport-auto').click();

    // Switch to isolated sandbox iframe preview and verify opaque-origin sandbox attribute & rendered HTML.
    await page.getByTestId('board-mode-sandbox').click();
    const sandboxFrame = page.getByTestId('board-editor-sandbox-iframe');
    await expect(sandboxFrame).toBeVisible();
    await expect(sandboxFrame).toHaveAttribute('sandbox', '');
    await page.getByTestId('board-mode-canvas').click();
    await expect(page.getByTestId('board-editor-canvas-root')).toBeVisible();

    // Add a Callout component from palette, save draft, and configure an AI refresh step.
    const beforeCallouts = await page.locator('.mb-callout').count();
    await page.getByTestId('board-editor-add-component').click();
    await page.getByTestId('board-palette-add-callout').click();
    await expect(page.locator('.mb-callout')).toHaveCount(beforeCallouts + 1);

    await page.getByTestId('board-editor-save-draft').click();
    await expect(page.getByTestId('board-editor-flash')).toContainText('已保存');

    // One-stop AI refresh step configuration & manual run.
    await page.getByTestId('board-editor-ai-steps-btn').click();
    await page.getByTestId('board-ai-step-add').click();
    const dlg = page.getByRole('dialog');
    await dlg.locator('input[name="step_name"]').fill('每日夜间回归归因');
    await dlg.locator('textarea[name="step_prompt"]').fill('Analyze nightly integration failures and write concise root cause summary.');
    await dlg.locator('input[name="output_path"]').fill('ai-board/nightly-triage.json');
    await dlg.getByTestId('board-ai-step-save-draft').click();
    await dlg.getByTestId('board-ai-steps-persist').click();
    await expect(page.getByTestId('board-editor-flash')).toContainText('AI 刷新步骤与触发器已同步');

    // Reopen AI steps modal and trigger manual run -> verify narrow `writes: ['board_data']` task created.
    await page.getByTestId('board-editor-ai-steps-btn').click();
    const runButtons = page.locator('[data-testid^="board-ai-step-run-"]');
    await expect(runButtons.first()).toBeVisible();
    await runButtons.last().click();
    await expect(page.getByTestId('board-editor-flash')).toContainText('已触发 AI 刷新步骤');
    await expect(page.getByRole('dialog')).toHaveCount(0);

    const [aiTask] = await f.h.store.pg.sql`SELECT id, input FROM tasks WHERE repository_id='101' ORDER BY created_at DESC LIMIT 1`;
    expect(aiTask).toBeTruthy();
    const [grantRow] = await f.h.store.pg.sql`SELECT writes FROM task_write_grants WHERE task_id=${aiTask.id}`;
    expect(grantRow).toBeTruthy();
    expect(Array.isArray(grantRow.writes) ? grantRow.writes : JSON.parse(String(grantRow.writes))).toEqual(['board_data']);

    // Publish managed board to independent public-board origin and verify live page renders cleanly.
    await page.getByTestId('board-editor-publish').click();
    await expect(page.getByTestId('board-editor-flash')).toContainText('已成功发布版本');

    const managedHttp = await fetch(`${f.boardOrigin}/boards/octo/hello/managed/`);
    expect(managedHttp.status).toBe(200);
    const managedHtml = await managedHttp.text();
    expect(managedHtml).toContain('octo/hello');
    const manifestRes = await f.get('/boards/octo/hello/data/manifest.json');
    expect(manifestRes.status).toBe(200);
    expect(manifestRes.data.managed_board?.enabled).toBe(true);
    expect(manifestRes.data.managed_board?.app_path).toBe('./managed/');

    expect(errors).toEqual([]);
  } finally {
    for (const fn of cleanup.reverse()) await fn();
  }
});

test('side assistant block selection (#120): preserves draft, restores normal clicks, scopes diff preview, confirms apply, handles stale revision, and enforces read-only viewer', async ({ page }) => {
  test.setTimeout(90000);
  const cleanup = [];
  const errors = [];
  page.on('pageerror', err => errors.push(err.message));

  try {
    const { f, modelRequests, modelState } = await createEditorHarness(cleanup);

    // Seed draft with two similar trend charts + a tabs block to test disambiguation & normal click restoration.
    const doc = defaultManagedBoardDocument('octo/hello');
    doc.blocks.push(
      {
        id: 'chart-first',
        type: 'trend_chart',
        title: '构建通过率趋势（图一）',
        chart_type: 'line',
        y_unit: '%',
        series: [{ name: 'main', tone: 'brand', points: [{ label: 'D1', value: 96 }, { label: 'D2', value: 98 }] }],
      },
      {
        id: 'chart-second',
        type: 'trend_chart',
        title: '发布耗时趋势（图二）',
        chart_type: 'bar',
        y_unit: 'm',
        series: [{ name: 'release', tone: 'warning', points: [{ label: 'D1', value: 12 }, { label: 'D2', value: 14 }] }],
      },
      {
        id: 'tabs-demo',
        type: 'tabs',
        title: '交互页签测试',
        tabs: [
          { id: 'tab-a', label: '页签甲', children: [{ id: 'note-a', type: 'callout', title: '甲内容', body: '页签甲正文' }] },
          { id: 'tab-b', label: '页签乙', children: [{ id: 'note-b', type: 'callout', title: '乙内容', body: '页签乙正文' }] },
        ],
      },
    );
    const savedInit = await f.admin('/api/repositories/101/board/managed', 'PUT', { expected_revision: 1, draft: doc });
    expect(savedInit.status).toBe(200);
    const initRev = savedInit.value.managed_board.draft_revision;

    // Stub model: inspects board_context.selected_block and calls read-only preview_managed_board_patch scoped to selected block.
    modelState.respond = async (body, res) => {
      const ctx = JSON.parse(body.messages[1].content);
      const calls = body.messages.filter(m => m.role === 'assistant').flatMap(m => m.tool_calls ?? []);
      const sel = ctx.board_context?.selected_block;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      if (!calls.length && sel) {
        const nextTitle = String(ctx.request).includes('按周') ? '按周发布耗时趋势（已改图二）' : '图二优化建议标题';
        res.end(JSON.stringify({
          choices: [{
            message: {
              role: 'assistant',
              content: null,
              tool_calls: [{
                id: 'call-preview-1',
                type: 'function',
                function: {
                  name: 'management_query',
                  arguments: JSON.stringify({
                    operation: 'preview_managed_board_patch',
                    target: { project_id: '101' },
                    arguments: {
                      base_revision: ctx.board_context.board_revision,
                      target_block_id: sel.id,
                      summary: `仅修改选中区块 ${sel.title}`,
                      operations: [{ op: 'update_block', block_id: sel.id, patch: { title: nextTitle, chart_type: 'line' } }],
                    },
                  }),
                },
              }],
            },
          }],
          usage: { prompt_tokens: 20, completion_tokens: 20 },
        }));
        return;
      }
      res.end(JSON.stringify({
        choices: [{ message: { role: 'assistant', content: `已针对「${sel?.title || '看板'}」生成改动预览，请在左侧画布核对后点击确认应用。` } }],
        usage: { prompt_tokens: 20, completion_tokens: 20 },
      }));
    };

    let boardWriteCalls = 0;
    page.on('request', req => {
      if (['PUT', 'POST'].includes(req.method()) && /\/api\/repositories\/101\/board\/managed(?:\/apply-patch)?$/.test(new URL(req.url()).pathname)) {
        boardWriteCalls++;
      }
    });

    await page.setViewportSize({ width: 1440, height: 960 });
    await page.goto(`${f.h.admin}/#/projects/101/board-editor`);
    await page.getByLabel('用户名', { exact: true }).fill('administrator');
    await page.getByLabel('密码', { exact: true }).fill(f.password);
    await page.getByRole('button', { name: '登录', exact: true }).click();

    await expect(page.getByTestId('board-block-chart-second')).toBeVisible({ timeout: 15000 });
    await expect(page.getByTestId('board-assistant-send')).toBeEnabled({ timeout: 15000 });

    // Type draft text FIRST, then pick second chart -> draft text MUST stay intact, zero writes!
    const input = page.getByTestId('board-assistant-input');
    await input.fill('这里怎么改一下？');
    await page.getByTestId('board-editor-pick-toggle').click();
    await expect(page.getByTestId('board-editor-pick-banner')).toBeVisible();
    await page.getByTestId('board-block-chart-second').click();
    await expect(page.getByTestId('board-editor-pick-banner')).toHaveCount(0);
    await expect(page.getByTestId('board-assistant-ref-chip')).toContainText('发布耗时趋势（图二）');
    await expect(input).toHaveValue('这里怎么改一下？');
    expect(boardWriteCalls).toBe(0);

    // Exiting pick mode restored normal component interactions (switching Tabs works cleanly).
    await page.getByTestId('board-block-tabs-demo').getByRole('tab', { name: '页签乙', exact: true }).click();
    await expect(page.getByTestId('board-block-tabs-demo')).toContainText('页签乙正文');

    // Turn 1: send message -> preview highlights ONLY chart-second; cancel preview -> zero writes!
    await page.getByTestId('board-assistant-send').click();
    const firstCard = page.getByTestId('board-patch-preview-card').last();
    await expect(firstCard).toBeVisible({ timeout: 15000 });
    await expect(page.getByTestId('board-block-chart-second')).toHaveAttribute('data-diff-kind', 'updated');
    expect(await page.getByTestId('board-block-chart-first').getAttribute('data-diff-kind')).toBeNull();
    expect(boardWriteCalls).toBe(0);

    // Verify minimal board_context was sent to model.
    const sentCtx = JSON.parse(modelRequests[0].messages[1].content);
    expect(sentCtx.board_context.project_id).toBe('101');
    expect(sentCtx.board_context.board_revision).toBe(initRev);
    expect(sentCtx.board_context.selected_block.id).toBe('chart-second');

    await firstCard.getByTestId('board-patch-cancel-btn').click();
    await expect(firstCard).toContainText('未修改任何看板配置');
    expect(boardWriteCalls).toBe(0);

    // Turn 2: confirm apply -> ONLY chart-second updates, chart-first remains completely untouched!
    await input.fill('请把这里改成按周趋势');
    await page.getByTestId('board-assistant-send').click();
    const secondCard = page.getByTestId('board-patch-preview-card').last();
    await expect(secondCard.getByTestId('board-patch-apply-btn')).toBeVisible({ timeout: 15000 });
    await secondCard.getByTestId('board-patch-apply-btn').click();
    await expect(page.getByTestId('board-editor-flash')).toContainText('已确认应用助手改动');
    await expect(page.getByTestId('board-block-chart-second')).toContainText('按周发布耗时趋势（已改图二）');
    await expect(page.getByTestId('board-block-chart-first')).toContainText('构建通过率趋势（图一）');
    expect(boardWriteCalls).toBe(1);

    // Turn 3: stale revision guard — generate preview, bump revision externally on server, confirm apply MUST fail closed!
    await input.fill('再调一次标题');
    await page.getByTestId('board-assistant-send').click();
    const thirdCard = page.getByTestId('board-patch-preview-card').last();
    await expect(thirdCard.getByTestId('board-patch-apply-btn')).toBeVisible({ timeout: 15000 });

    const latestBeforeBump = (await f.admin('/api/repositories/101/board/managed')).value.managed_board;
    const bumped = JSON.parse(JSON.stringify(latestBeforeBump.draft));
    bumped.subtitle = '外部并发更新';
    await f.admin('/api/repositories/101/board/managed', 'PUT', {
      expected_revision: latestBeforeBump.draft_revision,
      draft: bumped,
    });
    await thirdCard.getByTestId('board-patch-apply-btn').click();
    await expect(thirdCard).toContainText('版本冲突');

    // Read-only (tasks.read) collaborator sees read-only banner and has no save/publish controls.
    const viewerPassword = testPassword();
    const viewer = await f.admin('/api/users', 'POST', {
      username: 'board-viewer',
      password: viewerPassword,
      repository_ids: ['101'],
    });
    expect(viewer.status).toBe(201);
    const viewerPrincipal = (await f.h.store.pg.sql`SELECT id FROM principals WHERE user_id=${viewer.value.user.id}`)[0];
    await seed(
      f.h.store,
      "UPDATE scoped_grants SET role='viewer',policy='explicit',capabilities=? WHERE principal_id=?",
      JSON.stringify(['tasks.read']),
      viewerPrincipal.id,
    );

    await page.getByRole('button', { name: '退出登录', exact: true }).click();
    await page.getByLabel('用户名', { exact: true }).fill('board-viewer');
    await page.getByLabel('密码', { exact: true }).fill(viewerPassword);
    await page.getByRole('button', { name: '登录', exact: true }).click();
    await page.evaluate(() => { location.hash = '#/projects/101/board-editor'; });
    await expect(page.getByTestId('board-editor-readonly-banner')).toBeVisible({ timeout: 15000 });
    await expect(page.getByTestId('board-editor-save-draft')).toHaveCount(0);
    await expect(page.getByTestId('board-editor-publish')).toHaveCount(0);

    expect(errors).toEqual([]);
  } finally {
    for (const fn of cleanup.reverse()) await fn();
  }
});
