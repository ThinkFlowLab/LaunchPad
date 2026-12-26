import { test, expect } from '@playwright/test';
import { harness, setup, account, repository, testPassword } from '../../fixtures/helpers.mjs';
import { TaskEngine } from '../../../dist/agent/engine.js';
import { mineProjectRuleSuggestions } from '../../../dist/triggers/suggestions.js';
import { recordAutomationScriptRevision } from '../../../dist/triggers/script-assist.js';

async function loginAs(page, url, username, password) {
  await page.goto(url);
  await page.getByLabel('用户名', { exact: true }).fill(username);
  await page.getByLabel('密码', { exact: true }).fill(password);
  await page.getByRole('button', { name: '登录', exact: true }).click();
}

test.describe('unified-automation-rules', () => {
  test('unified Automation Rules page covers offline suggestions (double-cap/adopt/dismiss/discuss), script studio (SDK/7d dry-run/Diff/rollback), redirects, and desktop+mobile layouts', async ({ page }) => {
    test.setTimeout(120000);
    const h = await harness(undefined, undefined, store => ({
      engine: new TaskEngine(store, { call: async () => null }),
    }));
    const errors = [];
    page.on('pageerror', err => errors.push(err.message));

    try {
      const { admin, password } = await setup(h);
      const a = await account(admin);
      await repository(admin, a.id, '101');
      // Set project ceiling to 'comment' so an 'issue'-tier suggestion (actions_rerun) is blocked by double-cap while 'none'-tier ignore suggestion is adoptable.
      await admin('/api/repositories/101/policy', 'PATCH', { capability_ceiling: 'comment' });

      // Batch seed historical dispatch events + status event samples in a single PG transaction.
      const nowMs = Date.now();
      const atIso = new Date(nowMs - 86_400_000).toISOString();
      await h.store.pg.transaction(async sql => {
        for (let i = 1; i <= 11; i++) {
          await sql`
            INSERT INTO dispatch_events(
              id, repository_id, event_key, type, source, object_type, object_number, delivery_id,
              summary, facts, options, thread_key, state, decision, reason, result, model, rule, created_at, decided_at
            ) VALUES (
              ${`e2e-wontfix-${i}`}, '101', ${`ek:wontfix:${i}`}, 'issue.labeled', 'github', 'issue', ${100 + i}, ${`del-wf-${i}`},
              ${`Issue #${100 + i} labeled wontfix`},
              ${JSON.stringify({ label: 'wontfix', object: { number: 100 + i, labels: ['wontfix'], url: `https://github.com/fixture/repo/issues/${100 + i}` } })},
              '[]', ${`101:issue:${100 + i}`}, 'decided', 'ignore', 'Ignore wontfix issues', '{}', 'gpt-test', NULL, ${atIso}, ${atIso}
            )
          `;
          await sql`
            INSERT INTO dispatch_events(
              id, repository_id, event_key, type, source, object_type, object_number, delivery_id,
              summary, facts, options, thread_key, state, decision, reason, result, model, rule, created_at, decided_at
            ) VALUES (
              ${`e2e-dup-${i}`}, '101', ${`ek:dup:${i}`}, 'issue.labeled', 'github', 'issue', ${200 + i}, ${`del-dup-${i}`},
              ${`Issue #${200 + i} labeled duplicate`},
              ${JSON.stringify({ label: 'duplicate', object: { number: 200 + i, labels: ['duplicate'], url: `https://github.com/fixture/repo/issues/${200 + i}` } })},
              '[]', ${`101:issue:${200 + i}`}, 'decided', 'ignore', 'Ignore duplicate issues', '{}', 'gpt-test', NULL, ${atIso}, ${atIso}
            )
          `;
          await sql`
            INSERT INTO dispatch_events(
              id, repository_id, event_key, type, source, object_type, object_number, delivery_id,
              summary, facts, options, thread_key, state, decision, reason, result, model, rule, created_at, decided_at
            ) VALUES (
              ${`e2e-ci-${i}`}, '101', ${`ek:ci:${i}`}, 'actions.run_failed', 'github', 'issue', ${300 + i}, ${`del-ci-${i}`},
              ${`CI nightly.yml failed #${i}`},
              ${JSON.stringify({ run: { workflow_path: '.github/workflows/nightly.yml', workflow: 'Nightly' } })},
              '[]', ${`101:actions:${300 + i}`}, 'decided', 'create', 'Rerun flaky nightly',
              ${JSON.stringify({ role: 'dev', writes: ['actions_rerun', 'github'] })},
              'gpt-test', NULL, ${atIso}, ${atIso}
            )
          `;
        }
        // Seed a recent Commit Status event in channel_event_feed for deterministic script 7-day dry-run preview
        await sql`
          INSERT INTO channel_event_feed(event_key, project_id, event_type, dedup_key, payload, created_at)
          VALUES (
            'ev_e2e_status_1', '101', 'status', 'status:e2e:1',
            ${JSON.stringify({
              repository: 'fixture/project-101',
              event_type: 'status',
              status_id: 7001,
              context: 'Gate / Comment',
              state: 'success',
              description: 'All checks passed',
              sha: 'a'.repeat(40),
              head_sha: 'a'.repeat(40),
              branches: ['main'],
            })},
            ${nowMs - 3600_000}
          )
        `;
      });

      await mineProjectRuleSuggestions(h.store, '101', { nowMs });

      // 1. Desktop 1440×900: open unified 自动化规则 page and verify layout + sections
      await page.setViewportSize({ width: 1440, height: 900 });
      await loginAs(page, h.admin + '/#/projects/101/automation', 'administrator', password);
      await expect(page.getByTestId('automation-rules-page')).toBeVisible();
      await expect(page.locator('.project-head h1')).toHaveText('自动化规则');
      await expect(page.getByRole('navigation', { name: '项目设置类别' }).locator('[aria-current=page]')).toHaveText('自动化规则');
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1)).toBe(true);

      // 2. Verify 0 LLM Offline Rule Suggestions: double-cap disabled card + adoptable card + dismiss + discuss
      const sugSection = page.getByTestId('automation-suggestions-section');
      const sugCards = sugSection.getByTestId('rule-suggestion-card');
      await expect(sugCards).toHaveCount(3);

      // The actions.run_failed suggestion requires 'issue' tier, which exceeds project ceiling 'comment' -> adopt MUST be disabled with reason!
      const blockedCard = sugCards.filter({ hasText: 'nightly.yml' });
      await expect(blockedCard).toBeVisible();
      await expect(blockedCard.getByTestId('suggestion-cap-reason')).toContainText('超出项目权限上限');
      await expect(blockedCard.getByTestId('suggestion-adopt-btn')).toBeDisabled();

      // Test "与管理助手讨论优化" carries suggestion_id into Management Assistant composer
      const dupCard = sugCards.filter({ hasText: 'duplicate' });
      const dupId = await dupCard.getAttribute('data-suggestion-id');
      expect(dupId).toBeTruthy();
      await dupCard.getByTestId('suggestion-discuss-btn').click();
      await expect(page).toHaveURL(/#\/projects\/101\/management$/);
      const composer = page.getByLabel('管理消息', { exact: true });
      await expect(composer).toHaveValue(new RegExp(`suggestion_id: ${dupId}`));
      await expect(composer).toHaveAttribute('data-suggestion-id', dupId);

      // Navigate back to 自动化规则 and dismiss duplicate suggestion into 7-day cooldown
      await page.goto(h.admin + '/#/projects/101/automation');
      const dupCardAgain = page.getByTestId('automation-suggestions-section').getByTestId('rule-suggestion-card').filter({ hasText: 'duplicate' });
      await dupCardAgain.getByTestId('suggestion-dismiss-btn').click();
      await page.getByRole('button', { name: '确认驳回', exact: true }).click();
      await expect(page.getByTestId('automation-suggestions-section').getByTestId('rule-suggestion-card').filter({ hasText: 'duplicate' })).toHaveCount(0);

      // Adopt the wontfix suggestion -> creates unified rule and disappears from pending list
      const wontfixCard = page.getByTestId('automation-suggestions-section').getByTestId('rule-suggestion-card').filter({ hasText: 'wontfix' });
      await expect(wontfixCard).toContainText('100.0%');
      await expect(wontfixCard.getByTestId('suggestion-adopt-btn')).toBeEnabled();
      await wontfixCard.getByTestId('suggestion-adopt-btn').click();
      await page.getByRole('button', { name: '确认采纳并转正', exact: true }).click();
      await expect(page.getByTestId('automation-rules-table')).toContainText('wontfix');

      // Switch filter to 'adopted' -> adopted suggestion displays anti-duplicate disabled button
      await page.getByTestId('automation-suggestions-section').getByTestId('suggestions-status-filter').selectOption('adopted');
      const adoptedCard = page.getByTestId('automation-suggestions-section').getByTestId('rule-suggestion-card').filter({ hasText: 'wontfix' });
      await expect(adoptedCard.getByTestId('suggestion-already-adopted-btn')).toBeDisabled();

      // 3. Deterministic Script Editor: create script rule, inspect SDK contract, 7-day dry-run showing outcome + planned_writes, edit -> v2, view inline Diff & one-click rollback!
      const triggersSection = page.getByTestId('event-triggers-section');
      await triggersSection.getByTestId('automation-new-rule-btn').click();
      const form = triggersSection.getByTestId('event-trigger-form');
      await form.getByLabel('规则名称', { exact: true }).fill('Gate Status 自动评论脚本');
      await form.locator('select').first().selectOption('status');
      await form.getByTestId('event-trigger-status-context').fill('Gate / Comment');
      // Select comment write tier (within project ceiling 'comment')
      await form.getByRole('radio', { name: '可评论 (comment)', exact: true }).check();

      const scriptV1 = [
        'async function run(event, ctx) {',
        '  const res = await ctx.github.write({',
        '    method: "POST",',
        '    path: "/issues/1/comments",',
        '    key: "status-v1-" + event.dedup_key,',
        '    body: { body: "v1 ok" },',
        '  });',
        '  if (!res.ok) return { outcome: "escalate", reason: res.error };',
        '  return { outcome: "done", summary: "v1 posted comment" };',
        '}',
      ].join('\n');
      await form.getByTestId('event-trigger-action-script-input').fill(scriptV1);

      // Open built-in SDK contract viewer and assert real structured contract fields (not collapsed raw JSON)
      const sdkViewer = form.getByTestId('event-trigger-sdk-viewer');
      await sdkViewer.locator('summary').first().click();
      await expect(sdkViewer.locator('.ar-sdk-item').first()).toContainText('async function run(event, ctx)');
      await expect(sdkViewer).toContainText('await ctx.github.write');
      await expect(sdkViewer).toContainText('返回值三态（outcome）');

      // Verify capability checkbox row stays horizontally aligned (no column-stacked checkbox above label)
      const wdCheckRow = form.locator('.ar-capability-checks label:not([hidden])').first();
      await expect(wdCheckRow).toBeVisible();
      const wdFlexDir = await wdCheckRow.evaluate(el => getComputedStyle(el).flexDirection);
      expect(wdFlexDir).toBe('row');

      // Run 7-day read-only dry-run and verify outcome + planned_writes
      await form.getByTestId('event-trigger-action-dry-run-btn').click();
      const dryOut = form.getByTestId('event-trigger-action-dry-run-result');
      await expect(dryOut).toContainText('脚本完成 (done)');
      await expect(dryOut.getByTestId('dryrun-planned-writes')).toContainText('POST /issues/1/comments');

      // Save script rule (v1)
      await form.getByTestId('automation-rule-save-btn').click();
      await expect(page.getByTestId('automation-rules-table')).toContainText('Gate Status 自动评论脚本');

      // Record a v2 revision (simulating self-heal or edit) so Diff & rollback are directly testable in editor
      const [createdRow] = await h.store.pg.sql`SELECT id, spec FROM project_event_triggers WHERE project_id='101' AND name='Gate Status 自动评论脚本'`;
      const scriptV2 = scriptV1.replace('v1 posted comment', 'v2 posted comment');
      const specV2 = JSON.parse(String(createdRow.spec));
      specV2.script.code = scriptV2;
      await recordAutomationScriptRevision(h.store, {
        triggerId: String(createdRow.id),
        projectId: '101',
        scriptRevision: 2,
        previousRevision: 1,
        sourceKind: 'auto_heal',
        status: 'applied',
        script: scriptV2,
        previousScript: scriptV1,
        summary: '自动自愈更新评论内容',
        actorId: 'system',
        nowMs: nowMs + 1000,
      });
      await h.store.pg.sql`UPDATE project_event_triggers SET spec=${JSON.stringify(specV2)}, script_revision=2, revision=revision+1 WHERE id=${String(createdRow.id)}`;

      await page.reload();
      await page.getByTestId(`edit-rule-${createdRow.id}`).click();
      const editForm = page.getByTestId('event-trigger-form');
      const inlineRev = editForm.getByTestId('editor-script-revisions');
      await inlineRev.locator('summary').first().click();
      await expect(inlineRev).toContainText('自动自愈更新评论内容');
      await expect(inlineRev).toContainText('v2');
      await inlineRev.getByTestId('rollback-script-v1').click();
      await page.getByRole('button', { name: '确认回滚', exact: true }).click();
      await expect.poll(async () => Number((await h.store.pg.sql`SELECT script_revision FROM project_event_triggers WHERE id=${String(createdRow.id)}`)[0].script_revision)).toBe(3);

      // 4. Verify Actions 兜底 + Bottom Fallback AI Dispatch Prompt + Legacy Redirects + Mobile 390×844 zero overflow
      await expect(page.getByTestId('actions-schedule-guard-section')).toBeVisible();
      await expect(page.getByTestId('automation-dispatch-prompt')).toBeVisible();

      for (const oldPath of [
        '/#/projects/101/triggers',
        '/#/projects/101/basic?tab=events',
        '/#/projects/101/roles?tab=manager',
        '/#/projects/101/schedules?tab=events',
        '/#/projects/101/schedules?tab=guard',
      ]) {
        await page.goto(h.admin + oldPath);
        await expect(page).toHaveURL(/#\/projects\/101\/automation$/);
      }

      // Converged 定时与通知 only keeps 定时任务 and 飞书通知
      await page.goto(h.admin + '/#/projects/101/schedules');
      await expect(page.getByRole('navigation', { name: '定时与通知分类' }).getByRole('button')).toHaveText(['定时任务', '飞书通知']);

      // Mobile 390×844 layout check across unified Automation Rules page
      await page.setViewportSize({ width: 390, height: 844 });
      await page.goto(h.admin + '/#/projects/101/automation');
      await expect(page.getByTestId('automation-rules-page')).toBeVisible();
      await expect(page.getByTestId('automation-suggestions-section')).toBeVisible();
      await expect(page.getByTestId('automation-rules-table')).toBeVisible();
      await expect(page.getByTestId('actions-schedule-guard-section')).toBeVisible();
      await expect(page.getByTestId('automation-dispatch-prompt')).toBeVisible();
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1)).toBe(true);

      expect(errors).toEqual([]);
    } finally {
      await h.stop();
    }
  });

  test('enforces strict config.write vs schedules.manage read-only and editable boundaries on unified Automation Rules page', async ({ page, browser }) => {
    test.setTimeout(90000);
    const h = await harness(undefined, undefined, store => ({
      engine: new TaskEngine(store, { call: async () => null }),
    }));
    const errors = [];
    page.on('pageerror', err => errors.push(err.message));

    try {
      const { admin } = await setup(h);
      const a = await account(admin);
      await repository(admin, a.id, '101');

      const configPwd = testPassword();
      const schedPwd = testPassword();
      const configUser = (await admin('/api/users', 'POST', { username: 'cfg-only', password: configPwd })).value.user;
      const schedUser = (await admin('/api/users', 'POST', { username: 'sched-only', password: schedPwd })).value.user;
      expect((await admin('/api/identity/grants', 'POST', {
        principal_id: configUser.id,
        tenant_id: 'github.com:10',
        project_id: '101',
        capabilities: ['tasks.read', 'config.write'],
      })).status).toBe(201);
      expect((await admin('/api/identity/grants', 'POST', {
        principal_id: schedUser.id,
        tenant_id: 'github.com:10',
        project_id: '101',
        capabilities: ['tasks.read', 'schedules.manage'],
      })).status).toBe(201);

      // 1. config.write-only user: can edit fallback prompt & event intake & create dispatch rules, but Actions guard is read-only.
      await page.setViewportSize({ width: 1440, height: 900 });
      await loginAs(page, h.admin + '/#/projects/101/automation', 'cfg-only', configPwd);
      await expect(page.getByTestId('automation-permission-banner')).toContainText('缺少计划管理权限（schedules.manage）');
      await expect(page.getByTestId('automation-new-rule-btn')).toBeEnabled();
      await expect(page.getByRole('button', { name: '保存事件开关', exact: true })).toBeEnabled();
      await expect(page.getByRole('button', { name: '保存兜底 AI 分派提示词', exact: true })).toBeEnabled();
      const guardSec = page.getByTestId('actions-schedule-guard-section');
      await expect(guardSec.getByRole('button', { name: '立即扫描默认分支', exact: true })).toBeDisabled();

      // 2. schedules.manage-only user: can operate Actions guard, while new rule / event intake / fallback prompt are read-only.
      const ctx2 = await browser.newContext({ viewport: { width: 1440, height: 900 } });
      const p2 = await ctx2.newPage();
      p2.on('pageerror', err => errors.push(err.message));
      try {
        await loginAs(p2, h.admin + '/#/projects/101/automation', 'sched-only', schedPwd);
        await expect(p2.getByTestId('automation-permission-banner')).toContainText('缺少项目配置权限（config.write）');
        await expect(p2.getByTestId('automation-new-rule-btn')).toBeDisabled();
        await expect(p2.getByRole('button', { name: '保存事件开关', exact: true })).toHaveCount(0);
        await expect(p2.getByRole('button', { name: '保存兜底 AI 分派提示词', exact: true })).toHaveCount(0);
        await expect(p2.getByTestId('actions-schedule-guard-section').getByRole('button', { name: '立即扫描默认分支', exact: true })).toBeEnabled();
      } finally {
        await ctx2.close();
      }

      expect(errors).toEqual([]);
    } finally {
      await h.stop();
    }
  });
});
