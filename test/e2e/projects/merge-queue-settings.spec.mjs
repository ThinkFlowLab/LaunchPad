import { test, expect } from '@playwright/test';
import { identityFixture } from '../../fixtures/identity-fixture.mjs';
import {
  enqueuePlatformQueueEntry,
  getPlatformMergeQueue,
  pauseMergeQueue,
  updateQueueEntry,
} from '../../../dist/merge-queue/index.js';

async function login(page, f, path, username = 'administrator', password = f.password) {
  await page.goto(f.h.admin + path);
  await page.getByLabel('用户名', { exact: true }).fill(username);
  await page.getByLabel('密码', { exact: true }).fill(password);
  await page.getByRole('button', { name: '登录', exact: true }).click();
}

function wirePrivateRepoRoutes(state) {
  state.route = (path, method, _body, send) => {
    if (path === '/repos/fixture/project-101/installation') {
      send({
        id: 77,
        account: { id: 10, login: 'fixture', type: 'Organization' },
        permissions: { contents: 'read', metadata: 'read', pull_requests: 'read' },
      });
      return true;
    }
    if (path === '/repositories/101' || path === '/repos/fixture/project-101') {
      send({
        id: 101,
        full_name: 'fixture/project-101',
        default_branch: 'main',
        private: true,
        owner: { id: 10, login: 'fixture', type: 'Organization' },
        allow_merge_commit: false,
        allow_squash_merge: true,
        allow_rebase_merge: false,
      });
      return true;
    }
    if (path === '/repos/fixture/project-101/rules/branches/main') {
      send({ message: 'Upgrade to GitHub Pro or make this repository public to enable this feature.' }, 403);
      return true;
    }
    if (path === '/repos/fixture/project-101/branches/main') {
      send({ name: 'main', protected: false });
      return true;
    }
    if (path === '/graphql' && method === 'POST') {
      send({ data: { repository: { mergeQueue: null } } });
      return true;
    }
    if (path === '/repos/fixture/project-101/contents/.github/workflows') {
      send([{ type: 'file', name: 'ci.yml', path: '.github/workflows/ci.yml' }]);
      return true;
    }
    if (path === '/repos/fixture/project-101/contents/.github/workflows/ci.yml') {
      const yaml = Buffer.from('name: CI\non:\n  push:\n    branches:\n      - main\n      - "launchpad-queue/**"\njobs: {}\n').toString('base64');
      send({ name: 'ci.yml', content: yaml });
      return true;
    }
    return false;
  };
}

test('platform merge queue settings card configures checks, validates compatibility, shows live queue/paused states, and keeps zero overflow across viewports', async ({ page }) => {
  const f = await identityFixture(undefined, { github: true });
  await getPlatformMergeQueue(f.h.store)?.close();
  wirePrivateRepoRoutes(f.state);
  const errors = [];
  page.on('pageerror', err => errors.push(err.message));

  try {
    // Seed recent commit_checks (both status: Commit Status and check: Check Run) so the UI offers one-click picks.
    const sha1 = '1'.repeat(40);
    await f.h.store.pg.sql`
      INSERT INTO commit_checks(repository_id, head_sha, check_key, name, status, conclusion, details_url, updated_at)
      VALUES
        ('101', ${sha1}, 'status:Gate / Merge', 'Gate / Merge', 'completed', 'success', 'https://github.invalid/status/1', now()),
        ('101', ${sha1}, 'check:unit', 'unit', 'completed', 'success', 'https://github.invalid/runs/2', now())
    `;

    await login(page, f, '/#/projects/101/basic');
    const reqCard = page.getByTestId('project-required-checks-card');
    const card = page.getByTestId('project-merge-queue-card');
    await expect(reqCard).toBeVisible();
    await expect(card).toBeVisible();
    await expect(card.getByTestId('mq-boundary-notice')).toContainText('GitHub Free 私有仓无法阻止有权限者在 GitHub 直接合入');
    await expect(reqCard).toContainText('Gate / Merge');
    await expect(reqCard).toContainText('unit');

    // Probe repository compatibility (DigitalMate-like Free private repo: squash only, native queue disabled).
    await card.getByTestId('mq-probe-btn').click();
    await expect(card.getByTestId('mq-probe-result')).toContainText('未启用 GitHub 原生队列');
    await expect(card.getByTestId('mq-probe-result')).toContainText('压缩合并（Squash）');

    // Default build_concurrency is 5 (GitHub native default); edit it to 8 and toggle enabled before saving required checks.
    await expect(card.getByTestId('mq-build-concurrency')).toHaveValue('5');
    await card.getByTestId('mq-build-concurrency').fill('8');
    await card.getByTestId('mq-enabled-checkbox').check();

    // Configure required checks in the single unified Required Checks card above -> queue card mirrors them live and preserves its unsaved draft!
    await reqCard.locator('input[data-check-key="status:Gate / Merge"]').check();
    await reqCard.locator('input[data-check-key="check:unit"]').check();
    await reqCard.getByTestId('required-checks-save-btn').click();
    await expect(reqCard).toContainText('已保存 2 项手动必需检查');
    await expect(card.getByTestId('mq-selected-checks')).toContainText('Gate / Merge');
    await expect(card.getByTestId('mq-selected-checks')).toContainText('unit');
    await expect(card.getByTestId('mq-build-concurrency')).toHaveValue('8');

    // Attempt forbidden merge method (rebase) -> backend rejects clearly.
    await card.getByTestId('mq-merge-method').selectOption('rebase');
    await card.getByTestId('mq-save-btn').click();
    await expect(card.getByTestId('mq-error')).toContainText('未启用 rebase 合入方式');

    // Select allowed squash method -> save succeeds with concurrency=8 and preserves required checks.
    await card.getByTestId('mq-merge-method').selectOption('squash');
    await card.getByTestId('mq-save-btn').click();
    await expect(card.getByTestId('mq-flash')).toContainText('已保存并启用 main 平台合并队列（并发验证数 8）');
    await expect(card).toContainText('已启用 · 并发 8');
    await expect(card.getByTestId('mq-selected-checks')).toContainText('Gate / Merge');
    await expect(card.getByTestId('mq-selected-checks')).toContainText('unit');

    // Adding a third required check and then saving an unrelated timeout change in the queue card must preserve all 3 checks!
    await reqCard.getByTestId('required-checks-custom-input').fill('check:security');
    await reqCard.getByTestId('required-checks-add-btn').click();
    await reqCard.getByTestId('required-checks-save-btn').click();
    await expect(card.getByTestId('mq-selected-checks')).toContainText('security');
    await card.getByTestId('mq-timeout-minutes').fill('45');
    await card.getByTestId('mq-save-btn').click();
    await expect(card.getByTestId('mq-flash')).toContainText('已保存并启用 main 平台合并队列');
    await expect(card.getByTestId('mq-selected-checks')).toContainText('Gate / Merge');
    await expect(card.getByTestId('mq-selected-checks')).toContainText('unit');
    await expect(card.getByTestId('mq-selected-checks')).toContainText('security');

    // Seed active queue entries (including Fork maintainer-approved PR) + paused state + recent removed entry.
    const enq1 = await enqueuePlatformQueueEntry(f.h.store, {
      repositoryId: '101',
      baseBranch: 'main',
      prNumber: 71,
      prTitle: 'Add squash tree-hash verification',
      prUrl: 'https://github.invalid/fixture/project-101/pull/71',
      isFork: false,
      lockedHeadSha: 'a'.repeat(40),
      enqueuedBy: 'user:admin',
      enqueuedSource: 'console',
    });
    expect(enq1.ok).toBe(true);
    if (enq1.ok) {
      await updateQueueEntry(f.h.store, enq1.entry.id, '101', 'main', { state: 'verifying' });
    }
    const enq1b = await enqueuePlatformQueueEntry(f.h.store, {
      repositoryId: '101',
      baseBranch: 'main',
      prNumber: 715,
      prTitle: 'Speculative stacked PR already green',
      prUrl: 'https://github.invalid/fixture/project-101/pull/715',
      isFork: false,
      lockedHeadSha: 'e'.repeat(40),
      enqueuedBy: 'user:admin',
      enqueuedSource: 'api',
    });
    expect(enq1b.ok).toBe(true);
    if (enq1.ok && enq1b.ok) {
      await updateQueueEntry(f.h.store, enq1b.entry.id, '101', 'main', {
        state: 'verifying',
        speculativeParentEntryId: enq1.entry.id,
        checksPassed: true,
      });
    }
    const enq2 = await enqueuePlatformQueueEntry(f.h.store, {
      repositoryId: '101',
      baseBranch: 'main',
      prNumber: 72,
      prTitle: 'External contributor fix from fork',
      prUrl: 'https://github.invalid/fixture/project-101/pull/72',
      isFork: true,
      forkApprovedBy: 'github_review:501:maintainer',
      lockedHeadSha: 'b'.repeat(40),
      enqueuedBy: 'github_comment:alice',
      enqueuedSource: 'github_write',
      mergeRequestRef: 'github_comment:55',
    });
    expect(enq2.ok).toBe(true);
    const enq2b = await enqueuePlatformQueueEntry(f.h.store, {
      repositoryId: '101',
      baseBranch: 'main',
      prNumber: 73,
      prTitle: 'Bot repaired PR re-enqueued',
      prUrl: 'https://github.invalid/fixture/project-101/pull/73',
      isFork: false,
      lockedHeadSha: 'd'.repeat(40),
      enqueuedBy: 'bot_repair',
      enqueuedSource: 'github_write',
      mergeRequestRef: 'bot_repair_reenqueue:e0',
    });
    expect(enq2b.ok).toBe(true);
    const enq3 = await enqueuePlatformQueueEntry(f.h.store, {
      repositoryId: '101',
      baseBranch: 'main',
      prNumber: 70,
      prTitle: 'Broken combination PR',
      prUrl: 'https://github.invalid/fixture/project-101/pull/70',
      isFork: false,
      lockedHeadSha: 'c'.repeat(40),
      enqueuedBy: 'github_write',
      enqueuedSource: 'github_write',
    });
    expect(enq3.ok).toBe(true);
    if (enq3.ok) {
      await updateQueueEntry(f.h.store, enq3.entry.id, '101', 'main', {
        state: 'removed',
        failureCode: 'required_checks_failed',
        failureReason: '必需检查未通过：Gate / Merge（failure），PR #70 已移出合并队列。',
        finished: true,
      });
    }
    await pauseMergeQueue(f.h.store, '101', 'main', '合入后树哈希不一致：已自动暂停队列等待维护者核查。', 'system');

    await card.getByTestId('mq-refresh-btn').click();
    await expect(card.getByTestId('mq-paused-banner')).toContainText('合入后树哈希不一致');
    await expect(card.getByTestId('mq-entry-71')).toBeVisible();
    await expect(card.getByTestId('mq-entry-72')).toContainText('Fork · 维护者已放行');

    // Expand recent history fold and verify reason is rendered clearly.
    await card.getByTestId('mq-recent-fold').locator('summary').click();
    await expect(card.getByTestId('mq-recent-fold')).toContainText('Gate / Merge（failure）');

    // Check zero horizontal overflow across Desktop (1920), Laptop (1440), and Mobile (390).
    for (const [width, height] of [[1920, 1080], [1440, 900], [390, 844]]) {
      await page.setViewportSize({ width, height });
      await page.evaluate(() => scrollTo(0, 0));
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    }

    // Resume queue from paused alert banner, reorder queued entries (#73 -> top ahead of #72), and test manual pause!
    await card.getByTestId('mq-resume-btn').click();
    await expect(card.getByTestId('mq-paused-banner')).toHaveCount(0);
    await expect(card.getByTestId('mq-flash')).toContainText('已恢复 main 合并队列');
    await expect(card.getByTestId('mq-pause-btn')).toBeVisible();
    await expect(card.getByTestId('mq-entry-72')).toContainText('GitHub 评论入队');
    await expect(card.getByTestId('mq-entry-73')).toContainText('Bot 修复重入队');
    await expect(card.getByTestId('mq-entry-715')).toContainText('检查已通过 · 待合入');
    await expect(card.getByTestId('mq-entry-715')).toContainText('并行叠加验证');

    // Reorder #73 to top of queued slice (right behind verifying #71 and #715) and verify DOM order updates.
    await card.getByTestId('mq-reorder-top-73').click();
    await expect(card.getByTestId('mq-flash')).toContainText('已调整 PR #73 排队顺序');
    const orderedIds = await card.getByTestId('mq-active-list').locator(':scope > li').evaluateAll(els => els.map(el => el.dataset.testid));
    expect(orderedIds).toEqual(['mq-entry-71', 'mq-entry-715', 'mq-entry-73', 'mq-entry-72']);

    // Manual pause button pauses queue cleanly.
    await card.getByTestId('mq-pause-btn').click();
    await expect(card.getByTestId('mq-paused-banner')).toBeVisible();
    await expect(card.getByTestId('mq-flash')).toContainText('已暂停 main 合并队列');
    expect(errors).toEqual([]);
  } finally {
    await f.close();
  }
});
