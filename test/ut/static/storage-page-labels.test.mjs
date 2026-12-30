import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { readConsoleScriptSync } from '../../../dist/console/modules.js';
import { loadConsole } from '../../fixtures/console-page.mjs';

// #799: a project administrator opens #/settings/storage, so the page has to name it 存储 and speak plainly: the
// category bar is not "全局设置", the two tables name what they count, and the original terms stay in the th title.
const scripts = ['static/app.js', 'static/views.js', 'static/costs.js', 'static/project.js', 'static/settings.js', 'static/onboarding.js'];
const textOf = node => [node.textContent, ...node.children.flatMap(textOf)].join(' ');
const byTag = (node, tag) => node.children.flatMap(child => [...(child.tagName === tag.toUpperCase() ? [child] : []), ...byTag(child, tag)]);
const pageFor = (role, extra = [], hash = '#/settings/storage') => {
  const page = loadConsole([...scripts, ...extra], (method, path) => {
    if (method === 'GET' && path === '/api/storage') return [200, { refreshed_at: '2026-11-15T08:00:00.000Z', alerts: [], projects: [{ repository_id: '101', name: 'fixture/project-101',
      files: { count: 1, bytes: 10 }, records: {}, blobs: { count: 0, bytes: 0 }, open: { count: 0, bytes: 0 }, manager: null,
      computer: { total_bytes: 100, complete: true, scanned_at: '2026-11-15T08:00:00.000Z' } }] }];
    if (method === 'GET' && path.startsWith('/api/storage/metrics')) return [200, { range: '24h', step_ms: 300_000, interval_ms: 60_000, retention_days: 7, first_sample_at: null, at: [], series: {}, counts: {}, current: null }];
    throw new Error('Unexpected request: ' + method + ' ' + path);
  });
  const nextTab = 'settings';
  page.run(`me = { role: '${role}', repositories: ['101'], csrf_token: 'csrf', can_manage_feishu_apps: false, can_manage_org_github_apps: false }; location.hash = '${hash}'; tab = '${nextTab}';`);
  return page;
};

test('the storage page speaks plainly without its old jargon in the headers', async () => {
  const page = pageFor('project_admin');
  await page.run('renderSettings(renderVersion)');
  const panel = page.$('settings-panel'), shown = textOf(panel);
  // The intro says what is counted and how often, not how the snapshot is implemented.
  assert.match(shown, /这里统计/, 'the opening note says what this page counts');
  assert.match(shown, /每 5 分钟更新一次/, 'and how often it updates');
  assert.match(shown, /每 24 小时执行一次，每日 04:00（Asia\/Shanghai）触发/, 'states daily scheduled disk scan cadence');
  assert.doesNotMatch(shown, /轨迹文件按运行保存模型请求/, 'the implementation paragraph is gone');
  // Headers are words a project administrator can read; the old term is still there for anyone who knows it.
  const headers = byTag(panel, 'th');
  const caption = text => headers.find(header => header.textContent === text);
  for (const [text, term] of [['文件块', 'blob'], ['管理过程记录', 'manager 轨迹'], ['运行日志', 'runner journal'], ['Git 仓库缓存', 'git 存储'], ['工作目录缓存', 'HOME 缓存']]) {
    const header = caption(text);
    assert.ok(header, `a ${text} column header exists`);
    assert.equal(header.getAttribute('title'), term, `${text} keeps the original term in its title`);
  }
  for (const term of ['blob', 'manager 轨迹', 'runner journal', 'git 存储', 'HOME 缓存']) assert.ok(!headers.some(header => header.textContent === term), `no header is just ${term}`);
  assert.equal(byTag(panel, 'nav')[0].getAttribute('aria-label'), '系统设置类别');
});

test('both project_admin and super_admin open unified 监控与存储 under 系统设置 (#/settings/storage), scoped by role', async () => {
  const page = pageFor('project_admin', ['static/channel-console.js']);
  await page.run('renderSettings(renderVersion)');
  const nav = byTag(page.$('settings-panel'), 'nav')[0];
  assert.equal(nav.getAttribute('aria-label'), '系统设置类别');
  const activeLink = byTag(nav, 'a').find(a => a.getAttribute('aria-current') === 'page');
  assert.equal(activeLink.textContent, '监控与存储');
  assert.equal(activeLink.href, '#/settings/storage');
  assert.equal(page.$('settings-panel').querySelector('.project-subtabs'), null);

  // Even if /api/storage returned extra host fields, non-super-admin storage view never renders host-ops-only cards.
  const memberPage = loadConsole([...scripts, 'static/channel-console.js'], (method, path) => {
    if (method === 'GET' && path === '/api/storage') return [200, {
      refreshed_at: '2026-11-15T08:00:00.000Z',
      alerts: [{ where: 'control', free_bytes: 1, total_bytes: 10, reserve_bytes: 5 }],
      overview: { machine: { total_bytes: 100 }, launchpad: { total_bytes: 10 }, projects: [] },
      host: { known: { control_database: 1024 }, unmeasured: [] },
      totals: { control: {}, manager: null },
      runtime: { sampled_at: '2026-11-15T08:00:00.000Z', stalls: null, slow_sql: { window_hours: 24, threshold_ms: 100, totals: { count: 0, total_ms: 0, max_ms: 0, p95_ms: 0 }, hours: [], top_statements: [] } },
      projects: [{ repository_id: '101', name: 'fixture/project-101', files: { count: 1, bytes: 10 }, records: {}, blobs: { count: 0, bytes: 0 }, open: { count: 0, bytes: 0 }, manager: null, computer: { total_bytes: 100, complete: true, scanned_at: '2026-11-15T08:00:00.000Z' } }],
    }];
    throw new Error('Unexpected request: ' + method + ' ' + path);
  });
  memberPage.run("me = { id: 'u2', role: 'project_admin', repositories: ['101'], csrf_token: 'csrf', can_manage_feishu_apps: false }; location.hash = '#/settings/storage'; tab = 'settings';");
  await memberPage.run('renderSettings(renderVersion)');
  const memberText = textOf(memberPage.$('settings-panel'));
  assert.match(memberText, /按项目/);
  assert.match(memberText, /项目电脑/);
  assert.doesNotMatch(memberText, /运行阻塞与慢查询|采集明细|空间回收|磁盘扫描计划|预编译镜像缓存|磁盘空间告警/);

  const platform = pageFor('super_admin', ['static/channel-console.js']);
  await platform.run('renderSettings(renderVersion)');
  assert.equal(byTag(platform.$('settings-panel'), 'nav')[0].getAttribute('aria-label'), '系统设置类别');
  const subtabs = platform.$('settings-panel').querySelector('.project-subtabs');
  assert.ok(subtabs, 'super_admin sees the four in-page subtabs');
  assert.deepEqual(
    byTag(subtabs, 'a').map(a => [a.textContent, a.href]),
    [
      ['主机与容器', '#/settings/storage'],
      ['队列与吞吐', '#/settings/storage?tab=queues'],
      ['运行健康', '#/settings/storage?tab=health'],
      ['存储与清理', '#/settings/storage?tab=storage'],
    ],
  );
});

test('a super administrator still sees the platform category bar, and the storage subtab keeps plain headers and breakdown rows', async () => {
  const page = pageFor('super_admin', [], '#/settings/storage?tab=storage');
  await page.run('renderSettings(renderVersion)');
  const panel = page.$('settings-panel');
  assert.equal(byTag(panel, 'nav')[0].getAttribute('aria-label'), '系统设置类别', 'the platform category bar keeps its name');
  // The same plain headers apply to both roles.
  assert.ok(byTag(panel, 'th').some(header => header.textContent === '文件块'));
  // The super admin host breakdown table includes the dedicated channel-resources, channel-cards and webhook-bodies directory rows.
  const pageWithHost = loadConsole(scripts, (method, path) => {
    if (method === 'GET' && path === '/api/storage') return [200, {
      refreshed_at: '2026-11-15T08:00:00.000Z', alerts: [], projects: [],
      host: { known: { control_database: 1024, control_trajectories: 2048, git_cache: 0, public_boards: 0, browser_evidence: 0, channel_resources: 4096, channel_cards: 2048, caretaking: 1024, sync_blobs: 512, webhook_bodies: 8192 }, unmeasured: [] },
    }];
    throw new Error('Unexpected request: ' + method + ' ' + path);
  });
  pageWithHost.run("me = { role: 'super_admin', repositories: [], csrf_token: 'csrf' }; location.hash = '#/settings/storage?tab=storage';");
  await pageWithHost.run('renderSettings(renderVersion)');
  assert.match(textOf(pageWithHost.$('settings-panel')), /飞书附件存储 channel-resources/);
  assert.match(textOf(pageWithHost.$('settings-panel')), /飞书交互卡片 channel-cards/);
  assert.match(textOf(pageWithHost.$('settings-panel')), /仓库概览与看护 caretaking/);
  assert.match(textOf(pageWithHost.$('settings-panel')), /文件同步对象缓存 sync-blobs/);
  assert.match(textOf(pageWithHost.$('settings-panel')), /Webhook 正文 webhook-bodies/);
});

test('#1268 storage page shows unfinished tasks holding workspace directories', async () => {
  const page = loadConsole(scripts, (method, path) => {
    if (method === 'GET' && path === '/api/storage') return [200, {
      refreshed_at: '2026-11-15T08:00:00.000Z',
      alerts: [],
      projects: [{
        repository_id: '101',
        name: 'fixture/project-101',
        files: { count: 1, bytes: 10 },
        records: {},
        blobs: { count: 0, bytes: 0 },
        open: { count: 0, bytes: 0 },
        manager: null,
        computer: { total_bytes: 100, complete: true, scanned_at: '2026-11-15T08:00:00.000Z' },
        unfinished_workspaces: [
          { task_id: '179251c2abcd1234', kind: 'development.issue', status: 'retry_wait', object_number: 42, attempt: 9, directories: 14, active: 2, releasable: 12, bytes: 10 * 1024 * 1024 },
        ],
      }],
    }];
    throw new Error('Unexpected request: ' + method + ' ' + path);
  });
  page.run("me = { role: 'project_admin', repositories: ['101'], csrf_token: 'csrf' }; location.hash = '#/storage'; tab = 'storage';");
  await page.run('renderPersonalStorage(renderVersion)');
  const panel = page.$('storage-panel'), shown = textOf(panel);
  assert.match(shown, /未结束任务持有的工作区目录/);
  assert.match(shown, /179251c2/);
  assert.match(shown, /14 个（2 个在用，12 个待清理）/);
  const links = byTag(panel, 'a').map(a => a.getAttribute('href'));
  assert.ok(links.includes('#/tasks/179251c2abcd1234'), 'task link points to task detail page');
});

test('#1402 storage page renders hourly stall and slow-SQL diagnostics for super admin and distinguishes empty vs unattached', async () => {
  // 1. Populated hourly stalls and PostgreSQL slow statements.
  const populated = loadConsole(scripts, (method, path) => {
    if (method === 'GET' && path === '/api/storage') return [200, {
      refreshed_at: '2026-12-02T03:00:00.000Z',
      alerts: [],
      projects: [],
      runtime: {
        sampled_at: '2026-12-02T03:05:00.000Z',
        stalls: {
          window_hours: 24, stall_threshold_ms: 2000, slow_request_threshold_ms: 5000,
          totals: { stall_count: 2, blocked_ms: 5500, blocked_seconds: 5.5, max_ms: 3500, p95_ms: 3500, slow_request_count: 1 },
          hours: [{ hour: '2026-12-02T02:00:00.000Z', stall_count: 2, blocked_ms: 5500, blocked_seconds: 5.5, max_ms: 3500, p95_ms: 3500, slow_request_count: 1 }],
        },
        slow_sql: {
          window_hours: 24, threshold_ms: 100,
          totals: { count: 4, total_ms: 1100, max_ms: 420, p95_ms: 420 },
          hours: [{
            hour: '2026-12-02T02:00:00.000Z',
            count: 4, total_ms: 1100, max_ms: 420, p95_ms: 420,
            top_statements: [],
          }],
          top_statements: [
            { fingerprint: 'SELECT sum(cost) FROM model_requests WHERE repository_id=?', command: 'SELECT', count: 3, total_ms: 920, max_ms: 420, p95_ms: 420 },
            { fingerprint: 'SELECT * FROM tasks WHERE id=?', command: 'SELECT', count: 1, total_ms: 180, max_ms: 180, p95_ms: 180 },
          ],
        },
      },
    }];
    if (method === 'GET' && path === '/api/channels/platform-alerts') return [200, { receive: true, reachable: true, interval_ms: 4 * 3_600_000 }];
    throw new Error('Unexpected request: ' + method + ' ' + path);
  });
  populated.run("me = { role: 'super_admin', repositories: [], csrf_token: 'csrf' }; location.hash = '#/settings/storage?tab=health';");
  await populated.run('renderSettings(renderVersion)');
  const panel = populated.$('settings-panel'), shown = textOf(panel);
  assert.match(shown, /运行阻塞与慢查询/);
  assert.match(shown, /2 次，累计 5\.5 秒/);
  assert.match(shown, /24h PostgreSQL 慢查询/);
  assert.match(shown, /按小时汇总（最近 24 小时）/);
  assert.match(shown, /事件循环累计阻塞时长/);
  assert.match(shown, /PostgreSQL 慢查询累计耗时/);
  assert.match(shown, /慢 SQL 语句 Top 10（按累计耗时）/);
  assert.match(shown, /SELECT sum\(cost\) FROM model_requests WHERE repository_id=\?/);

  // 2. Empty state with unattached stall monitor distinguishes '未接入监控' from 0.
  const quiet = loadConsole(scripts, (method, path) => {
    if (method === 'GET' && path === '/api/storage') return [200, {
      refreshed_at: '2026-12-02T03:00:00.000Z',
      alerts: [],
      projects: [],
      runtime: {
        sampled_at: '2026-12-02T03:05:00.000Z',
        stalls: null,
        slow_sql: { window_hours: 24, threshold_ms: 100, totals: { count: 0, total_ms: 0, max_ms: 0, p95_ms: 0 }, hours: [], top_statements: [] },
      },
    }];
    if (method === 'GET' && path === '/api/channels/platform-alerts') return [200, { receive: true, reachable: true, interval_ms: 4 * 3_600_000 }];
    throw new Error('Unexpected request: ' + method + ' ' + path);
  });
  quiet.run("me = { role: 'super_admin', repositories: [], csrf_token: 'csrf' }; location.hash = '#/settings/storage?tab=health';");
  await quiet.run('renderSettings(renderVersion)');
  const quietText = textOf(quiet.$('settings-panel'));
  assert.match(quietText, /未接入监控/);
  assert.match(quietText, /最近 24 小时内未记录事件循环阻塞或慢 SQL/);

  // 3. Project admin view without runtime omits the runtime card.
  const projectPage = pageFor('project_admin');
  await projectPage.run('renderPersonalStorage(renderVersion)');
  assert.doesNotMatch(textOf(projectPage.$('storage-panel')), /运行阻塞与慢查询/);
});

describe('storage-retention-labels', () => {
  // #882: axe reports `label` (critical) on the per-project retention inputs. The project name sits in a sibling <td>, and a
  // sibling is not a name, so each input has to carry its own: `<project> 轨迹正文保留天数`. The five global fields keep
  // their wrapped <label> and must not be renamed.
  const retention = () => ({
    settings: { trajectory_days: 30, trajectory_days_by_project: { '101': 7 }, manager_payload_days: 14, workspace_finished_days: 14, workspace_failed_days: 30, webhook_payload_days: 14, project_notes_keep_versions: 50, project_notes_keep_days: 30, feedback_days: null },
    defaults: { manager_payload_days: 14, workspace_finished_days: 14, workspace_failed_days: 30, project_notes_keep_versions: 50, project_notes_keep_days: 30 },
    bounds: { trajectory_days: [1, 365], manager_payload_days: [1, 365], workspace_finished_days: [1, 365], workspace_failed_days: [1, 365], webhook_payload_days: [1, 365], project_notes_keep_versions: [1, 10000], project_notes_keep_days: [1, 3650], feedback_days: [1, 3650] },
    projects: [{ id: '101', name: 'fixture-project' }],
    last_cleanup: null,
  });
  const page = () => loadConsole(['static/app.js', 'static/views/widgets.js', 'static/project/fields.js', 'static/costs.js', 'static/settings.js'],
    (method, path) => path === '/api/storage/retention' ? [200, retention()] : [200, {}]);

  test('each per-project retention input carries its project name', async () => {
    const ui = page();
    const section = await ui.run('retentionCard(String, String, String)');
    const inputs = section.querySelectorAll('input');
    const perProject = inputs.filter(input => input.name.startsWith('trajectory_days_'));
    assert.equal(perProject.length, 1, 'one input per project in the retention table');
    assert.equal(perProject[0].getAttribute('aria-label'), 'fixture-project 轨迹正文保留天数');
    // The global windows are named by their visible <label>; they are not the defect.
    const globals = ['trajectory_days', 'manager_payload_days', 'workspace_finished_days', 'workspace_failed_days', 'webhook_payload_days', 'project_notes_keep_versions', 'project_notes_keep_days', 'feedback_days'];
    const named = inputs.filter(input => globals.includes(input.name));
    assert.equal(named.length, 8);
    for (const control of named) assert.equal(control.getAttribute('aria-label'), null, `${control.name} keeps its <label>`);
  });

  test('storageScanScheduleCard renders daily schedule and saves updates via PUT /api/storage/scan-schedule', async () => {
    const requests = [];
    const ui = loadConsole(['static/app.js', 'static/views/widgets.js', 'static/project/fields.js', 'static/costs.js', 'static/settings.js'],
      (method, path, body) => {
        requests.push({ method, path, body });
        if (method === 'PUT' && path === '/api/storage/scan-schedule') {
          return [200, { time: body.time, timezone: body.timezone, next_run_at: '2026-12-08T19:30:00.000Z', window_hours: 2, manager_synced: true }];
        }
        throw new Error('Unexpected request: ' + method + ' ' + path);
      });
    ui.run("me = { role: 'super_admin', csrf_token: 'csrf' };");
    const section = await ui.run("storageScanScheduleCard({ time: '04:00', timezone: 'Asia/Shanghai', next_run_at: '2026-12-07T20:00:00.000Z', window_hours: 2 }, v => v)");
    assert.match(textOf(section), /磁盘扫描计划/);
    assert.match(textOf(section), /每日 04:00（Asia\/Shanghai）/);
    const inputs = section.querySelectorAll('input');
    const timeInput = inputs.find(el => el.name === 'time');
    const tzInput = inputs.find(el => el.name === 'timezone');
    assert.equal(timeInput.value, '04:00');
    assert.equal(tzInput.value, 'Asia/Shanghai');
    timeInput.value = '03:30';
    tzInput.value = 'Asia/Tokyo';
    const form = section.querySelectorAll('form')[0];
    await form.listeners.submit[0]({ preventDefault() {} });
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(requests, [{ method: 'PUT', path: '/api/storage/scan-schedule', body: { time: '03:30', timezone: 'Asia/Tokyo' } }]);
    assert.match(textOf(section), /每日 03:30（Asia\/Tokyo）/);
    assert.match(textOf(section), /已保存，控制面与 manager 将按新时间每日扫描一次/);
  });

  test('#301 storage page renders dispatch backlog alert banner and runtime status for super admin only, plus hot-table cleanup counts', async () => {
    const page = loadConsole(scripts, (method, path) => {
      if (method === 'GET' && path === '/api/storage') return [200, {
        refreshed_at: '2026-12-23T04:00:00.000Z',
        alerts: [],
        projects: [],
        runtime: {
          sampled_at: '2026-12-23T04:05:00.000Z',
          stalls: null,
          slow_sql: { window_hours: 24, threshold_ms: 100, totals: { count: 0, total_ms: 0, max_ms: 0, p95_ms: 0 }, hours: [], top_statements: [] },
          dispatch_backlog: {
            alerting: true,
            reasons: ['pending_count', 'oldest_pending_age'],
            started_at: '2026-12-23T03:50:00.000Z',
            snapshot: {
              pending_count: 612,
              due_pending_count: 600,
              dispatching_count: 4,
              oldest_pending_age_ms: 14.5 * 60_000,
              top_repositories: [{ repository_id: '101', repository_name: 'org/alpha', pending_count: 550 }],
            },
          },
        },
      }];
      if (method === 'GET' && path === '/api/channels/platform-alerts') return [200, { receive: true, reachable: true, interval_ms: 4 * 3_600_000 }];
      throw new Error('Unexpected request: ' + method + ' ' + path);
    });
    page.run("me = { role: 'super_admin', repositories: [], csrf_token: 'csrf' }; location.hash = '#/settings/storage?tab=health';");
    await page.run('renderSettings(renderVersion)');
    const shown = textOf(page.$('settings-panel'));
    assert.match(shown, /分派队列积压告警/);
    assert.match(shown, /612 条/);
    assert.match(shown, /org\/alpha（550 条）/);
    assert.match(shown, /分派队列状态/);
    assert.match(shown, /告警中：待处理 612 条/);

    const retentionUi = loadConsole(['static/app.js', 'static/views/widgets.js', 'static/project/fields.js', 'static/costs.js', 'static/settings.js'],
      (_m, path) => path === '/api/storage/retention' ? [200, {
        ...retention(),
        ci_deliveries: { payload_days: 3, row_days: 7 },
        last_cleanup: {
          finished_at: '2026-12-23T04:00:00.000Z',
          trajectories: { count: 0, bytes: 0, failed: 0 },
          deliveries: { count: 12, bytes: 4096, failed: 0 },
          ci_deliveries_pruned: { count: 500, bytes: 102400, failed: 2 },
          evidence: { count: 0, bytes: 0, failed: 0 },
          feedback: { count: 0, bytes: 0, failed: 0 },
          dispatch_events: { count: 120, failed: 0 },
          dispatch_threads: { count: 15, failed: 0 },
          dispatch_failures: { count: 3, failed: 0 },
          webhook_inbox: { count: 40, failed: 0 },
          processed_deliveries: { count: 80, failed: 0 },
          commit_checks: { count: 0, failed: 0 },
          memory_consolidation_runs: { count: 0, failed: 0 },
          project_notes: { count: 0, bytes: 0, failed: 0 },
          manager_window: 2,
        },
      }] : [200, {}]);
    const retSection = await retentionUi.run('retentionCard(String, String, String)');
    const retText = textOf(retSection);
    assert.match(retText, /高频 CI 投递/);
    assert.match(retText, /3 天清正文、7 天删无活跃引用行/);
    assert.match(retText, /CI 投递行 500 条（102400）/);
    assert.match(retText, /2 项没能清理，下次再试/);
    assert.match(retText, /分派事件 120 条/);
    assert.match(retText, /分派线程 15 条/);
    assert.match(retText, /分派失败 3 条/);
    assert.match(retText, /Webhook 队列 40 条/);
    assert.match(retText, /Webhook 去重 80 条/);

    const disabledCiUi = loadConsole(['static/app.js', 'static/views/widgets.js', 'static/project/fields.js', 'static/costs.js', 'static/settings.js'],
      (_m, path) => path === '/api/storage/retention' ? [200, {
        ...retention(),
        ci_deliveries: { payload_days: null, row_days: null },
        last_cleanup: null,
      }] : [200, {}]);
    const disabledCiSection = await disabledCiUi.run('retentionCard(String, String, String)');
    assert.match(textOf(disabledCiSection), /已由环境变量关闭/);
  });

  test('#307 shell dispatch backlog banner renders for super_admin only, updates on recovery, and dispatchCard renders repository queue_summary', async () => {
    const shellRequests = [];
    let pollResponse = {
      dispatch_backlog: {
        alerting: false,
        snapshot: { pending_count: 0, dispatching_count: 0, oldest_pending_age_ms: 0, top_repositories: [] },
      },
    };
    const shellPage = loadConsole(['static/app.js', 'static/views.js'], (method, path) => {
      shellRequests.push(`${method} ${path}`);
      if (method === 'GET' && path === '/api/storage/dispatch-backlog') return [200, pollResponse];
      throw new Error('Unexpected request: ' + method + ' ' + path);
    });
    shellPage.run(readConsoleScriptSync('static/shell.js').replace(/\ninitConsoleShell\(\);?\s*$/, '\n'));
    shellPage.run(`$('dispatch-backlog-banner').hidden = true; $('workspace').hidden = false;`);

    // 1. Super admin with alerting backlog sees low-noise top banner with count, age minutes, top repo, and #/settings/storage link.
    shellPage.run(`
      me = {
        id: 'admin-1', role: 'super_admin', csrf_token: 'csrf',
        dispatch_backlog: {
          alerting: true,
          snapshot: {
            pending_count: 540,
            dispatching_count: 3,
            oldest_pending_age_ms: 14.2 * 60_000,
            top_repositories: [{ repository_id: '101', repository_name: 'org/alpha', pending_count: 480 }],
          },
        },
      };
      syncDispatchBacklogWatch(true);
    `);
    const banner = shellPage.$('dispatch-backlog-banner');
    assert.equal(banner.hidden, false);
    const bannerText = textOf(banner);
    assert.match(bannerText, /分派队列积压告警/);
    assert.match(bannerText, /540 条/);
    assert.match(bannerText, /14\.2 分钟/);
    assert.match(bannerText, /org\/alpha 480 条/);
    const storageLink = byTag(banner, 'a')[0];
    assert.equal(storageLink.href, '#/settings/storage');
    assert.equal(shellRequests.length, 0, 'initial sync uses me.dispatch_backlog without extra immediate request');

    // 2. Polling /api/storage/dispatch-backlog on recovery clears and hides the banner automatically.
    await shellPage.run('pollDispatchBacklog()');
    assert.deepEqual(shellRequests, ['GET /api/storage/dispatch-backlog']);
    assert.equal(banner.hidden, true);

    // 3. Non-super-admin never sees the banner and never polls /api/storage/dispatch-backlog.
    shellPage.run(`
      me = {
        id: 'member-1', role: 'project_admin', csrf_token: 'csrf',
        dispatch_backlog: { alerting: true, snapshot: { pending_count: 999, oldest_pending_age_ms: 999999 } },
      };
      syncDispatchBacklogWatch(true);
    `);
    assert.equal(banner.hidden, true);
    await shellPage.run('pollDispatchBacklog()');
    assert.equal(shellRequests.length, 1, 'non-super-admin must never call /api/storage/dispatch-backlog');
    shellPage.run('stopDispatchBacklogWatch()');

    // 4. Single-project dispatchCard displays repository-scoped queue_summary (alert -> idle -> cleared on 403).
    const nowIso = new Date(Date.now() - 18 * 60_000).toISOString();
    let dispatchReply = [200, {
      events: [],
      has_more: false,
      next_cursor: null,
      queue_summary: { pending_count: 12, dispatching_count: 2, oldest_pending_at: nowIso },
    }];
    const mgrPage = loadConsole(['static/app.js', 'static/views.js', 'static/project.js', 'static/manager.js'], (method, path) => {
      if (method === 'GET' && path.startsWith('/api/repositories/101/dispatch')) return dispatchReply;
      throw new Error('Unexpected request: ' + method + ' ' + path);
    });
    mgrPage.run(`
      Node.prototype.isConnected = true;
      history.replaceState = () => {};
      me = { id: 'admin-1', role: 'super_admin', csrf_token: 'csrf' };
      current = { id: '101', section: 'activity' };
      renderToken = 1;
      location.hash = '#/projects/101/activity';
      window.__dispatchSection = dispatchCard();
    `);
    const flush = () => new Promise(resolve => setImmediate(() => setImmediate(resolve)));
    await flush();
    const summaryEl = mgrPage.run(`window.__dispatchSection.querySelector('[data-testid=dispatch-queue-summary]')`);
    assert.equal(summaryEl.hidden, false);
    assert.equal(summaryEl.dataset.state, 'alert');
    const summaryText = textOf(summaryEl);
    assert.match(summaryText, /本仓分派存在积压/);
    assert.match(summaryText, /等待处理 12 条 · 处理中 2 条/);
    assert.match(summaryText, /最老等待 18 分钟/);

    // Idle state updates cleanly on refresh.
    dispatchReply = [200, {
      events: [],
      has_more: false,
      next_cursor: null,
      queue_summary: { pending_count: 0, dispatching_count: 0, oldest_pending_at: null },
    }];
    const refreshBtn = byTag(mgrPage.run('window.__dispatchSection'), 'button').find(b => b.textContent === '重新读取分派');
    refreshBtn.click();
    await flush();
    assert.equal(summaryEl.hidden, false);
    assert.equal(summaryEl.dataset.state, 'idle');
    assert.match(textOf(summaryEl), /本仓分派队列空闲/);
    assert.match(textOf(summaryEl), /等待处理 0 条 · 处理中 0 条/);

    // 403 permission failure clears and hides queue_summary.
    dispatchReply = [403, { error: 'forbidden' }];
    refreshBtn.click();
    await flush();
    assert.equal(summaryEl.hidden, true);
  });

  test('storage page renders runtime health panel (memory, 24h trend, multi-queue health, gauges, active alerts) for super_admin only', async () => {
    const mib = 1024 * 1024;
    const runtimePayload = {
      sampled_at: '2026-12-28T10:05:00.000Z',
      stalls: {
        window_hours: 24, stall_threshold_ms: 2000, slow_request_threshold_ms: 5000,
        totals: { stall_count: 4, blocked_ms: 19_000, blocked_seconds: 19, max_ms: 11_000, p95_ms: 11_000, slow_request_count: 1 },
        hours: [],
      },
      slow_sql: {
        window_hours: 24, threshold_ms: 100,
        totals: { count: 0, total_ms: 0, max_ms: 0, p95_ms: 0 },
        hours: [], top_statements: [],
      },
      dispatch_backlog: {
        alerting: false,
        snapshot: { pending_count: 2, due_pending_count: 1, dispatching_count: 1, oldest_pending_age_ms: 30_000, top_repositories: [] },
      },
      memory: {
        enabled: true,
        interval_ms: 60_000,
        window_hours: 24,
        thresholds: { heap_ratio: 0.75, heap_consecutive_samples: 3, rss_anon_bytes: 3072 * mib, leak_window_ms: 3600_000, leak_growth_bytes: 512 * mib, cooldown_ms: 1800_000 },
        current: {
          sampled_at: '2026-12-28T10:05:00.000Z',
          rss_bytes: 960 * mib,
          heap_used_bytes: 820 * mib,
          heap_total_bytes: 900 * mib,
          external_bytes: 24 * mib,
          array_buffers_bytes: 12 * mib,
          heap_size_limit_bytes: 1024 * mib,
          used_heap_size_bytes: 820 * mib,
          total_heap_size_bytes: 900 * mib,
          malloced_memory_bytes: 18 * mib,
          peak_malloced_memory_bytes: 24 * mib,
          heap_used_ratio: 0.8008,
          rss_anon_bytes: 840 * mib,
          rss_anon_ratio: 0.2734,
          rss_anon_threshold_bytes: 3072 * mib,
          rss_anon_threshold_source: 'env',
          vm_hwm_bytes: 1100 * mib,
          threads: 14,
          open_fds: 68,
          cgroup_memory_limit_bytes: 4096 * mib,
          heap_spaces: [{ name: 'old_space', size_bytes: 900 * mib, used_bytes: 760 * mib, available_bytes: 10 * mib, physical_bytes: 900 * mib }],
        },
        hours: [
          { hour: '2026-12-28T10:00:00.000Z', samples: 5, rss_peak_bytes: 960 * mib, rss_avg_bytes: 900 * mib, rss_latest_bytes: 960 * mib, heap_used_peak_bytes: 820 * mib, heap_used_avg_bytes: 780 * mib, heap_used_latest_bytes: 820 * mib, heap_used_ratio_peak: 0.8008, rss_anon_peak_bytes: 840 * mib, open_fds_peak: 68 },
        ],
        alerts: { high_water: { alerting: true, reasons: ['heap_ratio'] }, leak_trend: { alerting: false, reasons: [] } },
      },
      queues: {
        dispatch_events: { alerting: false, snapshot: { pending_count: 2, due_pending_count: 1, dispatching_count: 1, oldest_pending_age_ms: 30_000, top_repositories: [] } },
        webhook_inbox: {
          alerting: true,
          reasons: ['oldest_ready_age'],
          snapshot: {
            checked_at: '2026-12-28T10:05:00.000Z',
            pending_count: 58, due_pending_count: 50, backoff_pending_count: 8, processing_count: 2, expired_lease_count: 1,
            ready_head_count: 2, backoff_head_count: 1, oldest_ready_head_age_ms: 8.5 * 60_000,
            top_repositories: [{ repository_id: '101', repository_name: 'org/alpha', pending_count: 50 }],
            top_events: [{ event: 'workflow_run', action: 'completed', pending_count: 45 }],
          },
        },
        issue_development_progress: {
          alerting: false,
          reasons: [],
          snapshot: {
            checked_at: '2026-12-28T10:05:00.000Z',
            due_count: 0, pending_due_count: 0, unsettled_due_count: 0, multi_round_due_count: 0,
            stale_duration_ms: 0, attempts_last_minute: 2, no_progress_attempts_last_minute: 0, progressed_last_minute: 2,
            top_repositories: [],
          },
        },
      },
      gauges: {
        sampled_at: '2026-12-28T10:05:00.000Z',
        items: [
          { key: 'pending_suite_flushes', label: '待刷新检查套件', value: 7, unit: 'count', limit: 512, detail: '复检排队 1 / 进行中 2' },
          { key: 'public_board_caches', label: '公开看板内存缓存', value: 18, unit: 'count', bytes: 4 * mib, limit: 80 * mib, detail: '资源元信息 10，交付健康 4，报表 4' },
        ],
      },
      alerts: {
        active_count: 2,
        recent_recovered_at: '2026-12-28T09:15:00.000Z',
        active: [
          { alert_key: 'runtime_memory_high_water', category: 'memory', title: '进程内存高水位告警', alerting: true, started_at: '2026-12-28T10:02:00.000Z', alert_count: 2, summary: 'V8 堆 820.0 MiB / 1024.0 MiB（80.1%）' },
          { alert_key: 'webhook_inbox_backlog', category: 'queue', title: 'Webhook 收件队列积压告警', alerting: true, started_at: '2026-12-28T10:03:00.000Z', alert_count: 1, summary: '待处理 58 条（就绪队头最老滞留 8.5 分钟）' },
        ],
        items: [],
      },
    };

    const page = loadConsole(scripts, (method, path) => {
      if (method === 'GET' && path === '/api/storage') return [200, {
        refreshed_at: '2026-12-28T10:05:00.000Z',
        alerts: [],
        projects: [],
        runtime: runtimePayload,
      }];
      if (method === 'GET' && path === '/api/channels/platform-alerts') return [200, { receive: true, reachable: true, interval_ms: 4 * 3_600_000 }];
      throw new Error('Unexpected request: ' + method + ' ' + path);
    });
    page.run("me = { role: 'super_admin', repositories: [], csrf_token: 'csrf' }; location.hash = '#/settings/storage?tab=health';");
    await page.run('renderSettings(renderVersion)');
    const shown = textOf(page.$('settings-panel'));
    assert.match(shown, /运行时健康告警（2 项活跃）/);
    assert.match(shown, /进程内存高水位告警/);
    assert.match(shown, /已记录 2 次/);
    assert.match(shown, /Webhook 收件队列积压告警/);
    assert.match(shown, /运行时健康与内存水位/);
    assert.match(shown, /80\.1%/);
    assert.match(shown, /14 线程 \/ 68 FD/);
    assert.match(shown, /24 小时内存峰值趋势/);
    assert.match(shown, /多队列健康状态/);
    assert.match(shown, /Webhook 收件 \(webhook_inbox\)/);
    assert.match(shown, /workflow_run\.completed（45）/);
    assert.match(shown, /Issue 进度结算 \(issue_development_progress\)/);
    assert.match(shown, /进程内队列与缓存水位/);
    assert.match(shown, /待刷新检查套件/);
    assert.match(shown, /公开看板内存缓存/);
    assert.ok(page.$('settings-panel').querySelector('.storage-donut'), 'renders visual V8 heap donut gauge');
    assert.ok(page.$('settings-panel').querySelectorAll('.ops-gauge-item').length >= 2, 'renders visual gauge meter cards');

    // Non-super-admin never renders runtime health panel or alerts.
    const memberPage = loadConsole(scripts, (method, path) => {
      if (method === 'GET' && path === '/api/storage') return [200, {
        refreshed_at: '2026-12-28T10:05:00.000Z',
        alerts: [],
        projects: [{ repository_id: '101', name: 'org/alpha', files: { count: 0, bytes: 0 }, records: {}, blobs: { count: 0, bytes: 0 }, open: { count: 0, bytes: 0 }, manager: null, computer: null }],
        runtime: runtimePayload,
      }];
      throw new Error('Unexpected request: ' + method + ' ' + path);
    });
    memberPage.run("me = { role: 'project_admin', repositories: ['101'], csrf_token: 'csrf' }; location.hash = '#/settings/storage';");
    await memberPage.run('renderSettings(renderVersion)');
    const memberShown = textOf(memberPage.$('settings-panel'));
    assert.doesNotMatch(memberShown, /运行时健康告警|运行时健康与内存水位|进程内队列与缓存水位/);
  });
});

test('#506 the platform alert push switch saves at once, goes back when saving fails, and links to binding when no push can arrive', async () => {
  let saved = { receive: true, reachable: true, interval_ms: 4 * 3_600_000 }, refuse = false;
  const puts = [];
  const page = loadConsole(scripts, (method, path, body) => {
    if (method === 'GET' && path === '/api/storage') return [200, { refreshed_at: '2026-12-29T01:00:00.000Z', alerts: [], projects: [], runtime: { stalls: null, slow_sql: null } }];
    if (path === '/api/channels/platform-alerts') {
      if (method === 'PUT') { puts.push(body); if (refuse) return [503, { error: 'unavailable' }]; saved = { ...saved, ...body }; }
      return [200, saved];
    }
    throw new Error('Unexpected request: ' + method + ' ' + path);
  });
  page.run("me = { role: 'super_admin', repositories: [], csrf_token: 'csrf' }; location.hash = '#/settings/storage?tab=health';");
  const card = async () => {
    await page.run('renderSettings(renderVersion)');
    return byTag(page.$('settings-panel'), 'section').find(section => section.dataset.testid === 'platform-alert-push');
  };
  const toggleOf = section => byTag(section, 'input')[0];
  const change = async section => { const toggle = toggleOf(section); toggle.checked = !toggle.checked; for (const listener of toggle.listeners.change) await listener({ target: toggle }); };

  let section = await card();
  assert.equal(toggleOf(section).checked, true);
  assert.match(textOf(section), /每 4 小时最多推送一次/);
  assert.match(textOf(section), /推送会发到你与平台飞书应用的私聊/);
  assert.equal(byTag(section, 'a').length, 0);
  await change(section);
  assert.deepEqual(puts.map(body => body.receive), [false]);
  assert.match(textOf(section), /你不会收到平台告警和恢复通知，已排队但未发出的也不会再发给你/);

  refuse = true;
  await change(section);
  assert.equal(toggleOf(section).checked, false, 'a refused save leaves the switch where it was');
  assert.equal(toggleOf(section).disabled, false);

  saved = { receive: true, reachable: false, interval_ms: 4 * 3_600_000 };
  section = await card();
  assert.match(textOf(section), /现在收不到推送/);
  assert.equal(byTag(section, 'a')[0].href, '#/identity/feishu');
});

test('24h hourly health charts fill missing hours onto a continuous 24h axis with gaps for unsampled memory hours', () => {
  const page = loadConsole(scripts, () => [200, {}]);
  const mib = 1024 * 1024;
  // Sparse memory hours separated by 13 hours (01:00 and 14:00) map onto 24 continuous slots; only 2 bars are drawn.
  const memChart = page.run(`storageMemoryTrendChart([
    { hour: '2026-12-28T01:00:00.000Z', samples: 6, heap_used_peak_bytes: ${512 * mib}, heap_used_ratio_peak: 0.5, rss_peak_bytes: ${700 * mib}, rss_anon_peak_bytes: null },
    { hour: '2026-12-28T14:00:00.000Z', samples: 6, heap_used_peak_bytes: ${820 * mib}, heap_used_ratio_peak: 0.8, rss_peak_bytes: ${960 * mib}, rss_anon_peak_bytes: null },
  ], 0.75, v => v, String)`);
  const memBars = byTag(memChart, 'rect');
  assert.equal(memBars.length, 2, 'missing memory hours are gaps, not zero bars');
  const memX = memBars.map(r => Number(r.getAttribute('x')));
  // 13 hours apart on a 24-slot 1000px axis = 13 * (1000/24) = 541.67px apart.
  assert.ok(Math.abs((memX[1] - memX[0]) - (13 * 1000 / 24)) < 1, `expected 13-hour gap, got ${memX[1] - memX[0]}`);
  assert.match(textOf(memChart), /最近 24 小时 · 有采样 2 小时/);
  // Pressing Home jumps to slot 0 (15:00 previous day, unsampled) and reports 该时段无采样.
  const memPlot = memChart.querySelector('.resource-plot');
  for (const fn of memPlot.listeners.keydown) fn({ key: 'Home', preventDefault() {} });
  assert.match(textOf(memChart.querySelector('.resource-readout')), /该时段无采样/);

  // Sparse stall hours at 01:00 and 14:00 also sit 13 slots apart on a 24-slot axis.
  const stallChart = page.run(`storageHourlyMetricChart({
    title: '事件循环累计阻塞时长',
    headline: '6 秒',
    hint: '24 小时轴 · 2 个活跃小时',
    items: [
      { hour: '2026-12-28T01:00:00.000Z', s: { stall_count: 1, blocked_seconds: 2, slow_request_count: 0 } },
      { hour: '2026-12-28T14:00:00.000Z', s: { stall_count: 2, blocked_seconds: 4, slow_request_count: 1 } },
    ],
    valueOf: it => Number(it?.s?.blocked_seconds) || 0,
    format: v => v + ' 秒',
    color: '#d08524',
    timeFn: v => v,
    readRows: it => [['阻塞次数', it?.s ? it.s.stall_count + ' 次' : '0 次', '#d08524']],
  })`);
  const stallBars = byTag(stallChart, 'rect');
  assert.equal(stallBars.length, 2);
  const stallX = stallBars.map(r => Number(r.getAttribute('x')));
  assert.ok(Math.abs((stallX[1] - stallX[0]) - (13 * 1000 / 24)) < 1, `expected 13-hour gap, got ${stallX[1] - stallX[0]}`);
  const stallPlot = stallChart.querySelector('.resource-plot');
  for (const fn of stallPlot.listeners.keydown) fn({ key: 'Home', preventDefault() {} });
  assert.match(textOf(stallChart.querySelector('.resource-readout')), /阻塞次数 0 次/);
});
