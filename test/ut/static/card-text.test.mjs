import test from 'node:test';
import assert from 'node:assert/strict';
import { loadConsoleShell } from '../../fixtures/console-shell.mjs';

const page = loadConsoleShell();
const call = (name, ...args) => page.run(`${name}(...${JSON.stringify(args)})`);

test('cardText keeps the words of Markdown and drops its marks', () => {
  const cases = [
    ['**Where:** `src/a.ts` breaks', 'Where: src/a.ts breaks'],
    // The server stores a question on one line and may cut it in the middle of a mark.
    ['Decide. **Where:** see `static/wor…', 'Decide. Where: see static/wor…'],
    ['## Problem\n\nThe *list* is ~~wrong~~ __very__ _slow_', 'Problem The list is wrong very slow'],
    ['one ## Cause two', 'one Cause two'],
    ['- first\n- [x] second\n* third', 'first · second · third'],
    ['1. first\n2. second', '1. first 2. second'],
    ['> quoted\n> again', 'quoted again'],
    ['见[文档](https://example.test/a_(b) "t")与 ![图](https://example.test/x.png)', '见文档与 图'],
    ['cut [link](https://example.te…', 'cut link'],
    ['before\n---\nafter', 'before after'],
    ['```js\nconst a = b ** 2;\n```', 'const a = b ** 2;'],
    ['| a | b |\n|---|:--|\n| 1 | 2 |', '| a | b | | 1 | 2 |'],
    ['\\*literal\\* and \\`tick\\`', '*literal* and `tick`'],
    // HTML of a GitHub body goes, comments included; words that only look like it stay.
    ['<details><summary>More</summary>text<br/>end</details><!-- bot:marker -->', 'More text end'],
    ['<img src=x onerror=alert(1)>hi', 'hi'],
    ['cut <!-- bot:mar', 'cut'],
    ['Array<string> and a < b > c, <https://example.test>', 'Array<string> and a < b > c, https://example.test'],
    // Not Markdown.
    ['src/**/a.ts and lib/*.ts, 2 * 3 * 4, snake_case_name, __init__.py is C# 9', 'src/**/a.ts and lib/*.ts, 2 * 3 * 4, snake_case_name, __init__.py is C# 9'],
    ['call __init__() _now_. Then __stop__.', 'call __init__() now. Then stop.'],
    ['改 3 个文件（见 #12）', '改 3 个文件（见 #12）'],
    // The work type a task nobody named is stored under.
    ['development.issue #5', '开发 Issue #5'], ['改 2 文件 · review.pr #7', '改 2 文件 · 检视 PR #7'],
    ['', ''], [null, ''],
  ];
  for (const [text, plain] of cases) assert.equal(call('cardText', text), plain, JSON.stringify(text));
});

test('a task is titled by its words, and by its work only when it has none', () => {
  assert.equal(call('humanTaskTitle', { summary: '**修复** `a.ts`' }), '修复 a.ts');
  assert.equal(call('humanTaskTitle', { summary: 'task.request' }), '普通任务');
  assert.equal(call('humanTaskTitle', { summary: '', kind: 'review.pr', object_number: 7 }), '检视 PR #7');
  assert.equal(call('humanTaskTitle', { summary: '', task_id: 'abcdefabcdefabc' }), '任务 abcdefabcdef');
});

test('a length in hours reads in days, hours and minutes', () => {
  const cases = [[1369.4, '57 天 1 小时'], [48, '2 天'], [3.5, '3 小时 30 分钟'], [0.25, '15 分钟'], [0, '少于 1 分钟'], [null, '少于 1 分钟']];
  for (const [hours, text] of cases) assert.equal(call('hoursText', hours), text);
});

const text = node => node ? [node.textContent, ...node.children.map(text)].filter(Boolean).join(' ') : '';
const titles = node => [node.title, ...node.children.flatMap(titles)].filter(Boolean);
const daysAgo = days => new Date(Date.now() - days * 86400_000).toISOString();
// What a reader of these pages must not meet: a Markdown mark, an HTML tag, a work type, hours such as 1369.4h.
const internal = /\*\*|`|\]\(|^#+ |<\/?[a-z]|\b(?:development|review|workflow)\.(?:issue|pr)\b|\d\.\d+ ?h\b/m;
const draw = (name, ...args) => page.run(`${name}(...${JSON.stringify(args)})`);

test('a decision card shows words only, and says what it has waited for', () => {
  const card = draw('renderWorkbenchDecisionCard', { repository_id: '101', task_id: 't1', source_type: 'task', title: 'development.issue #5', waiting_since: daysAgo(42), can_respond_directly: true, can_write_tasks: true,
    decision: { kind: 'decision', question: '按哪种方式处理？**Where:** `src/a.ts` <img src=x onerror=alert(1)>', context: '见 [说明](https://example.test) 与 **现状', resume_hint: '从 `main` 继续',
      options: [{ id: 'A', title: '改 `a.ts`', summary: '**快**', pros: '`小`', cons: '*慢*', recommended: true }], missing_items: ['`QPS` 基线'] } }, { canWriteTasks: true });
  const shown = text(card);
  assert.doesNotMatch(shown, internal);
  for (const words of ['开发 Issue #5', '需决定：按哪种方式处理？Where: src/a.ts', '见 说明 与 现状', '方案 A：改 a.ts', '优点：小 · 代价：慢', 'QPS 基线', '确认后：从 main 继续', '等待回复 42 天']) assert.ok(shown.includes(words), words);
});

test('a pull request card has one waiting time; its age and limit are in the hint of the stale mark', () => {
  const pr = { repository_id: '101', number: 7, title: 'fix: `parse` **all**', is_bot_pr: true, summary: 'development.issue #5', source_issue_number: 5, waiting_since: daysAgo(42),
    high_risk_stale: true, high_risk_sla_hours: 24, age_hours: 1369.4, high_risk_reasons: ['CI 配置'] };
  const card = draw('renderWorkbenchReviewCard', pr), shown = text(card);
  assert.doesNotMatch(shown, internal);
  for (const words of ['PR #7 · fix: parse all', '高风险滞留', '来源 Issue #5', '开发 Issue #5', '等待检视 42 天']) assert.ok(shown.includes(words), words);
  assert.equal(shown.match(/\d+ (?:天|小时|分钟)/g).length, 1, shown);
  assert.ok(titles(card).includes('PR 已开放 57 天 1 小时，超过高风险 PR 的 24 小时处理期限；CI 配置'));
});

test('inbox, task and delivery rows name their work in words', () => {
  const task = { id: 't1', task_id: 't1', repository_id: '101', kind: 'development.issue', object_number: 5, summary: 'development.issue #5', status: 'needs_help', priority: 'P2', updated_at: daysAgo(2), waiting_since: daysAgo(2) };
  for (const row of [draw('consoleTaskRow', task, true), draw('renderWorkbenchBlockerRow', task)]) {
    assert.doesNotMatch(text(row), internal);
    assert.ok(text(row).includes('开发 Issue #5'), text(row));
  }
  const item = { object_type: 'pr', number: 7, title: '**All** `a.ts`', detail_url: '#/x', bucket: 'needs_human', high_risk_stale: true, age_hours: 30.5, shared_issues: [], task: null, waiting_since: daysAgo(3),
    stages: [{ key: 'pr', title: 'PR', state: 'active', label: '进行中', detail: '`x`' }], headline: { now: '看 **这里**', blocked_on: '`CI` 失败', waiting_on: { actor: 'human', label: '等你处理失败检查', since: daysAgo(3) } } };
  const attention = { attention: { decisions: [], blockers: [], can_write_tasks: true } };
  const row = page.run(`(() => { const item = ${JSON.stringify(item)}, detail = ${JSON.stringify(attention)}; return renderWorkRow(item, { open: true, detail: renderWorkDetail(item, { detail }, {}), onToggle() {} }); })()`);
  assert.doesNotMatch(text(row) + titles(row).join(' '), internal);
  for (const words of ['All a.ts', '3 天', '看 这里', 'CI 失败']) assert.ok(text(row).includes(words), text(row));
  assert.ok(titles(row).some(title => title.startsWith('PR 已开放 1 天 6 小时')), titles(row).join(' '));
});
