import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { channelFixture, boundGroup, repositoryAssistant, envelope, post, until } from '../../../fixtures/channel-fixture.mjs';
import { replyChatCompletion } from '../../../fixtures/openai-sse.mjs';
import {
  ChannelTopicSummarizer,
  MAX_TOPIC_OUTPUT_TOKENS,
  MAX_TOPIC_RETRY_OUTPUT_TOKENS,
  TOPIC_SUMMARY_BASE_BACKOFF_MS,
  TOPIC_SUMMARY_MAX_BACKOFF_MS,
  queryTopicSummaries,
  recentTopicSummaryIndex,
} from '../../../../dist/channels/topic-summaries.js';
import { modelCatalog, saveModelMetadata } from '../../../../dist/models/catalog.js';
import { clearOutputTokenCapCache } from '../../../../dist/models/output-limit.js';
import { MemoryConsolidationService } from '../../../../dist/memory/consolidation-engine.js';
import { AssistantComputerService } from '../../../../dist/service-roles/assistant-computers.js';
import { safeShutdown } from '../../../../dist/maintenance/safe-shutdown.js';

import { seed } from '../../../fixtures/store.mjs';
import { channelAll, channelGet } from '../../../../dist/channels/repo.js';
const sayJson = (res, payload) => replyChatCompletion(res, { role: 'assistant', content: JSON.stringify(payload) }, { stream: true, usage: { prompt_tokens: 40, completion_tokens: 20 } });
const sayRawSse = (res, { content = '', reasoning = '', finishReason = 'stop', usage = { prompt_tokens: 40, completion_tokens: 20 } } = {}) => {
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  const delta = { role: 'assistant' };
  if (reasoning) delta.reasoning_content = reasoning;
  if (content !== undefined) delta.content = content;
  res.write(`data: ${JSON.stringify({ id: 'chatcmpl-fixture', object: 'chat.completion.chunk', model: 'fixture', choices: [{ index: 0, delta, finish_reason: null }] })}\n\n`);
  res.write(`data: ${JSON.stringify({ id: 'chatcmpl-fixture', object: 'chat.completion.chunk', model: 'fixture', choices: [{ index: 0, delta: {}, finish_reason: finishReason }], usage })}\n\n`);
  res.end('data: [DONE]\n\n');
};
const seedMsg = async (service, chat, id, createdAt, content, overrides = {}) => await service.ledger.merge(chat, {
  message_id: id,
  sender_id: overrides.sender_id ?? 'ou_alice',
  sender_tenant: overrides.sender_tenant ?? 'actor-tenant',
  sender_type: overrides.sender_type ?? 'user',
  message_type: overrides.message_type ?? 'text',
  created_at: createdAt,
  updated_at: overrides.updated_at ?? createdAt,
  content,
  raw_content: overrides.raw_content ?? JSON.stringify({ text: content }),
  parent_id: overrides.parent_id ?? '',
  root_id: overrides.root_id ?? '',
  thread_id: overrides.thread_id ?? '',
  deleted: overrides.deleted ?? false,
}, overrides.source ?? 'history');

test('idle 30-min trigger with no message-count fallback, multi-topic split, noise advance and multi-filter query (#1508)', async t => {
  const f = await channelFixture(t);
  await repositoryAssistant(f);
  const chat = await boundGroup(f);
  // Remove the initial quiet discovery message so we control exact timestamps cleanly.
  await seed(f.h.store, 'DELETE FROM channel_messages WHERE chat_id=?', chat.id);
  await seed(f.h.store, 'INSERT OR REPLACE INTO channel_user_names VALUES(?,?,?,?,?)', f.id, 'actor-tenant', 'ou_alice', 'Alice Chen', Date.now());
  await seed(f.h.store, 'INSERT OR REPLACE INTO channel_user_names VALUES(?,?,?,?,?)', f.id, 'actor-tenant', 'ou_bob', 'Bob Lin', Date.now());

  // Use a deterministic daytime clock (2026-06-02 14:00:00 Asia/Shanghai = 2026-06-02T06:00:00Z, outside nightly 02:00-05:00).
  let now = Date.parse('2026-06-02T06:00:00Z');
  const summarizer = new ChannelTopicSummarizer(f.h.store, f.service.ledger, f.service.serviceBindings, f.service.members, {
    clock: () => now,
  });
  t.after(async () => { summarizer.close(); await summarizer.drain(); });

  // Seed 130 recent messages within the last 10 minutes: must NOT trigger early (no message-count fallback!).
  await f.h.store.pg.transaction(async () => {
    for (let i = 0; i < 130; i++) {
      await seedMsg(f.service, chat, 'burst-' + String(i).padStart(3, '0'), now - 10 * 60_000 + i * 4000, 'Active chat msg ' + i);
    }
  });
  let modelCalls = 0;
  f.modelState.respond = async (_body, res) => { modelCalls++; return sayJson(res, { topics: [] }); };
  const earlyTick = await summarizer.tick(now);
  await summarizer.drain();
  assert.equal(earlyTick.launched, 0, 'must not trigger before 30 minutes of idle regardless of message count');
  assert.equal(modelCalls, 0);

  // Replace with two interleaved topics from Day 1 and Day 2, now idle >= 30 minutes.
  await seed(f.h.store, 'DELETE FROM channel_messages WHERE chat_id=?', chat.id);
  const tDay1A = Date.parse('2026-06-01T02:00:00Z'); // 2026-06-01 10:00 CST
  const tDay1B = Date.parse('2026-06-01T02:05:00Z');
  const tDay2A = Date.parse('2026-06-02T04:00:00Z'); // 2026-06-02 12:00 CST (2 hours before now)
  const tDay2B = Date.parse('2026-06-02T04:10:00Z');
  await seedMsg(f.service, chat, 'om_a1', tDay1A, 'We should migrate CI runners to arm64.', { sender_id: 'ou_alice' });
  await seedMsg(f.service, chat, 'om_b1', tDay1B, 'Also the billing dashboard query is slow.', { sender_id: 'ou_bob' });
  await seedMsg(f.service, chat, 'om_a2', tDay2A, 'Agreed: start arm64 migration next Monday.', { sender_id: 'ou_bob' });
  await seedMsg(f.service, chat, 'om_b2', tDay2B, 'Added SQLite index for billing dashboard.', { sender_id: 'ou_alice' });

  f.modelState.respond = async (_body, res) => {
    modelCalls++;
    return sayJson(res, {
      topics: [
        {
          title: 'CI Runner ARM64 Migration',
          summary: 'Team decided to migrate CI runners to arm64 starting next Monday.',
          key_points: ['arm64 cuts build cost'],
          decisions: ['Start migration next Monday'],
          open_questions: ['Verify docker image cache'],
          message_ids: ['om_a1', 'om_a2', 'fake-invented-id'],
        },
        {
          title: 'Billing Dashboard Slowness',
          summary: 'Bob flagged slow billing dashboard queries; Alice added a SQLite index.',
          key_points: ['Missing index caused table scan'],
          decisions: ['Deploy SQLite index fix'],
          open_questions: [],
          message_ids: ['om_b1', 'om_b2'],
        },
      ],
    });
  };

  const idleTick = await summarizer.tick(now);
  assert.equal(idleTick.launched, 1);
  await summarizer.drain();
  assert.equal(modelCalls, 1);

  const fence = (await f.service.serviceBindings.fence(chat.id));
  const namer = (await f.service.members.namer(chat));
  const all = (await queryTopicSummaries(f.h.store, chat.id, {}, { fence, namer }));
  assert.equal(all.state, 'available');
  assert.equal(all.topics.length, 2);
  // Newest end_time first: Billing (tDay2B) then ARM64 (tDay2A).
  assert.equal(all.topics[0].title, 'Billing Dashboard Slowness');
  assert.equal(all.topics[0].first_message_id, 'om_b1');
  assert.equal(all.topics[0].last_message_id, 'om_b2');
  assert.equal(all.topics[0].start_time, tDay1B);
  assert.equal(all.topics[0].end_time, tDay2B);
  assert.equal(all.topics[0].topic_date, '2026-06-01');
  assert.equal(all.topics[1].title, 'CI Runner ARM64 Migration');
  assert.equal(all.topics[1].message_count, 2, 'invented message_id must be ignored by authoritative control-plane anchoring');
  assert.ok(all.topics[1].participants.some(p => p.id === 'ou_alice' && p.name === 'Alice Chen'));

  // Filter by keyword, participant (display name & open_id), YYYY-MM-DD, ISO-8601, epoch ms, and cursor pagination.
  assert.equal((await queryTopicSummaries(f.h.store, chat.id, { keyword: 'arm64' }, { fence, namer })).topics.length, 1);
  assert.equal((await queryTopicSummaries(f.h.store, chat.id, { keyword: 'verify docker' }, { fence, namer })).topics.length, 1);
  assert.equal((await queryTopicSummaries(f.h.store, chat.id, { participant: 'Alice' }, { fence, namer })).topics.length, 2);
  assert.equal((await queryTopicSummaries(f.h.store, chat.id, { participant: 'ou_bob' }, { fence, namer })).topics.length, 2);
  assert.equal((await queryTopicSummaries(f.h.store, chat.id, { from: '2026-06-02', to: '2026-06-02' }, { fence, namer })).topics.length, 2);
  assert.equal((await queryTopicSummaries(f.h.store, chat.id, { from: '2026-05-01', to: '2026-05-31' }, { fence, namer })).topics.length, 0);
  assert.equal((await queryTopicSummaries(f.h.store, chat.id, { from: new Date(tDay2B).toISOString() }, { fence, namer })).topics.length, 1);
  assert.equal((await queryTopicSummaries(f.h.store, chat.id, { from: tDay2B, to: tDay2B }, { fence, namer })).topics.length, 1);

  const page1 = (await queryTopicSummaries(f.h.store, chat.id, { limit: 1 }, { fence, namer }));
  assert.equal(page1.topics.length, 1);
  assert.equal(page1.has_more, true);
  assert.ok(page1.next_cursor);
  const page2 = (await queryTopicSummaries(f.h.store, chat.id, { limit: 1, cursor: page1.next_cursor }, { fence, namer }));
  assert.equal(page2.topics.length, 1);
  assert.equal(page2.has_more, false);
  assert.notEqual(page1.topics[0].id, page2.topics[0].id);

  // Invalid bounds or tampered cursor fail cleanly with 400 invalid_pagination.
  await assert.rejects(async () => queryTopicSummaries(f.h.store, chat.id, { from: '2026-02-31' }, { fence }), { code: 'invalid_pagination' });
  await assert.rejects(async () => queryTopicSummaries(f.h.store, chat.id, { from: tDay2B, to: tDay1A }, { fence }), { code: 'invalid_pagination' });
  await assert.rejects(async () => queryTopicSummaries(f.h.store, chat.id, { cursor: 'not-valid' }, { fence }), { code: 'invalid_pagination' });

  // Noise-only follow-up window returning topics:[] advances covered_time and does not re-trigger.
  const tNoise = now + 60_000;
  await seedMsg(f.service, chat, 'om_noise', tNoise, 'ok +1');
  now = tNoise + 31 * 60_000;
  f.modelState.respond = async (_body, res) => { modelCalls++; return sayJson(res, { topics: [] }); };
  assert.equal((await summarizer.tick(now)).launched, 1);
  await summarizer.drain();
  assert.equal(modelCalls, 2);
  assert.equal((await channelGet(f.h.store, 'SELECT covered_message_id FROM channel_topic_summary_state WHERE chat_id=?', chat.id)).covered_message_id, 'om_noise');
  assert.equal((await summarizer.tick(now + 60_000)).launched, 0, 'noise window watermark advanced; must not retry infinitely');
});

test('recalled shard withholds stale text and prevents search oracle until refreshed; sibling clean windows remain untouched (#1508)', async t => {
  const f = await channelFixture(t);
  await repositoryAssistant(f);
  const chat = await boundGroup(f);
  await seed(f.h.store, 'DELETE FROM channel_messages WHERE chat_id=?', chat.id);

  let now = Date.parse('2026-06-02T06:00:00Z');
  const summarizer = new ChannelTopicSummarizer(f.h.store, f.service.ledger, f.service.serviceBindings, f.service.members, { clock: () => now });
  t.after(async () => { summarizer.close(); await summarizer.drain(); });

  const t1 = now - 4 * 3600_000;
  await seedMsg(f.service, chat, 'w1_m1', t1, 'Sensitive secret-zebra project plan', { sender_id: 'ou_alice' });
  await seedMsg(f.service, chat, 'w1_m2', t1 + 1000, 'Follow-up on deployment window', { sender_id: 'ou_bob' });
  f.modelState.respond = async (_body, res) => sayJson(res, {
    topics: [{ title: 'Zebra Plan', summary: 'Alice discussed secret-zebra project plan and deployment window.', key_points: ['secret-zebra'], decisions: [], open_questions: [], message_ids: ['w1_m1', 'w1_m2'] }],
  });
  await summarizer.tick(now);
  await summarizer.drain();

  // Add second independent window later.
  const t2 = now - 2 * 3600_000;
  await seedMsg(f.service, chat, 'w2_m1', t2, 'Unrelated frontend typography update', { sender_id: 'ou_bob' });
  f.modelState.respond = async (_body, res) => sayJson(res, {
    topics: [{ title: 'Frontend Typography', summary: 'Bob updated frontend typography tokens.', key_points: [], decisions: [], open_questions: [], message_ids: ['w2_m1'] }],
  });
  await summarizer.tick(now);
  await summarizer.drain();

  const fence = (await f.service.serviceBindings.fence(chat.id));
  const beforeRows = (await channelAll(f.h.store, 'SELECT id,window_id,updated_at FROM channel_topic_summaries WHERE chat_id=? ORDER BY start_time ASC', chat.id));
  assert.equal(beforeRows.length, 2);
  const [win1Row, win2Row] = beforeRows;

  // Recall w1_m1: marks ONLY Window 1 dirty with refresh_reason='recalled'.
  await seedMsg(f.service, chat, 'w1_m1', t1, '', { deleted: true, updated_at: now, raw_content: '', source: 'live' });
  assert.deepEqual({ ...(await channelGet(f.h.store, 'SELECT needs_refresh,refresh_reason FROM channel_topic_summaries WHERE id=?', win1Row.id)) }, { needs_refresh: 1, refresh_reason: 'recalled' });
  assert.deepEqual({ ...(await channelGet(f.h.store, 'SELECT needs_refresh,refresh_reason FROM channel_topic_summaries WHERE id=?', win2Row.id)) }, { needs_refresh: 0, refresh_reason: null });

  // Before background refresh: stale text is withheld AND keyword/participant filters return 0 (no search oracle!).
  const unfiltered = (await queryTopicSummaries(f.h.store, chat.id, {}, { fence }));
  assert.ok(!JSON.stringify(unfiltered).includes('secret-zebra'), 'withheld shard must never leak recalled prose');
  assert.equal(unfiltered.topics.find(item => item.id === win1Row.id).withheld, true);
  assert.equal(unfiltered.topics.find(item => item.id === win2Row.id).title, 'Frontend Typography');
  assert.equal((await queryTopicSummaries(f.h.store, chat.id, { keyword: 'secret-zebra' }, { fence })).topics.length, 0);
  assert.equal((await queryTopicSummaries(f.h.store, chat.id, { participant: 'ou_alice' }, { fence })).topics.length, 0);
  const coldIndex = (await recentTopicSummaryIndex(f.h.store, chat.id, fence));
  assert.equal(coldIndex.length, 1);
  assert.equal(coldIndex[0].title, 'Frontend Typography');

  // Background refresh updates ONLY Window 1 with remaining non-recalled message w1_m2; Window 2 untouched!
  let refreshCalls = 0;
  f.modelState.respond = async (body, res) => {
    refreshCalls++;
    assert.ok(!JSON.stringify(body).includes('secret-zebra'), 'recalled message must never be sent to summarizer');
    return sayJson(res, {
      topics: [{ title: 'Deployment Window', summary: 'Bob followed up on deployment window.', key_points: [], decisions: [], open_questions: [], message_ids: ['w1_m2'] }],
    });
  };
  await summarizer.tick(now);
  await summarizer.drain();
  assert.equal(refreshCalls, 1);
  const afterRows = (await channelAll(f.h.store, 'SELECT id,window_id,needs_refresh,updated_at FROM channel_topic_summaries WHERE chat_id=? ORDER BY start_time ASC', chat.id));
  assert.equal(afterRows.length, 2);
  assert.equal(afterRows[0].needs_refresh, 0);
  assert.equal(afterRows[1].id, win2Row.id, 'untouched Window 2 must remain in place');
  assert.equal(afterRows[1].updated_at, win2Row.updated_at);

  // Recall the only remaining message in Window 1 -> refresh deletes Window 1 with ZERO LLM calls!
  await seedMsg(f.service, chat, 'w1_m2', t1 + 1000, '', { deleted: true, updated_at: now + 1, raw_content: '', source: 'live' });
  refreshCalls = 0;
  await summarizer.tick(now + 1000);
  await summarizer.drain();
  assert.equal(refreshCalls, 0, 'window with all messages recalled should be deleted without calling the model');
  assert.equal((await channelGet(f.h.store, 'SELECT count(*) n FROM channel_topic_summaries WHERE chat_id=?', chat.id)).n, 1);
});

test('global concurrency cap (2), running-turn yield, safeShutdown pause, and reasoning_effort HTTP 400 fallback (#1508)', async t => {
  const f = await channelFixture(t);
  await repositoryAssistant(f);
  const chat1 = await boundGroup(f, ['101'], 'oc_conc_1');
  const chat2 = await boundGroup(f, ['101'], 'oc_conc_2');
  const chat3 = await boundGroup(f, ['101'], 'oc_conc_3');
  const chat4 = await boundGroup(f, ['101'], 'oc_conc_4');
  const now = Date.parse('2026-06-02T06:00:00Z');
  for (const [idx, c] of [chat1, chat2, chat3, chat4].entries()) {
    await seed(f.h.store, 'DELETE FROM channel_messages WHERE chat_id=?', c.id);
    await seedMsg(f.service, c, `c${idx}_m1`, now - 2 * 3600_000, `Topic for group ${idx}`);
  }
  // Mark chat4 as having an active running group turn -> must yield!
  await seed(f.h.store, `INSERT INTO channel_service_turns(id,chat_id,binding_id,binding_revision,service_role_id,source_message,fence,state,created_at,updated_at)
    VALUES('running-turn',?,'b',1,'group-assistant','src','f','running',?,?)`, chat4.id, now, now);

  // Enable reasoning capability + high max_output_tokens on the shared model to test overhead guard + 400 fallback.
  await seed(f.h.store, "INSERT OR REPLACE INTO model_catalog_overrides(model_id,mode,capabilities) VALUES(?,'manual',?)",
    f.assistantModel.id, JSON.stringify({ reasoning: true, max_output_tokens: 65536 }));

  let inFlight = 0, maxInFlight = 0, firstReasoning400Done = false;
  const seenBodies = [];
  let releaseGate;
  const gate = new Promise(resolve => { releaseGate = resolve; });
  t.after(() => releaseGate());

  f.modelState.respond = async (body, res) => {
    seenBodies.push(body);
    if (!firstReasoning400Done && body.reasoning_effort === 'low') {
      firstReasoning400Done = true;
      res.statusCode = 400;
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ error: { message: 'unsupported parameter: reasoning_effort' } }));
      return;
    }
    inFlight++;
    maxInFlight = Math.max(maxInFlight, inFlight);
    await gate;
    inFlight--;
    return sayJson(res, {
      topics: [{ title: 'Group Topic', summary: 'Summary body.', key_points: [], decisions: [], open_questions: [], message_ids: [] }],
    });
  };

  const summarizer = new ChannelTopicSummarizer(f.h.store, f.service.ledger, f.service.serviceBindings, f.service.members, {
    clock: () => now,
    maxConcurrency: 2,
  });
  t.after(async () => { summarizer.close(); await summarizer.drain(); });

  const tick1 = await summarizer.tick(now);
  assert.equal(tick1.launched, 2, 'concurrency must be capped at 2');
  await until(() => inFlight === 2);
  assert.equal(maxInFlight, 2);
  releaseGate();
  await summarizer.drain();

  // Verify reasoning_effort: 'low' was sent first with bounded max_completion_tokens === MAX_TOPIC_OUTPUT_TOKENS (< 65536), then retried cleanly without it!
  assert.ok(seenBodies.some(b => b.reasoning_effort === 'low' && b.max_completion_tokens === MAX_TOPIC_OUTPUT_TOKENS));
  assert.ok(seenBodies.some(b => b.reasoning_effort === undefined && b.max_completion_tokens === MAX_TOPIC_OUTPUT_TOKENS));

  // Second tick picks up chat3 while still skipping chat4 (running turn).
  const tick2 = await summarizer.tick(now);
  assert.equal(tick2.launched, 1);
  await summarizer.drain();
  assert.equal((await channelGet(f.h.store, 'SELECT count(*) n FROM channel_topic_summaries WHERE chat_id=?', chat4.id)).n, 0);

  // Safe shutdown pausing blocks background ticks cleanly.
  await seed(f.h.store, "UPDATE channel_service_turns SET state='completed' WHERE id='running-turn'");
  const origPausing = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(safeShutdown), 'pausing');
  Object.defineProperty(safeShutdown, 'pausing', { configurable: true, get: () => true });
  t.after(() => { if (origPausing) Object.defineProperty(safeShutdown, 'pausing', origPausing); else delete safeShutdown.pausing; });
  assert.equal((await summarizer.tick(now)).launched, 0);
});

test('nightly fallback catches up continuously active groups and runs upstream of group ~/memory/ consolidation (#1508)', async t => {
  const homesDir = mkdtempSync(join(tmpdir(), 'ts-mc-homes-'));
  t.after(() => rmSync(homesDir, { recursive: true, force: true }));
  const f = await channelFixture(t);
  await repositoryAssistant(f);
  const chat = await boundGroup(f);
  await seed(f.h.store, 'DELETE FROM channel_messages WHERE chat_id=?', chat.id);

  // 03:00 Asia/Shanghai = 2026-06-01T19:00:00Z (inside default 02:00-05:00 nightly window).
  const nightlyNow = Date.parse('2026-06-01T19:00:00Z');
  // Message sent just 5 minutes ago -> NOT idle 30 min, must still be caught up by nightly fallback!
  await seedMsg(f.service, chat, 'active_m1', nightlyNow - 5 * 60_000, 'Deploy freeze starts Friday 18:00.', { sender_id: 'ou_alice' });

  let summaryModelCalls = 0;
  f.modelState.respond = async (body, res) => {
    summaryModelCalls++;
    const payload = JSON.parse(body.messages[1].content);
    const ids = payload.messages.map(m => m.message_id);
    return sayJson(res, {
      topics: [{
        title: ids.includes('active_m2') ? 'Hotfix Exception Policy' : 'Friday Deploy Freeze',
        summary: ids.includes('active_m2') ? 'Hotfixes require two approvals during freeze.' : 'Deploy freeze starts Friday at 18:00.',
        key_points: [],
        decisions: [ids.includes('active_m2') ? 'Hotfixes need 2 approvals' : 'Freeze Friday 18:00'],
        open_questions: [],
        message_ids: ids,
      }],
    });
  };

  // Nightly tick catches up the continuously active group once for logicalDay.
  const tick1 = await f.service.topicSummaries.tick(nightlyNow);
  assert.equal(tick1.launched, 1);
  await f.service.topicSummaries.drain();
  assert.equal(summaryModelCalls, 1);
  const state1 = (await channelGet(f.h.store, 'SELECT last_trigger,last_nightly_day FROM channel_topic_summary_state WHERE chat_id=?', chat.id));
  assert.equal(state1.last_trigger, 'nightly');
  assert.equal(state1.last_nightly_day, '2026-06-02');

  // Add another fresh message (still NOT idle 30 min): same-day nightly tick does NOT re-run immediately...
  await seedMsg(f.service, chat, 'active_m2', nightlyNow - 2 * 60_000, 'Hotfixes require two approvals during freeze.', { sender_id: 'ou_bob' });
  assert.equal((await f.service.topicSummaries.tick(nightlyNow + 60_000)).launched, 0);

  // ...but MemoryConsolidationService.runGroup calls catchUpForNightly upstream so ~/memory/ consolidation reads fresh topics!
  const assistants = new AssistantComputerService(f.h.store, undefined, homesDir);
  let queriedInConsolidation = null;
  let overviewCount = 0;
  const consolidation = new MemoryConsolidationService({
    store: f.h.store,
    management: f.service.management.service,
    channels: f.service,
    assistants,
    clock: () => nightlyNow + 60_000,
    runner: async ctx => {
      const prompt = JSON.parse(ctx.prompt);
      overviewCount = prompt.overview.total_topic_summaries;
      queriedInConsolidation = await ctx.execute('read_conversation_summary', { keyword: 'Hotfix' });
      return { summary: 'Consolidated group memory using fresh topic summaries.' };
    },
  });
  t.after(() => consolidation.stop());

  await consolidation.triggerManual('group_assistant', chat.id);
  await Promise.allSettled([...consolidation.active.values()].map(e => e.promise));
  assert.equal(summaryModelCalls, 2, 'upstream catchUpForNightly must summarize active_m2 before ~/memory/ pass');
  assert.equal(overviewCount, 2);
  assert.equal(queriedInConsolidation.topics.length, 1);
  assert.equal(queriedInConsolidation.topics[0].title, 'Hotfix Exception Policy');
});

test('hard boundaries (binding disable, scope reconfigure, connector delete) purge topic summaries and state (#1508)', async t => {
  const f = await channelFixture(t);
  await repositoryAssistant(f);
  const chat = await boundGroup(f);
  const seedSummary = async () => {
    const fence = (await f.service.serviceBindings.fence(chat.id));
    const seal = f.h.store.secrets.seal({ title: 'T', summary: 'S', key_points: [], decisions: [], open_questions: [], participants: [], message_ids: ['m1'] }, 'channel-topic-summary:' + chat.id + ':s1');
    await seed(f.h.store, `INSERT OR REPLACE INTO channel_topic_summaries(id,chat_id,window_id,authorization_fence,topic_date,start_time,end_time,first_message_id,last_message_id,window_start_time,window_end_time,window_first_message_id,window_last_message_id,message_count,needs_refresh,created_at,updated_at,payload)
      VALUES('s1',?,'w1',?,'2026-06-01',10,20,'m1','m1',10,20,'m1','m1',1,0,1,1,?)`, chat.id, fence, seal);
    await seed(f.h.store, `INSERT OR REPLACE INTO channel_topic_summary_state(chat_id,authorization_fence,covered_time,covered_message_id,updated_at) VALUES(?,?,20,'m1',1)`, chat.id, fence);
  };
  const counts = async () => ({
    topics: (await channelGet(f.h.store, 'SELECT count(*) n FROM channel_topic_summaries WHERE chat_id=?', chat.id)).n,
    state: (await channelGet(f.h.store, 'SELECT count(*) n FROM channel_topic_summary_state WHERE chat_id=?', chat.id)).n,
  });

  // 1. Scope reconfigure purges summaries & state.
  await seedSummary();
  let rev = (await f.service.serviceBindings.get(chat.id)).revision;
  assert.equal((await f.admin('/api/channels/chats/' + chat.id + '/service-binding', 'PUT', {
    scope: { kind: 'repositories', repositories: ['101'] }, participation: 'all', enabled: true, expected_revision: rev,
  })).status, 200);
  assert.deepEqual((await counts()), { topics: 0, state: 0 });

  // 2. Disabling group binding purges summaries & state.
  await seedSummary();
  rev = (await f.service.serviceBindings.get(chat.id)).revision;
  assert.equal((await f.admin('/api/channels/chats/' + chat.id + '/service-binding', 'PUT', { enabled: false, expected_revision: rev })).status, 200);
  assert.deepEqual((await counts()), { topics: 0, state: 0 });

  // 3. Deleting connector purges summaries & state.
  await seedSummary();
  const connRev = (await channelGet(f.h.store, 'SELECT revision FROM channel_connectors WHERE id=?', f.id)).revision;
  assert.equal((await f.admin('/api/channels/connectors/' + f.id, 'DELETE', { expected_revision: connRev })).status, 200);
  assert.deepEqual((await counts()), { topics: 0, state: 0 });
});

test('cancelling a nightly tick run never triggers an unhandled promise rejection (#1508)', async t => {
  const f = await channelFixture(t);
  await repositoryAssistant(f);
  const chat = await boundGroup(f);
  await seed(f.h.store, 'DELETE FROM channel_messages WHERE chat_id=?', chat.id);

  const nightlyNow = Date.parse('2026-06-01T19:00:00Z');
  await seedMsg(f.service, chat, 'night_cancel_1', nightlyNow - 5 * 60_000, 'Nightly active message');

  const unhandled = [];
  const onUnhandled = reason => { unhandled.push(reason); };
  process.on('unhandledRejection', onUnhandled);
  t.after(() => process.off('unhandledRejection', onUnhandled));

  let started = false;
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  t.after(() => release());
  f.modelState.respond = async (_body, res) => {
    started = true;
    await gate;
    return sayJson(res, { topics: [] });
  };

  const summarizer = new ChannelTopicSummarizer(f.h.store, f.service.ledger, f.service.serviceBindings, f.service.members, {
    clock: () => nightlyNow,
  });
  t.after(async () => { summarizer.close(); await summarizer.drain(); });

  const tick = await summarizer.tick(nightlyNow);
  assert.equal(tick.launched, 1);
  await until(() => started);
  // Cancel while the nightly background run is in flight -> must settle cleanly with zero unhandledRejection.
  summarizer.cancelChat(chat.id);
  release();
  await summarizer.drain();
  await new Promise(resolve => setTimeout(resolve, 30));
  assert.deepEqual(unhandled, []);
});

test('backfill gap catch-up paginates >400 messages without silently dropping later messages (#1508)', async t => {
  const f = await channelFixture(t);
  await repositoryAssistant(f);
  const chat = await boundGroup(f);
  await seed(f.h.store, 'DELETE FROM channel_messages WHERE chat_id=?', chat.id);

  const now = Date.parse('2026-06-02T06:00:00Z');
  const fence = (await f.service.serviceBindings.fence(chat.id));
  const tailTime = now - 3600_000;
  // Seed already-covered tail state + one existing window at tailTime.
  await seedMsg(f.service, chat, 'tail_m', tailTime, 'Latest tail message');
  const seal = f.h.store.secrets.seal({ title: 'Tail', summary: 'Tail', key_points: [], decisions: [], open_questions: [], participants: [], message_ids: ['tail_m'] }, 'channel-topic-summary:' + chat.id + ':ts-tail');
  await seed(f.h.store, `INSERT INTO channel_topic_summaries(id,chat_id,window_id,authorization_fence,topic_date,start_time,end_time,first_message_id,last_message_id,window_start_time,window_end_time,window_first_message_id,window_last_message_id,message_count,needs_refresh,created_at,updated_at,payload)
    VALUES('ts-tail',?,'w-tail',?,'2026-06-02',?,?,'tail_m','tail_m',?,?,'tail_m','tail_m',1,0,?,?,?)`,
    chat.id, fence, tailTime, tailTime, tailTime, tailTime, now, now, seal);
  await seed(f.h.store, `INSERT INTO channel_topic_summary_state(chat_id,authorization_fence,covered_time,covered_message_id,updated_at) VALUES(?,?,?,'tail_m',?)`,
    chat.id, fence, tailTime, now);

  // Backfill 460 older messages before tailTime -> records dirty_from..dirty_to outside existing windows.
  const gapBase = tailTime - 10_000_000;
  await f.h.store.pg.transaction(async () => {
    for (let i = 0; i < 460; i++) {
      await seedMsg(f.service, chat, 'gap_' + String(i).padStart(3, '0'), gapBase + i * 1000, 'Backfilled topic message ' + i);
    }
  });
  const dirtyBefore = (await channelGet(f.h.store, 'SELECT dirty_from,dirty_to FROM channel_topic_summary_state WHERE chat_id=?', chat.id));
  assert.equal(dirtyBefore.dirty_from, gapBase);
  assert.equal(dirtyBefore.dirty_to, gapBase + 459 * 1000);

  const summarizedIds = new Set();
  f.modelState.respond = async (body, res) => {
    const payload = JSON.parse(body.messages[1].content);
    const ids = payload.messages.map(m => m.message_id);
    for (const id of ids) summarizedIds.add(id);
    return sayJson(res, {
      topics: [{ title: `Gap ${ids[0]}..${ids.at(-1)}`, summary: 'Backfill batch', key_points: [], decisions: [], open_questions: [], message_ids: ids }],
    });
  };

  const summarizer = new ChannelTopicSummarizer(f.h.store, f.service.ledger, f.service.serviceBindings, f.service.members, {
    clock: () => now,
  });
  t.after(async () => { summarizer.close(); await summarizer.drain(); });

  await summarizer.tick(now);
  await summarizer.drain();

  assert.equal(summarizedIds.size, 460, 'every backfilled message beyond 400 must be summarized without silent drop');
  assert.ok(summarizedIds.has('gap_000'));
  assert.ok(summarizedIds.has('gap_459'));
  const dirtyAfter = (await channelGet(f.h.store, 'SELECT dirty_from,dirty_to FROM channel_topic_summary_state WHERE chat_id=?', chat.id));
  assert.equal(dirtyAfter.dirty_from, null);
  assert.equal(dirtyAfter.dirty_to, null);
});

test('corrupt sealed topic summary rows are isolated per row in queryTopicSummaries and recentTopicSummaryIndex (#1508)', async t => {
  const f = await channelFixture(t);
  await repositoryAssistant(f);
  const chat = await boundGroup(f);
  const fence = (await f.service.serviceBindings.fence(chat.id));
  const now = Date.now();
  const validPayload = f.h.store.secrets.seal({
    title: 'Healthy Topic',
    summary: 'Valid summary survives alongside a corrupt sibling row.',
    key_points: ['ok'],
    decisions: [],
    open_questions: [],
    participants: [{ id: 'ou_alice', tenant: 'actor-tenant' }],
    message_ids: ['m1'],
  }, 'channel-topic-summary:' + chat.id + ':ts-good');
  await seed(f.h.store, `INSERT INTO channel_topic_summaries(id,chat_id,window_id,authorization_fence,topic_date,start_time,end_time,first_message_id,last_message_id,window_start_time,window_end_time,window_first_message_id,window_last_message_id,message_count,needs_refresh,created_at,updated_at,payload)
    VALUES('ts-bad',?,'w-bad',?,'2026-06-02',200,250,'m2','m2',200,250,'m2','m2',1,0,?,?,'not-valid-sealed-ciphertext'),
          ('ts-good',?,'w-good',?,'2026-06-01',100,150,'m1','m1',100,150,'m1','m1',1,0,?,?,?)`,
    chat.id, fence, now, now,
    chat.id, fence, now, now, validPayload);

  const queried = (await queryTopicSummaries(f.h.store, chat.id, {}, { fence }));
  assert.equal(queried.topics.length, 1);
  assert.equal(queried.topics[0].title, 'Healthy Topic');
  assert.equal(queried.coverage.skipped_corrupt, 1);

  const index = (await recentTopicSummaryIndex(f.h.store, chat.id, fence));
  assert.equal(index.length, 1);
  assert.equal(index[0].title, 'Healthy Topic');
});

test('app.uninstalled cancels in-flight topic summarization and blocks stale commit even if the app is immediately re-enabled (#1508)', async t => {
  const f = await channelFixture(t);
  await repositoryAssistant(f);
  const chat = await boundGroup(f);
  await seed(f.h.store, 'DELETE FROM channel_messages WHERE chat_id=?', chat.id);

  const now = Date.parse('2026-06-02T06:00:00Z');
  await seedMsg(f.service, chat, 'u1', now - 45 * 60_000, 'Confidential pre-uninstall discussion');

  // Verify both: (1) ChannelService.topicSummaries is cancelled directly on app.uninstalled, and
  // (2) even a summarizer whose model call finishes after uninstall+reinstall cannot commit past checkHardSync().
  let releaseServiceModel;
  const serviceGate = new Promise(r => { releaseServiceModel = r; });
  let releaseStandaloneModel;
  const standaloneGate = new Promise(r => { releaseStandaloneModel = r; });
  t.after(() => { releaseServiceModel?.(); releaseStandaloneModel?.(); });

  let calls = 0;
  f.modelState.respond = async (_body, res) => {
    calls++;
    const gate = calls === 1 ? serviceGate : standaloneGate;
    await gate;
    return sayJson(res, {
      topics: [{ title: 'Should Never Commit', summary: 'Pre-uninstall text', key_points: [], decisions: [], open_questions: [], message_ids: ['u1'] }],
    });
  };

  // Start service summarizer run and a second independent summarizer run to exercise checkHardSync() without direct abort.
  const standalone = new ChannelTopicSummarizer(f.h.store, f.service.ledger, f.service.serviceBindings, f.service.members, {
    clock: () => now,
  });
  t.after(async () => { standalone.close(); await standalone.drain(); });

  const serviceTick = await f.service.topicSummaries.tick(now);
  assert.equal(serviceTick.launched, 1);
  await until(() => calls >= 1);

  const standaloneTick = await standalone.tick(now);
  assert.equal(standaloneTick.launched, 1);
  await until(() => calls >= 2);

  // Deliver app.uninstalled while both model requests are in flight.
  const uninstall = await post(f.h, f.id, {
    header: { ...envelope().header, event_type: 'app.uninstalled' },
    event: {},
  });
  assert.equal(uninstall.status, 200);
  assert.equal((await channelGet(f.h.store, 'SELECT enabled FROM channel_connectors WHERE id=?', f.id)).enabled, 0);

  // Simulate immediate app reinstall before the in-flight standalone response returns.
  await seed(f.h.store, 'UPDATE channel_connectors SET enabled=1,revision=revision+1 WHERE id=?', f.id);

  releaseServiceModel();
  releaseStandaloneModel();
  await f.service.topicSummaries.drain();
  await standalone.drain();

  assert.equal((await channelGet(f.h.store, 'SELECT count(*) n FROM channel_topic_summaries WHERE chat_id=?', chat.id)).n, 0,
    'in-flight summarizer runs must never commit rows after app.uninstalled');
  assert.equal((await channelGet(f.h.store, 'SELECT count(*) n FROM channel_topic_summary_state WHERE chat_id=?', chat.id)).n, 0,
    'state row cleared on app.uninstalled must not be recreated by a stale run');
});

test('Phase B dirty_revision prevents silently dropping a concurrent backfill inserted inside an active dirty interval (#1508)', async t => {
  const f = await channelFixture(t);
  await repositoryAssistant(f);
  const chat = await boundGroup(f);
  await seed(f.h.store, 'DELETE FROM channel_messages WHERE chat_id=?', chat.id);
  const fence = (await f.service.serviceBindings.fence(chat.id));
  const now = Date.parse('2026-06-02T06:00:00Z');
  const tailTime = now - 40 * 60_000;
  await seedMsg(f.service, chat, 'tail_m', tailTime, 'Tail message');

  // Establish covered_time past the gap range.
  const coveredPayload = f.h.store.secrets.seal({
    title: 'Tail', summary: 'Tail summary', key_points: [], decisions: [], open_questions: [], participants: [], message_ids: ['tail_m'],
  }, 'channel-topic-summary:' + chat.id + ':ts-tail-f7');
  await seed(f.h.store, `INSERT INTO channel_topic_summaries(id,chat_id,window_id,authorization_fence,topic_date,start_time,end_time,first_message_id,last_message_id,window_start_time,window_end_time,window_first_message_id,window_last_message_id,message_count,needs_refresh,created_at,updated_at,payload)
    VALUES('ts-tail-f7',?,'w-tail-f7',?,'2026-06-02',?,?, 'tail_m','tail_m',?,?, 'tail_m','tail_m',1,0,?,?,?)`,
    chat.id, fence, tailTime, tailTime, tailTime, tailTime, now, now, coveredPayload);
  await seed(f.h.store, `INSERT INTO channel_topic_summary_state(chat_id,authorization_fence,covered_time,covered_message_id,dirty_from,dirty_to,dirty_revision,last_run_at,updated_at)
    VALUES(?,?,?,'tail_m',NULL,NULL,0,?,?)`, chat.id, fence, tailTime, now, now);

  // Backfill boundary messages defining dirty_from..dirty_to.
  const tStart = tailTime - 300_000;
  const tMid = tailTime - 200_000;
  const tEnd = tailTime - 100_000;
  await seedMsg(f.service, chat, 'gap_start', tStart, 'Gap start message');
  await seedMsg(f.service, chat, 'gap_end', tEnd, 'Gap end message');
  const before = (await channelGet(f.h.store, 'SELECT dirty_from,dirty_to,dirty_revision FROM channel_topic_summary_state WHERE chat_id=?', chat.id));
  assert.deepEqual({ ...before }, { dirty_from: tStart, dirty_to: tEnd, dirty_revision: 2 });

  // Case 1 (passed-scan backfill): batchMessages=1 commits [gap_start], then during [gap_end]'s LLM call
  // a concurrent backfill inserts gap_mid_concurrent at tMid (strictly inside [tStart, tEnd], already passed by scan).
  let injectedMid = false;
  const batches = [];
  f.modelState.respond = async (body, res) => {
    const payload = JSON.parse(body.messages[1].content);
    const ids = payload.messages.map(m => m.message_id);
    batches.push(ids);
    if (!injectedMid && ids.includes('gap_end')) {
      injectedMid = true;
      await seedMsg(f.service, chat, 'gap_mid_concurrent', tMid, 'Backfilled strictly inside dirty interval after scan passed tMid');
    }
    return sayJson(res, {
      topics: [{ title: `Batch ${ids.join(',')}`, summary: 'Summary', key_points: [], decisions: [], open_questions: [], message_ids: ids }],
    });
  };

  const summarizer = new ChannelTopicSummarizer(f.h.store, f.service.ledger, f.service.serviceBindings, f.service.members, {
    clock: () => now,
    batchMessages: 1,
  });
  t.after(async () => { summarizer.close(); await summarizer.drain(); });

  // First pass: commits [gap_start] and [gap_end], but dirty_revision bumped 2 -> 3 so dirty_from/dirty_to must NOT clear.
  await summarizer.tick(now);
  await summarizer.drain();
  assert.deepEqual(batches, [['gap_start'], ['gap_end']]);
  const afterFirst = (await channelGet(f.h.store, 'SELECT dirty_from,dirty_to,dirty_revision FROM channel_topic_summary_state WHERE chat_id=?', chat.id));
  assert.deepEqual({ ...afterFirst }, { dirty_from: tStart, dirty_to: tEnd, dirty_revision: 3 },
    'concurrent in-interval backfill must prevent Phase B from clearing dirty_from/dirty_to');

  // Second pass: skips covered [gap_start] & [gap_end], summarizes ONLY gap_mid_concurrent, then clears dirty_from/dirty_to.
  await summarizer.tick(now + 1000);
  await summarizer.drain();
  assert.deepEqual(batches, [['gap_start'], ['gap_end'], ['gap_mid_concurrent']]);
  const afterSecond = (await channelGet(f.h.store, 'SELECT dirty_from,dirty_to FROM channel_topic_summary_state WHERE chat_id=?', chat.id));
  assert.deepEqual({ ...afterSecond }, { dirty_from: null, dirty_to: null });

  // Case 2 (in-window backfill): backfill lands strictly inside an in-flight multi-message window [tA, tC].
  const tA = tailTime - 600_000, tB = tailTime - 550_000, tC = tailTime - 500_000;
  await seedMsg(f.service, chat, 'win_a', tA, 'Window A');
  await seedMsg(f.service, chat, 'win_c', tC, 'Window C');
  let injectedInWindow = false;
  const winBatches = [];
  f.modelState.respond = async (body, res) => {
    const payload = JSON.parse(body.messages[1].content);
    const ids = payload.messages.map(m => m.message_id);
    winBatches.push(ids);
    if (!injectedInWindow) {
      injectedInWindow = true;
      await seedMsg(f.service, chat, 'win_b', tB, 'Inserted inside in-flight [win_a, win_c] span');
    }
    return sayJson(res, {
      topics: [{ title: `Win ${ids.join(',')}`, summary: 'Summary', key_points: [], decisions: [], open_questions: [], message_ids: ids }],
    });
  };
  const summarizer2 = new ChannelTopicSummarizer(f.h.store, f.service.ledger, f.service.serviceBindings, f.service.members, {
    clock: () => now + 2000,
    batchMessages: 10,
  });
  t.after(async () => { summarizer2.close(); await summarizer2.drain(); });

  await summarizer2.tick(now + 2000);
  await summarizer2.drain();
  assert.deepEqual(winBatches, [['win_a', 'win_c']]);
  // Stale [win_a, win_c] commit was aborted so win_b is never falsely covered.
  await summarizer2.tick(now + 3000);
  await summarizer2.drain();
  assert.deepEqual(winBatches, [['win_a', 'win_c'], ['win_a', 'win_b', 'win_c']]);
  const afterThird = (await channelGet(f.h.store, 'SELECT dirty_from,dirty_to FROM channel_topic_summary_state WHERE chat_id=?', chat.id));
  assert.deepEqual({ ...afterThird }, { dirty_from: null, dirty_to: null });
});

test('same-millisecond boundary backfill routes cleanly without duplicate summarization between Phase B and Phase C (#1508)', async t => {
  const f = await channelFixture(t);
  await repositoryAssistant(f);
  const chat = await boundGroup(f);
  await seed(f.h.store, 'DELETE FROM channel_messages WHERE chat_id=?', chat.id);
  const now = Date.parse('2026-06-02T06:00:00Z');
  const wStart = now - 50 * 60_000;
  const wEnd = now - 40 * 60_000;

  // Initial window has exact ID bounds [m_10, m_20] at [wStart, wEnd].
  await seedMsg(f.service, chat, 'm_10', wStart, 'Initial boundary start');
  await seedMsg(f.service, chat, 'm_20', wEnd, 'Initial boundary end');

  const batches = [];
  f.modelState.respond = async (body, res) => {
    const payload = JSON.parse(body.messages[1].content);
    const ids = payload.messages.map(m => m.message_id);
    batches.push(ids);
    return sayJson(res, {
      topics: [{ title: `Topic ${ids.join(',')}`, summary: 'Summary', key_points: [], decisions: [], open_questions: [], message_ids: ids }],
    });
  };

  const summarizer = new ChannelTopicSummarizer(f.h.store, f.service.ledger, f.service.serviceBindings, f.service.members, {
    clock: () => now,
  });
  t.after(async () => { summarizer.close(); await summarizer.drain(); });

  await summarizer.tick(now);
  await summarizer.drain();
  assert.deepEqual(batches, [['m_10', 'm_20']]);

  // Backfill two same-millisecond messages strictly outside the stored ID bounds:
  // m_05 at wStart (< m_10) -> must route to dirty_from/dirty_to (Phase B);
  // m_25 at wEnd (> m_20 = covered_message_id) -> must NOT set dirty_to=wEnd; Phase C summarizes it exactly once.
  await seedMsg(f.service, chat, 'm_05', wStart, 'Same-ms earlier ID before window_first_message_id');
  await seedMsg(f.service, chat, 'm_25', wEnd, 'Same-ms later ID after window_last_message_id');

  assert.equal((await channelGet(f.h.store, 'SELECT count(*) n FROM channel_topic_summaries WHERE chat_id=? AND needs_refresh=1', chat.id)).n, 0);
  const dirtyState = (await channelGet(f.h.store, 'SELECT dirty_from,dirty_to FROM channel_topic_summary_state WHERE chat_id=?', chat.id));
  assert.deepEqual({ ...dirtyState }, { dirty_from: wStart, dirty_to: wStart },
    'm_25 (> covered_message_id at covered_time) must not expand dirty_to');

  await summarizer.tick(now + 1000);
  await summarizer.drain();
  assert.deepEqual(batches, [['m_10', 'm_20'], ['m_05'], ['m_25']],
    'each boundary message must be summarized exactly once without Phase B/Phase C duplication');
  assert.equal((await channelGet(f.h.store, 'SELECT count(*) n FROM channel_topic_summaries WHERE chat_id=?', chat.id)).n, 3);

  // Also test Phase B clamping when a dirty range reaches covered_time while an unsummarized same-ms forward-tail message already exists.
  // Establish a gap at wEnd before m_25: create a later window [m_40, m_50] at tLate so covered=(tLate, m_50), then seed m_35@tLate (dirty) and m_60@tLate (forward tail).
  const tLate = now - 35 * 60_000;
  await seedMsg(f.service, chat, 'm_40', tLate, 'Late start');
  await seedMsg(f.service, chat, 'm_50', tLate, 'Late end');
  await summarizer.tick(now + 2000);
  await summarizer.drain();
  assert.deepEqual(batches.at(-1), ['m_40', 'm_50']);

  await seedMsg(f.service, chat, 'm_35', tLate, 'Same-ms before m_40 at covered_time');
  await seedMsg(f.service, chat, 'm_60', tLate, 'Same-ms after m_50 at covered_time');
  await summarizer.tick(now + 3000);
  await summarizer.drain();
  assert.deepEqual(batches.slice(-2), [['m_35'], ['m_60']],
    'Phase B clamped to (covered_time, covered_message_id) must summarize only m_35, leaving m_60 solely for Phase C');
});

test('Phase C aborts stale commit when a backfill lands between the captured watermark and first candidate mid-call (#1508)', async t => {
  const f = await channelFixture(t);
  await repositoryAssistant(f);
  const chat = await boundGroup(f);
  await seed(f.h.store, 'DELETE FROM channel_messages WHERE chat_id=?', chat.id);
  const now = Date.parse('2026-06-02T06:00:00Z');
  const t1 = now - 50 * 60_000;
  const tGhost = now - 45 * 60_000;
  const tCand = now - 40 * 60_000;

  await seedMsg(f.service, chat, 'm_init', t1, 'Initial covered message');
  const batches = [];
  let injectedGhost = false;
  f.modelState.respond = async (body, res) => {
    const payload = JSON.parse(body.messages[1].content);
    const ids = payload.messages.map(m => m.message_id);
    batches.push(ids);
    if (!injectedGhost && ids.includes('m_candidate')) {
      injectedGhost = true;
      await seedMsg(f.service, chat, 'm_ghost', tGhost, 'Backfilled between covered_time and m_candidate during Phase C LLM call');
    }
    return sayJson(res, {
      topics: [{ title: `PhaseC ${ids.join(',')}`, summary: 'Summary', key_points: [], decisions: [], open_questions: [], message_ids: ids }],
    });
  };

  const summarizer = new ChannelTopicSummarizer(f.h.store, f.service.ledger, f.service.serviceBindings, f.service.members, {
    clock: () => now,
  });
  t.after(async () => { summarizer.close(); await summarizer.drain(); });

  // Pass 1 establishes watermark at (t1, 'm_init').
  await summarizer.tick(now);
  await summarizer.drain();
  assert.deepEqual(batches, [['m_init']]);

  // Seed candidate after watermark; during Pass 2's LLM call, m_ghost arrives strictly between t1 and tCand.
  await seedMsg(f.service, chat, 'm_candidate', tCand, 'Forward candidate message');
  await summarizer.tick(now + 1000);
  await summarizer.drain();
  assert.deepEqual(batches, [['m_init'], ['m_candidate']]);

  // Stale commit must have been aborted so covered_time stayed at t1 (not advanced past m_ghost).
  const stateAfterAbort = (await channelGet(f.h.store, 'SELECT covered_time,covered_message_id FROM channel_topic_summary_state WHERE chat_id=?', chat.id));
  assert.deepEqual({ ...stateAfterAbort }, { covered_time: t1, covered_message_id: 'm_init' },
    'Phase C must not advance covered_time past a message backfilled between watermark and candidate');

  // Pass 3 summarizes both m_ghost and m_candidate together cleanly.
  await summarizer.tick(now + 2000);
  await summarizer.drain();
  assert.deepEqual(batches, [['m_init'], ['m_candidate'], ['m_ghost', 'm_candidate']]);
  const stateAfterCatchUp = (await channelGet(f.h.store, 'SELECT covered_time,covered_message_id FROM channel_topic_summary_state WHERE chat_id=?', chat.id));
  assert.deepEqual({ ...stateAfterCatchUp }, { covered_time: tCand, covered_message_id: 'm_candidate' });
});

test('reasoning models succeed with enlarged output budget, model cap clamping, and gateway 400 downgrade', async t => {
  clearOutputTokenCapCache();
  t.after(() => clearOutputTokenCapCache());

  const f = await channelFixture(t);
  await repositoryAssistant(f);
  const chat = await boundGroup(f);
  await seed(f.h.store, 'DELETE FROM channel_messages WHERE chat_id=?', chat.id);

  let now = Date.parse('2026-06-02T06:00:00Z');
  const summarizer = new ChannelTopicSummarizer(f.h.store, f.service.ledger, f.service.serviceBindings, f.service.members, {
    clock: () => now,
  });
  t.after(async () => { summarizer.close(); await summarizer.drain(); });

  // 1. Model without capabilities.reasoning=true still emits long thinking; 16384 budget succeeds on first attempt.
  await seedMsg(f.service, chat, 'r_m1', now - 45 * 60_000, 'Long discussion requiring reasoning tokens before JSON.');
  const seenLimits = [];
  f.modelState.respond = async (body, res) => {
    seenLimits.push(body.max_completion_tokens);
    assert.ok(body.max_completion_tokens >= 8192, 'must give reasoning model enough headroom beyond old 3072 cap');
    return sayRawSse(res, {
      reasoning: 'internal reasoning trace exceeding 3072 tokens',
      content: JSON.stringify({
        topics: [{ title: 'Reasoning Budget Success', summary: 'Completed thinking and JSON output.', key_points: [], decisions: [], open_questions: [], message_ids: ['r_m1'] }],
      }),
      finishReason: 'stop',
      usage: { prompt_tokens: 17000, completion_tokens: 4600 },
    });
  };
  assert.equal((await summarizer.tick(now)).launched, 1);
  await summarizer.drain();
  assert.deepEqual(seenLimits, [MAX_TOPIC_OUTPUT_TOKENS]);
  const fence = await f.service.serviceBindings.fence(chat.id);
  const q1 = await queryTopicSummaries(f.h.store, chat.id, {}, { fence });
  assert.equal(q1.topics.length, 1);
  assert.equal(q1.topics[0].title, 'Reasoning Budget Success');

  // 2. Gateway 400 output-limit downgrade protects models whose upstream cap is lower than MAX_TOPIC_OUTPUT_TOKENS.
  const t2 = now + 60_000;
  await seedMsg(f.service, chat, 'r_m2', t2, 'Second window under provider 8192 cap.');
  now = t2 + 31 * 60_000;
  const downgradeLimits = [];
  f.modelState.respond = async (body, res) => {
    downgradeLimits.push(body.max_completion_tokens);
    if (body.max_completion_tokens > 8192) {
      res.statusCode = 400;
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ error: { message: 'valid range of max_completion_tokens is [1, 8192]' } }));
      return;
    }
    return sayJson(res, {
      topics: [{ title: 'Downgraded Cap Success', summary: 'Succeeded after gateway 400 downgrade.', key_points: [], decisions: [], open_questions: [], message_ids: ['r_m2'] }],
    });
  };
  assert.equal((await summarizer.tick(now)).launched, 1);
  await summarizer.drain();
  assert.deepEqual(downgradeLimits, [MAX_TOPIC_OUTPUT_TOKENS, 8192]);

  // 3. Explicit smaller model metadata cap is respected directly.
  await saveModelMetadata(f.h.store, f.assistantModel.id, { capabilities: { max_output_tokens: 4096 } });
  const t3 = now + 60_000;
  await seedMsg(f.service, chat, 'r_m3', t3, 'Third window under explicit 4096 metadata cap.');
  now = t3 + 31 * 60_000;
  const clampedLimits = [];
  f.modelState.respond = async (body, res) => {
    clampedLimits.push(body.max_completion_tokens);
    return sayJson(res, {
      topics: [{ title: 'Metadata Cap Respected', summary: 'Clamped to 4096.', key_points: [], decisions: [], open_questions: [], message_ids: ['r_m3'] }],
    });
  };
  assert.equal((await summarizer.tick(now)).launched, 1);
  await summarizer.drain();
  assert.deepEqual(clampedLimits, [4096]);
});

test('truncated empty/partial topic responses adapt via one-time budget boost, bounded batch split, and clear diagnostic error', async t => {
  clearOutputTokenCapCache();
  t.after(() => clearOutputTokenCapCache());

  const f = await channelFixture(t);
  await repositoryAssistant(f);
  const chat = await boundGroup(f);
  await seed(f.h.store, 'DELETE FROM channel_messages WHERE chat_id=?', chat.id);

  let now = Date.parse('2026-06-02T06:00:00Z');
  const summarizer = new ChannelTopicSummarizer(f.h.store, f.service.ledger, f.service.serviceBindings, f.service.members, {
    clock: () => now,
  });
  t.after(async () => { summarizer.close(); await summarizer.drain(); });

  // A. Empty response with finish_reason='length' boosts once to MAX_TOPIC_RETRY_OUTPUT_TOKENS when model cap permits.
  await seedMsg(f.service, chat, 'tr_a1', now - 45 * 60_000, 'Dense window needing boosted budget');
  const boostCalls = [];
  f.modelState.respond = async (body, res) => {
    boostCalls.push(body.max_completion_tokens);
    if (body.max_completion_tokens < MAX_TOPIC_RETRY_OUTPUT_TOKENS) {
      return sayRawSse(res, {
        reasoning: 'thinking exhausted initial budget',
        content: '',
        finishReason: 'length',
        usage: { prompt_tokens: 15000, completion_tokens: body.max_completion_tokens },
      });
    }
    return sayJson(res, {
      topics: [{ title: 'Boosted Window', summary: 'Recovered with boosted budget.', key_points: [], decisions: [], open_questions: [], message_ids: ['tr_a1'] }],
    });
  };
  assert.equal((await summarizer.tick(now)).launched, 1);
  await summarizer.drain();
  assert.deepEqual(boostCalls, [MAX_TOPIC_OUTPUT_TOKENS, MAX_TOPIC_RETRY_OUTPUT_TOKENS]);
  assert.equal((await channelGet(f.h.store, 'SELECT covered_message_id,last_status FROM channel_topic_summary_state WHERE chat_id=?', chat.id)).covered_message_id, 'tr_a1');

  // B. Provider-downgraded cap skips fruitless boost to 32768 and splits directly into smaller batches at the capped limit.
  const tB = now + 60_000;
  for (let i = 1; i <= 4; i++) {
    await seedMsg(f.service, chat, `tr_b${i}`, tB + i * 1000, `Provider-capped message ${i}`);
  }
  now = tB + 35 * 60_000;
  const providerSplitCalls = [];
  f.modelState.respond = async (body, res) => {
    const payload = JSON.parse(body.messages[1].content);
    const ids = payload.messages.map(m => m.message_id);
    providerSplitCalls.push({ limit: body.max_completion_tokens, count: ids.length });
    if (body.max_completion_tokens > 4096) {
      res.statusCode = 400;
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ error: { message: 'max_completion_tokens cannot exceed 4096' } }));
      return;
    }
    if (ids.length > 2) {
      return sayRawSse(res, {
        reasoning: 'thinking hit 4096 cap',
        content: '',
        finishReason: 'length',
        usage: { prompt_tokens: 8000, completion_tokens: 4096 },
      });
    }
    return sayJson(res, {
      topics: [{ title: `Split ${ids.join(',')}`, summary: 'Summarized split half.', key_points: [], decisions: [], open_questions: [], message_ids: ids }],
    });
  };
  assert.equal((await summarizer.tick(now)).launched, 1);
  await summarizer.drain();
  assert.deepEqual(providerSplitCalls, [
    { limit: MAX_TOPIC_OUTPUT_TOKENS, count: 4 },
    { limit: 4096, count: 4 },
    { limit: 4096, count: 2 },
    { limit: 4096, count: 2 },
  ], 'must not attempt 32768 boost after provider already capped output at 4096');
  assert.equal((await channelGet(f.h.store, 'SELECT covered_message_id FROM channel_topic_summary_state WHERE chat_id=?', chat.id)).covered_message_id, 'tr_b4');

  // C. Usage-based truncation detection (finish_reason='stop' but completion_tokens === max_output_tokens) splits cleanly when already at capMax.
  await saveModelMetadata(f.h.store, f.assistantModel.id, { capabilities: { max_output_tokens: 8192 } });
  const tC = now + 60_000;
  for (let i = 1; i <= 4; i++) {
    await seedMsg(f.service, chat, `tr_c${i}`, tC + i * 1000, `Usage-capped message ${i}`);
  }
  now = tC + 35 * 60_000;
  const usageSplitCalls = [];
  f.modelState.respond = async (body, res) => {
    const payload = JSON.parse(body.messages[1].content);
    const ids = payload.messages.map(m => m.message_id);
    usageSplitCalls.push({ limit: body.max_completion_tokens, ids });
    if (ids.length > 2) {
      return sayRawSse(res, {
        reasoning: 'thinking silently stopped at cap',
        content: '',
        finishReason: 'stop',
        usage: { prompt_tokens: 9000, completion_tokens: 8192 },
      });
    }
    return sayJson(res, {
      topics: [{ title: `UsageSplit ${ids.join(',')}`, summary: 'Split ok.', key_points: [], decisions: [], open_questions: [], message_ids: ids }],
    });
  };
  assert.equal((await summarizer.tick(now)).launched, 1);
  await summarizer.drain();
  assert.deepEqual(usageSplitCalls, [
    { limit: 8192, ids: ['tr_c1', 'tr_c2', 'tr_c3', 'tr_c4'] },
    { limit: 8192, ids: ['tr_c1', 'tr_c2'] },
    { limit: 8192, ids: ['tr_c3', 'tr_c4'] },
  ]);

  // D. Permanently truncating model fails fast depth-first (8 -> 4 -> 2) without fanning out to right branches and records topic_summary_output_truncated.
  const tD = now + 60_000;
  for (let i = 1; i <= 8; i++) {
    await seedMsg(f.service, chat, `tr_d${i}`, tD + i * 1000, `Always truncated message ${i}`);
  }
  now = tD + 35 * 60_000;
  const failFastCounts = [];
  f.modelState.respond = async (body, res) => {
    const payload = JSON.parse(body.messages[1].content);
    failFastCounts.push(payload.messages.length);
    return sayRawSse(res, {
      reasoning: 'always hits cap',
      content: '{"topics":[{"title":"cut off',
      finishReason: 'length',
      usage: { prompt_tokens: 5000, completion_tokens: 8192 },
    });
  };
  assert.equal((await summarizer.tick(now)).launched, 1);
  await summarizer.drain();
  assert.deepEqual(failFastCounts, [8, 4, 2], 'depth-first fail-fast must stop after 2 split levels without calling right siblings');
  const failedTruncState = await channelGet(f.h.store, 'SELECT last_status,last_error,attempts FROM channel_topic_summary_state WHERE chat_id=?', chat.id);
  assert.deepEqual({ ...failedTruncState }, { last_status: 'failed', last_error: 'topic_summary_output_truncated', attempts: 1 });

  // E. Genuine non-truncated empty response (finish_reason='stop', low usage) must NOT boost or split.
  await seed(f.h.store, 'UPDATE channel_topic_summary_state SET attempts=0,next_attempt=0 WHERE chat_id=?', chat.id);
  let emptyCalls = 0;
  f.modelState.respond = async (_body, res) => {
    emptyCalls++;
    return sayRawSse(res, {
      content: '',
      finishReason: 'stop',
      usage: { prompt_tokens: 500, completion_tokens: 12 },
    });
  };
  assert.equal((await summarizer.tick(now + 1000)).launched, 1);
  await summarizer.drain();
  assert.equal(emptyCalls, 1, 'non-truncated empty response must fail immediately without split retries');
  const failedEmptyState = await channelGet(f.h.store, 'SELECT last_error FROM channel_topic_summary_state WHERE chat_id=?', chat.id);
  assert.equal(failedEmptyState.last_error, 'topic_summary_empty_response');
});

test('consecutive failures back off exponentially up to 6 hours and recover immediately on model config change', async t => {
  const f = await channelFixture(t);
  await repositoryAssistant(f);
  const chat = await boundGroup(f);
  await seed(f.h.store, 'DELETE FROM channel_messages WHERE chat_id=?', chat.id);

  let now = Date.parse('2026-06-02T06:00:00Z');
  await seedMsg(f.service, chat, 'bo_m1', now - 45 * 60_000, 'Message for backoff verification');
  await saveModelMetadata(f.h.store, f.assistantModel.id, { capabilities: { max_output_tokens: 8192 } });

  const summarizer = new ChannelTopicSummarizer(f.h.store, f.service.ledger, f.service.serviceBindings, f.service.members, {
    clock: () => now,
  });
  t.after(async () => { summarizer.close(); await summarizer.drain(); });

  let mode = 'fail';
  let calls = 0;
  f.modelState.respond = async (_body, res) => {
    calls++;
    if (mode === 'fail') {
      return sayRawSse(res, { content: '', finishReason: 'length', usage: { prompt_tokens: 500, completion_tokens: 8192 } });
    }
    return sayJson(res, {
      topics: [{ title: 'Recovered Topic', summary: 'Recovered cleanly after model fix.', key_points: [], decisions: [], open_questions: [], message_ids: ['bo_m1'] }],
    });
  };

  // Attempt 1 -> 1 minute backoff.
  assert.equal((await summarizer.tick(now)).launched, 1);
  await summarizer.drain();
  let state = await channelGet(f.h.store, 'SELECT attempts,next_attempt,last_error FROM channel_topic_summary_state WHERE chat_id=?', chat.id);
  assert.equal(state.attempts, 1);
  assert.equal(state.next_attempt, now + TOPIC_SUMMARY_BASE_BACKOFF_MS);
  assert.equal(state.last_error, 'topic_summary_output_truncated');
  assert.equal((await summarizer.tick(now + TOPIC_SUMMARY_BASE_BACKOFF_MS - 1)).launched, 0);

  // Attempt 2 at +1m -> 2 minute backoff.
  now += TOPIC_SUMMARY_BASE_BACKOFF_MS;
  assert.equal((await summarizer.tick(now)).launched, 1);
  await summarizer.drain();
  state = await channelGet(f.h.store, 'SELECT attempts,next_attempt FROM channel_topic_summary_state WHERE chat_id=?', chat.id);
  assert.equal(state.attempts, 2);
  assert.equal(state.next_attempt, now + 2 * TOPIC_SUMMARY_BASE_BACKOFF_MS);

  // Simulate repeated failures reaching attempts=9 -> next failure caps at 6 hours (not 30m).
  await seed(f.h.store, 'UPDATE channel_topic_summary_state SET attempts=9,next_attempt=? WHERE chat_id=?', now, chat.id);
  assert.equal((await summarizer.tick(now)).launched, 1);
  await summarizer.drain();
  state = await channelGet(f.h.store, 'SELECT attempts,next_attempt FROM channel_topic_summary_state WHERE chat_id=?', chat.id);
  assert.equal(state.attempts, 10);
  assert.equal(state.next_attempt, now + TOPIC_SUMMARY_MAX_BACKOFF_MS);

  // Stays quiet across 30m, 3h, and 5h59m while config is unchanged.
  assert.equal((await summarizer.tick(now + 30 * 60_000)).launched, 0);
  assert.equal((await summarizer.tick(now + 3 * 60 * 60_000)).launched, 0);
  assert.equal((await summarizer.tick(now + TOPIC_SUMMARY_MAX_BACKOFF_MS - 1)).launched, 0);

  // Editing model metadata immediately bypasses the 6h backoff; if the new config hits a single transient error, backoff restarts at 1m.
  now += 5 * 60_000;
  await saveModelMetadata(f.h.store, f.assistantModel.id, { capabilities: { max_output_tokens: 16384 } });
  assert.equal((await summarizer.tick(now)).launched, 1, 'model metadata change must bypass long backoff immediately');
  await summarizer.drain();
  state = await channelGet(f.h.store, 'SELECT attempts,next_attempt FROM channel_topic_summary_state WHERE chat_id=?', chat.id);
  assert.equal(state.attempts, 1, 'failure under newly edited model config must restart backoff from attempt 1');
  assert.equal(state.next_attempt, now + TOPIC_SUMMARY_BASE_BACKOFF_MS);

  // Simulate a restarted summarizer observing persisted 6h backoff: first tick respects persisted backoff; subsequent model edit recovers immediately.
  const restarted = new ChannelTopicSummarizer(f.h.store, f.service.ledger, f.service.serviceBindings, f.service.members, {
    clock: () => now,
  });
  t.after(async () => { restarted.close(); await restarted.drain(); });
  await seed(f.h.store, 'UPDATE channel_topic_summary_state SET attempts=12,next_attempt=? WHERE chat_id=?', now + TOPIC_SUMMARY_MAX_BACKOFF_MS, chat.id);
  assert.equal((await restarted.tick(now + 60_000)).launched, 0, 'restarted instance must respect persisted backoff while config is unchanged');

  mode = 'ok';
  await saveModelMetadata(f.h.store, f.assistantModel.id, { capabilities: { max_output_tokens: 32768 } });
  await modelCatalog(f.h.store).reload();
  assert.equal((await restarted.tick(now + 120_000)).launched, 1, 'model config edit after restart must immediately bypass backoff');
  await restarted.drain();
  state = await channelGet(f.h.store, 'SELECT attempts,next_attempt,last_status,last_error,covered_message_id FROM channel_topic_summary_state WHERE chat_id=?', chat.id);
  assert.deepEqual({ ...state }, {
    attempts: 0,
    next_attempt: 0,
    last_status: 'completed',
    last_error: null,
    covered_message_id: 'bo_m1',
  });
  assert.ok(calls >= 5);
});

test('output budget clamps to remaining context_window and falls back to batch splitting on context-overflow 400', async t => {
  clearOutputTokenCapCache();
  t.after(() => clearOutputTokenCapCache());

  const f = await channelFixture(t);
  await repositoryAssistant(f);
  const chat = await boundGroup(f);
  await seed(f.h.store, 'DELETE FROM channel_messages WHERE chat_id=?', chat.id);

  let now = Date.parse('2026-06-02T06:00:00Z');
  const summarizer = new ChannelTopicSummarizer(f.h.store, f.service.ledger, f.service.serviceBindings, f.service.members, {
    clock: () => now,
  });
  t.after(async () => { summarizer.close(); await summarizer.drain(); });

  // A. 32k context model with a large window (~22k estimated prompt tokens): clamps initial output budget below 16384 so prompt + completion fits.
  await saveModelMetadata(f.h.store, f.assistantModel.id, {
    capabilities: { context_window: 32768, max_output_tokens: 16384, reasoning: true },
  });
  await modelCatalog(f.h.store).reload();
  const bigChunk = 'A'.repeat(3800);
  const tA = now - 50 * 60_000;
  for (let i = 0; i < 18; i++) {
    await seedMsg(f.service, chat, `ctx_a${String(i).padStart(2, '0')}`, tA + i * 1000, bigChunk);
  }
  const seenA = [];
  f.modelState.respond = async (body, res) => {
    seenA.push(body.max_completion_tokens);
    return sayJson(res, {
      topics: [{ title: 'Clamped Context Window', summary: 'Fit inside 32k context window.', key_points: [], decisions: [], open_questions: [], message_ids: ['ctx_a00', 'ctx_a17'] }],
    });
  };
  assert.equal((await summarizer.tick(now)).launched, 1);
  await summarizer.drain();
  assert.equal(seenA.length, 1);
  assert.ok(seenA[0] < MAX_TOPIC_OUTPUT_TOKENS && seenA[0] >= 1024, `expected budget clamped below 16384 for 32k context, got ${seenA[0]}`);

  // B. Boosted request rejected for context overflow falls back to splitting the batch at the base budget without failing into backoff.
  await saveModelMetadata(f.h.store, f.assistantModel.id, {
    capabilities: { context_window: 65536, max_output_tokens: 32768, reasoning: false },
  });
  await modelCatalog(f.h.store).reload();
  const tB = now + 60_000;
  for (let i = 1; i <= 4; i++) {
    await seedMsg(f.service, chat, `ctx_b${i}`, tB + i * 1000, `Boost overflow message ${i}`);
  }
  now = tB + 35 * 60_000;
  const seenB = [];
  f.modelState.respond = async (body, res) => {
    const payload = JSON.parse(body.messages[1].content);
    const ids = payload.messages.map(m => m.message_id);
    seenB.push({ limit: body.max_completion_tokens, count: ids.length });
    if (ids.length === 4 && body.max_completion_tokens === MAX_TOPIC_OUTPUT_TOKENS) {
      return sayRawSse(res, {
        reasoning: 'truncated on full 4-message batch',
        content: '',
        finishReason: 'length',
        usage: { prompt_tokens: 40000, completion_tokens: MAX_TOPIC_OUTPUT_TOKENS },
      });
    }
    if (ids.length === 4 && body.max_completion_tokens > MAX_TOPIC_OUTPUT_TOKENS) {
      res.statusCode = 400;
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({
        error: { message: "This model's maximum context length is 65536 tokens. However, you requested 72768 tokens (40000 in the messages, 32768 in the completion)." },
      }));
      return;
    }
    return sayJson(res, {
      topics: [{ title: `Half ${ids.join(',')}`, summary: 'Split succeeded after boost context overflow.', key_points: [], decisions: [], open_questions: [], message_ids: ids }],
    });
  };
  assert.equal((await summarizer.tick(now)).launched, 1);
  await summarizer.drain();
  assert.deepEqual(seenB, [
    { limit: MAX_TOPIC_OUTPUT_TOKENS, count: 4 },
    { limit: MAX_TOPIC_RETRY_OUTPUT_TOKENS, count: 4 },
    { limit: MAX_TOPIC_OUTPUT_TOKENS, count: 2 },
    { limit: MAX_TOPIC_OUTPUT_TOKENS, count: 2 },
  ]);
  const stateB = await channelGet(f.h.store, 'SELECT covered_message_id,last_status,attempts FROM channel_topic_summary_state WHERE chat_id=?', chat.id);
  assert.deepEqual({ ...stateB }, { covered_message_id: 'ctx_b4', last_status: 'completed', attempts: 0 });

  // C. Initial request hitting upstream context overflow 400 splits directly while keeping reasoning_effort intact.
  await saveModelMetadata(f.h.store, f.assistantModel.id, {
    capabilities: { context_window: 32768, max_output_tokens: 16384, reasoning: true },
  });
  await modelCatalog(f.h.store).reload();
  const tC = now + 60_000;
  for (let i = 1; i <= 4; i++) {
    await seedMsg(f.service, chat, `ctx_c${i}`, tC + i * 1000, `Initial overflow message ${i}`);
  }
  now = tC + 35 * 60_000;
  const seenC = [];
  f.modelState.respond = async (body, res) => {
    const payload = JSON.parse(body.messages[1].content);
    const ids = payload.messages.map(m => m.message_id);
    seenC.push({ count: ids.length, reasoning_effort: body.reasoning_effort });
    if (ids.length > 2) {
      res.statusCode = 400;
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ error: { message: 'prompt is too long: input length and max_tokens exceed context limit' } }));
      return;
    }
    return sayJson(res, {
      topics: [{ title: `CtxSplit ${ids.join(',')}`, summary: 'Split ok.', key_points: [], decisions: [], open_questions: [], message_ids: ids }],
    });
  };
  assert.equal((await summarizer.tick(now)).launched, 1);
  await summarizer.drain();
  assert.deepEqual(seenC, [
    { count: 4, reasoning_effort: 'low' },
    { count: 2, reasoning_effort: 'low' },
    { count: 2, reasoning_effort: 'low' },
  ]);
  assert.equal((await channelGet(f.h.store, 'SELECT covered_message_id FROM channel_topic_summary_state WHERE chat_id=?', chat.id)).covered_message_id, 'ctx_c4');
});
