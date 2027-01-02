import { test, expect } from '@playwright/test';
import http, { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { publicBoardFixture } from '../../fixtures/public-board-fixtures.mjs';
import { scriptedServiceAssistants, withLentSessionWorkspaces } from '../../fixtures/scripted-roles.mjs';
import { testPassword } from '../../fixtures/helpers.mjs';
import { createModelGatewayHub } from '../../../dist/harness/model-gateway.js';
import { RunnerClient } from '../../../manager/runner-client.mjs';
import { validateCall } from '../../../manager/project-runner-calls.mjs';
import { seed } from '../../fixtures/store.mjs';

const daemonModulePath = fileURLToPath(new URL('../../../runner/daemon.mjs', import.meta.url));
const isTitleReq = body => body.messages?.[0]?.content?.startsWith('Generate a short conversation title');

async function startRealRunnerManager(cleanup, repositoryId) {
  const root = mkdtempSync(join(tmpdir(), 'e2e-board-editor-runner-'));
  const sockDir = mkdtempSync('/tmp/e2ebed-');
  const runnerSock = join(sockDir, 'runner.sock');
  const secretSock = join(sockDir, 'secret-agent.sock');
  const daemonToken = 'c'.repeat(64);

  const gw = createModelGatewayHub();
  const gwServer = http.createServer((req, res) => gw.handleIncoming(req, res));
  gwServer.on('upgrade', (req, socket, head) => gw.handleUpgrade(req, socket, head));
  gwServer.listen(0, '127.0.0.1');
  await once(gwServer, 'listening');
  const gwPort = gwServer.address().port;

  const bootScript = `
    import { startRunnerDaemon } from ${JSON.stringify(daemonModulePath)};
    const d = await startRunnerDaemon({
      socketPath: process.env.TEST_RUNNER_SOCK,
      token: process.env.TEST_DAEMON_TOKEN,
      ssh: false,
      secrets: {
        socketPath: process.env.TEST_SECRET_SOCK,
        upstream: { url: process.env.TEST_UPSTREAM_URL },
      },
    });
    process.stdout.write('READY\\n');
    const stop = async () => { await d.close(); process.exit(0); };
    process.on('SIGTERM', stop);
    process.on('SIGINT', stop);
  `;
  const daemonProc = spawn(process.execPath, ['--input-type=module', '-e', bootScript], {
    env: {
      PATH: process.env.PATH,
      BOT_LOCAL_EXECUTION: 'true',
      BOT_LOCAL_WORKSPACE: root,
      TEST_RUNNER_SOCK: runnerSock,
      TEST_SECRET_SOCK: secretSock,
      TEST_DAEMON_TOKEN: daemonToken,
      TEST_UPSTREAM_URL: `http://127.0.0.1:${gwPort}`,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let daemonErr = '';
  daemonProc.stderr.on('data', chunk => { daemonErr += chunk.toString('utf8'); });
  await new Promise((resolveReady, rejectReady) => {
    let out = '';
    const onData = chunk => {
      out += chunk.toString('utf8');
      if (out.includes('READY')) {
        daemonProc.stdout.off('data', onData);
        resolveReady();
      }
    };
    daemonProc.stdout.on('data', onData);
    daemonProc.once('exit', code => rejectReady(new Error(`daemon exited early (${code}): ${daemonErr}`)));
    daemonProc.once('error', rejectReady);
  });

  cleanup.push(async () => {
    if (daemonProc.exitCode === null) {
      daemonProc.kill('SIGTERM');
      await Promise.race([once(daemonProc, 'exit'), new Promise(r => setTimeout(r, 3000))]);
      if (daemonProc.exitCode === null) daemonProc.kill('SIGKILL');
    }
    await new Promise(resolve => { gwServer.close(resolve); gwServer.closeAllConnections?.(); });
    rmSync(sockDir, { recursive: true, force: true });
    rmSync(root, { recursive: true, force: true });
  });

  const client = new RunnerClient({ socketPath: runnerSock, token: daemonToken });
  return {
    async call(method, path, input) {
      if (method === 'GET' && path === `/v1/projects/${repositoryId}`) {
        return { repository_id: repositoryId, state: 'ready', generation: 1, revision: 1 };
      }
      if (method === 'POST' && path === `/v1/projects/${repositoryId}/execute`) {
        validateCall(input.request);
        const rawReq = {
          ...input.request,
          operation_id: input.operation_id,
          ...(input.ssh ? { ssh: input.ssh } : {}),
          ...(input.secrets ? { secrets: input.secrets } : {}),
        };
        return await client.execute(rawReq, { timeoutMs: (rawReq.timeout_ms || 30_000) + 30_000 });
      }
      throw new Error(`unexpected manager call ${method} ${path}`);
    },
  };
}

async function createEditorHarness(cleanup) {
  const modelRequests = [];
  const modelState = { respond: null };
  const modelServer = createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    if (isTitleReq(body)) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: '自定义公开看板编辑会话' } }], usage: { prompt_tokens: 10, completion_tokens: 5 } }));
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

  const runnerManager = await startRealRunnerManager(cleanup, '101');
  const f = await publicBoardFixture(
    { after: fn => cleanup.push(fn) },
    undefined,
    { independentOrigin: true, manager: runnerManager },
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

  await f.admin('/api/repositories/101/board', 'PATCH', { enabled: true });
  await f.boards.drain();

  return { f, modelRequests, modelState };
}

test('unified public_board_extensions visual editor: zero-fake-data empty state, starter template build, multi-tab switching, multi-viewport layout, native AI refresh rule, live publish consistency, and degraded sandbox fallback', async ({ page }) => {
  test.setTimeout(120000);
  const cleanup = [];
  const errors = [];
  page.on('pageerror', err => errors.push(err.message));

  try {
    const { f } = await createEditorHarness(cleanup);
    await f.admin('/api/repositories/101/board/data', 'PUT', {
      path: 'ai-board/custom-overview/brief.json',
      content: JSON.stringify({ verdict: '近 7 天 CI 门禁稳定', updated_at: '2026-12-20T09:00:00Z' }),
    });

    await page.setViewportSize({ width: 1440, height: 960 });
    await page.goto(`${f.h.admin}/#/projects/101/integrations?tab=board`);
    await page.getByLabel('用户名', { exact: true }).fill('administrator');
    await page.getByLabel('密码', { exact: true }).fill(f.password);
    await page.getByRole('button', { name: '登录', exact: true }).click();

    // Project settings shows the slim management report summary card + direct canvas editor CTA (no old sprawling form wall).
    const reportEntryCard = page.getByTestId('project-board-report-card');
    await expect(reportEntryCard).toBeVisible({ timeout: 15000 });
    await expect(reportEntryCard.getByTestId('project-board-open-management-editor')).toBeVisible();
    await expect(page.getByTestId('board-report-save-period')).toHaveCount(0);

    // Open visual board editor from project board settings CTA and verify sidebar "公开看板" entry stays highlighted.
    const openEditorBtn = page.getByTestId('project-board-open-editor');
    await expect(openEditorBtn).toBeVisible({ timeout: 15000 });
    await openEditorBtn.click();
    await expect(page).toHaveURL(/#\/projects\/101\/board-editor$/);
    await expect(page.locator('#console-sidebar [data-console-nav="board-editor"]')).toHaveAttribute('aria-current', 'page');
    await expect(page.locator('#console-sidebar [data-console-nav="board-editor"]')).toHaveText('公开看板');
    await expect(page.getByTestId('board-editor-settings-link')).toHaveAttribute('href', '#/projects/101/integrations?tab=board');

    // 1. Empty project shows live-board horizontal tab bar (built-in tabs + "+ 新建标签") above zero-fake-data empty state.
    const tabBar = page.getByTestId('board-editor-tab-bar');
    await expect(tabBar).toBeVisible({ timeout: 15000 });
    await expect(page.getByTestId('board-editor-tab-select')).toHaveCount(0);
    await expect(page.getByTestId('board-tab-builtin-overview')).toBeVisible();
    await expect(page.getByTestId('board-tab-builtin-management')).toBeVisible();
    await expect(page.getByTestId('board-tab-builtin-issues')).toBeVisible();
    await expect(page.getByTestId('board-tab-builtin-prs')).toBeVisible();
    await expect(page.getByTestId('board-tab-builtin-ci')).toBeVisible();
    await expect(page.getByTestId('board-editor-empty-state')).toBeVisible();
    await expect(page.getByTestId('board-editor-empty-open-builtin')).toBeVisible();

    // Clicking built-in tabs directly previews the real live public board without duplicate topbar!
    await page.getByTestId('board-tab-builtin-overview').click();
    await expect(page).toHaveURL(/#\/projects\/101\/board-editor\?tab=overview/, { timeout: 15000 });
    const previewFrame = page.frameLocator('[data-testid="board-editor-preview-iframe"]');
    await expect(previewFrame.locator('#tab-overview.active')).toBeVisible({ timeout: 20000 });
    await expect(previewFrame.locator('header.topbar')).toBeHidden();

    // Instant tab switch to built-in Management tab -> full-width direct in-place canvas editor (no right sidebar form!).
    await page.getByTestId('board-tab-builtin-management').click();
    await expect(page).toHaveURL(/#\/projects\/101\/board-editor\?tab=management/, { timeout: 15000 });
    await expect(page.locator('#console-sidebar [data-console-nav="board-editor"]')).toHaveAttribute('aria-current', 'page');
    await expect(page.getByTestId('board-editor-report-panel')).toHaveCount(0);
    await expect(page.getByTestId('board-editor-split')).toHaveClass(/is-mgmt-canvas/);
    await expect(previewFrame.getByTestId('mgmt-inline-editor-canvas')).toBeVisible({ timeout: 15000 });

    // Edit an active period (2099-W01) directly on the board canvas: summary + uploaded PNG, legacy issue, Roadmap milestone + decomposed weekly task, quality task, ecosystem item, Issue label filter group, and carry-forward custom module.
    await previewFrame.getByTestId('ie-period-key').fill('2099-W01');
    await previewFrame.getByTestId('ie-period-label').fill('1/1 – 1/7');
    await previewFrame.getByTestId('ie-exec-summary').fill('本周完成看板页面直接编辑与周期承诺闭环。');
    await previewFrame.getByTestId('ie-add-legacy').click();
    await previewFrame.getByTestId('ie-legacy-title-0').fill('历史遗留队列超时排查');
    await previewFrame.getByTestId('ie-add-roadmap').click();
    await previewFrame.getByTestId('ie-rm-title-0').fill('M1 · 统一调度引擎上线');
    await previewFrame.getByTestId('ie-rm-date-0').fill('2099-02');
    await previewFrame.getByTestId('ie-rm-add-task-0').click();
    await previewFrame.getByTestId('ie-wp-title-0').fill('完成全链路性能回归');
    await previewFrame.getByTestId('ie-add-quality').click();
    await previewFrame.getByTestId('ie-quality-title-0').fill('补齐 Nightly 稳定性压测用例');
    await previewFrame.getByTestId('ie-eco-add-item').click();
    await previewFrame.getByTestId('ie-eco-it-title-0').fill('金融客户试点验收');
    await previewFrame.getByTestId('ie-eco-it-detail-0').fill('32 节点集群稳定运行');
    const tinyPng = Buffer.from(
      '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d49444154789c6360000000020001e221bc330000000049454e44ae426082',
      'hex',
    );
    await previewFrame.getByTestId('ie-summary-image-input').setInputFiles({
      name: 'bench.png',
      mimeType: 'image/png',
      buffer: tinyPng,
    });
    await expect(previewFrame.getByTestId('ie-exec-summary')).toHaveValue(/!\[bench\]\(\.\/data\/report-assets\/[0-9a-f]{64}\.png\)/, { timeout: 15000 });
    await previewFrame.getByTestId('ie-add-fg-issues').click();
    await previewFrame.getByTestId('ie-fg-title-issues-0').fill('待关注非排除 Issue');
    await previewFrame.getByTestId('ie-fg-neg-issues-0-r-0').click();
    await previewFrame.getByTestId('ie-fg-label-issues-0-r-0').fill('wontfix');
    await previewFrame.getByTestId('ie-add-tpl-items').click();
    await previewFrame.getByTestId('ie-sec-title-0').fill('生态建设');
    await previewFrame.getByTestId('ie-sec-0-it-title-0').fill('开源文档');
    await previewFrame.getByTestId('ie-sec-0-it-detail-0').fill('同步最新架构文档');

    // Unified save & publish from the slim top toolbar -> 2099-W01 is now active!
    await expect(page.getByTestId('board-mgmt-dirty-pill')).toBeVisible();
    await page.getByTestId('board-mgmt-save-btn').click();
    await expect(page.getByTestId('board-editor-flash')).toContainText('已保存并发布 2099-W01 项目管理汇报', { timeout: 15000 });

    // 1-click「筹备下周 2099-W02 ▸」creates private draft inheriting unfinished items, supports 1-click defer from 上周进展 & 载入上周总评模板!
    await page.getByTestId('board-mgmt-prepare-next-btn').click();
    await expect(page.getByTestId('board-editor-flash')).toContainText('已创建下周筹备草稿 2099-W02', { timeout: 15000 });
    await expect(previewFrame.getByTestId('ie-cycle-state-pill')).toContainText('筹备中 · 未公开', { timeout: 15000 });
    await expect(previewFrame.getByTestId('ie-legacy-inherited-0')).toContainText('沿用自 2099-W01（待确认）');
    await previewFrame.getByTestId('ie-legacy-inherited-0-confirm').click();
    await expect(previewFrame.getByTestId('ie-legacy-inherited-0')).toHaveCount(0);
    await previewFrame.getByTestId('ie-load-prev-summary').click();
    await expect(previewFrame.getByTestId('ie-exec-summary')).toHaveValue(/本周完成看板页面直接编辑与周期承诺闭环/);
    // 1-click defer unfinished W01 task directly into W02 draft preserving milestone binding!
    await previewFrame.locator('[data-testid^="ie-defer-prev-"]').first().click();
    await expect(previewFrame.locator('[data-testid^="ie-deferred-done-"]').first()).toContainText('已顺延到本周');
    await expect(previewFrame.getByTestId('ie-wp-title-0')).toHaveValue('完成全链路性能回归');

    // Start Cycle「封存上周并启动本周」: seals 2099-W01 -> locks 2099-W02 baseline -> auto-provisions 2099-W03 draft!
    await page.getByTestId('board-mgmt-start-cycle-btn').click();
    await page.getByRole('dialog').getByRole('button', { name: '封存上周并启动本周', exact: true }).click();
    await expect(page.getByTestId('board-editor-flash')).toContainText('已正式启动 2099-W02 周期', { timeout: 15000 });
    await expect(page.getByTestId('board-editor-flash')).toContainText('已封存 2099-W01');
    await expect(page.getByTestId('board-editor-flash')).toContainText('已预建下周筹备 2099-W03');

    const carriedRow = previewFrame.getByTestId('ie-weekly-item-0');
    await expect(carriedRow).toHaveAttribute('data-locked-plan', 'true', { timeout: 15000 });
    await expect(previewFrame.getByTestId('ie-wp-locked-title-0')).toContainText('完成全链路性能回归');
    await expect(previewFrame.getByTestId('ie-weekly-del-0')).toHaveCount(0);

    // Append progress update + record explicit adjustment with reason, plus add an ad-hoc weekly item marked「临时新增」, then save.
    await previewFrame.getByTestId('ie-weekly-add-progress-0').click();
    await previewFrame.getByTestId('ie-gov-text-0').fill('已完成 80% 集群压测验证');
    await previewFrame.getByTestId('ie-gov-submit-progress-0').click();
    await previewFrame.getByTestId('ie-weekly-adjust-0').click();
    await previewFrame.getByTestId('ie-gov-adj-title-0').fill('1/10 完成全链路性能回归');
    await previewFrame.getByTestId('ie-gov-text-0').fill('配合外部压测机维护窗口顺延两天');
    await previewFrame.getByTestId('ie-gov-submit-adjust-0').click();
    await previewFrame.getByTestId('ie-add-weekly').click();
    const addedRow = previewFrame.getByTestId('ie-weekly-item-1');
    await expect(addedRow).toHaveAttribute('data-added-plan', 'true', { timeout: 15000 });
    await expect(previewFrame.getByTestId('ie-wp-added-badge-1')).toContainText('临时新增');
    await previewFrame.getByTestId('ie-wp-title-1').fill('紧急修复网关超时问题');
    await previewFrame.getByTestId('ie-wp-note-1').fill('上周未规划，本周临时插入并推进排查');
    await page.getByTestId('board-mgmt-save-btn').click();
    await expect(page.getByTestId('board-editor-flash')).toContainText('已保存并发布 2099-W02 项目管理汇报', { timeout: 15000 });

    // Historical playback inside editor: switch back to archived 2099-W01 -> read-only archive + quick return CTA to 2099-W02.
    await page.getByTestId('board-mgmt-period-select').selectOption('2099-W01');
    await expect(page.getByTestId('board-mgmt-period-locked-pill')).toBeVisible({ timeout: 15000 });
    await expect(previewFrame.getByTestId('mgmt-archive-banner')).toBeVisible({ timeout: 15000 });
    await page.getByTestId('board-mgmt-back-current-btn').click();
    await expect(page.getByTestId('board-mgmt-mode-preview')).toBeVisible({ timeout: 15000 });

    // Switch to read-only preview mode -> pure public board rendering with unified Roadmap & Weekly side-by-side columns, audit log, ad-hoc「临时新增」badge, carried legacy/quality items, filter group & zero admin labels!
    await page.getByTestId('board-mgmt-mode-preview').click();
    await expect(previewFrame.locator('#tab-management')).toContainText('历史遗留队列超时排查', { timeout: 15000 });
    await expect(previewFrame.locator('#tab-management')).toContainText('Roadmap 与周度推进');
    await expect(previewFrame.locator('#tab-management')).toContainText('M1 · 统一调度引擎上线');
    await expect(previewFrame.locator('#tab-management')).toContainText('上周进展');
    await expect(previewFrame.locator('#tab-management')).toContainText('补齐 Nightly 稳定性压测用例');
    await expect(previewFrame.locator('#tab-management')).toContainText('金融客户试点验收');
    await expect(previewFrame.locator('#tab-management')).toContainText('待关注非排除 Issue');
    await expect(previewFrame.locator('#tab-management')).toContainText('承接自 2099-W01');
    await expect(previewFrame.locator('#tab-management')).toContainText('临时新增 1');
    await expect(previewFrame.locator('#tab-management')).toContainText('紧急修复网关超时问题');
    await expect(previewFrame.locator('#tab-management [data-origin="added"]')).toContainText('临时新增');
    await expect(previewFrame.locator('#tab-management')).toContainText('已完成 80% 集群压测验证');
    await expect(previewFrame.locator('#tab-management')).toContainText('配合外部压测机维护窗口顺延两天');
    await expect(previewFrame.locator('#tab-management')).toContainText('生态建设');
    await expect(previewFrame.locator('#tab-management')).not.toContainText('自定义');
    await expect(previewFrame.locator('#tab-management')).not.toContainText('待确认');

    // Read-only preview mode must support toggling between milestone decomposition & flat weekly list!
    await previewFrame.locator('[data-mgmt-plan-view="weekly"]').click();
    await expect(previewFrame.getByTestId('mgmt-weekly-flat-card')).toBeVisible({ timeout: 10000 });
    await previewFrame.locator('[data-mgmt-plan-view="milestone"]').click();
    await expect(previewFrame.getByTestId('mgmt-roadmap-strip')).toBeVisible({ timeout: 10000 });

    // On-demand AI assistant slide-over drawer opens and closes cleanly.
    await page.getByTestId('board-mgmt-ai-toggle').click();
    await expect(page.getByTestId('board-mgmt-drawer-close')).toBeVisible();
    await page.getByTestId('board-mgmt-drawer-close').click();
    await expect(page.getByTestId('board-mgmt-drawer-close')).toHaveCount(0);

    await page.getByTestId('board-tab-builtin-ci').click();
    await expect(page).toHaveURL(/#\/projects\/101\/board-editor\?tab=ci/, { timeout: 15000 });
    await expect(previewFrame.locator('#tab-ci.active')).toBeVisible({ timeout: 15000 });

    // Create a real custom static-site tab from "+ 新建标签" right on the live-board tab bar!
    await page.getByTestId('board-editor-new-tab-btn').click();
    const firstCreateDlg = page.getByRole('dialog');
    await firstCreateDlg.getByTestId('board-template-card-delivery-overview').click();
    await firstCreateDlg.getByTestId('board-template-create-btn').click();
    await expect(page).toHaveURL(/#\/projects\/101\/board-editor\?tab=custom-overview/, { timeout: 25000 });
    await expect(page.getByTestId('board-view-dry-run')).toHaveAttribute('aria-pressed', 'true', { timeout: 25000 });
    await expect(page.getByTestId('board-editor-status-pill')).toContainText('未发布');

    // Verify consolidated single top bar: no duplicate project-head, no stacked dry-run banner, no viewport meta strip, no redundant pick button in assistant.
    await expect(page.locator('#project-page .project-head')).toHaveCount(0);
    await expect(page.locator('.board-editor-viewport-label')).toHaveCount(0);
    await expect(page.getByTestId('board-editor-dryrun-banner')).toHaveCount(0);
    await expect(page.getByTestId('board-assistant-pick-trigger')).toHaveCount(0);
    await expect(page.getByTestId('board-mode-select')).toHaveAttribute('aria-pressed', 'true');
    await expect(page.getByTestId('board-mode-interact')).toHaveAttribute('aria-pressed', 'false');

    // Verify live-board styled starter template renders KPI tiles, SVG history chart, distribution bars, AI insights, and interactive searchable/sortable table!
    await expect(previewFrame.locator('[data-board-block="hero-summary"]')).toContainText('交付总览', { timeout: 20000 });
    await expect(previewFrame.locator('[data-board-block="kpi-grid"] .tile').first()).toBeVisible();
    await expect(previewFrame.locator('[data-board-block="history-trend-chart"]')).toBeVisible();
    await expect(previewFrame.locator('[data-board-block="distribution-bars"]')).toBeVisible();
    await expect(previewFrame.locator('[data-board-block="ai-insights"]')).toContainText('近 7 天 CI 门禁稳定');
    await expect(previewFrame.locator('[data-board-block="data-inventory"] table')).toBeVisible();

    // Switch to Interactive Mode to switch to data-files view, filter, and sort the starter template's real data table.
    await page.getByTestId('board-mode-interact').click();
    await previewFrame.locator('[data-table-mode="data_files"]').click();
    await expect(previewFrame.locator('[data-board-block="data-inventory"] tbody tr').first()).toContainText('brief.json');
    await previewFrame.locator('#table-search').fill('brief');
    await expect(previewFrame.locator('#table-count')).toContainText('1 / 1 条');
    await previewFrame.locator('th[data-sort-key="bytes"]').click();
    await expect(previewFrame.locator('th[data-sort-key="bytes"]')).toHaveAttribute('aria-sort', /ascending|descending/);
    await previewFrame.locator('#table-search').fill('');
    await page.getByTestId('board-mode-select').click();

    // Verify full-height desktop split layout with compact single-row top bar and viewport-locked outer document.
    const desktopFit = await page.evaluate(() => {
      const tb = document.querySelector('[data-testid="board-editor-toolbar"]');
      return {
        hasModeClass: document.body.classList.contains('board-editor-mode'),
        singleRowToolbar: Boolean(tb && tb.getBoundingClientRect().height <= 56),
        noPageOverflowY: document.documentElement.scrollHeight <= window.innerHeight,
        noPageOverflowX: document.documentElement.scrollWidth <= window.innerWidth,
      };
    });
    expect(desktopFit).toEqual({ hasModeClass: true, singleRowToolbar: true, noPageOverflowY: true, noPageOverflowX: true });

    // Verify iframe uses cross-origin independent public board domain (not console origin).
    const iframeSrc = await page.getByTestId('board-editor-preview-iframe').getAttribute('src');
    expect(iframeSrc).toContain(`${f.boardOrigin}/boards/octo/hello/editor-preview/`);

    // Create a second custom static-site tab from the tab bar and switch back by clicking the tab directly!
    await page.getByTestId('board-editor-new-tab-btn').click();
    const createDlg = page.getByRole('dialog');
    await createDlg.getByTestId('board-template-card-ci-quality-report').click();
    await createDlg.getByTestId('board-template-create-btn').click();
    await expect(page).toHaveURL(/#\/projects\/101\/board-editor\?tab=quality-report/, { timeout: 25000 });
    await expect(previewFrame.locator('[data-board-block="hero-summary"]')).toContainText('质量报告', { timeout: 20000 });
    await page.getByTestId('board-tab-custom-overview').click();
    await expect(page).toHaveURL(/#\/projects\/101\/board-editor\?tab=custom-overview/, { timeout: 25000 });
    await expect(previewFrame.locator('[data-board-block="hero-summary"]')).toContainText('交付总览', { timeout: 20000 });

    // Inline rename custom tab directly on the tab bar -> stays compact single-row, persists, and syncs live manifest!
    await page.getByTestId('board-tab-rename-custom-overview').click();
    const renameInput = page.getByTestId('board-tab-rename-input');
    await expect(renameInput).toBeVisible();
    const chromeStyleCheck = await page.evaluate(() => {
      const form = document.querySelector('[data-testid="board-tab-rename-form"]');
      const builtinTab = document.querySelector('[data-testid="board-tab-builtin-overview"]');
      return {
        renameSingleRow: Boolean(form && form.getBoundingClientRect().height <= 36),
        builtinBg: builtinTab ? getComputedStyle(builtinTab).backgroundColor : '',
      };
    });
    expect(chromeStyleCheck.renameSingleRow).toBe(true);
    expect(chromeStyleCheck.builtinBg).toBe('rgba(0, 0, 0, 0)');
    await renameInput.fill('核心交付看板');
    await page.getByTestId('board-tab-rename-save').click();
    await expect(page.getByTestId('board-tab-custom-overview')).toContainText('核心交付看板', { timeout: 15000 });
    await expect(page.getByTestId('board-editor-flash')).toContainText('已将标签页重命名为「核心交付看板」');

    // 2. Switch across 390 / 768 / 1024 / 1440px preview presets AND browser widths: zero horizontal overflow.
    for (const vp of ['390', '768', '1024', '1440']) {
      await page.getByTestId(`board-viewport-${vp}`).click();
      await expect(page.getByTestId('board-editor-viewport-frame')).toHaveAttribute('data-viewport', vp);
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), `preset ${vp}`).toBe(true);
    }
    for (const width of [390, 768, 1024, 1440]) {
      await page.setViewportSize({ width, height: 900 });
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), `viewport ${width}`).toBe(true);
    }
    await page.setViewportSize({ width: 1440, height: 960 });
    await page.getByTestId('board-viewport-auto').click();

    // 3. Native AI Refresh Configuration modal creates a public_board_task_data_rules rule bound to custom-overview.
    await page.getByTestId('board-editor-ai-refresh-btn').click();
    const aiDialog = page.getByRole('dialog');
    await expect(aiDialog.getByTestId('board-ai-refresh-rules')).toBeVisible({ timeout: 15000 });
    await aiDialog.getByTestId('board-ai-refresh-create-rule').click();
    await expect(aiDialog.getByTestId('board-ai-refresh-rules')).toContainText('ai-board/custom-overview/', { timeout: 15000 });
    await aiDialog.getByRole('button', { name: '关闭', exact: true }).first().click();

    const rulesAfter = await f.admin('/api/repositories/101/board/task-data-rules');
    expect(rulesAfter.status).toBe(200);
    expect(rulesAfter.value.rules.some(r => r.trigger_extensions.includes('custom-overview'))).toBe(true);

    // 4. Publish to public board -> verify live hosted /boards/octo/hello/apps/custom-overview/ matches editor preview identically!
    await page.getByTestId('board-editor-publish').click();
    await expect(page.getByTestId('board-editor-flash')).toContainText('已成功发布到公开看板', { timeout: 25000 });
    await expect(previewFrame.locator('[data-board-block="hero-summary"]')).toContainText('交付总览', { timeout: 15000 });

    const liveRes = await fetch(`${f.boardOrigin}/boards/octo/hello/apps/custom-overview/`);
    expect(liveRes.status).toBe(200);
    const liveHtml = await liveRes.text();
    expect(liveHtml).toContain('交付总览');
    expect(liveHtml).toContain('近 7 天 CI 门禁稳定');
    expect(liveHtml).not.toContain('data-launchpad-board-picker');

    // Live board manifest also reflects the inline-renamed tab title!
    const liveManifestRes = await fetch(`${f.boardOrigin}/boards/octo/hello/data/manifest.json`);
    expect(liveManifestRes.status).toBe(200);
    const liveManifest = await liveManifestRes.json();
    expect(liveManifest.extensions.find(e => e.slug === 'custom-overview')?.title).toBe('核心交付看板');

    // 5. Return via toolbar「看板设置」shortcut to Project Settings -> Public Board -> Custom Static Tabs and open directly via「可视化编辑」button!
    await page.getByTestId('board-editor-settings-link').click();
    await expect(page).toHaveURL(/#\/projects\/101\/integrations\?tab=board$/, { timeout: 15000 });
    const rowVisualBtn = page.getByTestId('board-ext-visual-edit-custom-overview');
    await expect(rowVisualBtn).toBeVisible({ timeout: 15000 });
    await rowVisualBtn.click();
    await expect(page).toHaveURL(/#\/projects\/101\/board-editor\?tab=custom-overview/, { timeout: 25000 });
    await expect(page.locator('#console-sidebar [data-console-nav="board-editor"]')).toHaveAttribute('aria-current', 'page');
    await expect(page.getByTestId('board-tab-custom-overview')).toHaveAttribute('aria-selected', 'true', { timeout: 15000 });

    // 6. Degraded opaque-origin sandbox fallback when independent board origin is removed.
    await f.h.store.settings.remove('public_board.origin');
    await page.getByTestId('board-view-dry-run').click();
    await page.getByTestId('board-editor-dry-run').click();
    await expect(page.getByTestId('board-editor-flash')).toContainText('试跑预览构建成功', { timeout: 25000 });
    const sandboxIframe = page.getByTestId('board-editor-preview-iframe');
    await expect(sandboxIframe).toHaveAttribute('sandbox', 'allow-scripts', { timeout: 15000 });
    const sandboxSrc = await sandboxIframe.getAttribute('src');
    expect(sandboxSrc).toMatch(/^\/board-preview\//);

    expect(errors).toEqual([]);
  } finally {
    for (const fn of cleanup.reverse()) await fn();
  }
});

test('real-page click-to-select picker (#120) & side assistant dry-run diff preview, confirm save+publish, stale revision guard, and read-only viewer', async ({ page }) => {
  test.setTimeout(120000);
  const cleanup = [];
  const errors = [];
  page.on('pageerror', err => errors.push(err.message));

  try {
    const { f, modelRequests, modelState } = await createEditorHarness(cleanup);

    // Seed a real custom static-site tab with two semantic blocks and an interactive native button.
    const initialScript = `import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
const out = process.env.BOARD_OUT_DIR;
await mkdir(out, { recursive: true });
const html = \`<!doctype html>
<html lang="zh-CN">
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<style>
  body { margin: 0; padding: 16px; font-family: sans-serif; background: #f6f8fb; color: #0f172a; }
  .grid { display: grid; gap: 14px; grid-template-columns: repeat(2, minmax(0, 1fr)); }
  .card { background: #fff; border: 1px solid #d8e1ec; border-radius: 12px; padding: 16px; }
  @media (max-width: 640px) { .grid { grid-template-columns: 1fr; } }
</style></head>
<body>
  <header class="card" data-board-block="hero-banner">
    <h1>发布质量指标</h1>
    <button id="native-counter" type="button">原生交互次数：0</button>
  </header>
  <div class="grid" style="margin-top:14px;">
    <section class="card" data-board-block="block-chart-a">
      <h2>构建通过率（区块甲）</h2>
      <p>口径：近 7 天默认分支主门禁</p>
    </section>
    <section class="card" data-board-block="block-chart-b">
      <h2>发布耗时趋势（区块乙）</h2>
      <p>口径：近 7 天发版流水线耗时</p>
    </section>
  </div>
  <section class="card" data-board-block="tall-tail" style="margin-top:14px;min-height:1100px;">
    <h2>长页面独立滚动验证区</h2>
    <p>用于验证左侧预览 iframe 在全高编辑区域内可以单独滚动。</p>
  </section>
  <script>
    let count = 0;
    document.getElementById('native-counter').addEventListener('click', (e) => {
      count += 1;
      e.currentTarget.textContent = '原生交互次数：' + count;
    });
  </script>
</body></html>\`;
await writeFile(join(out, 'index.html'), html, 'utf8');
`;
    const scriptSave = await f.admin('/api/repositories/101/board/scripts', 'PUT', {
      path: 'metrics/build.mjs',
      content: initialScript,
      executable: true,
    });
    expect(scriptSave.status).toBe(200);
    const extCreate = await f.admin('/api/repositories/101/board/extensions', 'POST', {
      slug: 'metrics',
      title: '发布质量指标',
      enabled: true,
      command: 'node "$BOARD_SCRIPTS_DIR/metrics/build.mjs"',
    });
    expect(extCreate.status).toBe(201);
    const initPub = await f.admin('/api/repositories/101/board/extensions/metrics/runs', 'POST', { mode: 'publish' });
    expect(initPub.status).toBe(201);
    expect(initPub.value.run.status).toBe('succeeded');

    // Stub model: inspects board_context.selected_region and calls read-only preview_board_extension_change with isolated dry_run.
    modelState.respond = async (body, res) => {
      const ctx = JSON.parse(body.messages[1].content);
      const calls = body.messages.filter(m => m.role === 'assistant').flatMap(m => m.tool_calls ?? []);
      const sel = ctx.board_context?.selected_region;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      if (!calls.length && sel) {
        const nextHeading = String(ctx.request).includes('按周')
          ? '按周发布耗时趋势（区块乙已更新）'
          : '发布耗时建议标题（仅预览）';
        const nextScript = initialScript.replace('发布耗时趋势（区块乙）', nextHeading);
        res.end(JSON.stringify({
          choices: [{
            message: {
              role: 'assistant',
              content: null,
              tool_calls: [{
                id: 'call-preview-ext-1',
                type: 'function',
                function: {
                  name: 'management_query',
                  arguments: JSON.stringify({
                    operation: 'preview_board_extension_change',
                    target: { project_id: '101' },
                    arguments: {
                      slug: ctx.board_context.extension_slug,
                      expected_revision: ctx.board_context.extension_revision,
                      expected_scripts_revision: ctx.board_context.scripts_revision,
                      summary: `针对选中区域 ${sel.block_id || sel.heading} 更新标题`,
                      script_changes: [{
                        op: 'upsert',
                        path: 'metrics/build.mjs',
                        content: nextScript,
                        executable: true,
                      }],
                      run_dry_run: true,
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
        choices: [{ message: { role: 'assistant', content: `已针对「${sel?.heading || sel?.block_id || '当前标签页'}」生成试跑预览与代码 Diff，请核对后确认保存。` } }],
        usage: { prompt_tokens: 20, completion_tokens: 20 },
      }));
    };

    let applyCalls = 0;
    page.on('request', req => {
      if (req.method() === 'POST' && /\/api\/repositories\/101\/board\/extensions\/metrics\/apply-preview$/.test(new URL(req.url()).pathname)) {
        applyCalls += 1;
      }
    });

    await page.setViewportSize({ width: 1440, height: 960 });
    await page.goto(`${f.h.admin}/#/projects/101/board-editor?tab=metrics`);
    await page.getByLabel('用户名', { exact: true }).fill('administrator');
    await page.getByLabel('密码', { exact: true }).fill(f.password);
    await page.getByRole('button', { name: '登录', exact: true }).click();

    const previewFrame = page.frameLocator('[data-testid="board-editor-preview-iframe"]');
    await expect(previewFrame.locator('[data-board-block="block-chart-b"]')).toBeVisible({ timeout: 20000 });
    await expect(page.getByTestId('board-assistant-send')).toBeEnabled({ timeout: 15000 });
    await expect(page.getByTestId('board-assistant-pick-trigger')).toHaveCount(0);

    // 0. Full-height independent scrolling: preview iframe scrolls vertically on its own without scrolling the outer document or right assistant feed.
    const iframeScroll = await previewFrame.locator('body').evaluate(() => {
      window.scrollTo(0, 320);
      return { y: Math.round(window.scrollY), scrollH: document.documentElement.scrollHeight, clientH: window.innerHeight };
    });
    expect(iframeScroll.scrollH).toBeGreaterThan(iframeScroll.clientH);
    expect(iframeScroll.y).toBeGreaterThan(200);
    expect(await page.evaluate(() => ({
      winY: window.scrollY,
      feedY: document.querySelector('[data-testid="board-assistant-feed"]')?.scrollTop ?? -1,
      noOuterOverflowY: document.documentElement.scrollHeight <= window.innerHeight,
    }))).toEqual({ winY: 0, feedY: 0, noOuterOverflowY: true });
    await previewFrame.locator('body').evaluate(() => window.scrollTo(0, 0));

    // 1. Default mode is Selection Mode (选择模式): clicking blocks directly selects them without toggling a pick button, and stays in Selection Mode for immediate re-selection!
    await expect(page.getByTestId('board-mode-select')).toHaveAttribute('aria-pressed', 'true');
    await expect(page.getByTestId('board-mode-interact')).toHaveAttribute('aria-pressed', 'false');

    const input = page.getByTestId('board-assistant-input');
    await input.fill('这里怎么改更好看？');
    await previewFrame.locator('[data-board-block="block-chart-a"]').click();
    await expect(page.getByTestId('board-assistant-ref-chip')).toContainText('构建通过率（区块甲）');
    await expect(page.getByTestId('board-mode-select')).toHaveAttribute('aria-pressed', 'true');

    // Click block-chart-b directly to switch selection while draft text stays preserved!
    await previewFrame.locator('[data-board-block="block-chart-b"]').click();
    await expect(page.getByTestId('board-assistant-ref-chip')).toContainText('发布耗时趋势（区块乙）');
    await expect(input).toHaveValue('这里怎么改更好看？');
    expect(applyCalls).toBe(0);

    // 2. Switch to Interactive Mode (交互模式): native interactions inside the cross-origin preview iframe work normally!
    await page.getByTestId('board-mode-interact').click();
    await expect(page.getByTestId('board-mode-interact')).toHaveAttribute('aria-pressed', 'true');
    await expect(page.getByTestId('board-mode-select')).toHaveAttribute('aria-pressed', 'false');
    await previewFrame.locator('#native-counter').click();
    await expect(previewFrame.locator('#native-counter')).toHaveText('原生交互次数：1');
    await previewFrame.locator('#native-counter').click();
    await expect(previewFrame.locator('#native-counter')).toHaveText('原生交互次数：2');

    // 3. Turn 1: send message -> preview runs real scriptOverrides dry_run + unified diff; Cancel writes nothing!
    await page.getByTestId('board-assistant-send').click();
    const firstCard = page.getByTestId('board-patch-preview-card').last();
    await expect(firstCard).toBeVisible({ timeout: 25000 });
    await expect(firstCard).toContainText('metrics/build.mjs');
    await expect(previewFrame.locator('[data-board-block="block-chart-b"]')).toContainText('发布耗时建议标题（仅预览）', { timeout: 20000 });
    expect(applyCalls).toBe(0);

    // Verify minimal board_context was passed to the assistant model.
    const sentCtx = JSON.parse(modelRequests[0].messages[1].content);
    expect(sentCtx.board_context.project_id).toBe('101');
    expect(sentCtx.board_context.extension_slug).toBe('metrics');
    expect(sentCtx.board_context.selected_region.block_id).toBe('block-chart-b');

    // Inspect unified diff view and then cancel preview -> zero writes!
    await firstCard.getByTestId('board-patch-view-diff-btn').click();
    await expect(page.getByTestId('board-editor-diff-view')).toContainText('发布耗时建议标题（仅预览）');
    await firstCard.getByTestId('board-patch-cancel-btn').click();
    await expect(firstCard).toContainText('未写入任何脚本或标签配置');
    expect(applyCalls).toBe(0);

    // 4. Turn 2: confirm Save & Publish -> updates ONLY block-chart-b and publishes live /apps/metrics/!
    await page.getByTestId('board-view-published').click();
    await input.fill('把这里改成按周发布耗时趋势');
    await page.getByTestId('board-assistant-send').click();
    const secondCard = page.getByTestId('board-patch-preview-card').last();
    await expect(secondCard.getByTestId('board-patch-apply-publish-btn')).toBeVisible({ timeout: 25000 });
    await secondCard.getByTestId('board-patch-apply-publish-btn').click();
    await expect(page.getByTestId('board-editor-flash')).toContainText('已保存变更并成功发布', { timeout: 25000 });
    await expect(previewFrame.locator('[data-board-block="block-chart-b"]')).toContainText('按周发布耗时趋势（区块乙已更新）', { timeout: 20000 });
    await expect(previewFrame.locator('[data-board-block="block-chart-a"]')).toContainText('构建通过率（区块甲）');
    expect(applyCalls).toBe(1);

    const liveMetricsHtml = await (await fetch(`${f.boardOrigin}/boards/octo/hello/apps/metrics/`)).text();
    expect(liveMetricsHtml).toContain('按周发布耗时趋势（区块乙已更新）');
    expect(liveMetricsHtml).toContain('构建通过率（区块甲）');

    // Verify right assistant feed scrolls independently from both outer window and left preview iframe!
    const rightScroll = await page.evaluate(() => {
      const feed = document.querySelector('[data-testid="board-assistant-feed"]');
      if (!feed) return null;
      const before = feed.scrollTop;
      feed.scrollTop = 0;
      const atTop = feed.scrollTop;
      feed.scrollTop = feed.scrollHeight;
      return {
        overflowY: getComputedStyle(feed).overflowY,
        canScroll: feed.scrollHeight > feed.clientHeight,
        moved: feed.scrollTop !== atTop || before !== atTop,
        winY: window.scrollY,
      };
    });
    expect(rightScroll?.overflowY).toBe('auto');
    expect(rightScroll?.winY).toBe(0);

    // 5. Turn 3: stale revision guard — switch back to Selection Mode (选择模式), re-pick block-chart-b, generate preview, bump scripts revision externally, confirm MUST fail closed!
    await page.getByTestId('board-mode-select').click();
    await expect(page.getByTestId('board-mode-select')).toHaveAttribute('aria-pressed', 'true');
    await previewFrame.locator('[data-board-block="block-chart-b"]').click();
    await input.fill('再微调一次这里');
    await page.getByTestId('board-assistant-send').click();
    const thirdCard = page.getByTestId('board-patch-preview-card').last();
    await expect(thirdCard.getByTestId('board-patch-apply-btn')).toBeVisible({ timeout: 25000 });

    await f.admin('/api/repositories/101/board/scripts', 'PUT', {
      path: 'metrics/extra.txt',
      content: 'external bump\n',
    });
    await thirdCard.getByTestId('board-patch-apply-btn').click();
    await expect(thirdCard).toContainText('版本冲突', { timeout: 15000 });

    // Global weekly management-report fallback archive & rollover schedule in System Settings -> Access (#/settings/access)
    await page.evaluate(() => { location.hash = '#/settings/access'; });
    const schedCard = page.getByTestId('settings-board-report-schedule-card');
    await expect(schedCard).toBeVisible({ timeout: 15000 });
    await expect(schedCard.getByTestId('board-report-schedule-timezone')).toHaveValue('Asia/Shanghai');
    await expect(schedCard.getByTestId('board-report-schedule-weekday')).toHaveValue('2');
    await expect(schedCard.getByTestId('board-report-schedule-time')).toHaveValue('00:00');
    await expect(schedCard.getByTestId('board-report-schedule-auto-rollover')).toBeChecked();
    await schedCard.getByTestId('board-report-schedule-time').fill('09:30');
    await schedCard.getByRole('button', { name: '保存封存时间', exact: true }).click();
    await expect(schedCard).toContainText('已保存：每期于次周周二 09:30（Asia/Shanghai）兜底封存上周', { timeout: 15000 });
    // Restore default Beijing Tuesday 00:00
    await schedCard.getByTestId('board-report-schedule-time').fill('00:00');
    await schedCard.getByRole('button', { name: '保存封存时间', exact: true }).click();
    await expect(schedCard).toContainText('已保存：每期于次周周二 00:00（Asia/Shanghai）兜底封存上周', { timeout: 15000 });

    // 6. Read-only (tasks.read) collaborator sees read-only banner and has no save/publish/create controls.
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
    await page.evaluate(() => { location.hash = '#/projects/101/overview'; });
    await expect(page.locator('#console-sidebar [data-console-nav="board-editor"]')).toBeVisible({ timeout: 15000 });
    await page.locator('#console-sidebar [data-console-nav="board-editor"]').click();
    await expect(page).toHaveURL(/#\/projects\/101\/board-editor/, { timeout: 15000 });
    await expect(page.locator('#console-sidebar [data-console-nav="board-editor"]')).toHaveAttribute('aria-current', 'page');
    await expect(page.getByTestId('board-editor-readonly-banner')).toBeVisible({ timeout: 15000 });
    await expect(page.getByTestId('board-tab-builtin-overview')).toBeVisible();
    await expect(page.getByTestId('board-tab-metrics')).toBeVisible();
    await expect(page.getByTestId('board-editor-dry-run')).toHaveCount(0);
    await expect(page.getByTestId('board-editor-publish')).toHaveCount(0);
    await expect(page.getByTestId('board-editor-new-tab-btn')).toHaveCount(0);
    await expect(page.getByTestId('board-tab-rename-metrics')).toHaveCount(0);

    expect(errors).toEqual([]);
  } finally {
    for (const fn of cleanup.reverse()) await fn();
  }
});
