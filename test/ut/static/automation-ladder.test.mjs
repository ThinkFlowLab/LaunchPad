import test from 'node:test';
import assert from 'node:assert/strict';
import { loadConsole } from '../../fixtures/console-page.mjs';

const SCRIPTS = ['static/i18n.js', 'static/app.js', 'static/views.js', 'static/project.js'];

test('automationLadder builds compact progressive segmented radio controls with SVG icons, hover tooltips, and state syncing', () => {
  const page = loadConsole(SCRIPTS, () => [200, {}]);
  const res = JSON.parse(JSON.stringify(page.run(`(() => {
    const changes = [];
    const ladder = automationLadder({
      name: 'capability_ceiling',
      legend: '能力上限',
      options: githubWriteLadderItems(projectCeilingOptions),
      value: 'issue',
      onChange: value => changes.push(value),
    });
    const steps = ladder.querySelectorAll('.automation-ladder-step');
    const radios = ladder.querySelectorAll('input.automation-ladder-input');
    const icons = ladder.querySelectorAll('svg.automation-ladder-icon');
    const tips = ladder.querySelectorAll('[role=tooltip]');
    const initialStates = steps.map(s => ({
      value: s.dataset.value,
      tone: s.dataset.tone,
      passed: s.classList.contains('is-passed'),
      current: s.classList.contains('is-current'),
      future: s.classList.contains('is-future'),
      title: s.querySelector('.automation-ladder-title span').textContent,
      tipBody: s.querySelector('.automation-ladder-tip-body').textContent,
      hasAriaDescribedBy: !!s.querySelector('input').getAttribute('aria-describedby'),
    }));
    const initialSummary = ladder.querySelector('[data-ladder-summary]').textContent;
    const hasLegacyBloat = !!(
      ladder.querySelector('.automation-ladder-scale')
      || ladder.querySelector('.automation-ladder-rail')
      || ladder.querySelector('.automation-ladder-badge')
      || ladder.querySelector('.automation-ladder-kicker')
      || ladder.querySelector('.automation-ladder-summary-pill')
    );

    // Switch via setter and verify progressive state & quiet caption update.
    ladder.value = 'develop';
    const afterSet = steps.map(s => [s.dataset.value, s.classList.contains('is-passed'), s.classList.contains('is-current')]);
    const developSummary = ladder.querySelector('[data-ladder-summary]').textContent;

    // Disable highest step directly: disabled class and tooltip warning both activate.
    ladder.controls.get('merge').disabled = true;
    ladder.sync();
    const mergeStep = steps[4];
    const mergeDisabledState = {
      stepDisabled: mergeStep.classList.contains('is-disabled'),
      tipHidden: mergeStep.querySelector('.automation-ladder-tip-disabled').hidden,
    };

    // Inherited fieldset:disabled state marks segments disabled without showing the per-option ceiling warning.
    const readRadio = ladder.controls.get('read');
    readRadio.matches = selector => selector === ':disabled';
    ladder.sync();
    const inheritedDisabledState = {
      stepDisabled: steps[0].classList.contains('is-disabled'),
      tipHidden: steps[0].querySelector('.automation-ladder-tip-disabled').hidden,
    };
    delete readRadio.matches;

    // Trigger native change listener on comment radio.
    const commentRadio = ladder.controls.get('comment');
    for (const r of radios) r.checked = r === commentRadio;
    for (const fn of commentRadio.listeners.change || []) fn({ target: commentRadio });

    return {
      legend: ladder.querySelector('legend').textContent,
      stepCount: steps.length,
      radioCount: radios.length,
      iconCount: icons.length,
      tipCount: tips.length,
      hasLegacyBloat,
      initialStates,
      initialSummary,
      afterSet,
      developSummary,
      mergeDisabledState,
      inheritedDisabledState,
      finalValue: ladder.value,
      changes,
    };
  })()`)));

  assert.equal(res.legend, '能力上限');
  assert.equal(res.stepCount, 5);
  assert.equal(res.radioCount, 5);
  assert.equal(res.iconCount, 5);
  assert.equal(res.tipCount, 5);
  assert.equal(res.hasLegacyBloat, false);
  assert.deepEqual(res.initialStates.map(s => s.title), ['只读', '可评论', '可提 Issue', '可开 PR', '可合并']);
  assert.deepEqual(res.initialStates.map(s => [s.passed, s.current, s.future]), [
    [true, false, false],
    [true, false, false],
    [false, true, false],
    [false, false, true],
    [false, false, true],
  ]);
  assert.ok(res.initialStates.every(s => s.hasAriaDescribedBy && s.tipBody.length > 10));
  assert.match(res.initialSummary, /新建 Issue/);
  assert.deepEqual(res.afterSet, [
    ['read', true, false],
    ['comment', true, false],
    ['issue', true, false],
    ['develop', false, true],
    ['merge', false, false],
  ]);
  assert.match(res.developSummary, /交付 bot PR/);
  assert.deepEqual(res.mergeDisabledState, { stepDisabled: true, tipHidden: false });
  assert.deepEqual(res.inheritedDisabledState, { stepDisabled: true, tipHidden: true });
  assert.equal(res.finalValue, 'comment');
  assert.deepEqual(res.changes, ['comment']);
});

test('automationLadder standalone legacy option does not falsely mark progressive steps as passed, and preset builders map by semantics', () => {
  const page = loadConsole([...SCRIPTS, 'static/channels.js'], () => [200, {}]);
  const res = JSON.parse(JSON.stringify(page.run(`(() => {
    const taskOpts = groupTaskLadderItems([...groupTaskOptions, ['custom', '保留旧权限', '旧版自定义权限说明']]);
    const taskLadder = automationLadder({ name: 'binding_task_mode', legend: '项目任务权限', options: taskOpts, value: 'custom' });
    const customStates = taskLadder.querySelectorAll('.automation-ladder-step').map(s => ({
      value: s.dataset.value,
      standalone: s.classList.contains('is-standalone'),
      passed: s.classList.contains('is-passed'),
      current: s.classList.contains('is-current'),
    }));
    const customSummary = taskLadder.querySelector('[data-ladder-summary]').textContent;

    const autoMerge = autoMergeLadderItems(projectAutoMergeOptions);
    const participation = participationLadderItems();
    const grants = memberGrantLadderItems([
      ['只读：提问和查看任务', ['tasks.read']],
      ['成员：提问、创建任务、管理自己发起的任务', ['tasks.read', 'tasks.write']],
      ['项目管理员：本项目的全部能力，也能再授权', ['all']],
    ]);
    const adminOnlyGrant = memberGrantLadderItems([
      ['项目管理员：本项目的全部能力，也能再授权', ['all']],
    ]);
    return { customStates, customSummary, autoMerge, participation, grants, adminOnlyGrant };
  })()`)));

  assert.deepEqual(res.customStates, [
    { value: 'none', standalone: false, passed: false, current: false },
    { value: 'read', standalone: false, passed: false, current: false },
    { value: 'create', standalone: false, passed: false, current: false },
    { value: 'write', standalone: false, passed: false, current: false },
    { value: 'custom', standalone: true, passed: false, current: true },
  ]);
  assert.equal(res.customSummary, '旧版自定义权限说明');
  assert.deepEqual(res.autoMerge.map(x => [x.value, x.icon, x.tone]), [
    ['disallow', 'shieldLock', 0],
    ['non_bot_only', 'splitGuard', 2],
    ['allow_all', 'rocket', 4],
  ]);
  assert.deepEqual(res.participation.map(x => [x.value, x.icon, x.tone]), [
    ['mentions', 'atMention', 0],
    ['questions', 'questionChat', 2],
    ['all', 'radarWaves', 4],
  ]);
  assert.deepEqual(res.grants.map(x => [x.title, x.icon, x.tone]), [
    ['只读', 'eye', 0],
    ['成员', 'memberUser', 2],
    ['项目管理员', 'adminShield', 4],
  ]);
  assert.deepEqual(res.adminOnlyGrant.map(x => [x.title, x.icon, x.tone, x.modeTag]), [
    ['项目管理员', 'adminShield', 4, '项目管理员'],
  ]);
});

test('segmentedField shows fixed choices as plain text segments and stands in for a select in a form', () => {
  const page = loadConsole(SCRIPTS, () => [200, {}]);
  const res = JSON.parse(JSON.stringify(page.run(`(() => {
    const changes = [];
    const field = segmentedField('投递模式', [
      ['immediate', '立即', '每条事件单独投递。'],
      ['digest', '合并', '攒到摘要时间一起投递。'],
      ['off', '停用', '', true],
    ], { name: 'delivery_mode', value: 'digest', testId: 'delivery-mode', onChange: value => changes.push(value) });
    const steps = field.querySelectorAll('.automation-ladder-step');
    const summary = () => field.querySelector('[data-ladder-summary]').textContent;
    const first = {
      legend: field.querySelector('legend').textContent,
      testId: field.dataset.testid,
      ladder: field.dataset.ladder,
      names: [...field.controls.values()].map(radio => radio.name),
      titles: steps.map(step => step.querySelector('.automation-ladder-title span').textContent),
      icons: field.querySelectorAll('svg.automation-ladder-icon').length,
      passed: steps.filter(step => step.classList.contains('is-passed')).length,
      disabled: steps.map(step => step.classList.contains('is-disabled')),
      value: field.value,
      summary: summary(),
      text: field.textContent,
    };
    // Picking another segment reports it once and changes the note.
    const immediate = field.controls.get('immediate');
    for (const radio of field.controls.values()) radio.checked = radio === immediate;
    for (const fn of immediate.listeners.change || []) fn({ target: immediate });
    const picked = { value: field.value, summary: summary() };
    // A restored draft sets the radios directly; sync() then redraws the control.
    for (const [value, radio] of field.controls) radio.checked = value === 'digest';
    field.sync();
    const restored = { value: field.value, summary: summary(), current: steps.map(step => step.classList.contains('is-current')) };
    // Two unnamed fields keep separate radio groups.
    const [one, two] = [segmentedField('甲', [['a', 'A']]), segmentedField('乙', [['a', 'A']])];
    return { first, picked, restored, changes, separate: one.controls.get('a').name !== two.controls.get('a').name };
  })()`)));

  assert.equal(res.first.legend, '投递模式');
  assert.equal(res.first.testId, 'delivery-mode');
  assert.equal(res.first.ladder, 'delivery_mode');
  assert.deepEqual(res.first.names, ['delivery_mode', 'delivery_mode', 'delivery_mode']);
  assert.deepEqual(res.first.titles, ['立即', '合并', '停用']);
  assert.equal(res.first.icons, 0);
  assert.equal(res.first.passed, 0, 'plain choices have no tiers to pass');
  assert.doesNotMatch(res.first.text, /第 \d+ 档/);
  assert.deepEqual(res.first.disabled, [false, false, true]);
  assert.equal(res.first.value, 'digest');
  assert.equal(res.first.summary, '攒到摘要时间一起投递。');
  assert.deepEqual(res.picked, { value: 'immediate', summary: '每条事件单独投递。' });
  assert.deepEqual(res.restored, { value: 'digest', summary: '攒到摘要时间一起投递。', current: [false, true, false] });
  assert.deepEqual(res.changes, ['immediate']);
  assert.equal(res.separate, true);
});
