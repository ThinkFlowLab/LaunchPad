import test from 'node:test';
import assert from 'node:assert/strict';
import { loadConsole } from '../../fixtures/console-page.mjs';

const settle = () => new Promise(resolve => setTimeout(resolve, 25));

function policyPage(policy) {
  const page = loadConsole(['static/app.js', 'static/views.js', 'static/project.js'], (method, path) => {
    if (method === 'GET') return [200, {}];
    return [200, {}];
  });
  page.run(`
    me = { id: 'u1', role: 'super_admin', csrf_token: 'csrf' };
    location.hash = '#/projects/101/basic';
    current = {
      id: '101', repository: { id: '101', full_name: 'fixture/project-101' },
      policy: ${JSON.stringify(policy)},
      installed: { installed: true, private: false, owner_login: 'fixture', owner_id: '10', account_name: 'fixture' },
      environment: null, canConfigure: true, rules: null, models: [], section: 'basic', flash: null
    };
    const nativeCreateElement = document.createElement;
    document.createElement = tag => {
      const el = nativeCreateElement(tag);
      if (!el.checkValidity) { el.checkValidity = () => true; el.validity = {}; }
      if (el.tagName === 'FORM') Object.defineProperty(el, 'elements', { get() {
        const controls = el.querySelectorAll('input, select, textarea').filter(control => control.name);
        const named = Object.assign([...controls], {});
        for (const name of new Set(controls.map(control => control.name))) {
          const radios = controls.filter(control => control.name === name && control.type === 'radio');
          named[name] = radios.length ? { value: (radios.find(radio => radio.checked) || {}).value || '' } : controls.find(control => control.name === name);
        }
        return named;
      } });
      return el;
    };
    savedPatch = null;
    CustomEvent = class { constructor(type, init) { this.type = type; this.detail = init && init.detail; } };
    savePolicy = async patch => { savedPatch = patch; };
    card = projectPermissionsPolicyForm(savePolicy, true);
    for (const select of card.settingForm.querySelectorAll('select')) {
      const chosen = select.options.find(option => option.selected);
      select.value = chosen ? chosen.value : '';
    }
    card.settingForm.skipReload = true;
    card.settingForm.dispatchEvent = () => {};
  `);
  return page;
}

test('project delivery gates echo plan_first_mode and save it with the QA gate payload', async () => {
  const page = policyPage({ capability_ceiling: 'develop', auto_merge_policy: 'disallow', review_learning_mode: 'confirm', delivery_gates: { pull_request_qa: true, plan_first_mode: 'confirm' } });
  const form = page.run('card.settingForm');
  const select = form.querySelectorAll('select').find(node => node.name === 'plan_first_mode');
  assert.ok(select, 'delivery gates renders a plan_first_mode select');
  assert.equal(select.getAttribute('aria-label'), '编码前方案对齐模式');
  assert.deepEqual(select.options.map(option => option.value), ['transparent', 'confirm']);
  assert.equal(select.options.find(option => option.selected)?.value, 'confirm');
  assert.match(form.querySelectorAll('label').find(label => label.children.some(child => child.name === 'plan_first_mode'))?.textContent, /编码前方案对齐模式/);

  // Switching back to transparent with the QA gate unchanged sends only delivery_gates.plan_first_mode.
  select.value = 'transparent';
  form.listeners.submit[0]({ preventDefault() {} });
  await settle();
  assert.deepEqual(JSON.parse(JSON.stringify(page.run('savedPatch'))), { delivery_gates: { plan_first_mode: 'transparent' } });

  // Changing both gates at once keeps both keys in one PATCH.
  const fresh = policyPage({ capability_ceiling: 'develop', auto_merge_policy: 'disallow', review_learning_mode: 'confirm', delivery_gates: { pull_request_qa: true } });
  const freshForm = fresh.run('card.settingForm');
  const freshSelect = freshForm.querySelectorAll('select').find(node => node.name === 'plan_first_mode');
  assert.equal(freshSelect.options.find(option => option.selected)?.value, 'transparent');
  freshSelect.value = 'confirm';
  freshForm.querySelectorAll('input').find(node => node.name === 'pull_request_qa').checked = false;
  freshForm.listeners.submit[0]({ preventDefault() {} });
  await settle();
  assert.deepEqual(JSON.parse(JSON.stringify(fresh.run('savedPatch'))), { delivery_gates: { pull_request_qa: false, plan_first_mode: 'confirm' } });
});

test('project delivery gates expose review check conclusion, fail-closed, and request-changes controls', async () => {
  const page = policyPage({
    capability_ceiling: 'comment',
    auto_merge_policy: 'disallow',
    review_learning_mode: 'confirm',
    delivery_gates: {
      pull_request_qa: true,
      plan_first_mode: 'transparent',
      review_check_blocking_conclusion: 'failure',
      review_check_fail_closed: true,
      review_request_changes_on_veto: false,
    },
  });
  const form = page.run('card.settingForm');
  const blockingSel = form.querySelectorAll('select').find(node => node.name === 'review_check_blocking_conclusion');
  const failClosed = form.querySelectorAll('input').find(node => node.name === 'review_check_fail_closed');
  const reqChanges = form.querySelectorAll('input').find(node => node.name === 'review_request_changes_on_veto');
  assert.ok(blockingSel && failClosed && reqChanges);
  assert.equal(blockingSel.value, 'failure');
  assert.equal(failClosed.checked, true);
  assert.equal(reqChanges.checked, false);

  blockingSel.value = 'action_required';
  failClosed.checked = false;
  reqChanges.checked = true;
  form.listeners.submit[0]({ preventDefault() {} });
  await settle();
  assert.deepEqual(JSON.parse(JSON.stringify(page.run('savedPatch'))), {
    delivery_gates: {
      review_check_blocking_conclusion: 'action_required',
      review_check_fail_closed: false,
      review_request_changes_on_veto: true,
    },
  });
});
