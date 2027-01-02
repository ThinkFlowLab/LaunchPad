import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { consoleModulePaths, readConsoleScriptSync, readStaticAsset } from '../../../../dist/console/modules.js';

test('a console manifest concatenates its modules in order', () => {
  assert.equal(readConsoleScriptSync('test/fixtures/console-modules/entry.js'), 'var left = 1;\nvar right = 2;\n');
});

test('a script that is not a manifest is left unchanged', () => {
  const raw = readFileSync('test/fixtures/console-modules/parts/a.js', 'utf8');
  assert.equal(readConsoleScriptSync('test/fixtures/console-modules/parts/a.js'), raw);
  assert.equal(consoleModulePaths('function ready() {}\n'), null);
});

test('a manifest with a path outside its directory is refused', () => {
  assert.throws(() => readConsoleScriptSync('test/fixtures/console-modules/escape.js'), /escapes its directory/);
});

test('a manifest that does not match the grammar is refused', () => {
  assert.throws(() => consoleModulePaths('/** @console-modules\n * Not a path\n */\n'), /malformed/);
});

test('the views asset and the console sandbox load the same script with one log renderer', async () => {
  const served = await readStaticAsset('static', 'views.js');
  const sandbox = readConsoleScriptSync('static/views.js');
  assert.ok(served.equals(Buffer.from(sandbox)));
  assert.equal(sandbox.match(/^function step\(/gm)?.length, 1);
});

// The split keeps the original source order. These names are far apart in each page, so a module
// listed too early or too late fails here before a browser test has to draw the page.
test('split console pages still define their entry functions in source order', () => {
  const pages = {
    'static/project.js': ['function renderProject', 'function projectPermissionsPolicyForm', 'function membersSection', 'function integrationsSection', 'function schedulesSection'],
    'static/workspace.js': ['function roleCapacityMeta(', 'function renderWorkbenchTaskRow(', 'function renderDeliveryChainPanel(', 'function deliveryDetailSection(', 'function workSection(', 'async function renderProjects(', 'function projectHealthSection('],
    'static/views.js': ['function openTask(', 'function refreshTask(', 'function renderTaskHeader(', 'function renderTaskSummaryBody(', 'function refreshLive(', 'function renderTimeline(',
      'function renderRoleRunTimeline(', 'function appendSnapshotProgress(', 'function step(', 'function projectLifecycleControl'],
    'static/channels.js': ['async function renderFeishuBindingsPage', 'async function channelSchedules', 'async function channelEventSubscriptions', 'function channelLink'],
    'static/roles.js': ['function rolesConsole', 'function roleSettingsCard'],
    'static/settings.js': ['function settingsRoute', 'function renderSettings(', 'function retentionCard(', 'const settingsCards =', 'function installationDetail', 'function serviceRoleCard'],
    'static/onboarding.js': ['function wizardForm', 'function githubLoginForm', 'async function renderOnboarding'],
    'static/app.js': ['async function api', 'async function route', 'async function render'],
    'static/management.js': ['function renderManagementMarkdown(', 'function managementChatState(', 'function managementReceiptBody(', 'async function openManagementChat(', 'async function renderManagement('],
  };
  for (const [file, markers] of Object.entries(pages)) {
    const source = readConsoleScriptSync(file);
    assert.equal(source.includes('@console-modules'), false, file);
    let at = -1;
    for (const marker of markers) {
      const next = source.indexOf(marker);
      assert.ok(next > at, `${file} missing ${marker}`);
      at = next;
    }
  }
});
