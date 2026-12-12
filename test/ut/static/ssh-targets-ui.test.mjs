import test from 'node:test';
import assert from 'node:assert/strict';
import { loadConsole } from '../../fixtures/console-page.mjs';

const scripts = ['static/app.js', 'static/views.js', 'static/project.js', 'static/settings.js'];
const settle = () => new Promise(resolve => setTimeout(resolve, 25));
const textOf = node => [node.textContent, ...node.children.flatMap(textOf)].join(' ');
const buttonsOf = (node, caption) => node.querySelectorAll('button').filter(b => caption === undefined || b.textContent === caption);

test('global settings ssh-targets page omits private key inputs, decouples save from test, shows system-generated public key guide, and confirms fingerprint on test', async () => {
  const sent = [];
  let pool = [
    {
      id: 'a'.repeat(48),
      owner_project: null,
      alias: 'lab-arm64',
      address: 'tester@10.0.0.10:22',
      host: '10.0.0.10',
      port: 22,
      username: 'tester',
      host_key_sha256: 'SHA256:' + 'A'.repeat(43),
      authorized_key: 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIExistingKey lab-arm64',
      jump_address: 'ops@bastion.internal:22',
      jump_host: 'bastion.internal',
      jump_port: 22,
      jump_username: 'ops',
      jump_host_key_sha256: 'SHA256:' + 'J'.repeat(43),
      has_jump: true,
      has_jump_private_key: false,
      auth: 'key',
      verified: true,
      verified_at: '2026-11-29T10:00:00Z',
      legacy_password: false,
      allow_untrusted_pr: false,
      relay_node: null,
      bound_projects: [
        { id: '101', full_name: 'acme/alpha' },
        { id: '202', full_name: 'acme/beta' },
      ],
    },
    {
      id: 'c'.repeat(48),
      owner_project: null,
      alias: 'old-pw',
      address: 'root@10.0.0.99:22',
      host: '10.0.0.99',
      port: 22,
      username: 'root',
      host_key_sha256: 'SHA256:' + 'P'.repeat(43),
      authorized_key: null,
      jump_address: null,
      has_jump: false,
      has_jump_private_key: false,
      auth: 'password',
      verified: false,
      verified_at: null,
      legacy_password: true,
      allow_untrusted_pr: false,
      relay_node: null,
      bound_projects: [],
    },
  ];
  let testShouldFail = true;
  const probeToken = 'spt_' + 'x'.repeat(43);
  const draftToken = 'skd_' + 'd'.repeat(43);
  const draftPubBase64 = 'AAAAC3NzaC1lZDI1NTE5AAAAIGeneratedKey';
  let draftCount = 0;

  const page = loadConsole(scripts, (method, path, body) => {
    sent.push([method, path, body]);
    if (method === 'GET' && path === '/api/ssh-targets') return [200, { targets: pool }];
    if (method === 'GET' && path === '/api/nodes') return [200, { protocol_version: 1, nodes: [] }];
    if (method === 'GET' && path === '/api/relay-binaries') return [200, { available: false, binaries: [] }];
    if (method === 'POST' && path === '/api/ssh-targets/key-draft') {
      draftCount++;
      const comment = body?.alias ? `launchpad-${body.alias}` : 'launchpad';
      return [201, {
        draft_key_token: draftToken,
        public_key: draftPubBase64,
        authorized_key: `ssh-ed25519 ${draftPubBase64} ${comment}`,
        expires_in_seconds: 3600,
      }];
    }
    if (method === 'POST' && path === '/api/ssh-targets/probe') {
      assert.equal(body.draft_key_token, draftToken);
      return [201, {
        ok: true,
        probe_token: probeToken,
        expires_in_seconds: 300,
        target: { address: body.address, host: '10.0.0.66', port: 22, username: 'ops', host_key_sha256: 'SHA256:' + 'O'.repeat(43), host_key_algorithm: 'ssh-ed25519' },
        jump: null,
      }];
    }
    if (method === 'POST' && path === `/api/ssh-targets/${pool[0].id}/test`) return [200, { ok: false, error: 'ssh_host_key_mismatch' }];
    if (method === 'POST' && path === '/api/ssh-targets') {
      const verified = Boolean(body.probe_token);
      const created = {
        id: verified ? 'd'.repeat(48) : 'b'.repeat(48),
        owner_project: null,
        alias: body.alias,
        address: body.address,
        host: verified ? '10.0.0.66' : '10.0.0.55',
        port: verified ? 22 : 2222,
        username: verified ? 'ops' : 'deploy',
        host_key_sha256: verified ? 'SHA256:' + 'O'.repeat(43) : null,
        authorized_key: `ssh-ed25519 ${draftPubBase64} launchpad-${body.alias}`,
        jump_address: body.jump_address,
        has_jump: Boolean(body.jump_address),
        has_jump_private_key: false,
        auth: 'key',
        verified,
        verified_at: verified ? '2026-12-01T00:00:00Z' : null,
        legacy_password: false,
        allow_untrusted_pr: Boolean(body.allow_untrusted_pr),
        relay_node: null,
        bound_projects: [],
      };
      pool = [...pool, created];
      return [201, {
        id: created.id,
        alias: created.alias,
        address: created.address,
        authorized_key: created.authorized_key,
        verified,
        verified_at: created.verified_at,
        host_key_sha256: created.host_key_sha256,
        jump_host_key_sha256: null,
      }];
    }
    if (method === 'POST' && path === `/api/ssh-targets/${'b'.repeat(48)}/test`) {
      if (body?.probe_token) {
        assert.equal(body.probe_token, probeToken);
        pool = pool.map(row => row.id === 'b'.repeat(48)
          ? { ...row, verified: true, host_key_sha256: 'SHA256:' + 'T'.repeat(43) }
          : row);
        return [200, { ok: true, verified: true, host_key_sha256: 'SHA256:' + 'T'.repeat(43) }];
      }
      if (testShouldFail) return [200, { ok: false, error: 'ssh_auth_failed' }];
      return [200, {
        ok: true,
        verified: false,
        needs_fingerprint_confirmation: true,
        probe_token: probeToken,
        expires_in_seconds: 300,
        target: { address: 'deploy@10.0.0.55:2222', host: '10.0.0.55', port: 2222, username: 'deploy', host_key_sha256: 'SHA256:' + 'T'.repeat(43), host_key_algorithm: 'ssh-ed25519' },
        jump: { address: 'ops@10.0.0.1:22', host: '10.0.0.1', port: 22, username: 'ops', host_key_sha256: 'SHA256:' + 'B'.repeat(43), host_key_algorithm: 'ssh-rsa' },
      }];
    }
    if (method === 'DELETE' && path === `/api/ssh-targets/${pool[0].id}`) {
      pool = pool.filter(row => row.id !== 'a'.repeat(48));
      return [200, { id: 'a'.repeat(48) }];
    }
    return [404, { error: 'not_found' }];
  });

  page.run("navigator.clipboard = { writeText: async text => { globalThis.__copied.push(text); } }; globalThis.__copied = [];");
  page.run("me = { role: 'super_admin', csrf_token: 'csrf' }; location.hash = '#/settings/ssh-targets';");
  await page.run('renderSettings(renderVersion)');

  const panel = page.$('settings-panel');
  const navLinks = panel.querySelectorAll('.project-nav a').map(a => [a.textContent, a.href]);
  assert.ok(navLinks.some(([label, href]) => label === '计算节点与 SSH' && href === '#/settings/nodes'));
  assert.equal(panel.querySelector('.project-nav a[aria-current=page]').textContent, '计算节点与 SSH');
  assert.deepEqual(panel.querySelectorAll('.project-subtabs a').map(a => [a.textContent, a.href]), [
    ['计算节点', '#/settings/nodes'],
    ['SSH 远程主机', '#/settings/nodes?tab=ssh'],
  ]);
  assert.equal(panel.querySelector('.project-subtabs a[aria-current=page]').textContent, 'SSH 远程主机');

  const card = panel.querySelector('[data-testid=global-ssh-targets]');
  assert.ok(card, 'renders global-ssh-targets card');
  assert.equal(card.querySelector('h2').textContent, '全局 SSH 远程主机池');
  assert.match(textOf(card), /已验证启用/);
  assert.match(textOf(card), /已停用（旧密码）/);

  // Legacy password row disables test button.
  const oldRow = card.querySelectorAll('tr').find(r => r.dataset.sshAlias === 'old-pw');
  assert.ok(oldRow);
  assert.equal(buttonsOf(oldRow, '测试连接')[0].disabled, true);

  // Bound projects rendered as clickable links to each project's machine page.
  const boundLinks = card.querySelectorAll('.ssh-bound-project-link').map(a => [a.textContent, a.href]);
  assert.deepEqual(boundLinks, [
    ['acme/alpha', '#/projects/101/machine'],
    ['acme/beta', '#/projects/202/machine'],
  ]);

  // Re-test preserves stable error code.
  buttonsOf(card, '重新测试')[0].click();
  await settle();
  assert.match(textOf(card), /ssh_host_key_mismatch/);

  // Opening inline create form has ZERO private_key or password inputs, immediately pre-generates SSH public key,
  // and exposes BOTH「测试连接并保存」and「先保存（稍后测试）」!
  buttonsOf(card, '新增全局主机')[0].click();
  await settle();
  const editorForm = card.querySelector('[data-testid=ssh-target-editor-form]');
  assert.ok(editorForm);
  assert.equal(editorForm.querySelector('h3').textContent, '新增全局主机');
  assert.equal(editorForm.querySelector('h4'), null);
  assert.equal(editorForm.querySelectorAll('textarea').length, 0, 'no private key textarea in UI');
  assert.equal(editorForm.querySelectorAll('input').some(el => el.type === 'password'), false, 'no password input');
  assert.equal(editorForm.querySelectorAll('select').filter(el => ['auth', 'route', 'jump_id'].includes(el.name)).length, 0);
  assert.equal(buttonsOf(editorForm, '测试连接并保存').length, 1);
  assert.equal(buttonsOf(editorForm, '先保存（稍后测试）').length, 1);
  assert.equal(draftCount, 1);

  // Public key & one-click authorized_keys command are visible right inside the create form BEFORE saving!
  assert.match(editorForm.querySelector('[data-testid=ssh-public-key-text]').textContent, /^ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIGeneratedKey launchpad$/);
  assert.match(editorForm.querySelector('[data-testid=ssh-authorized-keys-cmd]').textContent, /authorized_keys/);

  // Fill alias + address + enable jump checkbox -> live updates public key comment & jump reminder!
  const fieldByName = (tag, name) => editorForm.querySelectorAll(tag).find(el => el.name === name);
  const aliasInput = fieldByName('input', 'alias');
  aliasInput.value = 'new-box';
  for (const fn of aliasInput.listeners.input || []) fn({});
  assert.match(editorForm.querySelector('[data-testid=ssh-public-key-text]').textContent, /^ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIGeneratedKey launchpad-new-box$/);
  fieldByName('input', 'address').value = 'deploy@10.0.0.55:2222';
  const useJump = fieldByName('input', 'direct_use_jump');
  useJump.checked = true;
  for (const fn of useJump.listeners.change || []) fn({});
  fieldByName('input', 'jump_address').value = 'ops@10.0.0.1:22';
  for (const fn of fieldByName('input', 'jump_address').listeners.input || []) fn({});
  assert.equal(editorForm.querySelector('[data-testid=ssh-pubkey-jump-note]').hidden, false);
  assert.match(editorForm.querySelector('[data-testid=ssh-pubkey-jump-note]').textContent, /ops@10\.0\.0\.1:22/);

  // Clicking「先保存（稍后测试）」saves immediately WITHOUT testing using draft_key_token!
  editorForm.querySelector('[data-testid=ssh-target-save-btn]').click();
  await settle();

  const saveCall = sent.find(([m, p]) => m === 'POST' && p === '/api/ssh-targets');
  assert.ok(saveCall, 'saving works without testing first');
  assert.equal(saveCall[2].private_key, undefined);
  assert.equal(saveCall[2].probe_token, undefined);
  assert.equal(saveCall[2].draft_key_token, draftToken);
  assert.equal(saveCall[2].address, 'deploy@10.0.0.55:2222');
  assert.equal(saveCall[2].jump_address, 'ops@10.0.0.1:22');
  assert.match(textOf(card), /new-box/);
  assert.match(textOf(card), /待测试（未启用）/);

  // Immediately after save, public-key setup guide opens showing generated public key + Linux/Windows install commands!
  const guide = card.querySelector('[data-testid=ssh-setup-guide]');
  assert.ok(guide, 'post-save setup guide opens automatically');
  assert.match(guide.querySelector('[data-testid=ssh-public-key-text]').textContent, /^ssh-ed25519 .* launchpad-new-box$/);
  assert.match(guide.querySelector('[data-testid=ssh-authorized-keys-cmd]').textContent, /authorized_keys/);
  guide.querySelector('[data-ssh-pub-os=windows]').click();
  const winAuthCmd = guide.querySelector('[data-testid=ssh-authorized-keys-cmd]').textContent;
  assert.match(winAuthCmd, /whoami \/groups/);
  assert.match(winAuthCmd, /S-1-5-32-544/);
  assert.match(winAuthCmd, /Add-Content/);
  assert.match(winAuthCmd, /administrators_authorized_keys/);
  assert.match(winAuthCmd, /icacls/);

  // Copy public key button copies exact authorized_key.
  guide.querySelector('[data-testid=ssh-copy-public-key]').click();
  await settle();
  assert.match(page.run('globalThis.__copied')[0], /^ssh-ed25519 .* launchpad-new-box$/);

  // Clicking「测试连接」before installing key shows ssh_auth_failed cleanly while keeping host saved.
  guide.querySelector('[data-testid=ssh-guide-test-btn]').click();
  await settle();
  assert.match(textOf(guide), /ssh_auth_failed/);

  // Once public key is installed, clicking「测试连接」triggers TOFU fingerprint dialog -> confirming enables host!
  testShouldFail = false;
  guide.querySelector('[data-testid=ssh-guide-test-btn]').click();
  await settle();
  const dialog = page.run('confirmView');
  const confirmText = textOf(dialog);
  assert.match(confirmText, /确认 SSH 主机公钥指纹并启用/);
  assert.match(confirmText, /SHA256:T{43}/);
  assert.match(confirmText, /SHA256:B{43}/);
  dialog.querySelector('form').listeners.submit[0]({ preventDefault() {} });
  await settle();

  const newRow = card.querySelectorAll('tr').find(r => r.dataset.sshAlias === 'new-box');
  assert.ok(newRow);
  assert.match(textOf(newRow), /已验证启用/);

  // One-step「测试连接并保存」flow directly inside the create form: probes draft_key_token, confirms fingerprint, saves verified=true with NO extra guide step!
  buttonsOf(card, '新增全局主机')[0].click();
  await settle();
  const oneStepForm = card.querySelector('[data-testid=ssh-target-editor-form]');
  const oneStepField = (tag, name) => oneStepForm.querySelectorAll(tag).find(el => el.name === name);
  oneStepField('input', 'alias').value = 'instant-box';
  oneStepField('input', 'address').value = 'ops@10.0.0.66:22';
  await oneStepForm.listeners.submit[0]({ preventDefault() {} });
  await settle();
  const fpDialog = page.run('confirmView');
  assert.match(textOf(fpDialog), /确认 SSH 主机公钥指纹并保存启用/);
  assert.match(textOf(fpDialog), /SHA256:O{43}/);
  fpDialog.querySelector('form').listeners.submit[0]({ preventDefault() {} });
  await settle();
  assert.equal(card.querySelector('[data-testid=ssh-setup-guide]'), null, 'verified one-step creation closes form without redundant guide');
  const instantRow = card.querySelectorAll('tr').find(r => r.dataset.sshAlias === 'instant-box');
  assert.ok(instantRow);
  assert.match(textOf(instantRow), /已验证启用/);

  // Deleting a bound global host warns with affected projects in confirmDialog.
  const firstRow = card.querySelectorAll('tr').find(r => r.dataset.sshAlias === 'lab-arm64');
  assert.ok(firstRow);
  buttonsOf(firstRow, '删除')[0].click();
  await settle();
  const delDialog = page.run('confirmView');
  const delText = textOf(delDialog);
  assert.match(delText, /删除全局 SSH 主机「lab-arm64」/);
  assert.match(delText, /当前有 2 个项目绑定了此全局主机/);
  assert.match(delText, /acme\/alpha/);
  assert.match(delText, /acme\/beta/);
  delDialog.querySelector('form').listeners.submit[0]({ preventDefault() {} });
  await settle();
  assert.ok(sent.some(([m, p]) => m === 'DELETE' && p === `/api/ssh-targets/${'a'.repeat(48)}`));
});

test('project machine ssh card hides real addresses and public keys from project_admin and blocks binding unverified global hosts', async () => {
  const globalVerified = {
    id: 'a'.repeat(48),
    owner_project: null,
    alias: 'shared-gw',
    address: 'ops@gw.internal:22',
    host: 'gw.internal',
    port: 22,
    username: 'ops',
    host_key_sha256: 'SHA256:' + 'A'.repeat(43),
    authorized_key: 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIGlobalKey launchpad-shared-gw',
    jump_address: null,
    has_jump: false,
    has_jump_private_key: false,
    auth: 'key',
    verified: true,
    verified_at: '2026-11-29T10:00:00Z',
    legacy_password: false,
    allow_untrusted_pr: false,
    bound_projects: [],
  };
  const globalUnverified = {
    id: 'c'.repeat(48),
    owner_project: null,
    alias: 'pending-box',
    address: 'root@10.9.9.9:22',
    host: '10.9.9.9',
    port: 22,
    username: 'root',
    host_key_sha256: null,
    authorized_key: 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIPendingKey launchpad-pending-box',
    jump_address: null,
    has_jump: false,
    has_jump_private_key: false,
    auth: 'key',
    verified: false,
    verified_at: null,
    legacy_password: false,
    allow_untrusted_pr: false,
    bound_projects: [],
  };
  const ownHostSuper = {
    id: 'b'.repeat(48),
    owner_project: '101',
    alias: 'proj-board',
    address: 'root@10.1.2.3:2222',
    host: '10.1.2.3',
    port: 2222,
    username: 'root',
    host_key_sha256: 'SHA256:' + 'B'.repeat(43),
    authorized_key: 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIProjectKey launchpad-proj-board',
    jump_address: 'ops@jump.internal:22',
    has_jump: true,
    has_jump_private_key: false,
    auth: 'key',
    verified: true,
    verified_at: '2026-11-29T10:00:00Z',
    legacy_password: false,
    allow_untrusted_pr: false,
  };
  const redacted = row => ({
    id: row.id,
    owner_project: row.owner_project,
    alias: row.alias,
    has_jump: row.has_jump,
    has_relay: false,
    verified: row.verified,
    verified_at: row.verified_at,
    legacy_password: row.legacy_password,
    allow_untrusted_pr: row.allow_untrusted_pr,
  });

  let bound = false;
  const sent = [];
  const makeResponder = isSuper => (method, path) => {
    sent.push([method, path]);
    if (method === 'GET' && path === '/api/ssh-targets') return [200, { targets: [globalVerified, globalUnverified] }];
    if (method === 'GET' && path === '/api/repositories/101/ssh-targets') {
      const list = bound ? [globalVerified, ownHostSuper] : [ownHostSuper];
      return [200, { targets: isSuper ? list : list.map(redacted) }];
    }
    if (method === 'PUT' && path === `/api/repositories/101/ssh-targets/${globalVerified.id}/binding`) {
      bound = true;
      return [200, { id: globalVerified.id }];
    }
    if (method === 'DELETE' && path === `/api/repositories/101/ssh-targets/${globalVerified.id}/binding`) {
      bound = false;
      return [200, { id: globalVerified.id }];
    }
    return [404, { error: 'not_found' }];
  };

  // Super admin view on project machine page.
  const superPage = loadConsole(scripts, makeResponder(true));
  superPage.run("me = { role: 'super_admin', csrf_token: 'csrf' }; current = { id: '101' };");
  const superCard = superPage.run("sshTargetsCard('101', true)");
  await settle();

  const globalSection = superCard.querySelector('[data-testid=project-ssh-global-bindings]');
  const ownSection = superCard.querySelector('[data-testid=project-ssh-own-targets]');
  assert.ok(globalSection && ownSection);
  assert.equal(globalSection.querySelector('[data-testid=machine-ssh-global-link]').href, '#/settings/nodes?tab=ssh');

  // Verified global host can be bound; unverified global host has disabled bind button.
  const bindBtns = buttonsOf(globalSection, '绑定');
  assert.equal(bindBtns.length, 2);
  assert.equal(Boolean(bindBtns[0].disabled), false);
  assert.equal(Boolean(bindBtns[1].disabled), true);

  bindBtns[0].click();
  await settle();
  assert.deepEqual(buttonsOf(superCard.querySelector('[data-testid=project-ssh-global-bindings]')).map(b => b.textContent), ['解除绑定', '绑定']);

  const updatedOwnSection = superCard.querySelector('[data-testid=project-ssh-own-targets]');
  assert.deepEqual(buttonsOf(updatedOwnSection).map(b => b.textContent), ['新增项目专属主机', '重新测试', '公钥与指引', '编辑', '删除']);

  // Project admin view: read-only, never calls /api/ssh-targets, never displays real IP/port/jump/public key.
  sent.length = 0;
  const adminPage = loadConsole(scripts, makeResponder(false));
  adminPage.run("me = { role: 'project_admin', csrf_token: 'csrf' }; current = { id: '101' };");
  const adminCard = adminPage.run("sshTargetsCard('101', false)");
  await settle();

  assert.equal(sent.some(([, path]) => path === '/api/ssh-targets'), false);
  assert.equal(adminCard.querySelector('[data-testid=machine-ssh-global-link]'), null);
  assert.deepEqual(buttonsOf(adminCard), []);
  const adminText = textOf(adminCard);
  assert.match(adminText, /shared-gw/);
  assert.match(adminText, /proj-board/);
  assert.match(adminText, /经跳板机/);
  assert.match(adminText, /已验证启用/);
  assert.ok(!adminText.includes('gw.internal'));
  assert.ok(!adminText.includes('10.1.2.3'));
  assert.ok(!adminText.includes('jump.internal'));
  assert.ok(!adminText.includes('ssh-ed25519'));
});

test('reverse relay form collects relay name, local vs LAN machine, background/log/CIDR options FIRST, then generates complete command with stop/restart/status/logs and allows saving before relay connects', async () => {
  const sent = [];
  const relayNodes = [];
  const binariesCatalog = {
    available: true,
    version: 'v1.2.3',
    built_at: '2026-11-30T00:00:00Z',
    checksums_url: '/relay/checksums.txt',
    binaries: [
      { platform: 'linux-amd64', os: 'linux', arch: 'amd64', label: 'Linux (x86_64 / amd64)', filename: 'bot-ssh-relay-linux-amd64', available: true, size: 6291456, sha256: 'a'.repeat(64), download_url: '/relay/download/linux-amd64' },
      { platform: 'linux-arm64', os: 'linux', arch: 'arm64', label: 'Linux (ARM64 / aarch64)', filename: 'bot-ssh-relay-linux-arm64', available: true, size: 6000000, sha256: 'b'.repeat(64), download_url: '/relay/download/linux-arm64' },
      { platform: 'darwin-amd64', os: 'darwin', arch: 'amd64', label: 'macOS (Intel / amd64)', filename: 'bot-ssh-relay-darwin-amd64', available: true, size: 6400000, sha256: 'c'.repeat(64), download_url: '/relay/download/darwin-amd64' },
      { platform: 'darwin-arm64', os: 'darwin', arch: 'arm64', label: 'macOS (Apple Silicon / arm64)', filename: 'bot-ssh-relay-darwin-arm64', available: true, size: 6100000, sha256: 'd'.repeat(64), download_url: '/relay/download/darwin-arm64' },
      { platform: 'windows-amd64', os: 'windows', arch: 'amd64', label: 'Windows (x86_64 / amd64)', filename: 'bot-ssh-relay-windows-amd64.exe', available: true, size: 6500000, sha256: 'e'.repeat(64), download_url: '/relay/download/windows-amd64' },
    ],
  };
  let pool = [];
  let nodeSeq = 0;
  const draftToken = 'skd_' + 'r'.repeat(43);
  const draftPubBase64 = 'AAAAC3NzaC1lZDI1NTE5AAAAIRelayTargetKey';

  const page = loadConsole(scripts, (method, path, body) => {
    sent.push([method, path, body]);
    if (method === 'GET' && path === '/api/ssh-targets') return [200, { targets: pool }];
    if (method === 'GET' && path === '/api/nodes') {
      return [200, {
        protocol_version: 1,
        nodes: relayNodes.map(n => ({
          ...n,
          metrics: n.metrics ? { ...n.metrics } : {},
          ssh_targets: pool
            .filter(t => t.relay_node === n.id)
            .map(t => ({ id: t.id, alias: t.alias, owner_project: t.owner_project, owner_project_name: null, verified: t.verified })),
        })),
      }];
    }
    if (method === 'GET' && path === '/api/relay-binaries') return [200, binariesCatalog];
    if (method === 'POST' && path === '/api/ssh-targets/key-draft') {
      const comment = body?.alias ? `launchpad-${body.alias}` : 'launchpad';
      return [201, {
        draft_key_token: draftToken,
        public_key: draftPubBase64,
        authorized_key: `ssh-ed25519 ${draftPubBase64} ${comment}`,
        expires_in_seconds: 3600,
      }];
    }
    if (method === 'POST' && path === '/api/nodes') {
      assert.equal(body.driver, 'relay');
      nodeSeq++;
      const node = { id: 'relay-lan-' + nodeSeq, name: body.name, kind: 'remote', driver: 'relay', os: 'linux', arch: 'amd64', status: 'pending', connected: false, ws_connected: false, labels: {}, metrics: {}, bound_projects: [], assistant_placements: [], ssh_targets: [] };
      relayNodes.push(node);
      return [201, {
        node,
        pairing_token: 'bnode_112233445566.' + 'f'.repeat(48),
        pairing_expires_at: '2026-11-30T02:00:00Z',
        join_command: null,
      }];
    }
    const patchNode = /^\/api\/nodes\/([^/]+)$/.exec(path);
    if (method === 'PATCH' && patchNode) {
      const found = relayNodes.find(n => n.id === patchNode[1]);
      if (!found) return [404, { error: 'node_not_found' }];
      found.name = body.name;
      pool = pool.map(t => (t.relay_node === found.id ? { ...t, relay_node_name: found.name } : t));
      return [200, { node: found }];
    }
    if (method === 'DELETE' && patchNode) {
      assert.equal(body.confirm, true);
      const idx = relayNodes.findIndex(n => n.id === patchNode[1]);
      if (idx < 0) return [404, { error: 'node_not_found' }];
      const [removed] = relayNodes.splice(idx, 1);
      pool = pool.map(t => (t.relay_node === removed.id ? { ...t, relay_node_status: 'revoked', relay_node_connected: false } : t));
      return [200, { node: { ...removed, status: 'revoked' }, revoked: true }];
    }
    const tokenNode = /^\/api\/nodes\/([^/]+)\/token$/.exec(path);
    if (method === 'POST' && tokenNode) {
      const found = relayNodes.find(n => n.id === tokenNode[1]);
      if (!found) return [404, { error: 'node_not_found' }];
      return [201, {
        node: found,
        pairing_token: 'bnode_998877665544.' + 'e'.repeat(48),
        pairing_expires_at: '2026-12-01T03:00:00Z',
      }];
    }
    if (method === 'POST' && path === '/api/ssh-targets') {
      const relayObj = relayNodes.find(n => n.id === body.relay_node);
      const created = {
        id: 'e'.repeat(48),
        owner_project: null,
        alias: body.alias,
        address: body.address,
        host: '192.168.1.50',
        port: 2222,
        username: 'ubuntu',
        host_key_sha256: null,
        authorized_key: `ssh-ed25519 ${draftPubBase64} launchpad-${body.alias}`,
        jump_address: body.jump_address,
        has_jump: Boolean(body.jump_address),
        has_jump_private_key: false,
        auth: 'key',
        verified: false,
        verified_at: null,
        legacy_password: false,
        allow_untrusted_pr: false,
        relay_node: body.relay_node,
        has_relay: true,
        relay_node_name: relayObj?.name || '办公室中转机',
        relay_node_status: relayObj?.status || 'pending',
        relay_node_connected: false,
        bound_projects: [],
      };
      pool = [...pool, created];
      return [201, {
        id: created.id,
        alias: created.alias,
        address: created.address,
        authorized_key: created.authorized_key,
        verified: false,
        relay_node: created.relay_node,
      }];
    }
    return [404, { error: 'not_found' }];
  });

  page.run("navigator.clipboard = { writeText: async text => { globalThis.__copied.push(text); } }; globalThis.__copied = [];");
  page.run("me = { role: 'super_admin', csrf_token: 'csrf' }; location.hash = '#/settings/ssh-targets';");
  await page.run('renderSettings(renderVersion)');

  const card = page.$('settings-panel').querySelector('[data-testid=global-ssh-targets]');
  buttonsOf(card, '新增全局主机')[0].click();
  const editor = card.querySelector('[data-testid=ssh-target-editor-form]');
  editor.querySelector('[data-ssh-mode=relay]').click();
  await settle();

  const relayPanel = editor.querySelector('[data-testid=ssh-relay-panel]');
  assert.equal(relayPanel.hidden, false);
  assert.equal(editor.querySelector('[data-testid=ssh-direct-section]').hidden, true);
  // Step 2 SSH public key is IMMEDIATELY visible inside the relay panel BEFORE clicking save!
  assert.match(relayPanel.querySelector('[data-testid=ssh-public-key-text]').textContent, /^ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIRelayTargetKey launchpad$/);
  assert.match(relayPanel.querySelector('[data-testid=ssh-authorized-keys-cmd]').textContent, /authorized_keys/);
  // Selecting Windows platform in local mode auto-syncs Step 2 public key install command to Windows OpenSSH!
  relayPanel.querySelector('[data-relay-platform=windows-amd64]').click();
  assert.match(relayPanel.querySelector('[data-testid=ssh-authorized-keys-cmd]').textContent, /whoami \/groups/);
  relayPanel.querySelector('[data-relay-platform=linux-amd64]').click();
  assert.match(relayPanel.querySelector('[data-testid=ssh-authorized-keys-cmd]').textContent, /chmod 600 ~\/\.ssh\/authorized_keys/);
  // Before clicking「生成完整运行命令」, NO placeholder token command is rendered!
  assert.equal(relayPanel.querySelector('.ssh-relay-command-wrap').hidden, true);
  assert.equal(textOf(relayPanel).includes('<配对令牌>'), false);
  assert.equal(textOf(relayPanel).includes('<PAIRING_TOKEN>'), false);

  // Fill info FIRST: alias, relay name, choose「同局域网其他机器 / 设备」, host, port, username, custom log file, extra CIDR, disable loopback!
  const fieldByName = (tag, name) => editor.querySelectorAll(tag).find(el => el.name === name);
  const aliasInput = fieldByName('input', 'alias');
  aliasInput.value = 'lan-board';
  for (const fn of aliasInput.listeners.input || []) fn({});
  assert.match(relayPanel.querySelector('[data-testid=ssh-public-key-text]').textContent, /launchpad-lan-board$/);
  fieldByName('input', 'new_relay_name').value = '办公室中转机';
  relayPanel.querySelector('[data-relay-scope=lan]').click();
  fieldByName('input', 'relay_host').value = '192.168.1.50';
  fieldByName('input', 'relay_port').value = '2222';
  fieldByName('input', 'relay_username').value = 'ubuntu';
  fieldByName('input', 'relay_log_file').value = '~/logs/office-relay.log';
  fieldByName('input', 'relay_allow_cidrs').value = '192.168.1.0/24:22';
  const noLoop = fieldByName('input', 'relay_no_default_loopback');
  noLoop.checked = true;
  for (const fn of noLoop.listeners.change || []) fn({});

  // Now click「生成完整运行命令」ONCE -> generates complete background command with ALL options baked in!
  relayPanel.querySelector('[data-testid=ssh-relay-generate-cmd]').click();
  await settle();

  const linuxCmd = relayPanel.querySelector('[data-testid=ssh-relay-command]').textContent;
  assert.match(linuxCmd, /mkdir -p "\$HOME\/\.bot-ssh-relay"/);
  assert.match(linuxCmd, /a{64}/);
  assert.match(linuxCmd, /BOT_NODE_PAIRING_TOKEN='bnode_112233445566\./);
  assert.match(linuxCmd, /bot-ssh-relay" start --center /);
  assert.match(linuxCmd, /--state '~\/\.bot-ssh-relay\/nodes\/relay-lan-1\/state\.json'/);
  assert.match(linuxCmd, /--log-file '~\/logs\/office-relay\.log'/);
  assert.match(linuxCmd, /--allow-target '192\.168\.1\.50:2222'/);
  assert.match(linuxCmd, /--allow-cidr '192\.168\.1\.0\/24:22'/);
  assert.match(linuxCmd, /--no-default-loopback/);
  assert.equal(linuxCmd.includes('<配对令牌>'), false);

  // Lifecycle management commands (status, logs, restart, stop) are displayed with one-click copy!
  assert.match(relayPanel.querySelector('[data-testid=ssh-relay-cmd-status]').textContent, /bot-ssh-relay" status --state/);
  assert.match(relayPanel.querySelector('[data-testid=ssh-relay-cmd-logs]').textContent, /bot-ssh-relay" logs --state .* --log-file '~\/logs\/office-relay\.log'/);
  assert.match(relayPanel.querySelector('[data-testid=ssh-relay-cmd-restart]').textContent, /bot-ssh-relay" restart --center .* --state/);
  assert.match(relayPanel.querySelector('[data-testid=ssh-relay-cmd-stop]').textContent, /bot-ssh-relay" stop --state/);

  // Switching to foreground mode updates command to `run` automatically without losing real token!
  relayPanel.querySelector('[data-relay-run-mode=foreground]').click();
  assert.match(relayPanel.querySelector('[data-testid=ssh-relay-command]').textContent, /bot-ssh-relay" run --center /);
  relayPanel.querySelector('[data-relay-run-mode=background]').click();

  // Switching to Windows x86_64 updates both full command and stop/restart commands to per-node PowerShell paths!
  relayPanel.querySelector('[data-relay-platform=windows-amd64]').click();
  const winCmd = relayPanel.querySelector('[data-testid=ssh-relay-command]').textContent;
  assert.match(winCmd, /\$d="\$HOME\\\.bot-ssh-relay\\nodes\\relay-lan-1"/);
  assert.match(winCmd, /Get-FileHash/);
  assert.match(winCmd, /& \$bin start --center /);
  assert.match(winCmd, /--allow-target '192\.168\.1\.50:2222'/);
  assert.match(winCmd, /--log-file '~\/logs\/office-relay\.log'/);
  assert.match(relayPanel.querySelector('[data-testid=ssh-relay-cmd-stop]').textContent, /& "\$HOME\\\.bot-ssh-relay\\nodes\\relay-lan-1\\bot-ssh-relay\.exe" stop --state/);

  // Save BEFORE relay even comes online via「先保存（稍后测试）」-> succeeds immediately with draft_key_token and opens setup guide!
  editor.querySelector('[data-testid=ssh-target-save-btn]').click();
  await settle();
  const saveCall = sent.find(([m, p]) => m === 'POST' && p === '/api/ssh-targets');
  assert.ok(saveCall);
  assert.equal(saveCall[2].alias, 'lan-board');
  assert.equal(saveCall[2].address, 'ubuntu@192.168.1.50:2222');
  assert.equal(saveCall[2].relay_node, 'relay-lan-1');
  assert.equal(saveCall[2].draft_key_token, draftToken);
  assert.equal(saveCall[2].private_key, undefined);
  assert.equal(saveCall[2].probe_token, undefined);

  const guide = card.querySelector('[data-testid=ssh-setup-guide]');
  assert.ok(guide);
  assert.match(guide.querySelector('[data-testid=ssh-public-key-text]').textContent, /launchpad-lan-board/);
  assert.ok(guide.querySelector('[data-testid=ssh-guide-relay-start-cmd]'));

  // Reopening an existing offline relay target without editing policy emits reconnect `start --center ... --state ...`
  // and `logs --state ...` omitting allowlist/default log flags so state.json is preserved.
  relayNodes[0].status = 'offline';
  relayNodes[0].connected = false;
  relayNodes[0].ws_connected = false;
  relayNodes[0].metrics = {
    relay_allow_targets: ['192.168.1.50:2222', '192.168.1.60:22'],
    relay_allow_cidrs: ['192.168.1.0/24:22'],
    relay_no_default_loopback: true,
    relay_log_file: '~/logs/office-relay.log',
  };
  pool[0].relay_node_status = 'offline';
  pool[0].relay_node_connected = false;
  guide.querySelector('[data-testid=ssh-guide-close]').click();
  await settle();
  const savedRow = card.querySelectorAll('tr').find(r => r.dataset.sshAlias === 'lan-board');
  assert.ok(savedRow);
  buttonsOf(savedRow, '编辑')[0].click();
  await settle();
  const reopenedEditor = card.querySelector('[data-testid=ssh-target-editor-form]');
  const reopenedPanel = reopenedEditor.querySelector('[data-testid=ssh-relay-panel]');
  const reopenedField = (tag, name) => reopenedEditor.querySelectorAll(tag).find(el => el.name === name);
  // Hydrates saved policy from node.metrics into form controls!
  assert.equal(reopenedField('input', 'relay_allow_cidrs').value, '192.168.1.0/24:22');
  assert.equal(reopenedField('input', 'relay_no_default_loopback').checked, true);
  assert.equal(reopenedField('input', 'relay_log_file').value, '~/logs/office-relay.log');
  assert.match(reopenedPanel.querySelector('[data-testid=ssh-relay-saved-policy]').textContent, /192\.168\.1\.60:22/);

  const reconnectCmd = reopenedPanel.querySelector('[data-testid=ssh-relay-command]').textContent;
  assert.match(reconnectCmd, /bot-ssh-relay" start --center '.*' --state '~\/\.bot-ssh-relay\/nodes\/relay-lan-1\/state\.json'$/);
  assert.equal(reconnectCmd.includes('--allow-target'), false);
  assert.equal(reconnectCmd.includes('--log-file'), false);
  const reopenedLogsCmd = reopenedPanel.querySelector('[data-testid=ssh-relay-cmd-logs]').textContent;
  assert.match(reopenedLogsCmd, /bot-ssh-relay" logs --state '~\/\.bot-ssh-relay\/nodes\/relay-lan-1\/state\.json' -n 50$/);
  assert.equal(reopenedLogsCmd.includes('--log-file'), false);

  // When relay is ONLINE and user switches target to local 127.0.0.1:22 or resets policy,
  // UI immediately un-folds and renders explicit `restart --center ... --state ... --no-default-loopback=false ...`!
  relayNodes[0].status = 'online';
  relayNodes[0].connected = true;
  relayNodes[0].ws_connected = true;
  buttonsOf(reopenedEditor, '取消')[0].click();
  await settle();
  buttonsOf(card.querySelectorAll('tr').find(r => r.dataset.sshAlias === 'lan-board'), '编辑')[0].click();
  await settle();
  const onlineEditor = card.querySelector('[data-testid=ssh-target-editor-form]');
  const onlinePanel = onlineEditor.querySelector('[data-testid=ssh-relay-panel]');
  const onlineField = (tag, name) => onlineEditor.querySelectorAll(tag).find(el => el.name === name);
  // Switch to local 127.0.0.1:22 when saved no_default_loopback=true -> immediately emits --no-default-loopback=false!
  onlinePanel.querySelector('[data-relay-scope=local]').click();
  onlineField('input', 'relay_port').value = '22';
  for (const fn of onlineField('input', 'relay_port').listeners.input || []) fn({});
  const onlineLocalCmd = onlinePanel.querySelector('[data-testid=ssh-relay-command]').textContent;
  assert.match(onlineLocalCmd, /bot-ssh-relay" restart --center '.*' --state /);
  assert.match(onlineLocalCmd, /--no-default-loopback=false/);

  // Clicking「恢复默认运行策略」explicitly emits --default-log-file, --clear-allow-targets, --clear-allow-cidrs, --no-default-loopback=false!
  onlinePanel.querySelector('[data-testid=ssh-relay-reset-policy]').click();
  const resetCmd = onlinePanel.querySelector('[data-testid=ssh-relay-command]').textContent;
  assert.match(resetCmd, /bot-ssh-relay" restart --center '.*' --state /);
  assert.match(resetCmd, /--default-log-file/);
  assert.match(resetCmd, /--clear-allow-targets/);
  assert.match(resetCmd, /--clear-allow-cidrs/);
  assert.match(resetCmd, /--no-default-loopback=false/);

  // Newly created relay in the current form: once it pairs and comes online (via status refresh / auto-poll),
  // the form exits pending-fresh mode immediately so online policy edits emit `restart --center ...` in-place
  // without needing to reopen the editor or reissue a token.
  buttonsOf(onlineEditor, '取消')[0].click();
  await settle();
  buttonsOf(card, '新增全局主机')[0].click();
  await settle();
  const freshEditor = card.querySelector('[data-testid=ssh-target-editor-form]');
  const freshPanel = freshEditor.querySelector('[data-testid=ssh-relay-panel]');
  const freshField = (tag, name) => freshEditor.querySelectorAll(tag).find(el => el.name === name);
  freshEditor.querySelector('[data-ssh-mode=relay]').click();
  await settle();
  freshPanel.querySelector('[data-relay-source=new]').click();
  freshField('input', 'new_relay_name').value = '刚建中转机';
  freshPanel.querySelector('[data-relay-scope=lan]').click();
  freshField('input', 'relay_host').value = '10.0.0.8';
  freshField('input', 'relay_port').value = '2222';
  freshField('input', 'relay_username').value = 'ops';
  freshField('input', 'relay_allow_cidrs').value = '10.0.0.0/24:22';
  freshPanel.querySelector('[data-testid=ssh-relay-generate-cmd]').click();
  await settle();
  const freshNode = relayNodes[relayNodes.length - 1];
  assert.equal(freshNode.id, 'relay-lan-2');
  assert.match(freshPanel.querySelector('[data-testid=ssh-relay-command]').textContent, /BOT_NODE_PAIRING_TOKEN=/);
  // Two nodes on Windows MUST use disjoint per-node executables so node B does not conflict with node A!
  freshPanel.querySelector('[data-relay-platform=windows-amd64]').click();
  const freshWinCmd = freshPanel.querySelector('[data-testid=ssh-relay-command]').textContent;
  assert.match(freshWinCmd, /\$d="\$HOME\\\.bot-ssh-relay\\nodes\\relay-lan-2"/);
  assert.equal(freshWinCmd.includes('relay-lan-1'), false);
  assert.match(freshPanel.querySelector('[data-testid=ssh-relay-cmd-stop]').textContent, /& "\$HOME\\\.bot-ssh-relay\\nodes\\relay-lan-2\\bot-ssh-relay\.exe" stop --state/);
  freshPanel.querySelector('[data-relay-platform=linux-amd64]').click();

  // Simulate the newly created relay pairing and coming online with reported policy metrics!
  freshNode.status = 'online';
  freshNode.connected = true;
  freshNode.ws_connected = true;
  freshNode.metrics = {
    relay_allow_targets: ['10.0.0.8:2222'],
    relay_allow_cidrs: ['10.0.0.0/24:22'],
    relay_no_default_loopback: true,
    relay_log_file: '~/.bot-ssh-relay/nodes/' + freshNode.id + '/relay.log',
  };
  buttonsOf(freshPanel, '刷新中转状态')[0].click();
  await settle();

  assert.match(freshPanel.querySelector('[data-testid=ssh-relay-saved-policy]').textContent, /10\.0\.0\.8:2222/);
  // Edit policy in-place without closing the editor -> immediately emits online restart with explicit reset flags!
  freshPanel.querySelector('[data-testid=ssh-relay-reset-policy]').click();
  const inPlaceRestartCmd = freshPanel.querySelector('[data-testid=ssh-relay-command]').textContent;
  assert.match(inPlaceRestartCmd, /bot-ssh-relay" restart --center '.*' --state /);
  assert.equal(inPlaceRestartCmd.includes('BOT_NODE_PAIRING_TOKEN='), false);
  assert.match(inPlaceRestartCmd, /--clear-allow-targets/);
  assert.match(inPlaceRestartCmd, /--clear-allow-cidrs/);
  assert.match(inPlaceRestartCmd, /--no-default-loopback=false/);

  // Combined one-command option in local relay mode transparently prepends authorized_keys install before relay start!
  freshPanel.querySelector('[data-relay-scope=local]').click();
  freshPanel.querySelector('[data-testid=ssh-relay-generate-cmd]').click();
  await settle();
  const includePub = freshPanel.querySelector('[data-testid=ssh-relay-include-pubkey]');
  assert.equal(includePub.parentElement.hidden, false);
  includePub.checked = true;
  for (const fn of includePub.listeners.change || []) fn({});
  const combinedLinux = freshPanel.querySelector('[data-testid=ssh-relay-command]').textContent;
  assert.match(combinedLinux, /authorized_keys.*&&.*bot-ssh-relay" start --center/);
  freshPanel.querySelector('[data-relay-platform=windows-amd64]').click();
  const combinedWin = freshPanel.querySelector('[data-testid=ssh-relay-command]').textContent;
  assert.match(combinedWin, /administrators_authorized_keys.*;.*\$d="\$HOME\\\.bot-ssh-relay\\nodes\\relay-lan-2"/);

  // Inline「删除所选中转」inside the form's existing-relay picker deletes relay-lan-2 after confirmation!
  freshPanel.querySelector('[data-testid=ssh-relay-delete-selected]').click();
  await settle();
  const inlineDelDialog = page.run('confirmView');
  assert.match(textOf(inlineDelDialog), /删除反向中转「刚建中转机」/);
  inlineDelDialog.querySelector('form').listeners.submit[0]({ preventDefault() {} });
  await settle();
  assert.ok(sent.some(([m, p, b]) => m === 'DELETE' && p === '/api/nodes/relay-lan-2' && b?.confirm === true));
  assert.equal(relayNodes.some(n => n.id === 'relay-lan-2'), false);

  // Dedicated「反向中转节点管理」card manages relay list: create, commands/reissue, rename, and delete with associated host warning!
  const relayCard = page.$('settings-panel').querySelector('[data-testid=ssh-relay-nodes-card]');
  assert.ok(relayCard, 'renders ssh-relay-nodes-card');
  assert.equal(relayCard.querySelector('h2').textContent, '反向中转节点管理');
  const relayRow1 = relayCard.querySelector('tr[data-relay-node-id=relay-lan-1]');
  assert.ok(relayRow1);
  assert.match(textOf(relayRow1), /办公室中转机/);
  assert.match(textOf(relayRow1), /lan-board（全局）/);

  // Create a new relay directly from the relay management card -> opens command panel immediately.
  relayCard.querySelector('[data-testid=ssh-relay-create-btn]').click();
  const createRelayForm = relayCard.querySelector('[data-testid=ssh-relay-create-form]');
  assert.ok(createRelayForm);
  createRelayForm.querySelectorAll('input').find(el => el.name === 'relay_name').value = '独立中转';
  await createRelayForm.listeners.submit[0]({ preventDefault() {} });
  await settle();
  assert.ok(relayCard.querySelector('[data-testid=ssh-relay-commands-panel]'));
  assert.match(relayCard.querySelector('[data-testid=ssh-relay-command]').textContent, /BOT_NODE_PAIRING_TOKEN=/);
  relayCard.querySelector('[data-testid=ssh-relay-detail-close]').click();

  // Rename relay-lan-1 -> updates both relay table and global SSH host list!
  const row1BeforeRename = relayCard.querySelector('tr[data-relay-node-id=relay-lan-1]');
  buttonsOf(row1BeforeRename, '重命名')[0].click();
  const renameForm = relayCard.querySelector('[data-testid=ssh-relay-rename-form]');
  renameForm.querySelectorAll('input').find(el => el.name === 'relay_name').value = '研发室中转机';
  await renameForm.listeners.submit[0]({ preventDefault() {} });
  await settle();
  assert.match(textOf(relayCard.querySelector('tr[data-relay-node-id=relay-lan-1]')), /研发室中转机/);
  assert.match(textOf(card.querySelector('tr[data-ssh-alias=lan-board]')), /研发室中转机/);

  // Delete relay-lan-1 from the relay management card -> warns about dependent SSH host lan-board and removes it!
  buttonsOf(relayCard.querySelector('tr[data-relay-node-id=relay-lan-1]'), '删除')[0].click();
  await settle();
  const cardDelDialog = page.run('confirmView');
  const cardDelText = textOf(cardDelDialog);
  assert.match(cardDelText, /删除反向中转「研发室中转机」/);
  assert.match(cardDelText, /lan-board（全局主机）/);
  cardDelDialog.querySelector('form').listeners.submit[0]({ preventDefault() {} });
  await settle();
  assert.ok(sent.some(([m, p, b]) => m === 'DELETE' && p === '/api/nodes/relay-lan-1' && b?.confirm === true));
  assert.equal(relayCard.querySelector('tr[data-relay-node-id=relay-lan-1]'), null);
  assert.match(textOf(card.querySelector('tr[data-ssh-alias=lan-board]')), /已撤销/);
});

test('custom private key upload/paste flow switches key source, validates files/formats, supports separate jump keys, edit replacement, and detailed error hints', async () => {
  const sent = [];
  let pool = [];
  const probeToken = 'spt_' + 'k'.repeat(43);
  const draftToken = 'skd_' + 'm'.repeat(43);

  const makeOpenSshSample = cipher => {
    const str = s => {
      const b = Buffer.from(s, 'utf8');
      const len = Buffer.alloc(4);
      len.writeUInt32BE(b.length);
      return Buffer.concat([len, b]);
    };
    const payload = Buffer.concat([Buffer.from('openssh-key-v1\0', 'latin1'), str(cipher), str(cipher === 'none' ? 'none' : 'bcrypt'), Buffer.alloc(16)]);
    return `-----BEGIN OPENSSH PRIVATE KEY-----\n${payload.toString('base64')}\n-----END OPENSSH PRIVATE KEY-----`;
  };
  const plainOpenSsh = makeOpenSshSample('none');
  const encOpenSsh = makeOpenSshSample('aes256-ctr');
  const pkcs8Sample = '-----BEGIN PRIVATE KEY-----\n' + Buffer.from('mock-pkcs8-key-body-1234567890').toString('base64') + '\n-----END PRIVATE KEY-----';

  let probeRejectPassphraseOnce = true;

  const page = loadConsole(scripts, (method, path, body) => {
    sent.push([method, path, body]);
    if (method === 'GET' && path === '/api/ssh-targets') return [200, { targets: pool }];
    if (method === 'GET' && path === '/api/nodes') return [200, { protocol_version: 1, nodes: [] }];
    if (method === 'GET' && path === '/api/relay-binaries') return [200, { available: false, binaries: [] }];
    if (method === 'POST' && path === '/api/ssh-targets/key-draft') {
      return [201, {
        draft_key_token: draftToken,
        public_key: 'AAAAC3NzaC1lZDI1NTE5AAAAIDraftKey',
        authorized_key: 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIDraftKey launchpad',
        expires_in_seconds: 3600,
      }];
    }
    if (method === 'POST' && path === '/api/ssh-targets/probe') {
      if (probeRejectPassphraseOnce && body.private_key_passphrase === 'wrong-pw') {
        probeRejectPassphraseOnce = false;
        return [400, { error: 'ssh_private_key_passphrase_invalid', field: 'private_key' }];
      }
      return [201, {
        ok: true,
        probe_token: probeToken,
        expires_in_seconds: 300,
        target: { address: body.address, host: '10.1.0.2', port: 22, username: 'ops', host_key_sha256: 'SHA256:' + 'C'.repeat(43), host_key_algorithm: 'ssh-ed25519' },
        jump: body.jump_address
          ? { address: body.jump_address, host: '10.1.0.1', port: 22, username: 'bastion', host_key_sha256: 'SHA256:' + 'J'.repeat(43), host_key_algorithm: 'ssh-rsa' }
          : null,
      }];
    }
    if (method === 'POST' && path === '/api/ssh-targets') {
      const verified = Boolean(body.probe_token);
      const created = {
        id: (pool.length ? 'f' : 'e').repeat(48),
        owner_project: null,
        alias: body.alias,
        address: body.address,
        host: '10.1.0.2',
        port: 22,
        username: 'ops',
        host_key_sha256: verified ? 'SHA256:' + 'C'.repeat(43) : null,
        authorized_key: `ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAICustomKey launchpad-${body.alias}`,
        jump_address: body.jump_address || null,
        has_jump: Boolean(body.jump_address),
        has_jump_private_key: Boolean(body.jump_private_key),
        key_source: body.private_key ? 'custom' : 'generated',
        auth: 'key',
        verified,
        verified_at: verified ? '2026-12-07T00:00:00Z' : null,
        legacy_password: false,
        allow_untrusted_pr: Boolean(body.allow_untrusted_pr),
        relay_node: null,
        bound_projects: [],
      };
      pool = [...pool, created];
      return [201, {
        id: created.id,
        alias: created.alias,
        address: created.address,
        authorized_key: created.authorized_key,
        key_source: created.key_source,
        verified,
        verified_at: created.verified_at,
        host_key_sha256: created.host_key_sha256,
        jump_host_key_sha256: verified && created.has_jump ? 'SHA256:' + 'J'.repeat(43) : null,
      }];
    }
    if (method === 'PUT' && path.startsWith('/api/ssh-targets/')) {
      const id = path.slice('/api/ssh-targets/'.length);
      const verified = Boolean(body.probe_token);
      pool = pool.map(row => row.id === id ? {
        ...row,
        verified,
        key_source: body.regenerate_key ? 'generated' : (body.private_key ? 'custom' : row.key_source),
        has_jump_private_key: body.reuse_target_key_for_jump ? false : (body.jump_private_key ? true : row.has_jump_private_key),
      } : row);
      const updated = pool.find(r => r.id === id);
      return [200, { id, alias: updated.alias, key_source: updated.key_source, verified: updated.verified }];
    }
    return [404, { error: 'not_found' }];
  });

  page.run("me = { role: 'super_admin', csrf_token: 'csrf' }; location.hash = '#/settings/ssh-targets';");
  await page.run('renderSettings(renderVersion)');

  // Verify detailed error hint mapping (target vs jump key passphrase & key reuse).
  assert.match(page.run("sshTargetErrorText({ code: 'ssh_private_key_passphrase_required', field: 'private_key' })"), /私钥口令/);
  assert.match(page.run("sshTargetErrorText({ code: 'ssh_private_key_passphrase_required', field: 'jump_private_key' })"), /跳板机私钥口令/);
  assert.match(page.run("sshTargetErrorText({ code: 'ssh_private_key_passphrase_invalid', field: 'private_key' })"), /口令不正确/);
  assert.match(page.run("sshTargetErrorText({ code: 'ssh_private_key_passphrase_invalid', field: 'jump_private_key' })"), /跳板机私钥口令不正确/);
  assert.match(page.run("sshTargetErrorText({ code: 'invalid_ssh_credential', field: 'jump_private_key' })"), /跳板机私钥格式无效/);
  assert.match(page.run("sshTargetErrorText({ code: 'ssh_key_reused' })"), /OpenSSH 代理按公钥区分/);

  const card = page.$('settings-panel').querySelector('[data-testid=global-ssh-targets]');
  buttonsOf(card, '新增全局主机')[0].click();
  await settle();
  const editor = card.querySelector('[data-testid=ssh-target-editor-form]');

  // Default key source is「系统自动生成专用密钥」with zero textareas or password inputs.
  assert.equal(editor.querySelector('[data-ssh-key-source=generated]').getAttribute('aria-pressed'), 'true');
  assert.equal(editor.querySelector('[data-testid=ssh-custom-key-card]'), null);
  assert.equal(editor.querySelectorAll('textarea').length, 0);

  // Switch to「上传或粘贴自有私钥」-> hides system public key card, mounts custom private key card!
  editor.querySelector('[data-ssh-key-source=custom]').click();
  assert.equal(editor.querySelector('[data-ssh-key-source=custom]').getAttribute('aria-pressed'), 'true');
  assert.equal(editor.querySelector('[data-testid=ssh-draft-pubkey-box]'), null);
  assert.ok(editor.querySelector('[data-testid=ssh-custom-key-card]'));
  assert.match(editor.querySelector('[data-testid=ssh-custom-key-security]').textContent, /AES-256-GCM/);

  const fieldByName = (tag, name) => editor.querySelectorAll(tag).find(el => el.name === name);
  const fileInput = editor.querySelector('[data-testid=ssh-private-key-file]');
  const keyTextarea = editor.querySelector('[data-testid=ssh-private-key-input]');
  const passInput = editor.querySelector('[data-testid=ssh-private-key-passphrase]');
  const fileStatus = editor.querySelector('[data-testid=ssh-private-key-file-status]');

  // Client-side pre-checks: oversized file, binary file, public key, PuTTY .ppk.
  fileInput.files = [{ name: 'huge.bin', size: 70000, text: async () => 'x'.repeat(70000) }];
  for (const fn of fileInput.listeners.change || []) await fn({});
  assert.match(fileStatus.textContent, /超过 64 KiB/);

  fileInput.files = [{ name: 'bin.key', size: 12, text: async () => 'abc\0def' }];
  for (const fn of fileInput.listeners.change || []) await fn({});
  assert.match(fileStatus.textContent, /二进制内容/);

  keyTextarea.value = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIPublicKeyOnly user@host';
  for (const fn of keyTextarea.listeners.input || []) fn({});
  assert.match(fileStatus.textContent, /检测到内容为 SSH 公钥而非私钥/);

  keyTextarea.value = 'PuTTY-User-Key-File-2: ssh-rsa\nEncryption: none\n';
  for (const fn of keyTextarea.listeners.input || []) fn({});
  assert.match(fileStatus.textContent, /暂不支持 PuTTY/);

  // Upload an encrypted OpenSSH key file -> client detects encryption and prompts for passphrase.
  fileInput.files = [{ name: 'id_ed25519', size: encOpenSsh.length, text: async () => encOpenSsh }];
  for (const fn of fileInput.listeners.change || []) await fn({});
  assert.equal(keyTextarea.value, encOpenSsh);
  assert.match(fileStatus.textContent, /id_ed25519/);
  assert.match(fileStatus.textContent, /检测到加密私钥/);

  // Clear button resets key input.
  editor.querySelector('[data-testid=ssh-private-key-clear]').click();
  assert.equal(keyTextarea.value, '');

  // Re-upload encrypted key, fill alias + address + jump host with separate jump key!
  fileInput.files = [{ name: 'id_ed25519', size: encOpenSsh.length, text: async () => encOpenSsh }];
  for (const fn of fileInput.listeners.change || []) await fn({});
  fieldByName('input', 'alias').value = 'custom-box';
  fieldByName('input', 'address').value = 'ops@10.1.0.2:22';
  const useJump = fieldByName('input', 'direct_use_jump');
  useJump.checked = true;
  for (const fn of useJump.listeners.change || []) fn({});
  fieldByName('input', 'jump_address').value = 'bastion@10.1.0.1:22';

  // Jump key defaults to reuse target key; unchecking reveals separate jump private key inputs!
  const reuseJump = editor.querySelector('[data-testid=ssh-reuse-target-key-for-jump]');
  assert.equal(reuseJump.checked, true);
  assert.equal(editor.querySelector('[data-testid=ssh-jump-private-key-input]'), null);
  reuseJump.checked = false;
  for (const fn of reuseJump.listeners.change || []) fn({});
  const jumpTextarea = editor.querySelector('[data-testid=ssh-jump-private-key-input]');
  assert.ok(jumpTextarea);
  jumpTextarea.value = pkcs8Sample;
  for (const fn of jumpTextarea.listeners.input || []) fn({});

  // Submitting without passphrase stops client-side and focuses passphrase input!
  editor.querySelector('[data-testid=ssh-target-test-save-btn]').click();
  await settle();
  assert.equal(passInput.ownerFocus, true);
  assert.equal(sent.some(([m, p]) => m === 'POST' && p === '/api/ssh-targets/probe'), false);

  // Wrong passphrase reaches backend /probe -> surfaces ssh_private_key_passphrase_invalid!
  passInput.value = 'wrong-pw';
  for (const fn of passInput.listeners.input || []) fn({});
  editor.querySelector('[data-testid=ssh-target-test-save-btn]').click();
  await settle();
  assert.match(textOf(editor), /ssh_private_key_passphrase_invalid/);

  // Correct passphrase -> probes with private_key + jump_private_key (NO draft_key_token!), confirms fingerprint, saves verified=true!
  passInput.value = 'right-pw';
  for (const fn of passInput.listeners.input || []) fn({});
  editor.querySelector('[data-testid=ssh-target-test-save-btn]').click();
  await settle();
  const probeCall = sent.filter(([m, p]) => m === 'POST' && p === '/api/ssh-targets/probe').at(-1);
  assert.equal(probeCall[2].draft_key_token, undefined, 'custom key probe must NOT send draft_key_token');
  assert.equal(probeCall[2].private_key, encOpenSsh);
  assert.equal(probeCall[2].private_key_passphrase, 'right-pw');
  assert.equal(probeCall[2].reuse_target_key_for_jump, false);
  assert.equal(probeCall[2].jump_private_key, pkcs8Sample);

  const fpDialog = page.run('confirmView');
  fpDialog.querySelector('form').listeners.submit[0]({ preventDefault() {} });
  await settle();
  const saveCall = sent.find(([m, p]) => m === 'POST' && p === '/api/ssh-targets');
  assert.equal(saveCall[2].draft_key_token, undefined, 'custom key save must NOT send draft_key_token');
  assert.equal(saveCall[2].private_key, encOpenSsh);
  assert.equal(saveCall[2].private_key_passphrase, 'right-pw');
  assert.equal(saveCall[2].jump_private_key, pkcs8Sample);

  const customRow = card.querySelector('tr[data-ssh-alias=custom-box]');
  assert.ok(customRow);
  assert.match(textOf(customRow), /自有私钥/);
  assert.match(textOf(customRow), /跳板独立私钥/);

  // Save pending custom-key host (先保存稍后测试) -> status cell & setup guide show custom-key copy (not forcing system pubkey copy)!
  buttonsOf(card, '新增全局主机')[0].click();
  await settle();
  const editor2 = card.querySelector('[data-testid=ssh-target-editor-form]');
  editor2.querySelector('[data-ssh-key-source=custom]').click();
  editor2.querySelectorAll('input').find(el => el.name === 'alias').value = 'pending-custom';
  editor2.querySelectorAll('input').find(el => el.name === 'address').value = 'ops@10.1.0.9:22';
  editor2.querySelector('[data-testid=ssh-private-key-input]').value = plainOpenSsh;
  editor2.querySelector('[data-testid=ssh-target-save-btn]').click();
  await settle();

  const pendingRow = card.querySelector('tr[data-ssh-alias=pending-custom]');
  assert.ok(pendingRow);
  assert.match(textOf(pendingRow), /请点击「测试连接」验证自有私钥并启用/);
  const guide = card.querySelector('[data-testid=ssh-setup-guide]');
  assert.ok(guide);
  assert.match(textOf(guide), /测试并启用自有私钥主机/);
  assert.ok(guide.querySelector('[data-testid=ssh-custom-derived-pubkey]'));

  // Edit existing custom-key host -> defaults to「保持当前密钥不变」showing custom-key summary, and can switch to「上传/粘贴新私钥替换」!
  guide.querySelector('[data-testid=ssh-guide-close]').click();
  buttonsOf(card.querySelector('tr[data-ssh-alias=custom-box]'), '编辑')[0].click();
  await settle();
  const editForm = card.querySelector('[data-testid=ssh-target-editor-form]');
  assert.ok(editForm.querySelector('[data-testid=ssh-edit-custom-key-box]'));
  assert.ok(editForm.querySelector('[data-testid=ssh-edit-jump-key-switch]'));
  editForm.querySelector('[data-ssh-edit-key-action=replace]').click();
  assert.ok(editForm.querySelector('[data-testid=ssh-custom-key-card]'));
  editForm.querySelector('[data-testid=ssh-private-key-input]').value = plainOpenSsh;
  editForm.querySelector('[data-testid=ssh-target-save-btn]').click();
  await settle();
  const putCall = sent.find(([m, p]) => m === 'PUT' && p === `/api/ssh-targets/${'e'.repeat(48)}`);
  assert.ok(putCall);
  assert.equal(putCall[2].private_key, plainOpenSsh);
  assert.equal(putCall[2].draft_key_token, undefined);
});

test('ssh target editor validates alias, address, jump and relay fields immediately on input/blur, blocks probe before invalid save, and maps invalid_ssh_target by field', async () => {
  const sent = [];
  let rejectAliasOnSave = false;
  const draftToken = 'skd_' + 'v'.repeat(43);

  const page = loadConsole(scripts, (method, path, body) => {
    sent.push([method, path, body]);
    if (method === 'GET' && path === '/api/ssh-targets') return [200, { targets: [] }];
    if (method === 'GET' && path === '/api/nodes') return [200, { protocol_version: 1, nodes: [] }];
    if (method === 'GET' && path === '/api/relay-binaries') return [200, { available: false, binaries: [] }];
    if (method === 'POST' && path === '/api/ssh-targets/key-draft') {
      return [201, {
        draft_key_token: draftToken,
        public_key: 'AAAAC3NzaC1lZDI1NTE5AAAAIValidateKey',
        authorized_key: 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIValidateKey launchpad',
        expires_in_seconds: 3600,
      }];
    }
    if (method === 'POST' && path === '/api/ssh-targets') {
      if (rejectAliasOnSave) {
        rejectAliasOnSave = false;
        return [400, { error: 'invalid_ssh_target', field: 'alias' }];
      }
      return [409, { error: 'ssh_alias_in_use' }];
    }
    return [404, { error: 'not_found' }];
  });

  page.run("me = { role: 'super_admin', csrf_token: 'csrf' }; location.hash = '#/settings/ssh-targets';");
  await page.run('renderSettings(renderVersion)');

  // Field-aware invalid_ssh_target mapping never blames address format when field is alias or another field.
  assert.match(page.run("sshTargetErrorText({ code: 'invalid_ssh_target', field: 'alias' })"), /主机别名格式无效/);
  assert.doesNotMatch(page.run("sshTargetErrorText({ code: 'invalid_ssh_target', field: 'alias' })"), /username@host:port/);
  assert.match(page.run("sshTargetErrorText({ code: 'invalid_ssh_target', field: 'address' })"), /目标地址格式无效/);
  assert.match(page.run("sshTargetErrorText({ code: 'invalid_ssh_target', field: 'jump_address' })"), /跳板主机地址格式无效/);
  assert.match(page.run("sshTargetErrorText({ code: 'invalid_ssh_target', field: 'relay_node' })"), /反向中转节点/);
  assert.match(page.run("sshTargetErrorText({ code: 'invalid_ssh_target', field: 'draft_key_token' })"), /草稿令牌/);
  assert.match(page.run("sshTargetErrorText({ code: 'invalid_ssh_target' })"), /主机别名.*连接地址/);

  // Address validator parity with backend parseSshAddress.
  for (const good of [
    'tester@10.0.1.25', 'tester@10.0.1.25:2222', 'deploy@lab.internal', 'root@[::1]',
    'root@[2001:db8::1]:2222', 'alice@corp.com@10.0.0.5:2201', 'CORP\\ops@10.0.0.5',
  ]) {
    assert.equal(page.run(`sshValidateAddress(${JSON.stringify(good)}).ok`), true, `should accept ${good}`);
  }
  for (const bad of [
    '10.0.0.1', '@10.0.0.1', 'user@', 'user@::1', 'user@[::1]:', 'user@[not-ipv6]:22',
    'user@10.0.0.1:0', 'user@10.0.0.1:65536', 'user@10.0.0.1:022', 'user@10.0.0.1:abc',
    'user@host name:22', 'user@[::1]extra', 'user@10.0.0.1:22:33',
  ]) {
    assert.equal(page.run(`sshValidateAddress(${JSON.stringify(bad)}).ok`), false, `should reject ${bad}`);
  }

  const card = page.$('settings-panel').querySelector('[data-testid=global-ssh-targets]');
  buttonsOf(card, '新增全局主机')[0].click();
  await settle();
  const editor = card.querySelector('[data-testid=ssh-target-editor-form]');
  const fieldByName = (tag, name) => editor.querySelectorAll(tag).find(el => el.name === name);
  const fire = (el, type) => { for (const fn of el.listeners[type] || []) fn({}); };

  const aliasInput = fieldByName('input', 'alias');
  const aliasFb = editor.querySelector('[data-testid=ssh-alias-feedback]');
  const addrInput = fieldByName('input', 'address');
  const addrFb = editor.querySelector('[data-testid=ssh-address-feedback]');

  // Initial state shows quiet format hint; blurring untouched empty alias does NOT flash a red error.
  assert.match(aliasFb.textContent, /小写字母/);
  assert.equal(aliasInput.getAttribute('aria-invalid'), null);
  fire(aliasInput, 'blur');
  assert.equal(aliasInput.getAttribute('aria-invalid'), null);

  // Typing uppercase + underscore immediately flags inline error with actionable lowercase-hyphen suggestion.
  aliasInput.value = 'My_Server';
  fire(aliasInput, 'input');
  assert.equal(aliasInput.getAttribute('aria-invalid'), 'true');
  assert.match(aliasFb.textContent, /大写字母和下划线/);
  assert.match(aliasFb.textContent, /my-server/);

  // Clicking「测试连接并保存」with invalid alias stops client-side BEFORE calling /probe!
  addrInput.value = 'ops@10.0.1.25:22';
  fire(addrInput, 'input');
  editor.querySelector('[data-testid=ssh-target-test-save-btn]').click();
  await settle();
  assert.equal(sent.some(([m, p]) => m === 'POST' && p === '/api/ssh-targets/probe'), false);
  assert.equal(aliasInput.ownerFocus, true);

  // Trailing dot waits until blur ("输入完之后"), then immediately surfaces inline error; fixing clears it immediately.
  aliasInput.value = 'lab-01.';
  fire(aliasInput, 'input');
  fire(aliasInput, 'blur');
  assert.equal(aliasInput.getAttribute('aria-invalid'), 'true');
  assert.match(aliasFb.textContent, /点号（\.）结尾/);

  aliasInput.value = 'lab-01';
  fire(aliasInput, 'input');
  assert.equal(aliasInput.getAttribute('aria-invalid'), null);
  assert.match(aliasFb.textContent, /仅支持小写字母/);

  // Invalid address (missing username) triggers immediately on blur with example, blocks probe, and clears on fix.
  addrInput.value = '10.0.1.25:2222';
  fire(addrInput, 'input');
  assert.equal(addrInput.getAttribute('aria-invalid'), null, 'mid-typing address does not flash error before blur');
  fire(addrInput, 'blur');
  assert.equal(addrInput.getAttribute('aria-invalid'), 'true');
  assert.match(addrFb.textContent, /缺少用户名/);
  assert.match(addrFb.textContent, /ubuntu@10\.0\.1\.25:2222/);
  editor.querySelector('[data-testid=ssh-target-test-save-btn]').click();
  await settle();
  assert.equal(sent.some(([m, p]) => m === 'POST' && p === '/api/ssh-targets/probe'), false);

  addrInput.value = 'ops@10.0.1.25:2222';
  fire(addrInput, 'input');
  assert.equal(addrInput.getAttribute('aria-invalid'), null);

  // Jump address validates on blur and clears cleanly when jump checkbox is unchecked.
  const useJump = fieldByName('input', 'direct_use_jump');
  useJump.checked = true;
  fire(useJump, 'change');
  const jumpInput = fieldByName('input', 'jump_address');
  const jumpFb = editor.querySelector('[data-testid=ssh-jump-address-feedback]');
  jumpInput.value = 'ops@::1';
  fire(jumpInput, 'blur');
  assert.equal(jumpInput.getAttribute('aria-invalid'), 'true');
  assert.match(jumpFb.textContent, /方括号包裹/);
  useJump.checked = false;
  fire(useJump, 'change');
  assert.equal(jumpInput.getAttribute('aria-invalid'), null);
  assert.equal(jumpFb.hidden, true);

  // Relay mode validates host/port/username on blur and clears hidden fields on mode switch.
  editor.querySelector('[data-ssh-mode=relay]').click();
  await settle();
  const relayPanel = editor.querySelector('[data-testid=ssh-relay-panel]');
  relayPanel.querySelector('[data-relay-scope=lan]').click();
  const relayHostInput = fieldByName('input', 'relay_host');
  const relayPortInput = fieldByName('input', 'relay_port');
  relayHostInput.value = '192.168.1.50:22';
  fire(relayHostInput, 'blur');
  assert.equal(relayHostInput.getAttribute('aria-invalid'), 'true');
  assert.match(editor.querySelector('[data-testid=ssh-relay-host-feedback]').textContent, /端口请填在「端口」栏/);
  relayPortInput.value = '70000';
  fire(relayPortInput, 'input');
  assert.equal(relayPortInput.getAttribute('aria-invalid'), 'true');
  assert.match(editor.querySelector('[data-testid=ssh-relay-port-feedback]').textContent, /1–65535/);
  editor.querySelector('[data-ssh-mode=direct]').click();
  assert.equal(relayHostInput.getAttribute('aria-invalid'), null);
  assert.equal(relayPortInput.getAttribute('aria-invalid'), null);

  // Backend fallback: server-returned invalid_ssh_target(field='alias') and ssh_alias_in_use both highlight alias with accurate hint.
  rejectAliasOnSave = true;
  editor.querySelector('[data-testid=ssh-target-save-btn]').click();
  await settle();
  assert.equal(aliasInput.getAttribute('aria-invalid'), 'true');
  assert.match(aliasFb.textContent, /主机别名格式无效/);
  assert.match(textOf(editor), /主机别名格式无效/);

  aliasInput.value = 'dup-box';
  fire(aliasInput, 'input');
  editor.querySelector('[data-testid=ssh-target-save-btn]').click();
  await settle();
  assert.equal(aliasInput.getAttribute('aria-invalid'), 'true');
  assert.match(aliasFb.textContent, /ssh_alias_in_use/);
});
