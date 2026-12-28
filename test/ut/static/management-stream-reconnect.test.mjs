import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import vm from 'node:vm';

// The server cuts both polling and stream=1 at a 25-second window (src/management/api.ts), so one long tool call
// spans several windows. The console keeps following a conversation from its message states alone: it goes back to
// polling after every closed window and reopens the stream while a message is unfinished or a title is pending.
// These tests drive the real read() of static/management/conversation.js in a hand-built sandbox with scripted
// polling and stream responses, so the behaviour is asserted rather than the source text.

const source = readFileSync(resolve('static/management/conversation.js'), 'utf8');
const RUNNING_STATUS = '处理中 · 可以继续写草稿，离开助手页后仍会继续';
const READY_STATUS = '就绪 · 操作结果可在执行进展中核对';

function extractBlock(header) {
  const start = source.indexOf(header);
  assert.notEqual(start, -1, 'missing ' + header);
  const open = source.indexOf('{', start);
  let depth = 0, quote = null, line = false, block = false;
  for (let at = open; at < source.length; at++) {
    const ch = source[at], next = source[at + 1];
    if (line) { if (ch === '\n') line = false; continue; }
    if (block) { if (ch === '*' && next === '/') { block = false; at++; } continue; }
    if (quote) { if (ch === '\\') at++; else if (ch === quote) quote = null; continue; }
    if (ch === '/' && next === '/') { line = true; at++; continue; }
    if (ch === '/' && next === '*') { block = true; at++; continue; }
    if (ch === "'" || ch === '"' || ch === '`') { quote = ch; continue; }
    if (ch === '{') depth++;
    else if (ch === '}' && --depth === 0) return source.slice(start, at + 1);
  }
  throw new Error('unbalanced block ' + header);
}

function extractLine(prefix) {
  const match = source.match(new RegExp('^' + prefix + '.*$', 'm'));
  assert.ok(match, 'missing ' + prefix);
  return match[0];
}

// script.polls[i] is the i-th polling page; script.windows[i] holds the event lines of the i-th stream window.
function buildReader(script) {
  const polls = [], streams = [], events = [], statuses = [], errors = [];
  let pollAt = 0, windowAt = 0;
  const sandbox = {
    AbortController, TextDecoder,
    api: async url => {
      const page = script.polls[pollAt++];
      polls.push(url);
      if (!page) throw new Error('unexpected poll ' + url);
      return page;
    },
    fetch: async url => {
      const lines = script.windows[windowAt++];
      streams.push(url);
      if (!lines) throw new Error('unexpected stream ' + url);
      const chunks = lines.map(line => new TextEncoder().encode(line + '\n'));
      let at = 0;
      return { ok: true, body: { getReader: () => ({
        read: async () => (at < chunks.length ? { done: false, value: chunks[at++] } : { done: true }),
        cancel: async () => {},
      }) } };
    },
    reading: null, conversation: 'c1', disposed: false, scopeGeneration: 1, alive: () => true,
    showConversation() {}, reconnect: { hidden: false }, showStatus: text => statuses.push(text),
    endpoint: '/api/management', HISTORY_PAGE_SIZE: 40,
    updateConversationItem() {}, renderHistoryBatch() {}, updateHistoryBar() {}, updateBusy() {},
    setFeedScrollTop() {}, scrollOutput() {}, turn: () => ({ state: 'running' }), finishTurn() {}, paintTurn() {},
    messages: new Map(), turns: new Map(), cursor: 0, hasOlder: false, oldestCursor: null, initialTurnCount: 0,
    loadedInitial: false, active: null, historyReady: false, followOutput: false, unseenOutput: false, streamController: null,
    feed: { scrollHeight: 0, scrollTop: 0, clientHeight: 0 }, latest: { hidden: false },
    event: row => { if (row.sequence <= sandbox.cursor) return; sandbox.cursor = row.sequence; events.push(row); },
    globalErrorText: err => String((err && err.message) || err),
    showError: err => errors.push(err),
  };
  vm.createContext(sandbox);
  vm.runInContext(extractLine('const updating = ') + '\n' + extractLine('const unfinished = '), sandbox, { filename: 'conversation-states.js' });
  sandbox.read = vm.runInContext('(' + extractBlock('async function read()') + ')', sandbox, { filename: 'conversation-read.js' });
  return { sandbox, read: sandbox.read, polls, streams, events, statuses, errors };
}

const page = (messages, extra = {}) => ({ conversation: { id: 'c1' }, messages, events: [], has_older: false, title_pending: false, ...extra });
const EVENTS = '/api/management/conversations/c1/events';

test('read() keeps following a running message across closed stream windows until its result arrives', async () => {
  const reader = buildReader({
    polls: [
      page([{ id: 'm1', state: 'running' }], { latest_sequence: 1 }),
      page([{ id: 'm1', state: 'running' }], { events: [{ sequence: 2, message_id: 'm1', type: 'progress' }] }),
      page([{ id: 'm1', state: 'done' }], { events: [{ sequence: 3, message_id: 'm1', type: 'turn.done' }] }),
    ],
    windows: [
      ['{"type":"progress","message_id":"m1","sequence":2}'],
      ['{"type":"turn.done","message_id":"m1","sequence":3}'],
    ],
  });
  await reader.read();

  // One poll before the first window, then a poll after every closed window, each from the latest sequence.
  assert.deepEqual(reader.polls, [EVENTS + '?limit=40', EVENTS + '?after=2', EVENTS + '?after=3']);
  // The stream is opened again in every window while the message is unfinished.
  assert.deepEqual(reader.streams, [EVENTS + '?stream=1&after=1', EVENTS + '?stream=1&after=2']);
  // Progress from the first window and the result from the second window both reach the renderer.
  assert.deepEqual(reader.events.map(row => row.sequence), [2, 3]);
  assert.ok(reader.statuses.includes(RUNNING_STATUS), 'the running state is shown while the message is unfinished');
  assert.equal(reader.statuses.at(-1), READY_STATUS);
  assert.equal(reader.sandbox.loadedInitial, true);
  assert.equal(reader.sandbox.active, null);
  assert.deepEqual(reader.errors, []);
  assert.equal(reader.sandbox.reconnect.hidden, true, 'a closed window is not an interruption');
});

test('read() stays across a window for a pending title after the message itself has finished', async () => {
  const reader = buildReader({
    polls: [
      page([{ id: 'm1', state: 'done' }], { latest_sequence: 5, title_pending: true }),
      page([{ id: 'm1', state: 'done' }], { events: [{ sequence: 6, message_id: 'm1', type: 'title' }] }),
    ],
    windows: [['{"type":"title","message_id":"m1","sequence":6}']],
  });
  await reader.read();

  assert.deepEqual(reader.polls, [EVENTS + '?limit=40', EVENTS + '?after=6']);
  assert.deepEqual(reader.streams, [EVENTS + '?stream=1&after=5']);
  assert.deepEqual(reader.events.map(row => row.sequence), [6]);
  assert.equal(reader.statuses.at(-1), READY_STATUS);
  assert.deepEqual(reader.errors, []);
});

test('read() stops after one poll and opens no stream when nothing is unfinished and no title is pending', async () => {
  const reader = buildReader({ polls: [page([{ id: 'm1', state: 'done' }], { latest_sequence: 9 })], windows: [] });
  await reader.read();

  assert.deepEqual(reader.polls, [EVENTS + '?limit=40']);
  assert.deepEqual(reader.streams, []);
  assert.deepEqual(reader.events, []);
  assert.equal(reader.statuses.at(-1), READY_STATUS);
  assert.deepEqual(reader.errors, []);
});
