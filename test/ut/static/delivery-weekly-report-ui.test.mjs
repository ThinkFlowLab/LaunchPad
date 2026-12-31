import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createContext, Script } from 'node:vm';

function textOf(node) {
  if (!node) return '';
  if (typeof node === 'string') return node;
  if (node.nodeType === 3) return node.textContent || '';
  return (node.children || []).map(textOf).join(' ') + (node.textContent && !(node.children || []).length ? node.textContent : '');
}

function findAll(node, pred, out = []) {
  if (!node || typeof node === 'string') return out;
  if (pred(node)) out.push(node);
  for (const child of node.children || []) findAll(child, pred, out);
  return out;
}

function makeElement(tag) {
  const el = {
    tagName: String(tag).toUpperCase(),
    className: '',
    textContent: '',
    value: '',
    checked: false,
    disabled: false,
    hidden: false,
    type: '',
    href: '',
    open: false,
    selected: false,
    children: [],
    dataset: {},
    attrs: {},
    listeners: {},
    parentElement: null,
    isConnected: true,
    removed: false,
    setAttribute(k, v) { this.attrs[k] = String(v); if (k === 'class') this.className = String(v); },
    getAttribute(k) { return this.attrs[k] ?? null; },
    append(...items) {
      for (const item of items) {
        if (item == null || item === false) continue;
        if (typeof item === 'string' || typeof item === 'number') {
          this.children.push({ nodeType: 3, textContent: String(item), children: [] });
        } else {
          item.parentElement = this;
          this.children.push(item);
        }
      }
    },
    replaceChildren(...items) {
      for (const child of this.children) child.isConnected = false;
      this.children = []; this.textContent = ''; this.append(...items);
    },
    addEventListener(ev, fn) { (this.listeners[ev] ||= []).push(fn); },
    click() { this.onclick?.({ preventDefault() {} }); for (const fn of this.listeners.click || []) fn({ preventDefault() {} }); },
    submit() { this.onsubmit?.({ preventDefault() {} }); },
    querySelectorAll() { return []; },
    showModal() { this.open = true; },
    close() { this.open = false; for (const fn of this.listeners.close || []) fn({}); },
    remove() {
      this.removed = true;
      this.isConnected = false;
      const parent = this.parentElement;
      if (parent) parent.children = parent.children.filter(child => child !== this);
    },
    get lastElementChild() { return this.children.filter(child => child.nodeType !== 3).at(-1) ?? null; },
    get options() { return this.children.filter(child => child.tagName === 'OPTION'); },
    get selectedIndex() { return this.options.findIndex(option => option.selected); },
  };
  return el;
}

function loadPanelModule() {
  const ctx = createContext({
    document: { createElement: makeElement },
    element(tag, text = '', cls = '') {
      const el = makeElement(tag);
      if (cls) el.className = cls;
      if (text !== '' && text != null) el.textContent = String(text);
      return el;
    },
    note(text) {
      const p = makeElement('p');
      p.className = 'muted';
      p.textContent = String(text);
      return p;
    },
    button(label, fn, cls = '') {
      const b = makeElement('button');
      b.textContent = label;
      b.className = cls;
      if (fn) b.onclick = fn;
      return b;
    },
    field(label, control) {
      const w = makeElement('label');
      w.append(label, control);
      return w;
    },
    facts(pairs) {
      const dl = makeElement('dl');
      for (const [k, v] of pairs) {
        const dt = makeElement('dt'); dt.textContent = String(k);
        const dd = makeElement('dd'); dd.textContent = String(v);
        dl.append(dt, dd);
      }
      return dl;
    },
    // static/views/automation-ladder.js: a segmented choice with `value`, a test id and a disabled flag.
    segmentedField(label, choices, options = {}) {
      const root = makeElement('div');
      root.className = ['segmented-field', options.className].filter(Boolean).join(' ');
      root.value = options.value ?? '';
      root.disabled = !!options.disabled;
      root.setAttribute('aria-label', label);
      if (options.testId) root.setAttribute('data-testid', options.testId);
      root.choices = choices;
      return root;
    },
    askConfirm: async () => true,
    timestamp(value) { return String(value); },
    readErrorText(err) { return err?.message || String(err); },
  });
  new Script(readFileSync(new URL('../../../static/schedules.js', import.meta.url), 'utf8')).runInContext(ctx);
  new Script(readFileSync(new URL('../../../static/delivery-weekly-report.js', import.meta.url), 'utf8'), { filename: 'static/delivery-weekly-report.js' }).runInContext(ctx);
  return ctx;
}

const settled = () => new Promise(resolve => setImmediate(resolve));

const view = {
  project_id: '101',
  revision: 'rev-weekly-1',
  settings: {
    enabled: true, chat_id: 'chat-1', binding_id: 'bind-1', weekday: 1, send_time: '09:00', timezone: 'Asia/Shanghai',
    revision: 3, updated_by: 'u-admin', updated_at: 1795000000000,
  },
  target: { available: true, chat_id: 'chat-1', binding_id: 'bind-1', display_name: '项目群' },
  groups: [{ chat_id: 'chat-1', binding_id: 'bind-1', display_name: '项目群' }],
  current_period: { period_key: '2026-12-21', occurrence_at: '2026-12-21T01:00:00.000Z', next_run_at: '2026-12-28T01:00:00.000Z', due: false },
  recent_runs: [
    { period_key: '2026-12-21', state: 'blocked', error_code: 'delivery_weekly_report_binding_unavailable', updated_at: 1795000000000 },
    { period_key: '2026-12-14', state: 'sent', error_code: null, updated_at: 1794400000000 },
  ],
  worker_available: true,
};

/** Mounts the panel on a fresh module instance; `outcome` is what a command answers. */
async function mount({ view: payload = view, busy = false, outcome = undefined, read } = {}) {
  const ctx = loadPanelModule();
  const panel = makeElement('div');
  const commands = [], reads = [];
  ctx.renderDeliveryWeeklyReport(panel, {
    project: '101',
    read: read ?? (async (operation, args) => { reads.push({ operation, args }); return JSON.parse(JSON.stringify(payload)); }),
    command: async (operation, args, expectedRevision) => {
      commands.push({ operation, args, expectedRevision, keys: Object.keys(args ?? {}) });
      return typeof outcome === 'function' ? outcome() : outcome;
    },
    busy: () => busy,
    active: () => true,
  });
  await settled();
  return { panel, commands, reads, ctx };
}

const byTestId = (panel, id) => findAll(panel, node => node.attrs?.['data-testid'] === id);
const sendNowButton = panel => byTestId(panel, 'delivery-weekly-report-send-now')[0];

test('delivery weekly report panel renders the view, its facts and its run lines', async () => {
  const { panel, reads } = await mount();

  assert.equal(byTestId(panel, 'delivery-weekly-report-panel').length, 1);
  assert.deepEqual(JSON.parse(JSON.stringify(reads)), [{ operation: 'get_delivery_weekly_report', args: { limit: 10 } }]);

  const txt = textOf(panel);
  assert.match(txt, /交付周报（飞书）/);
  const status = byTestId(panel, 'delivery-weekly-report-target-status')[0];
  assert.ok(status);
  const terms = findAll(status, node => node.tagName === 'DT').map(node => node.textContent);
  const values = findAll(status, node => node.tagName === 'DD').map(node => node.textContent);
  assert.deepEqual(terms, ['当前目标群', '当前配置', '当前期次', '配置版本']);
  assert.equal(values[0], '项目群');
  assert.equal(values[1], '已启用 · 周一 09:00（Asia/Shanghai）');
  assert.match(values[2], /^2026-12-21 · 下次触发 /);
  assert.match(values[3], /^revision 3 · 更新于 /);

  // The manual send consumes the current period: the note says so next to the idempotency rule.
  assert.match(txt, /手动发送当前期次会占用这一期次/);
  assert.match(txt, /本周不会再自动发送第二张卡片/);

  const runs = byTestId(panel, 'delivery-weekly-report-run');
  assert.equal(runs.length, 2);
  assert.equal(runs[0].attrs['data-state'], 'blocked');
  assert.equal(runs[0].attrs['data-period-key'], '2026-12-21');
  assert.match(textOf(runs[0]), /2026-12-21 · 已阻止（目标飞书群绑定已失效、停用或不可读取该项目）/);
  assert.equal(runs[1].attrs['data-state'], 'sent');
  assert.equal(runs[1].attrs['data-period-key'], '2026-12-14');

  // The form controls keep their test ids; the send button keeps its label.
  assert.equal(byTestId(panel, 'delivery-weekly-report-form').length, 1);
  assert.equal(byTestId(panel, 'delivery-weekly-report-weekday').length, 1);
  assert.equal(sendNowButton(panel).textContent, '立即发送当前期次');
});

test('delivery weekly report send now is clickable only while enabled, the worker is available and nothing is busy', async () => {
  const ready = await mount();
  assert.equal(sendNowButton(ready.panel).disabled, false);

  const disabled = await mount({ view: { ...view, settings: { ...view.settings, enabled: false } } });
  assert.equal(sendNowButton(disabled.panel).disabled, true);

  // Without the background worker the command can only answer 409 delivery_weekly_report_worker_unavailable.
  const noWorker = await mount({ view: { ...view, worker_available: false } });
  assert.equal(sendNowButton(noWorker.panel).disabled, true);
  assert.match(textOf(noWorker.panel), /周报后台任务未就绪，手动发送此时不可用。/);

  const busy = await mount({ busy: true });
  assert.equal(sendNowButton(busy.panel).disabled, true);
});

test('delivery weekly report send now submits the command alone and surfaces its receipt inside the panel', async () => {
  const queued = await mount({ outcome: { receipt: { state: 'succeeded', result: { queued: true, already_queued: false, empty: false, error_code: null, period_key: '2026-12-21' } } } });
  sendNowButton(queued.panel).click();
  await settled();
  assert.deepEqual(JSON.parse(JSON.stringify(queued.commands)), [
    { operation: 'delivery_weekly_report.send_now', args: {}, expectedRevision: 'rev-weekly-1', keys: [] },
  ]);
  assert.equal(byTestId(queued.panel, 'delivery-weekly-report-send-receipt')[0].textContent, '当前期次已入队发送（期次 2026-12-21）。');

  const already = await mount({ outcome: { receipt: { state: 'succeeded', result: { queued: false, already_queued: true, empty: false, error_code: null, period_key: '2026-12-21' } } } });
  sendNowButton(already.panel).click();
  await settled();
  assert.match(textOf(already.panel), /当前期次已在队列中，未重复入队（期次 2026-12-21）。/);

  const blocked = await mount({ outcome: { receipt: { state: 'succeeded', result: { queued: false, already_queued: false, empty: false, error_code: 'delivery_weekly_report_binding_unavailable', period_key: '2026-12-21' } } } });
  sendNowButton(blocked.panel).click();
  await settled();
  assert.match(textOf(blocked.panel), /手动发送未入队（期次 2026-12-21）：目标飞书群绑定已失效、停用或不可读取该项目/);

  const failed = await mount({ outcome: { receipt: { state: 'failed', result: { error: 'delivery_weekly_report_worker_unavailable', http_status: 409 } } } });
  sendNowButton(failed.panel).click();
  await settled();
  assert.match(textOf(failed.panel), /手动发送失败：周报后台任务未就绪/);

  const refused = await mount({ outcome: { error: { status: 403, code: 'capability_forbidden', message: 'capability_forbidden' } } });
  sendNowButton(refused.panel).click();
  await settled();
  assert.match(textOf(refused.panel), /手动发送未提交：capability_forbidden/);
});

test('delivery weekly report receipt reaches the panel instance a succeeded command re-renders into', async () => {
  const ctx = loadPanelModule();
  const read = async () => JSON.parse(JSON.stringify(view));
  let release;
  const answered = new Promise(resolve => { release = resolve; });
  let live = true;
  const sent = makeElement('div');
  ctx.renderDeliveryWeeklyReport(sent, {
    project: '101',
    read,
    command: async () => { await answered; return { receipt: { state: 'succeeded', result: { queued: true, already_queued: false, empty: false, error_code: null, period_key: '2026-12-21' } } }; },
    busy: () => false,
    active: () => live,
  });
  await settled();
  sendNowButton(sent).click();
  await settled();

  // The succeeded command re-renders the schedules view: the sending instance is gone and its replacement has drawn.
  live = false;
  const next = makeElement('div');
  ctx.renderDeliveryWeeklyReport(next, { project: '101', read, command: async () => undefined, busy: () => false, active: () => true });
  await settled();
  assert.equal(byTestId(next, 'delivery-weekly-report-send-receipt')[0].textContent, '');

  release();
  await settled();
  assert.equal(byTestId(next, 'delivery-weekly-report-send-receipt')[0].textContent, '当前期次已入队发送（期次 2026-12-21）。');
  // Another project keeps its own receipt.
  const other = makeElement('div');
  ctx.renderDeliveryWeeklyReport(other, { project: '202', read, command: async () => undefined, busy: () => false, active: () => true });
  await settled();
  assert.equal(byTestId(other, 'delivery-weekly-report-send-receipt')[0].textContent, '');
});

test('delivery weekly report panel removes itself when the read is refused', async () => {
  const { panel } = await mount({ read: async () => { throw { status: 403, code: 'capability_forbidden' }; } });
  assert.equal(byTestId(panel, 'delivery-weekly-report-panel').length, 0);
  assert.equal(panel.children.length, 0);
});

test('delivery weekly report panel keeps a read failure local and offers a retry', async () => {
  let attempt = 0;
  const ctx = loadPanelModule();
  const panel = makeElement('div');
  ctx.renderDeliveryWeeklyReport(panel, {
    project: '101',
    read: async () => { attempt++; if (attempt === 1) throw { status: 500, message: 'boom' }; return JSON.parse(JSON.stringify(view)); },
    command: async () => undefined,
    busy: () => false,
    active: () => true,
  });
  await settled();
  assert.match(textOf(panel), /读取交付周报配置失败：boom/);
  const retry = findAll(panel, node => node.tagName === 'BUTTON' && node.textContent === '重试读取')[0];
  assert.ok(retry);
  retry.click();
  await settled();
  assert.match(textOf(panel), /当前目标群/);
});
