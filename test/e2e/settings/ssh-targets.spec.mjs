import { test, expect } from '@playwright/test';
import { createHash, generateKeyPairSync } from 'node:crypto';
import { once } from 'node:events';
import { connect as tcpConnect } from 'node:net';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import ssh2 from 'ssh2';
import { harness, setup, account, repository } from '../../fixtures/helpers.mjs';
import { seed } from '../../fixtures/store.mjs';
import { managerFixture } from '../../fixtures/project-manager-fixture.mjs';
import { consoleNavigate } from '../helpers/console-navigation.mjs';
import { connectWs } from '../../../runner/wire-protocol.mjs';
import { RELAY_PLATFORMS } from '../../../dist/projects/relay-binaries.js';

function genEd25519() {
  for (;;) {
    const pair = ssh2.utils.generateKeyPairSync('ed25519');
    if (!(ssh2.utils.parseKey(pair.private) instanceof Error) && !(ssh2.utils.parseKey(pair.public) instanceof Error)) return pair.private;
  }
}

async function startSshServer({ hostKeyType = 'ed25519', users, allowTcpip = false }) {
  const hostKey = hostKeyType === 'rsa'
    ? generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ format: 'pem', type: 'pkcs1' })
    : genEd25519();
  const fingerprint = 'SHA256:' + createHash('sha256').update(ssh2.utils.parseKey(hostKey).getPublicSSH()).digest('base64').replace(/=+$/, '');
  const server = new ssh2.Server({ hostKeys: [hostKey] }, client => {
    client.on('error', () => {});
    client.on('authentication', ctx => {
      const raw = users[ctx.username];
      const verifiers = Array.isArray(raw) ? raw : (raw ? [raw] : []);
      for (const verifier of verifiers) {
        if (verifier && ctx.method === 'publickey' && ctx.key.data.equals(verifier.getPublicSSH())
          && (!ctx.signature || verifier.verify(ctx.blob, ctx.signature, ctx.hashAlgo) === true)) {
          return ctx.accept();
        }
      }
      ctx.reject(['publickey']);
    });
    client.on('ready', () => {
      client.on('session', (_accept, reject) => reject());
      if (allowTcpip) {
        client.on('tcpip', (accept, reject, info) => {
          const upstream = tcpConnect(info.destPort, info.destIP);
          upstream.on('error', () => { try { reject(); } catch {} });
          upstream.once('connect', () => {
            const stream = accept();
            stream.pipe(upstream);
            upstream.pipe(stream);
            stream.on('error', () => upstream.destroy());
            upstream.on('error', () => stream.destroy());
          });
        });
      }
    });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return {
    port: server.address().port,
    fingerprint,
    algorithm: hostKeyType === 'rsa' ? 'ssh-rsa' : 'ssh-ed25519',
    close: () => new Promise(resolve => server.close(resolve)),
  };
}

async function checkContrast(page, rootSelector) {
  return page.evaluate(sel => {
    const parseRgb = str => {
      const m = /^rgba?\((\d+),\s*(\d+),\s*(\d+)(?:,\s*([0-9.]+))?\)/.exec(str || '');
      if (!m) return null;
      return { r: Number(m[1]), g: Number(m[2]), b: Number(m[3]), a: m[4] === undefined ? 1 : Number(m[4]) };
    };
    const lum = ({ r, g, b }) => {
      const c = v => { const s = v / 255; return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4; };
      return 0.2126 * c(r) + 0.7152 * c(g) + 0.0722 * c(b);
    };
    const effectiveBg = el => {
      let cur = el;
      while (cur) {
        const bg = parseRgb(getComputedStyle(cur).backgroundColor);
        if (bg && bg.a > 0.5) return bg;
        cur = cur.parentElement;
      }
      return { r: 255, g: 255, b: 255, a: 1 };
    };
    const root = document.querySelector(sel);
    if (!root) return [{ text: `missing ${sel}`, ratio: 0 }];
    const fails = [];
    for (const el of root.querySelectorAll('h2,h3,h4,p,a,strong,code,th,td,label,button,.status')) {
      const rect = el.getBoundingClientRect();
      if (rect.width === 0 || rect.height === 0) continue;
      const txt = (el.textContent || '').trim();
      if (!txt) continue;
      const fg = parseRgb(getComputedStyle(el).color);
      if (!fg || fg.a < 0.5) continue;
      const bg = effectiveBg(el);
      const l1 = Math.max(lum(fg), lum(bg)), l2 = Math.min(lum(fg), lum(bg));
      const ratio = (l1 + 0.05) / (l2 + 0.05);
      if (ratio < 4.5) fails.push({ tag: el.tagName, cls: el.className, text: txt.slice(0, 40), ratio: Math.round(ratio * 100) / 100 });
    }
    return fails;
  }, rootSelector);
}

test('SSH host pool auto-generates keys, decouples save from test, guides public-key setup, hides addresses/keys from project_admin, and renders cleanly across viewports', async ({ page }) => {
  test.setTimeout(120_000);
  const cleanup = [];
  const targetUsers = { tester: [], dut: [] };
  const jumpUsers = { bastion: [] };

  const sshServer = await startSshServer({ hostKeyType: 'ed25519', users: targetUsers });
  cleanup.push(sshServer.close);

  const jumpServer = await startSshServer({ hostKeyType: 'rsa', users: jumpUsers, allowTcpip: true });
  cleanup.push(jumpServer.close);

  const manager = await managerFixture({ after: action => cleanup.push(action) });
  const h = await harness(undefined, manager.manager);
  const errors = [];
  page.on('pageerror', err => errors.push(err.message));

  try {
    const { admin, password } = await setup(h);
    const acc = await account(admin);
    await repository(admin, acc.id, '101');
    await repository(admin, acc.id, '202');
    await h.projects.reconcile();

    const memberRes = await admin('/api/users', 'POST', {
      username: 'proj-admin',
      password: 'ProjectAdminPassword123!',
      role: 'project_admin',
      repository_ids: ['101', '202'],
    });
    expect(memberRes.status).toBe(201);

    // 1. Login as super_admin and navigate via sidebar: 全局设置 -> SSH 远程主机.
    await page.setViewportSize({ width: 1440, height: 960 });
    await page.goto(h.admin);
    await page.getByLabel('用户名', { exact: true }).fill('administrator');
    await page.getByLabel('密码', { exact: true }).fill(password);
    await page.getByRole('button', { name: '登录', exact: true }).click();
    await expect(page.getByRole('button', { name: '退出登录', exact: true })).toBeVisible();

    await consoleNavigate(page, '系统设置');
    await expect(page).toHaveURL(/#\/settings\/access$/);
    const settingsNav = page.locator('#console-secondary-nav .project-nav');
    await settingsNav.getByRole('link', { name: '计算节点与 SSH', exact: true }).click();
    await page.getByTestId('settings-tab-nodes-ssh').click();
    await expect(page).toHaveURL(/#\/settings\/nodes\?tab=ssh$/);

    const globalCard = page.getByTestId('global-ssh-targets');
    await expect(globalCard).toBeVisible();

    // 2. Open create form: NO private key textarea, NO password input, and pre-generated SSH public key is IMMEDIATELY visible!
    await globalCard.getByRole('button', { name: '新增全局主机', exact: true }).click();
    const editor = globalCard.getByTestId('ssh-target-editor-form');
    await expect(editor).toBeVisible();
    await expect(editor.getByTestId('ssh-key-only-notice')).toContainText('预生成专用 Ed25519 密钥对');
    await expect(editor.locator('textarea')).toHaveCount(0);
    await expect(editor.locator('input[type="password"]')).toHaveCount(0);
    await expect(editor.getByTestId('ssh-relay-panel')).toBeHidden();
    await expect(editor.getByTestId('ssh-public-key-text')).toContainText('ssh-ed25519 ');
    await expect(editor.getByTestId('ssh-authorized-keys-cmd')).toContainText('authorized_keys');

    // Fill alias -> live updates public key comment; save immediately WITHOUT testing via「先保存（稍后测试）」!
    await editor.getByLabel('主机别名', { exact: true }).fill('lab-gw');
    const preGenPubKey = (await editor.getByTestId('ssh-public-key-text').innerText()).trim();
    expect(preGenPubKey).toMatch(/^ssh-ed25519 [A-Za-z0-9+/]+=* launchpad-lab-gw$/);
    await editor.getByLabel('目标地址（username@ip:port）', { exact: true }).fill(`tester@127.0.0.1:${sshServer.port}`);
    await editor.getByTestId('ssh-target-save-btn').click();

    const globalRow = globalCard.locator('tr[data-ssh-alias="lab-gw"]');
    await expect(globalRow).toBeVisible();
    await expect(globalRow).toContainText('待测试（未启用）');

    const guide = globalCard.getByTestId('ssh-setup-guide');
    await expect(guide).toBeVisible();
    const generatedPubKey = (await guide.getByTestId('ssh-public-key-text').innerText()).trim();
    expect(generatedPubKey).toBe(preGenPubKey);
    await expect(guide.getByTestId('ssh-authorized-keys-cmd')).toContainText('authorized_keys');

    // Test BEFORE installing public key -> fails with ssh_auth_failed, host stays saved as 待测试.
    await guide.getByTestId('ssh-guide-test-btn').click();
    await expect(guide).toContainText('ssh_auth_failed');

    // Authorize the system-generated public key on the live mock SSH server -> test passes -> fingerprint confirm modal -> enabled!
    targetUsers.tester.push(ssh2.utils.parseKey(generatedPubKey));
    await guide.getByTestId('ssh-guide-test-btn').click();
    const confirmDialog = page.getByRole('dialog');
    await expect(confirmDialog).toBeVisible();
    await expect(confirmDialog).toContainText(sshServer.fingerprint);
    await expect(confirmDialog).toContainText(sshServer.algorithm);
    await confirmDialog.getByRole('button', { name: '确认指纹并启用', exact: true }).click();

    await expect(globalRow).toContainText('已验证启用');
    await expect(globalRow).toContainText('未绑定项目');

    // Re-test button verifies pinned fingerprint.
    await globalRow.getByRole('button', { name: '重新测试', exact: true }).click();
    await expect(globalRow).toContainText('指纹核验与认证通过');

    // Editing metadata-only (allow_untrusted_pr) keeps verified=true!
    await globalRow.getByRole('button', { name: '编辑', exact: true }).click();
    const editForm = globalCard.getByTestId('ssh-target-editor-form');
    await expect(editForm.getByTestId('ssh-public-key-text')).toContainText(generatedPubKey);
    await editForm.getByLabel('允许不可信 PR 使用此主机', { exact: true }).check();
    await editForm.getByTestId('ssh-target-save-btn').click();
    await expect(globalRow).toContainText('允许不可信 PR');
    await expect(globalRow).toContainText('已验证启用');

    // 3. Navigate to project SSH tab (#/projects/101/machine?tab=ssh; legacy admin?tab=ssh redirects), bind global host, and create project-exclusive host WITH jump host!
    await page.goto(h.admin + '/#/projects/101/admin?tab=ssh');
    await expect(page).toHaveURL(/#\/projects\/101\/machine\?tab=ssh$/);
    const sshCard = page.getByTestId('machine-ssh-targets');
    await expect(sshCard).toBeVisible();
    const bindSection = sshCard.getByTestId('project-ssh-global-bindings');
    const ownSection = sshCard.getByTestId('project-ssh-own-targets');

    const bindRow = bindSection.locator('tr[data-ssh-alias="lab-gw"]');
    await expect(bindRow).toBeVisible();
    await bindRow.getByRole('button', { name: '绑定', exact: true }).click();
    await expect(bindRow).toContainText('已绑定');

    await ownSection.getByRole('button', { name: '新增项目专属主机', exact: true }).click();
    const ownEditor = ownSection.getByTestId('ssh-target-editor-form');
    await ownEditor.getByLabel('主机别名', { exact: true }).fill('proj-dut');
    await ownEditor.getByLabel('目标地址（username@ip:port）', { exact: true }).fill(`dut@127.0.0.1:${sshServer.port}`);
    await ownEditor.getByLabel('需要经过跳板机连接', { exact: true }).check();
    await ownEditor.getByLabel('跳板主机地址（username@ip:port）', { exact: true }).fill(`bastion@127.0.0.1:${jumpServer.port}`);
    await ownEditor.getByTestId('ssh-target-save-btn').click();

    const ownGuide = ownSection.getByTestId('ssh-setup-guide');
    await expect(ownGuide).toBeVisible();
    const ownPubKey = (await ownGuide.getByTestId('ssh-public-key-text').innerText()).trim();
    expect(ownPubKey).toMatch(/^ssh-ed25519 .* launchpad-proj-dut$/);
    // Close guide to prove user can test later directly from the table row!
    await ownGuide.getByTestId('ssh-guide-close').click();
    const ownRow = ownSection.locator('tr[data-ssh-alias="proj-dut"]');
    await expect(ownRow).toContainText('待测试（未启用）');

    // Install system-generated public key on BOTH jump & target servers, then test directly from the list row!
    const parsedOwnPub = ssh2.utils.parseKey(ownPubKey);
    targetUsers.dut.push(parsedOwnPub);
    jumpUsers.bastion.push(parsedOwnPub);
    await ownRow.getByRole('button', { name: '测试连接', exact: true }).click();

    await expect(confirmDialog).toBeVisible();
    await expect(confirmDialog).toContainText(jumpServer.fingerprint);
    await expect(confirmDialog).toContainText(sshServer.fingerprint);
    await page.setViewportSize({ width: 390, height: 640 });
    const confirmBtn = confirmDialog.getByRole('button', { name: '确认指纹并启用', exact: true });
    await expect(confirmBtn).toBeVisible();
    await confirmBtn.scrollIntoViewIfNeeded();
    const confirmHit = await confirmBtn.evaluate(el => {
      const r = el.getBoundingClientRect();
      const top = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
      return Boolean(r.width > 0 && r.height > 0 && r.bottom <= window.innerHeight && top && (top === el || el.contains(top)));
    });
    expect(confirmHit, 'confirm dialog primary button must remain unobstructed at 390x640').toBe(true);
    expect(await checkContrast(page, 'dialog.confirm-dialog'), 'confirm dialog contrast at 390x640').toEqual([]);
    await page.setViewportSize({ width: 1440, height: 960 });
    await confirmBtn.click();

    await expect(ownRow).toContainText('已验证启用');
    await expect(ownRow).toContainText(`bastion@127.0.0.1:${jumpServer.port}`);

    // Check contrast and zero horizontal overflow on project machine SSH card across viewports.
    for (const vp of [{ width: 1440, height: 900 }, { width: 768, height: 1024 }, { width: 390, height: 844 }]) {
      await page.setViewportSize(vp);
      await expect(sshCard).toBeVisible();
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1),
        `project machine at ${vp.width}px overflow`).toBe(true);
      expect(await checkContrast(page, '[data-testid="machine-ssh-targets"]'),
        `project machine at ${vp.width}px contrast`).toEqual([]);
    }

    // 3b. Seed an unverified host on project 101 AND an unverified-only project 202 so we prove ordinary machine pages
    // omit unverified hosts completely and hide the summary card when no verified alias exists (#1555).
    const draft101 = (await admin('/api/repositories/101/ssh-targets/key-draft', 'POST', { alias: 'pending-101' })).value;
    expect((await admin('/api/repositories/101/ssh-targets', 'POST', {
      alias: 'pending-101', address: `dut@127.0.0.1:${sshServer.port}`, draft_key_token: draft101.draft_key_token,
    })).status).toBe(201);
    const draft202 = (await admin('/api/repositories/202/ssh-targets/key-draft', 'POST', { alias: 'pending-202' })).value;
    expect((await admin('/api/repositories/202/ssh-targets', 'POST', {
      alias: 'pending-202', address: `dut@127.0.0.1:${sshServer.port}`, draft_key_token: draft202.draft_key_token,
    })).status).toBe(201);

    // 4. Verify project_admin sees ONLY verified aliases on #/projects/101/machine (zero unverified rows / real addresses / buttons),
    // sees the summary card stay hidden on unverified-only project 202, and cannot open #/projects/101/admin!
    await page.setViewportSize({ width: 1440, height: 960 });
    await page.getByRole('button', { name: '退出登录', exact: true }).click();
    await page.getByLabel('用户名', { exact: true }).fill('proj-admin');
    await page.getByLabel('密码', { exact: true }).fill('ProjectAdminPassword123!');
    await page.getByRole('button', { name: '登录', exact: true }).click();
    await expect(page.getByRole('button', { name: '退出登录', exact: true })).toBeVisible();

    await page.goto(h.admin + '/#/settings/ssh-targets');
    await expect(page.getByTestId('settings-forbidden')).toBeVisible();

    // Legacy #/projects/101/admin?tab=ssh redirects cleanly to #/projects/101/machine?tab=ssh, showing in-place read-only verified aliases without sensitive info or edit buttons!
    await page.goto(h.admin + '/#/projects/101/admin?tab=ssh');
    await expect(page).toHaveURL(/#\/projects\/101\/machine\?tab=ssh$/);
    const roSummary = page.getByTestId('machine-ssh-targets');
    await expect(roSummary).toBeVisible();
    await expect(roSummary).toContainText('lab-gw');
    await expect(roSummary).toContainText('proj-dut');
    await expect(roSummary).toContainText('经跳板机');
    await expect(roSummary).toContainText('已验证启用');
    await expect(roSummary.getByRole('button')).toHaveCount(0);
    const paText = await roSummary.innerText();
    expect(paText).not.toContain('pending-101');
    expect(paText).not.toContain('测试连接');
    expect(paText).not.toContain('待测试');
    expect(paText).not.toContain('127.0.0.1');
    expect(paText).not.toContain(String(sshServer.port));
    expect(paText).not.toContain('bastion');
    expect(paText).not.toContain('ssh-ed25519');

    // Unverified-only project 202 omits unverified hosts completely on the read-only SSH tab.
    const targets202Loaded = page.waitForResponse(res => res.url().includes('/api/repositories/202/ssh-targets') && res.status() === 200);
    await page.goto(h.admin + '/#/projects/202/machine?tab=ssh');
    await targets202Loaded;
    await expect(page.getByTestId('machine-ssh-targets')).toBeVisible();
    await expect(page.locator('#project-page')).not.toContainText('pending-202');
    await expect(page.locator('#project-page')).not.toContainText('测试连接');

    expect(errors).toEqual([]);
  } finally {
    await h.stop();
    for (const action of cleanup) await action();
    rmSync(h.directory, { recursive: true, force: true });
  }
});

test('reverse relay onboarding collects target/runtime info first, generates complete background/log/stop/restart commands, saves before testing, guides public key setup, and verifies live WS tunnel across light/dark modes', async ({ page }) => {
  test.setTimeout(120_000);
  const cleanup = [];
  const relayUsers = { natops: [] };
  const sshServer = await startSshServer({ hostKeyType: 'ed25519', users: relayUsers });
  cleanup.push(sshServer.close);

  const binDir = mkdtempSync(join(tmpdir(), 'e2e-relay-bins-'));
  cleanup.push(() => rmSync(binDir, { recursive: true, force: true }));
  const manifestBinaries = [];
  for (const spec of RELAY_PLATFORMS) {
    const data = Buffer.from(`relay-binary-${spec.platform}-${'0'.repeat(1024)}`, 'utf8');
    const sha256 = createHash('sha256').update(data).digest('hex');
    writeFileSync(join(binDir, spec.filename), data);
    manifestBinaries.push({ platform: spec.platform, os: spec.os, arch: spec.arch, filename: spec.filename, size: data.length, sha256 });
  }
  writeFileSync(join(binDir, 'manifest.json'), JSON.stringify({ version: 'e2e-1.0', built_at: '2026-11-30T00:00:00Z', binaries: manifestBinaries }));

  const manager = await managerFixture({ after: action => cleanup.push(action) });
  const h = await harness(undefined, manager.manager, { relayBinariesDir: binDir });
  const errors = [];
  page.on('pageerror', err => errors.push(err.message));

  try {
    const { admin, password } = await setup(h);
    const acc = await account(admin);
    await repository(admin, acc.id, '101');
    await h.projects.reconcile();

    await page.setViewportSize({ width: 1440, height: 960 });
    await page.goto(h.admin);
    await page.getByLabel('用户名', { exact: true }).fill('administrator');
    await page.getByLabel('密码', { exact: true }).fill(password);
    await page.getByRole('button', { name: '登录', exact: true }).click();
    await expect(page.getByRole('button', { name: '退出登录', exact: true })).toBeVisible();

    await consoleNavigate(page, '系统设置');
    const settingsNav = page.locator('#console-secondary-nav .project-nav');
    await settingsNav.getByRole('link', { name: '计算节点与 SSH', exact: true }).click();
    await page.getByTestId('settings-tab-nodes-ssh').click();
    await expect(page).toHaveURL(/#\/settings\/nodes\?tab=ssh$/);

    const globalCard = page.getByTestId('global-ssh-targets');
    await globalCard.getByRole('button', { name: '新增全局主机', exact: true }).click();
    const editor = globalCard.getByTestId('ssh-target-editor-form');
    await editor.locator('[data-ssh-mode="relay"]').click();

    const relayPanel = editor.getByTestId('ssh-relay-panel');
    await expect(relayPanel).toBeVisible();
    await expect(relayPanel.getByTestId('ssh-relay-command')).toBeHidden();
    await expect(editor).not.toContainText('<配对令牌>');

    // Step 1: Fill ALL info first (alias, relay name, LAN vs local toggle, username, port, custom log file).
    await editor.getByLabel('主机别名', { exact: true }).fill('office-nat-box');
    await relayPanel.getByLabel('中转名称', { exact: true }).fill('办公室中转机');
    // Test switching to LAN target & back to local target with custom SSH port.
    await relayPanel.locator('[data-relay-scope="lan"]').click();
    await expect(relayPanel.getByLabel('目标机器地址（局域网 IP / 主机名）', { exact: true })).toBeVisible();
    await relayPanel.locator('[data-relay-scope="local"]').click();
    await relayPanel.getByLabel('SSH 登录用户名', { exact: true }).fill('natops');
    await relayPanel.getByLabel('SSH 端口', { exact: true }).fill(String(sshServer.port));
    await relayPanel.getByLabel('日志文件路径（可选，留空自动按中转隔离）', { exact: true }).fill('~/logs/office-nat.log');

    // Step 2: System-generated SSH public key & one-click authorized_keys command are ALREADY visible BEFORE saving!
    const preGeneratedPubKey = (await relayPanel.getByTestId('ssh-public-key-text').innerText()).trim();
    expect(preGeneratedPubKey).toMatch(/^ssh-ed25519 [A-Za-z0-9+/]+=* launchpad-office-nat-box$/);
    await expect(relayPanel.getByTestId('ssh-authorized-keys-cmd')).toContainText('authorized_keys');

    // Step 3: Click「生成完整运行命令」ONCE -> generates complete background command + management commands!
    await relayPanel.getByTestId('ssh-relay-generate-cmd').click();
    const cmdEl = relayPanel.getByTestId('ssh-relay-command');
    await expect(cmdEl).toBeVisible();
    await expect(cmdEl).toContainText('bot-ssh-relay" start --center');
    await expect(cmdEl).toContainText('BOT_NODE_PAIRING_TOKEN=');
    await expect(cmdEl).toContainText(`--allow-target '127.0.0.1:${sshServer.port}'`);
    await expect(cmdEl).toContainText("--log-file '~/logs/office-nat.log'");
    await expect(cmdEl).not.toContainText('<配对令牌>');
    await expect(relayPanel.getByTestId('ssh-relay-cmd-status')).toContainText(' status --state ');
    await expect(relayPanel.getByTestId('ssh-relay-cmd-logs')).toContainText(' logs --state ');
    await expect(relayPanel.getByTestId('ssh-relay-cmd-restart')).toContainText(' restart --center ');
    await expect(relayPanel.getByTestId('ssh-relay-cmd-stop')).toContainText(' stop --state ');

    // Opting in to combined one-command option transparently prepends authorized_keys install on both Linux & Windows!
    await relayPanel.getByTestId('ssh-relay-include-pubkey').check();
    await expect(cmdEl).toContainText('~/.ssh/authorized_keys');
    await expect(cmdEl).toContainText('bot-ssh-relay" start --center');
    await relayPanel.locator('[data-relay-platform="windows-amd64"]').click();
    await expect(relayPanel.getByTestId('ssh-authorized-keys-cmd')).toContainText('whoami /groups');
    await expect(cmdEl).toContainText('administrators_authorized_keys');
    await expect(cmdEl).toContainText('& $bin start --center');
    await expect(cmdEl).toContainText(`--allow-target '127.0.0.1:${sshServer.port}'`);
    await expect(relayPanel.getByTestId('ssh-relay-cmd-stop')).toContainText('bot-ssh-relay.exe" stop --state');
    await relayPanel.locator('[data-relay-platform="linux-amd64"]').click();
    await relayPanel.getByTestId('ssh-relay-include-pubkey').uncheck();

    // Verify light & dark contrast + zero overflow across desktop & mobile while editor + public key + generated command are open!
    for (const scheme of ['light', 'dark']) {
      await page.emulateMedia({ colorScheme: scheme });
      for (const vp of [{ width: 1440, height: 960 }, { width: 390, height: 844 }]) {
        await page.setViewportSize(vp);
        expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1),
          `relay editor overflow (${scheme} ${vp.width}px)`).toBe(true);
        expect(await checkContrast(page, '[data-testid="global-ssh-targets"]'),
          `relay editor contrast (${scheme} ${vp.width}px)`).toEqual([]);
        expect(await checkContrast(page, '[data-testid="ssh-relay-nodes-card"]'),
          `relay nodes card contrast (${scheme} ${vp.width}px)`).toEqual([]);
      }
    }
    await page.emulateMedia({ colorScheme: 'light' });
    await page.setViewportSize({ width: 1440, height: 960 });

    // Extract pairing token from command, authorize the Step 2 pre-generated public key on SSH server, AND bring live WS relay online!
    const cmdText = await cmdEl.innerText();
    const tokMatch = /(bnode_[a-f0-9]{12}\.[a-f0-9]{48})/.exec(cmdText);
    expect(tokMatch).not.toBeNull();
    relayUsers.natops.push(ssh2.utils.parseKey(preGeneratedPubKey));

    const { publicKey } = generateKeyPairSync('ed25519');
    const pairResp = await fetch(`${h.admin}/cluster/nodes/pair`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${tokMatch[1]}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        public_key: publicKey.export({ type: 'spki', format: 'pem' }).toString(),
        protocol_version: 1,
        min_protocol_version: 1,
        agent_version: 'bot-ssh-relay/e2e',
        driver: 'relay',
        os: 'linux',
        arch: 'amd64',
        transport: 'websocket',
      }),
    });
    expect(pairResp.status).toBe(200);
    const paired = await pairResp.json();
    const ws = await connectWs({ baseUrl: h.admin, path: '/cluster/nodes/ws', token: paired.session_token });
    cleanup.push(() => ws.close());
    const openSocks = new Map();
    ws.on('text', raw => {
      const msg = JSON.parse(raw);
      if (msg.type === 'tunnel.open') {
        const s = tcpConnect(msg.port, msg.host);
        openSocks.set(msg.tunnel_id, s);
        s.once('connect', () => ws.sendJson({ type: 'tunnel.opened', tunnel_id: msg.tunnel_id }));
        s.on('data', chunk => ws.sendJson({ type: 'tunnel.data', tunnel_id: msg.tunnel_id, data_b64: Buffer.from(chunk).toString('base64') }));
        s.once('close', () => { if (openSocks.delete(msg.tunnel_id)) ws.sendJson({ type: 'tunnel.close', tunnel_id: msg.tunnel_id }); });
      } else if (msg.type === 'tunnel.data') {
        openSocks.get(msg.tunnel_id)?.write(Buffer.from(msg.data_b64, 'base64'));
      } else if (msg.type === 'tunnel.close') {
        openSocks.get(msg.tunnel_id)?.destroy();
        openSocks.delete(msg.tunnel_id);
      }
    });
    ws.sendJson({ type: 'hello', node_id: paired.node_id, driver: 'relay', os: 'linux', arch: 'amd64', agent_version: 'bot-ssh-relay/e2e' });
    await expect.poll(() => h.cluster.hub.isNodeWsConnected(paired.node_id)).toBe(true);

    // One-step silky flow: click「测试连接并保存」directly from the create form -> confirms fingerprint -> saved as 已验证启用 with NO extra post-save guide!
    await editor.getByTestId('ssh-target-test-save-btn').click();
    const confirmDialog = page.getByRole('dialog');
    await expect(confirmDialog).toBeVisible();
    await expect(confirmDialog).toContainText(sshServer.fingerprint);
    await confirmDialog.getByRole('button', { name: '确认指纹并保存启用', exact: true }).click();

    await expect(globalCard.getByTestId('ssh-setup-guide')).toHaveCount(0);
    const relayRow = globalCard.locator('tr[data-ssh-alias="office-nat-box"]');
    await expect(relayRow).toBeVisible();
    await expect(relayRow).toContainText('已验证启用');
    await expect(relayRow).toContainText('反向中转：办公室中转机');
    await expect(relayRow).toContainText('中转在线');

    // Dedicated「反向中转节点管理」card manages relays: inspect, rename, create unused relay & delete it!
    const relayNodesCard = page.getByTestId('ssh-relay-nodes-card');
    await expect(relayNodesCard).toBeVisible();
    const managedRelayRow = relayNodesCard.locator(`tr[data-relay-node-id="${paired.node_id}"]`);
    await expect(managedRelayRow).toBeVisible();
    await expect(managedRelayRow).toContainText('中转在线');
    await expect(managedRelayRow).toContainText('office-nat-box（全局）');

    // Rename relay in management table -> updates both relay table AND global SSH host row!
    await managedRelayRow.getByRole('button', { name: '重命名', exact: true }).click();
    const renameForm = relayNodesCard.getByTestId('ssh-relay-rename-form');
    await renameForm.getByLabel('中转名称', { exact: true }).fill('办公室主中转');
    await renameForm.getByRole('button', { name: '保存名称', exact: true }).click();
    await expect(managedRelayRow).toContainText('办公室主中转');
    await expect(relayRow).toContainText('反向中转：办公室主中转');

    // Create a second unused relay directly in「反向中转节点管理」card, inspect its command, then delete it!
    await relayNodesCard.getByTestId('ssh-relay-create-btn').click();
    const createRelayForm = relayNodesCard.getByTestId('ssh-relay-create-form');
    await createRelayForm.getByLabel('中转名称', { exact: true }).fill('临时待删中转');
    await createRelayForm.getByTestId('ssh-relay-create-submit').click();
    await expect(relayNodesCard.getByTestId('ssh-relay-commands-panel')).toBeVisible();
    await expect(relayNodesCard.getByTestId('ssh-relay-command')).toContainText('BOT_NODE_PAIRING_TOKEN=');
    await relayNodesCard.getByTestId('ssh-relay-detail-close').click();

    const tempRelayRow = relayNodesCard.locator('tr[data-relay-node-name="临时待删中转"]');
    await expect(tempRelayRow).toBeVisible();
    await expect(tempRelayRow).toContainText('未关联主机');

    // Check light & dark contrast + zero overflow on the populated relay management table across 1440px and 390px!
    for (const scheme of ['light', 'dark']) {
      await page.emulateMedia({ colorScheme: scheme });
      for (const vp of [{ width: 1440, height: 960 }, { width: 390, height: 844 }]) {
        await page.setViewportSize(vp);
        expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1),
          `relay management table overflow (${scheme} ${vp.width}px)`).toBe(true);
        expect(await checkContrast(page, '[data-testid="ssh-relay-nodes-card"]'),
          `relay management table contrast (${scheme} ${vp.width}px)`).toEqual([]);
      }
    }
    await page.emulateMedia({ colorScheme: 'light' });
    await page.setViewportSize({ width: 1440, height: 960 });

    await tempRelayRow.getByRole('button', { name: '删除', exact: true }).click();
    const delRelayDialog = page.getByRole('dialog');
    await expect(delRelayDialog).toContainText('删除反向中转「临时待删中转」');
    await delRelayDialog.getByRole('button', { name: '删除中转', exact: true }).click();
    await expect(relayNodesCard.locator('tr[data-relay-node-name="临时待删中转"]')).toHaveCount(0);

    // Inline「删除所选中转」inside the host create form's existing-relay picker also deletes cleanly and syncs the relay card!
    const inlineSeed = await admin('/api/nodes', 'POST', { id: 'inline-del-relay', name: '表单内待删中转', driver: 'relay' });
    expect(inlineSeed.status).toBe(201);
    await globalCard.getByRole('button', { name: '新增全局主机', exact: true }).click();
    const inlineEditor = globalCard.getByTestId('ssh-target-editor-form');
    await inlineEditor.locator('[data-ssh-mode="relay"]').click();
    await inlineEditor.locator('[data-relay-source="existing"]').click();
    await inlineEditor.getByTestId('ssh-relay-select').selectOption('inline-del-relay');
    await inlineEditor.getByTestId('ssh-relay-delete-selected').click();
    const inlineDelDialog = page.getByRole('dialog');
    await expect(inlineDelDialog).toContainText('删除反向中转「表单内待删中转」');
    await inlineDelDialog.getByRole('button', { name: '删除中转', exact: true }).click();
    await expect(inlineEditor.getByTestId('ssh-relay-select').locator('option[value="inline-del-relay"]')).toHaveCount(0);
    await expect(relayNodesCard.locator('tr[data-relay-node-id="inline-del-relay"]')).toHaveCount(0);
    await inlineEditor.getByRole('button', { name: '取消', exact: true }).click();

    // Verify compute-nodes page displays relay node with associated SSH hosts & reissuing token uses updated background start + management commands.
    await page.getByTestId('settings-tab-nodes-compute').click();
    await expect(page).toHaveURL(/#\/settings\/nodes$/);
    const relayCard = page.locator(`[data-node-id="${paired.node_id}"]`);
    await expect(relayCard).toBeVisible();
    await expect(relayCard).toContainText('SSH 反向中转');
    await expect(relayCard).toContainText('office-nat-box（全局主机）');
    await expect(relayCard.getByRole('button', { name: '开始排水' })).toHaveCount(0);
    await relayCard.getByRole('button', { name: '重签接入令牌', exact: true }).click();
    await page.getByRole('dialog').getByRole('button', { name: '重签令牌', exact: true }).click();
    const pairingRes = page.getByTestId('compute-node-pairing-result');
    await expect(pairingRes).toContainText('bot-ssh-relay" start --center');
    await expect(pairingRes).toContainText(' stop --state ');
    const pairingCmdText = await pairingRes.getByTestId('ssh-relay-command').innerText();
    expect(pairingCmdText).not.toContain('--log-file');
    expect(pairingCmdText).not.toContain('--allow-target');

    expect(errors).toEqual([]);
  } finally {
    await h.stop();
    for (const action of cleanup) await action();
    rmSync(h.directory, { recursive: true, force: true });
  }
});

test('relay 4s auto-poll transitions offline relay to online without manual refresh, stops polling when online/direct, preserves offline reconnect state flags, and supports key rotation', async ({ page }) => {
  test.setTimeout(90_000);
  const cleanup = [];
  const manager = await managerFixture({ after: action => cleanup.push(action) });
  const h = await harness(undefined, manager.manager);
  const errors = [];
  page.on('pageerror', err => errors.push(err.message));

  try {
    const { admin, password } = await setup(h);
    const acc = await account(admin);
    await repository(admin, acc.id, '101');
    await h.projects.reconcile();

    // Seed an existing paired-but-offline relay node and a saved SSH target pointing to it.
    const createdNode = await admin('/api/nodes', 'POST', { id: 'poll-relay-1', name: '轮询测试中转', driver: 'relay' });
    expect(createdNode.status).toBe(201);
    const { publicKey } = generateKeyPairSync('ed25519');
    const pairResp = await fetch(`${h.admin}/cluster/nodes/pair`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${createdNode.value.pairing_token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        public_key: publicKey.export({ type: 'spki', format: 'pem' }).toString(),
        protocol_version: 1,
        min_protocol_version: 1,
        agent_version: 'bot-ssh-relay/e2e',
        driver: 'relay',
        os: 'linux',
        arch: 'amd64',
        transport: 'websocket',
      }),
    });
    expect(pairResp.status).toBe(200);
    const paired = await pairResp.json();
    // Mark offline so the editor opens in offline reconnect state and starts 4s auto-polling.
    await seed(h.store, "UPDATE compute_nodes SET status = 'offline' WHERE id = 'poll-relay-1'");

    const createdTarget = await admin('/api/ssh-targets', 'POST', {
      alias: 'poll-target',
      address: 'ubuntu@192.168.1.50:2222',
      relay_node: 'poll-relay-1',
    });
    expect(createdTarget.status).toBe(201);
    const originalPubKey = createdTarget.value.authorized_key;

    await page.setViewportSize({ width: 1440, height: 960 });
    await page.goto(h.admin);
    await page.getByLabel('用户名', { exact: true }).fill('administrator');
    await page.getByLabel('密码', { exact: true }).fill(password);
    await page.getByRole('button', { name: '登录', exact: true }).click();
    await expect(page.getByRole('button', { name: '退出登录', exact: true })).toBeVisible();

    await page.goto(h.admin + '/#/settings/ssh-targets');
    const globalCard = page.getByTestId('global-ssh-targets');
    const row = globalCard.locator('tr[data-ssh-alias="poll-target"]');
    await expect(row).toBeVisible();

    // Install deterministic Playwright clock before opening edit form so 4s setInterval is driven deterministically.
    await page.clock.install();
    let nodePollRequests = 0;
    page.on('request', req => {
      if (req.method() === 'GET' && new URL(req.url()).pathname === '/api/nodes') nodePollRequests++;
    });

    await row.getByRole('button', { name: '编辑', exact: true }).click();
    const editor = globalCard.getByTestId('ssh-target-editor-form');
    const relayPanel = editor.getByTestId('ssh-relay-panel');
    await expect(relayPanel).toBeVisible();
    await expect(relayPanel.getByTestId('ssh-relay-node-status')).toContainText('中转离线');

    // Offline reconnect command & logs command MUST pass --center and --state while omitting allowlist flags & default --log-file so saved state.json survives!
    const reconnectCmd = await relayPanel.getByTestId('ssh-relay-command').innerText();
    expect(reconnectCmd).toContain('bot-ssh-relay" start --center');
    expect(reconnectCmd).toContain('--state');
    expect(reconnectCmd).not.toContain('--allow-target');
    expect(reconnectCmd).not.toContain('--log-file');
    const logsCmd = await relayPanel.getByTestId('ssh-relay-cmd-logs').innerText();
    expect(logsCmd).toContain('bot-ssh-relay" logs --state');
    expect(logsCmd).not.toContain('--log-file');

    // Bring relay WS online in backend WITH non-default policy metrics WITHOUT clicking「刷新中转状态」, then advance fake clock by 4500ms!
    const ws = await connectWs({ baseUrl: h.admin, path: '/cluster/nodes/ws', token: paired.session_token });
    cleanup.push(() => ws.close());
    ws.sendJson({
      type: 'hello',
      node_id: paired.node_id,
      driver: 'relay',
      os: 'linux',
      arch: 'amd64',
      agent_version: 'bot-ssh-relay/e2e',
      metrics: {
        relay_allow_targets: ['192.168.1.50:2222'],
        relay_allow_cidrs: ['192.168.1.0/24:22'],
        relay_no_default_loopback: true,
        relay_log_file: '~/logs/custom.log',
      },
    });
    await expect.poll(() => h.cluster.hub.isNodeWsConnected('poll-relay-1')).toBe(true);

    const pollsBeforeTick = nodePollRequests;
    await page.clock.runFor(4500);
    await expect(relayPanel.getByTestId('ssh-relay-node-status')).toContainText('中转在线');
    expect(nodePollRequests).toBeGreaterThan(pollsBeforeTick);

    // Once online, polling MUST stop: advancing 12s triggers zero extra /api/nodes requests!
    const pollsAfterOnline = nodePollRequests;
    await page.clock.runFor(12_000);
    expect(nodePollRequests).toBe(pollsAfterOnline);

    // Clicking「恢复默认运行策略」on an ONLINE relay immediately reveals the restart command with explicit reset flags!
    await relayPanel.locator('[data-testid="ssh-relay-extra-policy"] > summary').click();
    await relayPanel.getByTestId('ssh-relay-reset-policy').click();
    const onlineResetCmd = await relayPanel.getByTestId('ssh-relay-command').innerText();
    expect(onlineResetCmd).toContain('bot-ssh-relay" restart --center');
    expect(onlineResetCmd).toContain('--default-log-file');
    expect(onlineResetCmd).toContain('--clear-allow-targets');
    expect(onlineResetCmd).toContain('--clear-allow-cidrs');
    expect(onlineResetCmd).toContain('--no-default-loopback=false');

    // Disconnect relay so it goes offline again, switch to direct mode -> polling stops cleanly too!
    ws.close();
    await expect.poll(() => h.cluster.hub.isNodeWsConnected('poll-relay-1')).toBe(false);
    await editor.locator('[data-ssh-mode="direct"]').click();
    const pollsAfterDirect = nodePollRequests;
    await page.clock.runFor(12_000);
    expect(nodePollRequests).toBe(pollsAfterDirect);

    // Switch back to relay mode and test key rotation (`重新生成密钥对`) -> opens guide with a brand-new Ed25519 key!
    await editor.locator('[data-ssh-mode="relay"]').click();
    await editor.getByTestId('ssh-rotate-key-btn').click();
    const rotateDialog = page.getByRole('dialog');
    await expect(rotateDialog).toBeVisible();
    await rotateDialog.getByRole('button', { name: '重新生成密钥', exact: true }).click();
    const guide = globalCard.getByTestId('ssh-setup-guide');
    await expect(guide).toBeVisible();
    const rotatedPubKey = (await guide.getByTestId('ssh-public-key-text').innerText()).trim();
    expect(rotatedPubKey).toMatch(/^ssh-ed25519 .* launchpad-poll-target$/);
    expect(rotatedPubKey).not.toBe(originalPubKey);

    expect(errors).toEqual([]);
  } finally {
    await h.stop();
    for (const action of cleanup) await action();
    rmSync(h.directory, { recursive: true, force: true });
  }
});

test('SSH custom private key upload, passphrase decryption, separate jump key, edit replacement, and responsive light/dark layout', async ({ page }) => {
  test.setTimeout(120_000);
  const cleanup = [];

  // Prepare real key files in a temp directory for Playwright setInputFiles().
  const keyDir = mkdtempSync(join(tmpdir(), 'e2e-ssh-keys-'));
  cleanup.push(() => rmSync(keyDir, { recursive: true, force: true }));

  const encEdPair = (() => {
    for (;;) {
      const p = ssh2.utils.generateKeyPairSync('ed25519', { passphrase: 'e2e-ed-passphrase', cipher: 'aes256-ctr' });
      if (!(ssh2.utils.parseKey(p.private, 'e2e-ed-passphrase') instanceof Error) && !(ssh2.utils.parseKey(p.public) instanceof Error)) return p;
    }
  })();
  const encEdPath = join(keyDir, 'id_ed25519');
  writeFileSync(encEdPath, encEdPair.private);

  const pkcs8Rsa = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const pkcs8RsaPem = pkcs8Rsa.privateKey.export({ format: 'pem', type: 'pkcs8' }).toString();
  const pkcs1RsaPlain = pkcs8Rsa.privateKey.export({ format: 'pem', type: 'pkcs1' }).toString();

  const jumpEc = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const jumpEcEncPem = jumpEc.privateKey.export({ format: 'pem', type: 'sec1', cipher: 'aes-256-cbc', passphrase: 'e2e-jump-pass' }).toString();
  const jumpEcPlain = jumpEc.privateKey.export({ format: 'pem', type: 'sec1' }).toString();
  const jumpEcPath = join(keyDir, 'jump_ecdsa.pem');
  writeFileSync(jumpEcPath, jumpEcEncPem);

  const replaceEd = genEd25519();
  const replaceEdPath = join(keyDir, 'id_ed25519_next');
  writeFileSync(replaceEdPath, replaceEd);

  const targetUsers = {
    tester: [ssh2.utils.parseKey(encEdPair.public), ssh2.utils.parseKey(replaceEd)],
    dut: [ssh2.utils.parseKey(pkcs1RsaPlain)],
  };
  const jumpUsers = {
    bastion: [ssh2.utils.parseKey(jumpEcPlain)],
  };

  const sshServer = await startSshServer({ hostKeyType: 'ed25519', users: targetUsers });
  cleanup.push(sshServer.close);
  const jumpServer = await startSshServer({ hostKeyType: 'rsa', users: jumpUsers, allowTcpip: true });
  cleanup.push(jumpServer.close);

  const manager = await managerFixture({ after: action => cleanup.push(action) });
  const h = await harness(undefined, manager.manager);
  const errors = [];
  page.on('pageerror', err => errors.push(err.message));

  try {
    const { admin, password } = await setup(h);
    const acc = await account(admin);
    await repository(admin, acc.id, '101');
    await h.projects.reconcile();

    await page.setViewportSize({ width: 1440, height: 960 });
    await page.goto(h.admin);
    await page.getByLabel('用户名', { exact: true }).fill('administrator');
    await page.getByLabel('密码', { exact: true }).fill(password);
    await page.getByRole('button', { name: '登录', exact: true }).click();
    await expect(page.getByRole('button', { name: '退出登录', exact: true })).toBeVisible();

    // 1. Global settings: upload encrypted OpenSSH Ed25519 key file, test wrong passphrase -> right passphrase -> verify & enable!
    await page.goto(h.admin + '/#/settings/nodes?tab=ssh');
    const globalCard = page.getByTestId('global-ssh-targets');
    await expect(globalCard).toBeVisible();
    await globalCard.getByRole('button', { name: '新增全局主机', exact: true }).click();

    const editor = globalCard.getByTestId('ssh-target-editor-form');
    await editor.locator('[data-ssh-key-source="custom"]').click();
    await expect(editor.getByTestId('ssh-custom-key-card')).toBeVisible();
    await expect(editor.getByTestId('ssh-draft-pubkey-box')).toHaveCount(0);

    // Instant inline validation on alias & address: invalid alias shows actionable hint right away and blocks probe;
    // invalid address shows inline error immediately on blur; fixing both clears errors cleanly.
    const aliasInput = editor.getByLabel('主机别名', { exact: true });
    const addrInput = editor.getByLabel('目标地址（username@ip:port）', { exact: true });
    await aliasInput.fill('Custom_ED');
    await expect(aliasInput).toHaveAttribute('aria-invalid', 'true');
    await expect(editor.getByTestId('ssh-alias-feedback')).toContainText('custom-ed');
    await addrInput.fill(`127.0.0.1:${sshServer.port}`);
    await addrInput.blur();
    await expect(addrInput).toHaveAttribute('aria-invalid', 'true');
    await expect(editor.getByTestId('ssh-address-feedback')).toContainText('缺少用户名');
    for (const vp of [{ width: 1440, height: 960 }, { width: 390, height: 844 }]) {
      await page.setViewportSize(vp);
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1),
        `inline validation error overflow (${vp.width}px)`).toBe(true);
      expect(await checkContrast(page, '[data-testid="global-ssh-targets"]'),
        `inline validation error contrast (${vp.width}px)`).toEqual([]);
    }
    await page.setViewportSize({ width: 1440, height: 960 });

    await aliasInput.fill('custom-ed');
    await expect(aliasInput).not.toHaveAttribute('aria-invalid', 'true');
    await addrInput.fill(`tester@127.0.0.1:${sshServer.port}`);
    await expect(addrInput).not.toHaveAttribute('aria-invalid', 'true');
    await editor.getByTestId('ssh-private-key-file').setInputFiles(encEdPath);
    await expect(editor.getByTestId('ssh-private-key-file-status')).toContainText('id_ed25519');
    await expect(editor.getByTestId('ssh-private-key-file-status')).toContainText('检测到加密私钥');

    // Wrong passphrase triggers backend ssh_private_key_passphrase_invalid cleanly.
    await editor.getByTestId('ssh-private-key-passphrase').fill('wrong-pass');
    await editor.getByTestId('ssh-target-test-save-btn').click();
    await expect(editor).toContainText('ssh_private_key_passphrase_invalid');

    // Right passphrase succeeds live probe -> TOFU confirm -> saved as 已验证启用 + 自有私钥!
    await editor.getByTestId('ssh-private-key-passphrase').fill('e2e-ed-passphrase');
    await editor.getByTestId('ssh-target-test-save-btn').click();
    const confirmDialog = page.getByRole('dialog');
    await expect(confirmDialog).toBeVisible();
    await expect(confirmDialog).toContainText(sshServer.fingerprint);
    await confirmDialog.getByRole('button', { name: '确认指纹并保存启用', exact: true }).click();

    const customRow = globalCard.locator('tr[data-ssh-alias="custom-ed"]');
    await expect(customRow).toBeVisible();
    await expect(customRow).toContainText('已验证启用');
    await expect(customRow).toContainText('自有私钥');

    // 2. Project admin SSH tab: paste PKCS#8 RSA key + upload separate encrypted ECDSA jump key -> check 1440px/390px layout & contrast -> save pending -> test & enable!
    await page.goto(h.admin + '/#/projects/101/admin?tab=ssh');
    const ownSection = page.getByTestId('project-ssh-own-targets');
    await expect(ownSection).toBeVisible();
    await ownSection.getByRole('button', { name: '新增项目专属主机', exact: true }).click();

    const ownEditor = ownSection.getByTestId('ssh-target-editor-form');
    await ownEditor.locator('[data-ssh-key-source="custom"]').click();
    await ownEditor.getByLabel('主机别名', { exact: true }).fill('proj-custom-jump');
    await ownEditor.getByLabel('目标地址（username@ip:port）', { exact: true }).fill(`dut@127.0.0.1:${sshServer.port}`);
    await ownEditor.getByLabel('需要经过跳板机连接', { exact: true }).check();
    await ownEditor.getByLabel('跳板主机地址（username@ip:port）', { exact: true }).fill(`bastion@127.0.0.1:${jumpServer.port}`);
    await ownEditor.getByTestId('ssh-private-key-input').fill(pkcs8RsaPem);
    await expect(ownEditor.getByTestId('ssh-private-key-file-status')).toContainText('PKCS#8 PEM');
    await ownEditor.getByTestId('ssh-reuse-target-key-for-jump').uncheck();
    await ownEditor.getByTestId('ssh-jump-private-key-file').setInputFiles(jumpEcPath);
    await expect(ownEditor.getByTestId('ssh-jump-private-key-file-status')).toContainText('jump_ecdsa.pem');
    await ownEditor.getByTestId('ssh-jump-private-key-passphrase').fill('e2e-jump-pass');

    // Verify light/dark contrast & zero horizontal overflow at 1440px & 390px with custom key + separate jump key editor open!
    for (const scheme of ['light', 'dark']) {
      await page.emulateMedia({ colorScheme: scheme });
      for (const vp of [{ width: 1440, height: 960 }, { width: 390, height: 844 }]) {
        await page.setViewportSize(vp);
        expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1),
          `custom key editor overflow (${scheme} ${vp.width}px)`).toBe(true);
        expect(await checkContrast(page, '[data-testid="machine-ssh-targets"]'),
          `custom key editor contrast (${scheme} ${vp.width}px)`).toEqual([]);
      }
    }
    await page.emulateMedia({ colorScheme: 'light' });
    await page.setViewportSize({ width: 1440, height: 960 });

    // Save pending -> custom-key guide opens with collapsed derived pubkey -> test & enable via live jump + target servers!
    await ownEditor.getByTestId('ssh-target-save-btn').click();
    const ownRow = ownSection.locator('tr[data-ssh-alias="proj-custom-jump"]');
    await expect(ownRow).toContainText('待测试（未启用）');
    await expect(ownRow).toContainText('请点击「测试连接」验证自有私钥并启用');
    const ownGuide = ownSection.getByTestId('ssh-setup-guide');
    await expect(ownGuide).toContainText('测试并启用自有私钥主机');
    await expect(ownGuide.getByTestId('ssh-custom-derived-pubkey')).toBeVisible();

    await ownGuide.getByTestId('ssh-guide-test-btn').click();
    await expect(confirmDialog).toBeVisible();
    await expect(confirmDialog).toContainText(jumpServer.fingerprint);
    await expect(confirmDialog).toContainText(sshServer.fingerprint);
    await confirmDialog.getByRole('button', { name: '确认指纹并启用', exact: true }).click();
    await expect(ownRow).toContainText('已验证启用');
    await expect(ownRow).toContainText('自有私钥');
    await expect(ownRow).toContainText('跳板独立私钥');

    // 3. Edit existing global host to replace its private key by uploading a new key file -> live probe & save!
    await page.goto(h.admin + '/#/settings/nodes?tab=ssh');
    const editTargetRow = page.getByTestId('global-ssh-targets').locator('tr[data-ssh-alias="custom-ed"]');
    await editTargetRow.getByRole('button', { name: '编辑', exact: true }).click();
    const editForm = page.getByTestId('global-ssh-targets').getByTestId('ssh-target-editor-form');
    await expect(editForm.getByTestId('ssh-edit-custom-key-box')).toBeVisible();
    await editForm.locator('[data-ssh-edit-key-action="replace"]').click();
    await editForm.getByTestId('ssh-private-key-file').setInputFiles(replaceEdPath);
    await editForm.getByTestId('ssh-target-test-save-btn').click();
    await expect(confirmDialog).toBeVisible();
    await confirmDialog.getByRole('button', { name: '确认指纹并保存启用', exact: true }).click();
    await expect(editTargetRow).toContainText('已验证启用');

    expect(errors).toEqual([]);
  } finally {
    await h.stop();
    for (const action of cleanup) await action();
    rmSync(h.directory, { recursive: true, force: true });
  }
});
