import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { loadConsole } from '../../fixtures/console-page.mjs';
import { execFileSync } from 'node:child_process';

// The shared clock in static/app/boot.js reads a time in the machine's own zone (getFullYear(), getHours(), …), so
// this file pins the zone before any test runs: the expected readings stay literals, and computing them with the page
// helper would make the guard agree with whatever offset the helper got wrong. `node --test` runs each test file in its
// own process, so this does not reach another set.
process.env.TZ = 'UTC';

// #691: the console showed the same kind of timestamp three ways — the shared clock ("2026-11-18 09:03:00"),
// zh-CN medium ("2026年11月18日 09:03:00") and the browser's own language ("11/18/2026, 9:03:00 AM" in en-US).
// The issue asks for one reading across pages, so every clock uses the shared helpers in static/app/boot.js and
// no page formats a time with the browser locale any more. This guard scans the shipped sources: a page that
// reintroduces toLocaleString() for a time, a local formatter or a 12-hour clock fails here.
const STATIC = new URL('../../../static/', import.meta.url);
const source = file => readFileSync(new URL(file, STATIC), 'utf8');

// Files that render a clock. boot.js carries the shared helpers; the rest are the pages with a time row.
// Deliberately not here: the zh-CN thousand separators in costs.js, metrics.js, settings/page.js:160 and
// storage-overview.js (numbers, not clocks) and the timezone-name lookups in costs.js and manager.js (a zone name is
// not a time reading). The rules below only judge the rows that print a time.
const FILES = ['app/boot.js', 'knowledge.js', 'channels/feishu-page.js', 'channels/transfer.js',
  'project/model-address.js', 'project/model-catalog.js', 'schedules.js', 'channels/schedules.js',
  'settings/page.js', 'subscriptions.js', 'schedule-records.js'];

// One row per displayed time (file:line in the issue's list): a token unique to that row, and the helper it must call.
// Rows that keep a zone suffix call timestampAt(value, zone); the rest call timestamp(value).
// One row per displayed time (file:line in the issue's list): the token on that row, and the exact call the row makes.
// The call is matched with its arguments, so a row cannot pass by having the helper mentioned somewhere else.
const ROWS = [
  ['knowledge.js', 'function metadata(file)', /timeText\(file\.created_at, '时间未提供'\)/],
  ['channels/feishu-page.js', '有效期', /timeText\(issued\.expires_at\)/],
  ['channels/transfer.js', '最后收到事件', /timestamp\(c\.health\.last_received_at\)/],
  ['channels/transfer.js', '未知发送者', /timestamp\(m\.created_at\)/],
  ['project/model-address.js', '目录匹配不唯一', /timeText\(match\.fetched_at\)/],
  ['project/model-catalog.js', '快照：', /timeText\(status\.fetched_at\)/],
  ['project/model-catalog.js', '当前：', /timeText\(match\.fetched_at\)/],
  ['schedules.js', '迁移时间', /timestamp\(m\.created_at\)/],
  ['schedules.js', '无记录', /stamped\(value,zone\)/],
  ['channels/schedules.js', 'scheduleTime', /timestampAt\(at, zone\) \|\|/],
  ['settings/page.js', 'state.last_pass ?', /timeText\(state\.last_pass\.finished_at\)/],
  ['settings/page.js', 'const time = value =>', /timeText\(value\)/],
  ['subscriptions.js', '未安排发送', /stamped\(value,result\.timezone\)/],
  ['subscriptions.js', 'model.lastReadRevision=value.revision', /timestamp\(new Date\(\)\)/],
  ['schedule-records.js', 'const at = (value, zone', /stamped\(value, zone\)/],
];

// Every new Intl.DateTimeFormat(...) call in the text, with its own parentheses balanced, so the rule can read the
// options it was given rather than guessing from one line.
function intlCalls(text) {
  const calls = [];
  for (let start = text.indexOf('new Intl.DateTimeFormat('); start >= 0; start = text.indexOf('new Intl.DateTimeFormat(', start + 1)) {
    let depth = 0, end = text.indexOf('(', start);
    for (; end < text.length; end += 1) {
      if (text[end] === '(') depth += 1;
      else if (text[end] === ')') { depth -= 1; if (depth === 0) break; }
    }
    calls.push(text.slice(start, end + 1));
  }
  return calls;
}

// What a page may not do with a clock. Kept as one function so the same rule can be exercised on synthetic shapes,
// which is what proves it is a rule and not "any Intl call passes".
function clockProblems(text) {
  const problems = [];
  const ban = (pattern, why) => { if (pattern.test(text)) problems.push(why); };
  ban(/new Date\([^)]*\)\.toLocaleString\(/, 'toLocaleString()');
  ban(/\.toLocaleTimeString\(/, 'toLocaleTimeString()');
  ban(/\.toLocaleDateString\(/, 'toLocaleDateString()');
  ban(/\bhour12\s*:/, 'hour12');
  ban(/\b(?:dateStyle|timeStyle)\s*:/, 'dateStyle/timeStyle');
  for (const call of intlCalls(text)) {
    // The one allowed shape: this same call names its zone and pins a 24-hour clock.
    if (!/timeZone\s*:/.test(call)) problems.push('Intl.DateTimeFormat without timeZone');
    if (!/hourCycle\s*:\s*['"]h23['"]/.test(call)) problems.push("Intl.DateTimeFormat without hourCycle 'h23'");
  }
  return problems;
}

test('no console page formats a displayed time with the browser locale or a 12-hour clock', () => {
  for (const file of FILES) {
    const problems = clockProblems(source(file));
    assert.deepEqual(problems, [], `${file}: ${problems.join(', ')}`);
  }
});

test('the clock rule rejects every browser-language shape and accepts only the explicit-zone one', () => {
  assert.deepEqual(clockProblems("new Date(value).toLocaleString()"), ['toLocaleString()']);
  assert.deepEqual(clockProblems("new Date(value).toLocaleTimeString()"), ['toLocaleTimeString()']);
  assert.deepEqual(clockProblems('new Intl.DateTimeFormat("zh-CN",{hour12:true,timeZone:"UTC"})'), ['hour12', 'Intl.DateTimeFormat without hourCycle \'h23\'']);
  assert.deepEqual(clockProblems('new Intl.DateTimeFormat("zh-CN",{hourCycle:"h12",timeZone:"UTC"})'), ["Intl.DateTimeFormat without hourCycle 'h23'"]);
  assert.deepEqual(clockProblems('new Intl.DateTimeFormat("zh-CN",{hourCycle:"h23"})'), ['Intl.DateTimeFormat without timeZone']);
  assert.deepEqual(clockProblems("new Intl.DateTimeFormat('en-CA',{timeZone:zone,hourCycle:'h23'})"), []);
});

test('every displayed time calls the shared clock helper, and knowledge uses it instead of a local one', () => {
  const lines = file => source(file).split('\n').map((line, index) => ({ line, number: index + 1 }));
  for (const [file, token, call] of ROWS) {
    // A row can wrap over a few lines (schedule-records' at()), so the exact call is looked for from the row it starts on.
    const all = lines(file), start = all.findIndex(({ line }) => line.includes(token));
    assert.ok(start >= 0, `${file} no longer has the row "${token}"`);
    const nearby = all.slice(start, start + 6).map(({ line }) => line).join('\n');
    assert.match(nearby, call, `${file}: "${token}" must call ${call} (row ${all[start].number})`);
  }
  // knowledge.js used to shadow the shared clock with a local one; that shadow is what kept its page at the browser locale.
  assert.doesNotMatch(source('knowledge.js'), /\b(?:const|let|var)\s+timestamp\s*=/, 'knowledge.js shadows the shared clock');
  assert.doesNotMatch(source('knowledge.js'), /function\s+timestamp\s*\(/, 'knowledge.js shadows the shared clock');
  // The zone-aware helper lives next to the shared clock, so a page with a " · zone" suffix keeps rendering that zone.
  const boot = source('app/boot.js'), start = boot.indexOf('function timestampAt');
  assert.ok(start >= 0, 'app/boot.js must define timestampAt(value, zone)');
  const definition = boot.slice(start, start + 400);
  assert.match(definition, /timeZone\s*:/, 'timestampAt must pass a timeZone');
  assert.match(definition, /hourCycle\s*:\s*['"]h23['"]/, "timestampAt must pin hourCycle 'h23'");
});

// #691 review: an unreadable time used to be rendered by Intl.format, which threw and let each row show its own
// fallback. timestampAt() returns '' for a bad value, so a row that appends ' · zone' unconditionally printed a bare
// suffix. The shared contract is: an unreadable value gets its own text, never a zone with no reading in front of it.
test('an unreadable time gets its own text instead of a bare zone suffix', () => {
  const page = loadConsole(['static/app.js', 'static/channels/schedules.js'], () => [404, {}]);
  assert.equal(page.run("timestampAt('not-a-date','UTC')"), '');
  assert.equal(page.run("stamped('not-a-date','UTC')"), '时间或时区无法识别');
  assert.equal(page.run("stamped(null,'UTC')"), '时间或时区无法识别');
  assert.equal(page.run("timeText('not-a-date','时间未提供')"), '时间或时区无法识别');
  assert.equal(page.run("timeText(null,'时间未提供')"), '时间未提供');
  assert.equal(page.run("timeText('','时间未提供')"), '时间未提供');
  assert.equal(page.run("timeText('2026-11-18T09:03:00Z','时间未提供')"), '2026-11-18 09:03:00');
  // The shared clock keeps its own meaning of an empty reading, because many other rows slice it.
  assert.equal(page.run("timestamp('not-a-date')"), '');
  assert.equal(page.run("stamped('2026-11-18T09:03:00Z','UTC')"), '2026-11-18 09:03:00 · UTC');
  assert.equal(page.run("scheduleTime('not-a-date','Asia/Shanghai')"), '时间或时区无法识别');
  assert.equal(page.run("scheduleTime('2026-11-18T09:03:00Z','Asia/Shanghai')"), '2026-11-18 17:03:00');
});

// The e2e only checks the shape of a reading, so a helper shifted by hours would still pass. These are fixed instants
// with literal readings, worked out independently (Python zoneinfo): an offset in timestampAt() moves at least one of
// them, and midnight must stay '00' rather than '24'.
test('a fixed instant reads the same in each named zone, and midnight is 00', () => {
  const page = loadConsole(['static/app.js'], () => [404, {}]);
  const readings = page.run(`[
    timestampAt(1795050000000, 'Asia/Shanghai'),
    timestampAt(1795050000000, 'UTC'),
    timestampAt(1795050000000, 'America/New_York'),
    timestampAt(1763481600000, 'Asia/Shanghai')
  ]`);
  // The sandbox returns its own Array, so compare the readings as text.
  assert.equal(readings.join('|'), '2026-11-19 09:00:00|2026-11-19 01:00:00|2026-11-18 20:00:00|2025-11-19 00:00:00');
});

describe('browser-time', () => {
  // Separate runtimes emulate browser time zones without changing the test runner's own zone.
  function inZone(zone,code,files=['static/app.js']){
    const source=`import {loadConsole} from './test/fixtures/console-page.mjs';
      const page=loadConsole(${JSON.stringify(files)},()=>[404,{}]);
      process.stdout.write(JSON.stringify(await page.run(${JSON.stringify(code)})));`;
    return JSON.parse(execFileSync(process.execPath,['--input-type=module','-e',source],{env:{...process.env,TZ:zone},encoding:'utf8'}));
  }

  test('timestamps follow the browser zone across day/year boundaries and accept explicit offsets',async t=>{
    for(const [zone,expected,last] of [
      ['UTC','2026-10-27 20:30:00','2026-12-31 23:59:59'],
      ['Asia/Shanghai','2026-10-28 04:30:00','2027-01-01 07:59:59'],
      ['America/Los_Angeles','2026-10-27 13:30:00','2026-12-31 15:59:59'],
      ['Asia/Kathmandu','2026-10-28 02:15:00','2027-01-01 05:44:59'],
    ])await t.test(zone,()=>{
      const actual=inZone(zone,"['2026-10-27T20:30:00.123Z','2026-10-28T04:30:00+08:00','2026-12-31T23:59:59.999Z'].map(timestamp)");
      assert.deepEqual(actual,[expected,expected,last]);
    });
  });

  test('browser daylight-saving rules apply, and missing or invalid timestamps stay empty',()=>{
    assert.deepEqual(inZone('America/New_York',"['2026-03-08T06:59:59Z','2026-03-08T07:00:00Z','2026-11-01T05:59:59Z','2026-11-01T06:00:00Z'].map(timestamp)"),
      ['2026-03-08 01:59:59','2026-03-08 03:00:00','2026-11-01 01:59:59','2026-11-01 01:00:00']);
    assert.deepEqual(inZone('UTC',"[undefined,null,'','not-a-time'].map(timestamp)"),['','','','']);
    assert.equal(inZone('UTC','timestamp(0)'),'1970-01-01 00:00:00');
  });

  test('timeline, snapshot stream, project tasks, sampling and sync use the same local clock',async t=>{
    for(const [zone,full] of [['Asia/Shanghai','2026-10-28 04:30:00'],['America/Los_Angeles','2026-10-27 13:30:00']])await t.test(zone,()=>{
      const result=inZone(zone,`(() => {
        const at='2026-10-27T20:30:00.123Z',log={created_at:at,content:JSON.stringify({type:'queued',detail:'排队'})};
        const visible=node=>[node.textContent,...node.children.map(visible)].filter(Boolean).join(' ');
        const timeline=step(log).querySelector('time');
        appendSnapshotProgress($('timeline'),log,{type:'snapshot_progress',sha:'abc',files:100,bytes:1000,detail:'已写入 100 个文件'});
        current={id:'101',environment:{tasks:[{id:'recent',updated_at:at,kind:'review.issue',object_number:1,status:'succeeded'}]}};
        usage={id:'101',stats:{running:true,sampled_at:at}};
        return {full:timestamp(at),clock:timeline.textContent,title:timeline.title,dateTime:timeline.dateTime,
          snapshotClock:snapshotProgress.time.textContent,snapshotTitle:snapshotProgress.time.title,snapshotDateTime:snapshotProgress.time.dateTime,
          snapshotOutput:visible(snapshotProgress.output),tasks:visible(activityCards()[2]),sampling:visible(usageCard()),
          sync:syncSummary([{account_name:'Fixture',synced_at:at}])};
      })()`,['static/app.js','static/views.js','static/metrics.js','static/project.js']);
      const clock=full.slice(11,19);
      assert.equal(result.full,full);assert.equal(result.clock,clock);assert.equal(result.title,full);
      assert.equal(result.snapshotClock,clock);assert.equal(result.snapshotTitle,full);
      assert.equal(result.dateTime,'2026-10-27T20:30:00.123Z');assert.equal(result.snapshotDateTime,result.dateTime);
      assert.ok(result.snapshotOutput.includes('['+clock+'] 已写入 100 个文件'));
      // Resource samples include the local date so an old sample cannot look like today's reading.
      assert.ok(result.tasks.includes(full));assert.ok(result.sampling.includes('采样 '+full));
      assert.ok(result.sync.includes('同步于 '+clock));
    });
  });
});

describe('identity-time', () => {
  function page() {
    return loadConsole(['static/app.js', 'static/identity.js'], () => [200, {}]);
  }

  function zoneLabel() {
    const offset = -new Date().getTimezoneOffset(), sign = offset >= 0 ? '+' : '-', abs = Math.abs(offset);
    const hours = Math.floor(abs / 60), minutes = abs % 60;
    return minutes ? `UTC${sign}${hours}:${String(minutes).padStart(2, '0')}` : `UTC${sign}${hours}`;
  }

  test('identity times name the browser time zone and do not look like unlabeled UTC', () => {
    const console = page(), now = Date.now(), zone = zoneLabel();
    const text = console.run(`identityTime(${now})`);
    assert.match(text, new RegExp(`（${zone.replace('+', '\\+')}）$`));
    assert.equal(console.run(`identityTimezoneLabel(new Date(${now}))`), zone);
    // Local getters, not UTC: in a zone east of UTC the hour must differ from getUTCHours unless it is a whole-day offset of 0.
    const date = new Date(now);
    const formattedHour = Number((/ (\d{2}):/.exec(text) || [])[1]);
    assert.equal(formattedHour, date.getHours());
  });

  test('grant expiry is written as remaining minutes, then the absolute time with a zone', () => {
    const console = page(), zone = zoneLabel();
    const remaining = console.run(`identityExpiry(Date.now() + 4 * 60_000 + 500)`);
    assert.match(remaining, /^还剩 5 分钟（/);
    assert.match(remaining, new RegExp(`（.+（${zone.replace('+', '\\+')}））$`));
    const hour = console.run(`identityExpiry(Date.now() + 2 * 60 * 60_000 + 3 * 60_000)`);
    assert.match(hour, /^还剩 2 小时 3 分钟（/);
    const expired = console.run(`identityExpiry(Date.now() - 1)`);
    assert.match(expired, /^已过期（/);
    assert.equal(console.run('identityExpiry(null)'), '未知');
  });
});
