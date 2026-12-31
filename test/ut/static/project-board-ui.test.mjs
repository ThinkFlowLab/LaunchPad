import test from 'node:test';
import assert from 'node:assert/strict';
import { loadConsole } from '../../fixtures/console-page.mjs';

const scripts = ['static/app.js', 'static/views.js', 'static/project.js', 'static/settings.js'];
const settle = () => new Promise(resolve => setTimeout(resolve, 25));
const textOf = node => [node.textContent, ...(node.children || []).flatMap(textOf)].join(' ');

function sampleBoardPayload(overrides = {}) {
  return {
    board: {
      enabled: true,
      enabled_explicit: true,
      state: 'published',
      url: 'https://boards.example.com/boards/acme/alpha/',
      installed: true,
      private: false,
      last_collected_at: Date.parse('2026-12-03T10:00:00Z'),
      last_error: null,
      revision: 3,
      updated_at: '2026-12-03T10:00:00Z',
      updated_by: 'u-admin',
      config: {
        title_label: '社区测试',
        stale_days: 20,
        review_sla_days: 4,
        pr_idle_days: 10,
        branch_lines: [{ key: 'release-1', ref: 'release/1.0' }],
        internal_contributors: ['alice', 'bob'],
        builtin_tabs: [
          { id: 'overview', enabled: true },
          { id: 'management', enabled: true },
          { id: 'issues', enabled: true },
          { id: 'prs', enabled: false },
          { id: 'ci', enabled: true },
        ],
      },
    },
    board_origin: {
      origin: 'https://boards.example.com',
      source: 'console',
      saved_origin: 'https://boards.example.com',
      checked_at: '2026-12-03T09:00:00Z',
      deployment_origin: null,
      console_origin: 'https://bot.example.com',
    },
    can_configure: true,
    can_toggle_visibility: true,
    limits: {
      title_label_max: 64,
      stale_days: [1, 3650],
      review_sla_days: [1, 365],
      pr_idle_days: [1, 3650],
      max_branch_lines: 20,
      max_internal_contributors: 500,
    },
    ...overrides,
  };
}

test('project board UI maps server error codes cleanly and parses contributor lists', () => {
  const page = loadConsole(scripts, () => [200, {}]);
  assert.match(page.run(`projectBoardErrorMessage({ code: 'board_config_revision_conflict' })`), /版本已变化/);
  assert.match(page.run(`projectBoardErrorMessage({ code: 'board_origin_required' })`), /公开看板独立域名/);
  assert.match(page.run(`projectBoardErrorMessage({ code: 'board_not_enabled' })`), /请先开启公开看板/);
  assert.doesNotMatch(page.run(`projectBoardErrorMessage({ code: 'board_not_enabled' })`), /超级管理员/);
  assert.match(page.run(`projectBoardErrorMessage({ code: 'at_least_one_tab_required' })`), /至少需要保留 1 个/);
  assert.match(page.run(`projectBoardErrorMessage({ code: 'duplicate_branch_line_key' })`), /标识符不能重复/);
  assert.match(page.run(`accessOriginError({ code: 'board_origin_must_differ_from_console' })`), /不同的主机名/);
  assert.deepEqual(
    Array.from(page.run(`parseProjectBoardContributors('alice, bob\\nALICE，charlie  dave')`)),
    ['alice', 'bob', 'charlie', 'dave'],
  );
  // Management report helpers & governance error mapping.
  assert.match(page.run(`projectBoardReportErrorMessage({ code: 'board_report_secret_blocked' })`), /安全扫描/);
  assert.match(page.run(`projectBoardReportErrorMessage({ code: 'board_report_revision_conflict' })`), /版本冲突/);
  assert.match(page.run(`projectBoardReportErrorMessage({ code: 'board_report_period_exists' })`), /目标周期已存在/);
  assert.match(page.run(`projectBoardReportErrorMessage({ code: 'board_report_next_week_plan_locked' })`), /已定稿不可静默编辑/);
  assert.match(page.run(`projectBoardReportErrorMessage({ code: 'board_report_committed_item_delete_forbidden' })`), /不允许静默删除/);
  assert.match(page.run(`projectBoardReportErrorMessage({ code: 'board_report_committed_item_edit_forbidden' })`), /不允许静默改写/);
  assert.match(page.run(`projectBoardReportErrorMessage({ code: 'board_report_audit_log_tampered' })`), /禁止篡改历史留痕/);
  assert.match(page.run(`projectBoardReportErrorMessage({ code: 'board_report_adjustment_reason_required' })`), /必须填写明确的调整或关闭原因/);
  assert.deepEqual(
    JSON.parse(JSON.stringify(page.run(`defaultIsoWeekPeriod(new Date('2026-12-27T08:00:00Z'))`))),
    { periodKey: '2026-W52', periodLabel: '12/21 – 12/27' },
  );
  assert.deepEqual(
    JSON.parse(JSON.stringify(page.run(`nextIsoWeekFromKey('2026-W52')`))),
    { periodKey: '2026-W53', periodLabel: '12/28 – 1/3' },
  );
});

test('project board UI exposes visibility toggle to project_admin and super_admin in members?tab=board while keeping global access link super_admin-only', async () => {
  const findBtn = (node, label) => {
    if (node.tagName === 'BUTTON' && node.textContent.trim() === label) return node;
    for (const c of node.children || []) { const hit = findBtn(c, label); if (hit) return hit; }
    return null;
  };
  const findLink = (node, href) => {
    if (node.tagName === 'A' && node.href === href) return node;
    for (const c of node.children || []) { const hit = findLink(c, href); if (hit) return hit; }
    return null;
  };

  const renderFor = async (role, overrides, mode = 'project', onApi = null) => {
    const payload = sampleBoardPayload(overrides);
    const calls = [];
    const page = loadConsole(scripts, (method, path, body) => {
      calls.push({ method, path, body });
      if (onApi) {
        const custom = onApi(method, path, body, payload);
        if (custom) return custom;
      }
      if (method === 'GET' && path === '/api/repositories/101/board') return [200, payload];
      return [200, {}];
    });
    const section = 'integrations';
    page.run(`
      me = { id: 'u-1', role: ${JSON.stringify(role)}, csrf_token: 'csrf' };
      current = { id: '101', canConfigure: ${JSON.stringify(payload.can_configure)}, repository: { id: '101', full_name: 'acme/alpha' }, section: ${JSON.stringify(section)} };
    `);
    const nodes = page.run(`(() => { const out = projectBoardSection({ showVisibilityToggle: true }); $('project-page').replaceChildren(...out); return out; })()`);
    await settle();
    return { root: nodes[0], page, calls };
  };

  // 1. Super admin sees visibility toggle & #/settings/access link in #/projects/:id/integrations?tab=board.
  const { root: adminRoot } = await renderFor('super_admin', {
    can_configure: true,
    can_toggle_visibility: true,
    board: { ...sampleBoardPayload().board, state: 'origin_required', url: null },
    board_origin: { origin: null, source: 'none', saved_origin: null, checked_at: null, deployment_origin: null, console_origin: null },
  });
  const adminText = textOf(adminRoot);
  assert.match(adminText, /关闭公开看板/);
  assert.match(adminText, /待配置独立看板域名/);
  assert.match(adminText, /前往「系统设置/);
  assert.ok(findLink(adminRoot, '#/settings/access'));
  assert.equal(findBtn(adminRoot, '关闭公开看板')?.disabled, false);

  const { root: superProjectRoot } = await renderFor('super_admin', {
    can_configure: true,
    can_toggle_visibility: true,
    board: { ...sampleBoardPayload().board, enabled: false, state: 'off', url: null },
    board_origin: { origin: null, source: 'none', saved_origin: null, checked_at: null, deployment_origin: null, console_origin: null },
  });
  assert.ok(findBtn(superProjectRoot, '开启公开看板')?.disabled, 'super_admin enable button disabled without independent origin');
  assert.ok(findLink(superProjectRoot, '#/settings/access'), 'super_admin sees #/settings/access link when independent origin is missing');

  // 2. Project admin in integrations?tab=board sees visibility toggle (disable allowed, enable disabled without origin) and NO #/settings/access link.
  const { root: projAdminOnNoOrigin } = await renderFor('project_admin', {
    can_configure: true,
    can_toggle_visibility: true,
    board: { ...sampleBoardPayload().board, enabled: true, state: 'origin_required', url: null },
    board_origin: { origin: null, source: 'none', saved_origin: null, checked_at: null, deployment_origin: null, console_origin: null },
  });
  const projAdminText = textOf(projAdminOnNoOrigin);
  assert.match(projAdminText, /关闭公开看板/);
  assert.equal(findBtn(projAdminOnNoOrigin, '关闭公开看板')?.disabled, false);
  assert.equal(findLink(projAdminOnNoOrigin, '#/settings/access'), null);
  assert.doesNotMatch(projAdminText, /前往「系统设置/);
  assert.match(projAdminText, /需先由超级管理员配置独立公开看板域名/);
  assert.match(projAdminText, /立即重新采集/);
  assert.equal(findBtn(projAdminOnNoOrigin, '立即重新采集')?.disabled, true);
  assert.match(projAdminText, /保存看板配置/);
  assert.equal(projAdminOnNoOrigin.querySelector('fieldset').disabled, false);

  const { root: projAdminOffNoOrigin } = await renderFor('project_admin', {
    can_configure: true,
    can_toggle_visibility: true,
    board: { ...sampleBoardPayload().board, enabled: false, state: 'off', url: null },
    board_origin: { origin: null, source: 'none', saved_origin: null, checked_at: null, deployment_origin: null, console_origin: null },
  }, 'project');
  const enableNoOriginBtn = findBtn(projAdminOffNoOrigin, '开启公开看板');
  assert.ok(enableNoOriginBtn);
  assert.equal(enableNoOriginBtn.disabled, true);
  assert.match(enableNoOriginBtn.title, /超级管理员配置公开看板独立域名/);
  assert.equal(findLink(projAdminOffNoOrigin, '#/settings/access'), null);

  // 3. Clicking toggle as project_admin uses PATCH /api/repositories/101/board (never /api/installations/101/board) and reloads.
  let currentEnabled = true;
  const { root: interactiveRoot, page: interactivePage, calls } = await renderFor(
    'project_admin',
    { can_configure: true, can_toggle_visibility: true },
    'project',
    (method, path, body, payload) => {
      if (method === 'GET' && path === '/api/repositories/101/board') {
        return [200, {
          ...payload,
          board: {
            ...payload.board,
            enabled: currentEnabled,
            state: currentEnabled ? 'published' : 'off',
            url: currentEnabled ? 'https://boards.example.com/boards/acme/alpha/' : null,
          },
        }];
      }
      if (method === 'PATCH' && path === '/api/repositories/101/board') {
        currentEnabled = Boolean(body.enabled);
        return [200, {
          ...payload,
          board: {
            ...payload.board,
            enabled: currentEnabled,
            state: currentEnabled ? 'collecting' : 'off',
            url: currentEnabled ? 'https://boards.example.com/boards/acme/alpha/' : null,
          },
        }];
      }
      return null;
    },
  );
  interactivePage.run(`confirmBoardVisibility = async () => true;`);
  findBtn(interactiveRoot, '关闭公开看板').click();
  await settle();
  await settle();
  const patchCall = calls.find(c => c.method === 'PATCH');
  assert.ok(patchCall, 'should invoke PATCH API on visibility toggle');
  assert.equal(patchCall.path, '/api/repositories/101/board');
  assert.deepEqual(patchCall.body, { enabled: false });
  assert.equal(calls.some(c => c.path.includes('/api/installations/')), false);
  assert.ok(findBtn(interactiveRoot, '开启公开看板'), 'reloaded view flips button to 开启公开看板');
  assert.equal(findBtn(interactiveRoot, '立即重新采集'), null, 'reloaded view hides collect button while off');

  // 4. Read-only viewer sees contextual role read-only banner, disabled form, and no visibility/save/collect buttons or global settings link.
  const { root: roRoot } = await renderFor('project_member', {
    can_configure: false,
    can_toggle_visibility: false,
    my_role: 'project_member',
    my_role_sources: ['github_derived'],
    board_origin: { origin: null, source: 'none', saved_origin: null, checked_at: null, deployment_origin: null, console_origin: null },
  }, 'project');
  const roText = textOf(roRoot);
  assert.doesNotMatch(roText, /关闭公开看板|开启公开看板|立即重新采集|保存看板配置/);
  assert.equal(findLink(roRoot, '#/settings/access'), null);
  assert.match(roText, /项目成员/);
  assert.match(roText, /编辑为只读/);
  assert.doesNotMatch(roText, /当前账号仅有只读权限/);
  assert.equal(roRoot.querySelector('fieldset').disabled, true);
});

test('project board UI renders project board scripts card and custom static-site tabs manager without legacy templates or version history', async () => {
  const sampleExt = {
    id: 'ext-1',
    repository_id: '101',
    slug: 'docs',
    title: '项目文档',
    sort_order: 10,
    enabled: true,
    command: 'bash "$BOARD_SCRIPTS_DIR/build.sh"',
    output_dir: 'dist',
    routing_mode: 'spa',
    revision: 4,
    triggers: {
      webhooks: [{ event: 'push', branch: 'main', paths: ['docs/**'] }],
      schedule: { cron: '30 2 * * *', timezone: 'Asia/Shanghai' },
      cooldown_ms: 300000,
    },
    runtime: {
      timeout_seconds: 180,
      secret_environment: 'board-obs',
      ssh_target_aliases: ['obs-jump'],
      github_read: true,
      max_output_bytes: 50 * 1024 * 1024,
    },
    next_scheduled_at: Date.parse('2026-12-05T02:30:00+08:00'),
    last_collected_at: Date.parse('2026-12-04T02:31:00+08:00'),
    last_status: 'succeeded',
    last_error: null,
    created_by: 'u-1',
    updated_by: 'u-1',
    created_at: '2026-12-03T10:00:00Z',
    updated_at: '2026-12-04T02:31:00Z',
  };
  const sampleDetail = {
    ...sampleExt,
    recent_runs: [],
  };

  const page = loadConsole(scripts, (method, path) => {
    if (method === 'GET' && path === '/api/repositories/101/board') return [200, sampleBoardPayload()];
    if (method === 'GET' && path === '/api/repositories/101/board/scripts') {
      return [200, {
        files: [{ path: 'build.sh', bytes: 88, executable: true, updated_at: '2026-12-04T02:00:00Z' }],
        total_bytes: 88,
        limits: { max_files: 200, max_file_bytes: 1024 * 1024, max_total_bytes: 16 * 1024 * 1024, max_path_length: 240 },
      }];
    }
    if (method === 'GET' && path === '/api/repositories/101/board/scripts?path=build.sh') {
      return [200, { script: { path: 'build.sh', content: '#!/usr/bin/env bash\necho ok\n', encoding: 'utf8', executable: true, bytes: 28, updated_at: '2026-12-04T02:00:00Z' } }];
    }
    if (method === 'GET' && path === '/api/repositories/101/board/extensions') return [200, { extensions: [sampleExt] }];
    if (method === 'GET' && path === '/api/repositories/101/board/extensions/docs') return [200, { extension: sampleDetail }];
    if (method === 'GET' && path === '/api/repositories/101/secrets') return [200, { environments: [{ name: 'board-obs', description: 'OBS readonly' }] }];
    if (method === 'GET' && path === '/api/repositories/101/ssh-targets') return [200, { targets: [{ alias: 'obs-jump', destination: 'u@host', verified: true }] }];
    return [200, {}];
  });

  assert.match(page.run(`boardExtensionErrorMessage({ code: 'board_origin_required' })`), /独立公开看板域名/);
  assert.match(page.run(`boardExtensionErrorMessage({ code: 'board_script_secret_blocked' })`), /疑似密钥/);
  assert.match(page.run(`boardExtensionErrorMessage({ code: 'board_output_index_missing' })`), /index\.html/);
  assert.match(page.run(`boardExtensionErrorMessage({ code: 'board_output_presigned_url_blocked' })`), /预签名 URL/);
  assert.match(page.run(`boardExtensionErrorMessage({ code: 'board_extension_output_limit_super_admin_only' })`), /50 MiB.*200 MiB/);
  assert.match(page.run(`boardExtensionTriggerSummary(${JSON.stringify(sampleExt.triggers)})`), /push\(docs\/\*\*\).*定时 30 2 \* \* \*/);
  assert.equal(page.run(`typeof BOARD_EXTENSION_TEMPLATES`), 'undefined');

  page.run(`
    me = { id: 'u-1', role: 'project_admin', csrf_token: 'csrf' };
    current = { id: '101', canConfigure: true, repository: { id: '101', full_name: 'acme/alpha' }, section: 'board' };
  `);
  const nodes = page.run(`(() => { const out = projectBoardSection(); $('project-page').replaceChildren(...out); return out; })()`);
  await settle();
  await settle();

  const text = textOf(nodes[0]);
  assert.match(text, /项目看板脚本/);
  assert.match(text, /build\.sh/);
  assert.match(text, /自定义静态标签/);
  assert.match(text, /项目文档/);
  assert.match(text, /SPA 回退/);
  assert.match(text, /密钥环境 board-obs/);
  assert.match(text, /SSH obs-jump/);
  assert.match(text, /新建静态标签/);
  assert.doesNotMatch(text, /声明式|launchpad\.board-tab\/v1|不可变版本历史/);

  const findButtons = (node, label, acc = []) => {
    if (node.tagName === 'BUTTON' && node.textContent.trim() === label) acc.push(node);
    for (const c of node.children || []) findButtons(c, label, acc);
    return acc;
  };
  const editButtons = findButtons(nodes[0], '编辑');
  assert.equal(editButtons.length, 2, 'should have edit buttons for both board script and static tab');

  // Open script editor.
  editButtons[0].click();
  await settle();
  await settle();
  assert.match(textOf(nodes[0]), /编辑脚本：build\.sh/);

  // Open static-tab editor.
  editButtons[1].click();
  await settle();
  await settle();
  const editorText = textOf(nodes[0]);
  assert.match(editorText, /编辑静态标签：项目文档/);
  assert.match(editorText, /静态站路由模式/);
  assert.match(editorText, /试跑当前草稿/);
  assert.match(editorText, /立即发布/);
  assert.doesNotMatch(editorText, /内置模板一键填充|不可变版本历史与回滚|回滚至此版本/);
});

test('project board UI renders board data storage ($BOARD_DATA_DIR), GitHub Actions OIDC rules, YAML snippet, and upload receipts', async () => {
  const page = loadConsole(scripts, (method, path) => {
    if (method === 'GET' && path === '/api/repositories/101/board') return [200, sampleBoardPayload()];
    if (method === 'GET' && path === '/api/repositories/101/board/scripts') return [200, { files: [], total_bytes: 0 }];
    if (method === 'GET' && path === '/api/repositories/101/board/extensions') return [200, { extensions: [] }];
    if (method === 'GET' && path === '/api/repositories/101/board/oidc-rules') {
      return [200, {
        audience: 'https://bot.example.com/api/board-ingest/v1',
        single_file_endpoint: 'https://bot.example.com/api/board-ingest/v1/files/<path>',
        batch_upload_endpoint: 'https://bot.example.com/api/board-ingest/v1/uploads',
        allowed_events: ['push', 'schedule', 'workflow_dispatch', 'release'],
        default_events: ['push', 'schedule', 'workflow_dispatch', 'release'],
        limits: { max_rules_per_repo: 20 },
        rules: [{
          id: 'boidc_1',
          name: 'Nightly Bench Upload',
          enabled: true,
          workflow: '.github/workflows/bench.yml',
          refs: ['refs/heads/main'],
          events: ['schedule', 'workflow_dispatch'],
          environment: null,
          path_prefix: 'bench',
          allow_overwrite: true,
          trigger_extensions: ['bench'],
          last_used_at: Date.parse('2026-12-05T08:00:00Z'),
        }],
      }];
    }
    if (method === 'GET' && path.startsWith('/api/repositories/101/board/data')) {
      return [200, {
        files: [{ path: 'bench/run-42.json', bytes: 2048, sha256: 'abc', updated_at: '2026-12-05T08:00:00Z' }],
        total_files: 1,
        total_bytes: 2048,
        limits: { max_files: 2000, max_file_bytes: 10 * 1024 * 1024, max_total_bytes: 100 * 1024 * 1024 },
      }];
    }
    if (method === 'GET' && path.startsWith('/api/repositories/101/board/oidc-uploads')) {
      return [200, {
        uploads: [{
          id: 'bup_1',
          rule_id: 'boidc_1',
          rule_name: 'Nightly Bench Upload',
          paths: ['bench/run-42.json'],
          file_count: 1,
          total_bytes: 2048,
          git_ref: 'refs/heads/main',
          event_name: 'schedule',
          run_id: '888123',
          triggered_extensions: ['bench'],
          created_at: '2026-12-05T08:00:00Z',
        }],
      }];
    }
    if (method === 'GET' && path === '/api/repositories/101/board/task-data-rules') {
      return [200, {
        allowed_extensions: ['.json', '.md', '.txt'],
        default_extensions: ['.json', '.md'],
        limits: { max_rules_per_repo: 20, default_max_file_bytes: 2 * 1024 * 1024 },
        rules: [{
          id: 'btdr_1',
          name: 'GAIA AI Diagnosis',
          enabled: true,
          path_prefix: 'gaia-analysis',
          allowed_extensions: ['.json', '.md'],
          allow_overwrite: true,
          max_file_bytes: 1024 * 1024,
          trigger_extensions: ['bench'],
          last_used_at: Date.parse('2026-12-06T08:00:00Z'),
        }],
      }];
    }
    if (method === 'GET' && path.startsWith('/api/repositories/101/board/task-data-writes')) {
      return [200, {
        writes: [{
          id: 'btw_1',
          rule_id: 'btdr_1',
          rule_name: 'GAIA AI Diagnosis',
          task_id: 'task-gaia-001',
          path: 'gaia-analysis/latest.json',
          bytes: 512,
          status: 'written',
          error_code: null,
          triggered_extensions: ['bench'],
          created_at: '2026-12-06T08:00:00Z',
        }],
      }];
    }
    return [200, {}];
  });

  assert.match(page.run(`boardOidcErrorMessage({ code: 'board_data_secret_blocked' })`), /疑似密钥/);
  assert.match(page.run(`boardOidcErrorMessage({ code: 'invalid_board_oidc_events' })`), /非 PR 事件/);
  assert.match(page.run(`boardOidcErrorMessage({ code: 'board_data_already_exists' })`), /禁止覆写/);

  page.run(`
    me = { id: 'u-1', role: 'project_admin', csrf_token: 'csrf' };
    current = { id: '101', canConfigure: true, repository: { id: '101', full_name: 'acme/alpha' }, section: 'board' };
  `);
  const nodes = page.run(`(() => { const out = projectBoardSection(); $('project-page').replaceChildren(...out); return out; })()`);
  await settle();
  await settle();

  const text = textOf(nodes[0]);
  assert.match(text, /看板数据存储与 GitHub Actions OIDC 上传/);
  assert.match(text, /https:\/\/bot\.example\.com\/api\/board-ingest\/v1/);
  assert.match(text, /id-token: write/);
  assert.match(text, /Nightly Bench Upload/);
  assert.match(text, /\.github\/workflows\/bench\.yml/);
  assert.match(text, /bench\/run-42\.json/);
  assert.match(text, /Run #888123/);
  assert.match(text, /AI 任务看板数据写入规则/);
  assert.match(text, /GAIA AI Diagnosis/);
  assert.match(text, /gaia-analysis\/latest\.json/);
});
