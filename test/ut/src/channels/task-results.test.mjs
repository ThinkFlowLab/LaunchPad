import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openStore, pgPlan, seed } from '../../../fixtures/store.mjs';
import { summarizeTaskTitle, formatTaskTitle } from '../../../../dist/tasks/summary.js';
import {
  buildServiceTaskCallbackRequest,
  extractTaskDeliveryLinks,
  formatTaskResultCardText,
  isNonRetryableAssistantError,
} from '../../../../dist/channels/task-results.js';
import { HttpError } from '../../../../dist/core/security.js';
import { TaskError } from '../../../../dist/agent/common.js';
import { copyGet } from '../../../fixtures/identity-copies.mjs';

async function makeStore(t) {
  const dir = mkdtempSync(join(tmpdir(), 'bot-ut-task-results-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const store = await openStore(join(dir, 'control.sqlite'), Buffer.alloc(32, 1));
  t.after(() => store.close());
    await seed(store, "INSERT INTO accounts(id,type,name,app_id,credentials,created_at) VALUES('acc-1','github_app','fixture','1','{}','2026-01-01T00:00:00Z')",
  );
  await seed(store, "INSERT INTO repositories(id,account_id,full_name,owner_id) VALUES('101','acc-1','openJiuwen-ai/sciencediscovery','10')",
  );
  return store;
}

test('summarizeTaskTitle and formatTaskTitle prevent dangling quotes, brackets, words, and surrogates (#1544)', () => {
  // Short title stays intact.
  assert.equal(summarizeTaskTitle('修复卡片链接', 160), '修复卡片链接');

  // Exact regression shape from #1544: long Chinese prompt (> 160 chars) truncated right inside 「我要...
  const longPrompt =
    '请在 openJiuwen-ai/sciencediscovery#1827 中修复飞书群派发项目任务完成后直接砸英文总结且未提取 PR 链接的问题，同时补充多轮更新区分、权限校验与降级卡片支持，并保持与既有私聊回执和定时任务回调模式完全一致，还要核对历史任务记录、并发串行与幂等状态机，确保重启后不会重复发送；「我要把这里的逻辑重构并补齐全部测试」';
  assert.ok(longPrompt.length > 160, `fixture length must exceed 160, got ${longPrompt.length}`);
  assert.ok(longPrompt.slice(0, 160).includes('「'), '160-char hard cut must land inside opening quote');
  const summarized = summarizeTaskTitle(longPrompt, 160);
  assert.ok(summarized.length <= 160, `expected <= 160, got ${summarized.length}`);
  assert.ok(summarized.endsWith('…'), summarized);
  assert.ok(!summarized.includes('「我要'), `must not keep dangling quote fragment: ${summarized}`);
  assert.equal((summarized.match(/「/g) ?? []).length, (summarized.match(/」/g) ?? []).length);

  // Legacy already-hard-truncated 160-char summary stored in DB before this fix.
  const legacyHardCut = longPrompt.slice(0, 160);
  assert.ok(legacyHardCut.includes('「'), 'fixture must reproduce dangling quote at 160-char boundary');
  const repaired160 = formatTaskTitle(legacyHardCut, 160);
  assert.ok(repaired160.endsWith('…'), repaired160);
  assert.ok(!repaired160.includes('「我要'), repaired160);
  assert.equal((repaired160.match(/「/g) ?? []).length, (repaired160.match(/」/g) ?? []).length);

  // Title starting with an opening quote closes cleanly instead of collapsing to empty.
  const leadingQuoted = '「' + '这是一段非常长且以左书名引号开头的项目需求描述内容'.repeat(10) + '」';
  const closedLeading = summarizeTaskTitle(leadingQuoted, 80);
  assert.ok(closedLeading.length <= 80, `length=${closedLeading.length}`);
  assert.ok(closedLeading.startsWith('「') && closedLeading.endsWith('…」'), closedLeading);

  // Never splits an ASCII identifier mid-word when a nearby boundary exists.
  const asciiLong = 'Please investigate deployment failure in openJiuwen-ai/sciencediscovery repository pipeline configuration details and verify';
  const asciiCut = summarizeTaskTitle(asciiLong, 64);
  assert.ok(asciiCut.length <= 64);
  assert.ok(asciiCut.endsWith('…'));
  assert.ok(!asciiCut.includes('sciencediscov…'), asciiCut);

  // Never splits a UTF-16 surrogate pair (emoji).
  const emojiText = 'a'.repeat(18) + '🚀'.repeat(10);
  const emojiCut = summarizeTaskTitle(emojiText, 21);
  assert.ok(emojiCut.length <= 21);
  assert.ok(!/[\uD800-\uDBFF]$/.test(emojiCut.slice(0, -1)), 'must not leave lone high surrogate');
});

test('extractTaskDeliveryLinks resolves PR & Issue URLs across generic task.request, github_writes, bot_pull_requests, and legacy fields', async t => {
  const store = await makeStore(t);
  const now = '2026-12-03T12:00:00Z';

  // Case 1: generic task.request with NO top-level pr_url; PR created via github_writes + Issue target in input.
  await seed(store, `INSERT INTO tasks(id,repository_id,kind,status,summary,object_number,input,result,created_at,updated_at)
     VALUES('t-generic','101','task.request','completed','修复 #1827',1827,?,?,?,?)`,
    JSON.stringify({ target: { type: 'issue', number: 1827 } }),
    JSON.stringify({
      summary: 'Implemented fix and verified all tests.',
      artifacts: [{ path: 'src/fix.ts', description: 'See https://github.com/openJiuwen-ai/sciencediscovery/pull/1828' }],
      evidence: [],
      unknowns: [],
      delivery: 'pull_request',
    }),
    now,
    now,
  );
  await seed(store, `INSERT INTO github_writes(id,scope,key,repository_id,actor,method,path,request_digest,state,status,html_url,response,error,created_at,updated_at,marker)
     VALUES('w1','task:t-generic','open-pr','101','{}','POST','/pulls','h1','sent',201,
       'https://github.com/openJiuwen-ai/sciencediscovery/pull/1828',
       '{"number":1828,"title":"Fix #1827","state":"open","html_url":"https://github.com/openJiuwen-ai/sciencediscovery/pull/1828"}',
       NULL,?,?,'')`, now, now);
  // Comment write on round 2 must deduplicate onto canonical PR #1828 URL (no #issuecomment fragment duplicate).
  await seed(store, `INSERT INTO github_writes(id,scope,key,repository_id,actor,method,path,request_digest,state,status,html_url,response,error,created_at,updated_at,marker)
     VALUES('w2','task:t-generic:round:2','pr-comment','101','{}','POST','/issues/1828/comments','h2','sent',201,
       'https://github.com/openJiuwen-ai/sciencediscovery/pull/1828#issuecomment-999',
       '{"html_url":"https://github.com/openJiuwen-ai/sciencediscovery/pull/1828#issuecomment-999"}',
       NULL,?,?,'')`, now, now);

  const genericTask = copyGet(store, "SELECT * FROM tasks WHERE id='t-generic'");
  const links = await extractTaskDeliveryLinks(store, genericTask);
  assert.equal(links.pull_requests.length, 1);
  assert.equal(links.primary_pr?.number, 1828);
  assert.equal(links.primary_pr?.url, 'https://github.com/openJiuwen-ai/sciencediscovery/pull/1828');
  assert.equal(links.issues.length, 1);
  assert.equal(links.primary_issue?.number, 1827);
  assert.equal(links.primary_issue?.url, 'https://github.com/openJiuwen-ai/sciencediscovery/issues/1827');

  // Case 2: custom host in result.delivery object + ignores raw GitHub REST API /repos/.../pulls/... URLs.
  await seed(store, `INSERT INTO tasks(id,repository_id,kind,status,summary,result,created_at,updated_at)
     VALUES('t-delivery','101','task.request','pr_opened','自定义交付',?,?,?)`,
    JSON.stringify({
      summary: 'Delivered via object delivery',
      delivery: {
        pull_request: { number: 42, html_url: 'https://ghe.example.test/openJiuwen-ai/sciencediscovery/pull/42', title: 'Custom PR' },
        issue_url: 'https://ghe.example.test/openJiuwen-ai/sciencediscovery/issues/99',
      },
    }),
    now,
    now,
  );
  await seed(store, `INSERT INTO github_effects(id,task_id,kind,request,state,response,marker)
     VALUES('eff-1','t-delivery','issue','{}','sent',
       '{"pull_request_url":"https://api.github.com/repos/openJiuwen-ai/sciencediscovery/pulls/42"}','')`,
  );
  const deliveryLinks = await extractTaskDeliveryLinks(store, copyGet(store, "SELECT * FROM tasks WHERE id='t-delivery'"));
  assert.equal(deliveryLinks.primary_pr?.url, 'https://ghe.example.test/openJiuwen-ai/sciencediscovery/pull/42');
  assert.equal(deliveryLinks.primary_pr?.number, 42);
  assert.equal(deliveryLinks.primary_issue?.url, 'https://ghe.example.test/openJiuwen-ai/sciencediscovery/issues/99');
  assert.ok(deliveryLinks.pull_requests.every(p => new URL(p.url).host !== 'api.github.com'));

  // Case 3: bot_pull_requests + bot_pr_states fallback when result JSON has no URL at all.
  await seed(store, `INSERT INTO tasks(id,repository_id,kind,status,summary,result,created_at,updated_at)
     VALUES('t-botpr','101','task.request','pr_opened','通过 bot_pull_requests 关联',?,?,?)`,
    JSON.stringify({ summary: 'Updated branch and PR.' }),
    now,
    now,
  );
  await seed(store, `INSERT INTO bot_pull_requests(repository_id,number,pr_id,author_id,head_repository_id,branch,sha,source_task_id,revisions)
     VALUES('101',77,'pr-77','bot','101','bot/task-77','aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa','t-botpr',1)`);
  await seed(store, `INSERT INTO bot_pr_states(repository_id,number,title,state,draft,html_url,updated_at)
     VALUES('101',77,'Bot PR #77','open',0,'https://ghe.example.test/openJiuwen-ai/sciencediscovery/pull/77',?)`, now);
  const botPrLinks = await extractTaskDeliveryLinks(store, copyGet(store, "SELECT * FROM tasks WHERE id='t-botpr'"));
  assert.equal(botPrLinks.primary_pr?.number, 77);
  assert.equal(botPrLinks.primary_pr?.url, 'https://ghe.example.test/openJiuwen-ai/sciencediscovery/pull/77');

  // The PostgreSQL ledger can use its scope index for both the task and round receipts.
  const writePlan = await pgPlan(store, `SELECT method,path,html_url,response FROM github_writes
    WHERE state='sent' AND (scope=$1 OR (scope>=$2 AND scope<$3)) ORDER BY scope<>$1,seq`);
  const resultTaskPlan = await pgPlan(store, 'SELECT count(*) FROM channel_task_results WHERE task_id=$1 AND id<$2');
  assert.match(writePlan, /github_writes_key/);
  assert.match(resultTaskPlan, /channel_task_result_task/);
});

test('formatTaskResultCardText renders clean title, concise bounded summary, and extracted PR/Issue links', async t => {
  const store = await makeStore(t);
  const now = '2026-12-03T12:00:00Z';
  const hugeEnglishLog = 'Step 1 acceptance verification log line. '.repeat(40);
  const badLegacyTitle = (
    '请在 openJiuwen-ai/sciencediscovery#1827 中修复飞书群派发项目任务完成后直接砸英文总结且未提取 PR 链接的问题，同时补充多轮更新区分、权限校验与降级卡片支持，并保持与既有私聊回执和定时任务回调模式完全一致，还要核对历史任务记录、并发串行与幂等状态机，确保重启后不会重复发送；「我要把这里改掉'
  ).slice(0, 160);
  assert.equal(badLegacyTitle.length, 160);
  assert.ok(badLegacyTitle.includes('「我要'));
  await seed(store, `INSERT INTO tasks(id,repository_id,kind,status,summary,result,error_code,created_at,updated_at)
     VALUES('t-card','101','task.request','pr_opened',?,?,NULL,?,?)`,
    badLegacyTitle,
    JSON.stringify({ summary: hugeEnglishLog, delivery: { pr_url: 'https://github.com/openJiuwen-ai/sciencediscovery/pull/1828', issue_url: 'https://github.com/openJiuwen-ai/sciencediscovery/issues/1827' } }),
    now,
    now,
  );
  const card = await formatTaskResultCardText(store, copyGet(store, "SELECT * FROM tasks WHERE id='t-card'"), { concise: true });
  assert.ok(!card.title.includes('「我要'), card.title);
  assert.match(card.text, /openJiuwen-ai\/sciencediscovery 的任务「.+」已提交 PR/);
  assert.match(card.text, /PR：https:\/\/github\.com\/openJiuwen-ai\/sciencediscovery\/pull\/1828/);
  assert.match(card.text, /Issue：https:\/\/github\.com\/openJiuwen-ai\/sciencediscovery\/issues\/1827/);
  assert.ok(card.text.length < hugeEnglishLog.length, 'concise fallback card must bound long raw summaries');

  const callback = await buildServiceTaskCallbackRequest({
    store,
    task: copyGet(store, "SELECT * FROM tasks WHERE id='t-card'"),
    origin: 'https://bot.example.test',
    previousReports: 0,
    previousPostedReports: 0,
    sourceRef: null,
  });
  assert.equal(callback.payload.status, 'pr_opened');
  assert.equal('status_label' in callback.payload, false);
  assert.equal(callback.payload.console_url, 'https://bot.example.test/#/tasks/t-card');
  assert.equal(callback.payload.delivery.pull_requests[0]?.url, 'https://github.com/openJiuwen-ai/sciencediscovery/pull/1828');
});

test('isNonRetryableAssistantError distinguishes permanent model/config/budget errors from transient faults', () => {
  assert.equal(isNonRetryableAssistantError(new TaskError('channel_service_model_not_configured', 'waiting_configuration')), true);
  assert.equal(isNonRetryableAssistantError(new TaskError('provider_credential_unavailable', 'waiting_configuration')), true);
  assert.equal(isNonRetryableAssistantError(new TaskError('model_url_insecure', 'waiting_configuration')), true);
  assert.equal(isNonRetryableAssistantError(new TaskError('model_authentication_failed', 'waiting_configuration')), true);
  assert.equal(isNonRetryableAssistantError(new TaskError('model_http_401', 'failed')), true);
  assert.equal(isNonRetryableAssistantError(new TaskError('stage_budget_exhausted', 'failed')), true);
  assert.equal(isNonRetryableAssistantError(new HttpError(400, 'invalid_request')), true);

  assert.equal(isNonRetryableAssistantError(new TaskError('model_http_503', 'retry_wait')), false);
  assert.equal(isNonRetryableAssistantError(new TaskError('model_http_429', 'retry_wait')), false);
  assert.equal(isNonRetryableAssistantError(new TaskError('model_unavailable', 'retry_wait')), false);
  assert.equal(isNonRetryableAssistantError(new HttpError(502, 'conversation_reply_invalid')), false);
  assert.equal(isNonRetryableAssistantError(new HttpError(409, 'conversation_source_changed')), false);
});
