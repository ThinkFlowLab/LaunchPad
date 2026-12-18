// Organization-exclusive GitHub App self-service console (#/settings/github[?tab=org-apps] and #/settings/github/org-apps/:id).
// Accessible to administrators of trusted organizations (and super_admin when trusted organizations exist).
// Platform-shared accounts and other organizations' apps are strictly isolated on the server.
function orgGithubAppsListHref() {
  return typeof isSuperAdminUser === 'function' && isSuperAdminUser() ? '#/settings/github?tab=org-apps' : '#/settings/github';
}
function orgGithubAppsDetailHref(id) {
  return '#/settings/github/org-apps/' + encodeURIComponent(id);
}

function orgColHeader(caption) {
  const cell = element('th', caption);
  cell.scope = 'col';
  return cell;
}

function orgGithubAppScopeBadge(account) {
  if (account?.scope_owner_id) {
    return badge(`组织专属：${account.scope_owner_login || account.scope_owner_id}`, 'info');
  }
  return badge('平台共享', 'success');
}

function orgGithubAppError(err) {
  if (typeof accountSwitchErrorMessage === 'function') return accountSwitchErrorMessage(err);
  return readErrorText(err);
}

function orgGithubAppsRoute(hash = location.hash) {
  const [path, query = ''] = String(hash || '').split('?');
  const params = new URLSearchParams(query);
  const detail = /^#\/(?:settings\/github\/org-apps|identity\/github-apps)\/([^/]+)$/.exec(path);
  return {
    id: detail?.[1] ? safeDecode(detail[1]) : null,
    created: params.get('created') === '1',
    ownerId: params.get('owner_id') || '',
  };
}

function orgAppWebhookSummary(account) {
  const endpoints = account.endpoints || [];
  const section = element('section', '', 'org-app-section');
  section.append(element('h3', `Webhook 入口（${endpoints.length}）`, 'card-sub'));
  if (!endpoints.length) {
    section.append(element('p', '还没有 Webhook 入口。', 'muted'));
    return section;
  }
  const table = element('table', '', 'rule-table');
  const thead = document.createElement('thead'), tbody = document.createElement('tbody'), head = element('tr', '');
  for (const caption of ['路径 / 地址', '密钥状态']) head.append(orgColHeader(caption));
  thead.append(head); table.append(thead, tbody);
  for (const ep of endpoints) {
    const row = element('tr', '');
    const tdPath = element('td', ''); tdPath.dataset.label = '路径 / 地址';
    tdPath.append(element('code', ep.webhook_url || ep.webhook_path));
    const tdSecret = element('td', ''); tdSecret.dataset.label = '密钥状态';
    tdSecret.append(ep.secret_configured ? badge('已配置', 'success') : badge('未配置', 'danger'));
    row.append(tdPath, tdSecret);
    tbody.append(row);
  }
  const wrap = element('div', '', 'rule-table-wrap'); wrap.append(table);
  section.append(wrap);
  return section;
}

function orgAppInstallationsSummary(account) {
  const installs = account.installations || [];
  const section = element('section', '', 'org-app-section');
  section.append(element('h3', `关联安装（${installs.length}）`, 'card-sub'));
  if (!installs.length) {
    section.append(element('p', '当前还没有同步到该 App 在本组织的安装记录：先在 GitHub 将本 App 安装到本组织，再点击「同步安装列表」。', 'muted'));
    return section;
  }
  const table = element('table', '', 'rule-table');
  const thead = document.createElement('thead'), tbody = document.createElement('tbody'), head = element('tr', '');
  for (const caption of ['安装 ID', '组织', '状态', '已覆盖仓库']) head.append(orgColHeader(caption));
  thead.append(head); table.append(thead, tbody);
  for (const inst of installs) {
    const row = element('tr', '');
    const cell = (label, value) => { const td = element('td'); td.dataset.label = label; td.append(value); return td; };
    row.append(
      cell('安装 ID', `安装 ${inst.installation_id}`),
      cell('组织', inst.owner_login || account.scope_owner_login || '—'),
      cell('状态', inst.installed ? badge('已安装', 'success') : badge('已移除（历史）', 'warning')),
      cell('已覆盖仓库', `${Number(inst.repositories) || 0} 个`),
    );
    tbody.append(row);
  }
  const wrap = element('div', '', 'rule-table-wrap'); wrap.append(table);
  section.append(wrap);
  return section;
}

function orgBatchMigrateCard(org, projects, migrationTargets, options, redraw) {
  const { fixedSourceAccount = null, testId = 'org-batch-migrate', heading = '本组织项目批量迁移', intro = '' } = options || {};
  const section = fixedSourceAccount ? element('section', '', 'account-batch-migrate') : card(heading, 'h2');
  section.dataset.testid = testId;
  if (fixedSourceAccount) section.append(element('h3', heading, 'card-sub'));
  section.append(note(intro || '在「平台共享账号」与「本组织专属 GitHub App」之间原子批量迁移你有管理权的项目，完整保留全部历史任务、策略、角色、密钥、项目笔记、公开看板与虚拟电脑。'));
  if (!projects.length) {
    section.append(element('p', fixedSourceAccount ? '该账号下没有你有管理权的已登记项目。' : '当前组织下还没有你有管理权的已登记项目。', 'muted'));
    return section;
  }
  if (!migrationTargets.length) {
    section.append(element('p', '当前没有其他可用的迁移目标账号。', 'muted'));
    return section;
  }

  const controls = element('div', '', 'account-migrate-controls');
  const targetSelect = document.createElement('select');
  targetSelect.setAttribute('aria-label', '选择迁移目标账号');
  targetSelect.dataset.testid = `${testId}-target`;
  for (const target of migrationTargets) {
    const scopeText = target.scope_owner_id ? `组织专属：${target.scope_owner_login || target.scope_owner_id}` : '平台共享';
    const kind = target.type === 'github_app' ? `GitHub App${target.app_id ? ` · App ID ${target.app_id}` : ''}` : '用户 Token';
    const denom = fixedSourceAccount ? projects.length : Number(target.movable_projects ?? projects.length);
    const summary = target.credentials_configured
      ? `${target.ready_count}/${denom} 个项目已安装就绪`
      : '凭据未配置';
    targetSelect.add(new Option(`${target.name}（${scopeText}）· ${kind}（${summary}）`, target.id));
  }
  const preferred = migrationTargets.find(t => t.credentials_configured && t.ready_count > 0) || migrationTargets[0];
  if (preferred) targetSelect.value = preferred.id;
  controls.append(field('迁移目标账号', targetSelect));

  const tableHost = element('div', '');
  const actions = element('div', '', 'actions');
  const migrateBtn = button('迁移所选项目（0）', async () => {
    const target = migrationTargets.find(t => t.id === targetSelect.value);
    const chosenIds = [...tableHost.querySelectorAll('input[type="checkbox"]:checked:not(:disabled)')].map(box => box.value);
    if (!target || !chosenIds.length) return;
    const chosenNames = projects.filter(p => chosenIds.includes(String(p.id))).map(p => p.full_name);
    migrateBtn.disabled = true;
    try {
      let result = null;
      const endpoint = fixedSourceAccount
        ? `/api/org-github-apps/${encodeURIComponent(fixedSourceAccount.id)}/migrate-projects`
        : `/api/org-github-apps/organizations/${encodeURIComponent(org.owner_id)}/migrate-projects`;
      const confirmed = await askConfirm({
        title: `批量迁移 ${chosenIds.length} 个项目到 ${target.name}？`,
        action: '确认迁移',
        body: [
          `将把以下项目原子迁移至「${target.name}」：${chosenNames.join('、')}。`,
          '全部历史任务、策略、角色、密钥、项目笔记、公开看板与虚拟电脑均无损保留；@ 提及触发名立即自适应为新账号（同时保留 @bot）。',
          '若任意所选项目存在运行中任务或安装状态变化，整批迁移将原子回滚。',
        ],
        run: async () => {
          try {
            result = await api(endpoint, 'POST', { target_account_id: target.id, repository_ids: chosenIds });
          } catch (err) {
            throw new Error(orgGithubAppError(err));
          }
        },
      });
      if (confirmed && result) {
        if (Array.isArray(repositories)) {
          for (const repo of repositories) {
            if (chosenIds.includes(String(repo.id))) repo.account_id = target.id;
          }
        }
        if (typeof forgetConsoleGaps === 'function') forgetConsoleGaps();
        const tail = fixedSourceAccount && result.source_remaining_projects === 0
          ? '；该专属 App 下已无绑定项目，现可安全删除。'
          : '';
        await redraw(`已原子迁移 ${result.migrated_count} 个项目到 ${target.name}${tail}`);
      }
    } finally {
      syncButton();
    }
  }, 'btn-primary');
  migrateBtn.dataset.testid = `${testId}-submit`;
  actions.append(migrateBtn);

  const syncButton = () => {
    const selectedCount = tableHost.querySelectorAll('input[type="checkbox"]:checked:not(:disabled)').length;
    migrateBtn.textContent = `迁移所选项目（${selectedCount}）`;
    migrateBtn.disabled = selectedCount === 0;
  };

  const renderTable = () => {
    const target = migrationTargets.find(t => t.id === targetSelect.value);
    const table = element('table', '', 'rule-table account-migrate-table');
    const thead = document.createElement('thead'), tbody = document.createElement('tbody'), head = element('tr', '');
    const cols = fixedSourceAccount ? ['选择', '项目', '任务状态', '目标账号就绪状态'] : ['选择', '项目', '当前处理账号', '任务状态', '目标账号就绪状态'];
    for (const caption of cols) head.append(orgColHeader(caption));
    thead.append(head); table.append(thead, tbody);
    for (const project of projects) {
      const row = element('tr', '');
      const candidate = (project.available_accounts || []).find(c => c.account_id === target?.id) || null;
      const running = Number(project.running_tasks || 0);
      const alreadyOnTarget = target && String(project.account_id) === String(target.id);
      let statusBadge, eligible = false;
      if (alreadyOnTarget) {
        statusBadge = badge('当前已使用', 'info');
      } else if (!target?.credentials_configured) {
        statusBadge = badge('目标凭据未配置', 'danger');
      } else if (!candidate || !candidate.installed) {
        statusBadge = badge('未在目标账号安装', 'warning');
      } else if (candidate.execution_denied) {
        statusBadge = badge('目标安装未就绪', 'warning');
      } else if (running > 0) {
        statusBadge = badge(`有 ${running} 项任务运行中`, 'warning');
      } else {
        statusBadge = badge('已安装就绪', 'success');
        eligible = true;
      }
      const box = document.createElement('input');
      box.type = 'checkbox';
      box.value = String(project.id);
      box.checked = eligible;
      box.disabled = !eligible;
      box.setAttribute('aria-label', `选择迁移 ${project.full_name}`);
      box.addEventListener('change', syncButton);
      const cell = (label, value) => { const td = element('td'); td.dataset.label = label; td.append(value); return td; };
      if (fixedSourceAccount) {
        row.append(
          cell('选择', box),
          cell('项目', project.full_name),
          cell('任务状态', running > 0 ? `运行中 ${running} 项` : '空闲'),
          cell('目标账号就绪状态', statusBadge),
        );
      } else {
        const curLabel = `${project.account_name || project.account_id}（${project.account_scope_owner_id ? '组织专属' : '平台共享'}）`;
        row.append(
          cell('选择', box),
          cell('项目', project.full_name),
          cell('当前处理账号', curLabel),
          cell('任务状态', running > 0 ? `运行中 ${running} 项` : '空闲'),
          cell('目标账号就绪状态', statusBadge),
        );
      }
      tbody.append(row);
    }
    const wrap = element('div', '', 'rule-table-wrap'); wrap.append(table);
    tableHost.replaceChildren(wrap);
    syncButton();
  };

  targetSelect.addEventListener('change', renderTable);
  renderTable();
  section.append(controls, tableHost, actions);
  return section;
}

// A confirmation must survive a repaint of this page: the console redraws it on its own (a finished GitHub permission
// check calls route()), and a repaint that lands while a button's draw is still reading would otherwise leave the person
// who clicked without the sentence. One sentence per app id waits here until a draw that owns the page paints it; a draw
// that turns out stale takes nothing.
const orgGithubAppNotices = new Map();
function takeOrgGithubAppNotice(id) {
  const text = orgGithubAppNotices.get(id);
  orgGithubAppNotices.delete(id);
  return text || '';
}

async function renderOrgGithubAppDetail(container, request, id, initialCreated) {
  let mounted = container.isConnected === true;
  const isCurrent = () => {
    if (container.isConnected === true) mounted = true;
    return request === renderVersion && (!mounted || container.isConnected !== false);
  };
  const draw = async (noticeText = '', tone = 'view-success') => {
    container.replaceChildren(consoleState('正在读取组织专属 GitHub App', '正在获取脱敏状态、安装列表与绑定项目。', { tone: 'loading' }));
    let detail;
    try {
      detail = await api('/api/org-github-apps/' + encodeURIComponent(id));
    } catch (err) {
      if (!isCurrent()) return;
      const back = element('a', '← 返回组织 GitHub App 列表', 'button-link quiet');
      back.href = orgGithubAppsListHref();
      container.replaceChildren(back, consoleState('无法读取该组织专属 GitHub App', orgGithubAppError(err), { tone: 'error', retry: () => draw() }));
      return;
    }
    if (!isCurrent()) return;
    const { account, projects = [], total_project_count: totalCount = 0, migration_targets: migrationTargets = [] } = detail;
    const encId = encodeURIComponent(account.id);
    const layout = element('div', '', 'org-github-apps-layout');
    const headerBar = element('div', '', 'actions');
    const back = element('a', '← 返回组织 GitHub App 列表', 'button-link quiet');
    back.href = orgGithubAppsListHref();
    headerBar.append(back);
    layout.append(headerBar);

    const effectiveNotice = noticeText || takeOrgGithubAppNotice(id) || (initialCreated ? '组织专属 GitHub App 已创建！请先点击「前往 GitHub 安装到本组织」，完成后点「同步安装列表」。' : '');
    initialCreated = false;
    if (effectiveNotice) {
      const flash = element('p', effectiveNotice, `${tone} flash`);
      flash.setAttribute('role', tone === 'view-error' ? 'alert' : 'status');
      layout.append(flash);
    }

    const summaryCard = card(account.name, 'h2');
    summaryCard.dataset.testid = 'org-github-app-detail';
    const mentionIdentity = account.app_slug ? `@${account.app_slug} / @${account.app_slug}[bot]` : (account.actor_login ? `@${account.actor_login}` : '同步安装或核对权限后自动识别');
    const syncText = !account.sync
      ? '尚未同步'
      : account.sync.error
        ? `同步失败（${account.sync.error}）`
        : `已于 ${timestamp(account.sync.synced_at)} 同步（覆盖 ${account.sync.repositories ?? 0} 个本组织仓库）`;
    const badgesRow = element('div', '', 'actions');
    badgesRow.append(
      orgGithubAppScopeBadge(account),
      account.credentials_configured ? badge('凭据已配置', 'success') : badge('凭据已撤销', 'warning'),
    );
    summaryCard.append(
      badgesRow,
      facts([
        ['App ID', account.app_id || '—'],
        ['归属受信任组织', `${account.scope_owner_login || account.scope_owner_id}（ID ${account.scope_owner_id}）`],
        ['自适应 @ 提及', mentionIdentity],
        ['安装同步状态', syncText],
        ['已绑定项目', `${totalCount} 个`],
        ['创建人', account.created_by_name || '—'],
        ['创建时间', account.created_at ? timestamp(account.created_at) : '—'],
      ]),
      note('该 App 严格隔离在所属受信任组织内，同步与项目绑定均拒绝跨组织仓库；密钥由控制面加密保存，绝不回传明文。'),
    );

    const actionFeedback = element('p', '', 'view-error');
    actionFeedback.setAttribute('role', 'alert');
    const permResult = element('div', '', 'org-app-perm-result permission-result');
    permResult.setAttribute('role', 'status');
    permResult.dataset.testid = 'org-app-perm-result';
    const ops = element('div', '', 'actions');

    const installBtn = button('前往 GitHub 安装到本组织', async () => {
      installBtn.disabled = true; actionFeedback.textContent = '';
      try {
        const res = await api(`/api/org-github-apps/${encId}/install-link`, 'POST', {});
        if (res?.url) window.open(res.url, '_blank', 'noopener,noreferrer');
      } catch (err) {
        actionFeedback.textContent = orgGithubAppError(err);
      } finally {
        installBtn.disabled = false;
      }
    }, 'btn-primary');
    installBtn.dataset.testid = 'org-app-install-btn';
    installBtn.disabled = !account.credentials_configured;

    const syncBtn = button('同步安装列表', async () => {
      syncBtn.disabled = true; actionFeedback.textContent = '';
      try {
        const res = await api(`/api/org-github-apps/${encId}/sync`, 'POST', {});
        if (typeof forgetConsoleGaps === 'function') forgetConsoleGaps();
        const count = res?.result?.repositories ?? 0;
        // The page can be repainted while this draw reads (a finished GitHub permission check calls route()), and that
        // repaint must not cost the reader the confirmation: the sentence waits for whichever draw owns the page.
        orgGithubAppNotices.set(id, `安装列表已同步：当前在本组织覆盖 ${count} 个仓库。`);
        if (isCurrent()) await draw();
        if (orgGithubAppNotices.has(id)) {
          // No draw of this page took it: repaint the app the reader is still on, or drop it once they have left.
          if (orgGithubAppsRoute().id === id) route().catch(error); else orgGithubAppNotices.delete(id);
        }
      } catch (err) {
        if (isCurrent()) actionFeedback.textContent = orgGithubAppError(err);
      } finally {
        syncBtn.disabled = false;
      }
    }, 'btn-secondary');
    syncBtn.dataset.testid = 'org-app-sync-btn';
    syncBtn.disabled = !account.credentials_configured;

    const checkPermBtn = button(t('permissions.check_button'), async () => {
      checkPermBtn.disabled = true; actionFeedback.textContent = '';
      permResult.replaceChildren(element('p', t('permissions.checking'), 'muted'));
      try {
        const report = await api(`/api/org-github-apps/${encId}/permissions`);
        if (!isCurrent()) return;
        permResult.replaceChildren(...permissionReport(report));
        checkPermBtn.textContent = t('permissions.check_again');
      } catch (err) {
        if (isCurrent()) {
          const msg = typeof permissionCheckError === 'function' ? permissionCheckError(err) : orgGithubAppError(err);
          permResult.replaceChildren(element('p', msg, 'view-error'));
        }
      } finally {
        checkPermBtn.disabled = false;
      }
    }, 'quiet');
    checkPermBtn.dataset.testid = 'org-app-check-perm-btn';
    checkPermBtn.disabled = !account.credentials_configured;

    ops.append(installBtn, syncBtn, checkPermBtn);
    summaryCard.append(ops, actionFeedback, permResult, orgAppInstallationsSummary(account), orgAppWebhookSummary(account));
    layout.append(summaryCard);

    // Projects & batch migration off this org App.
    const projectsCard = card(`使用此 App 的项目（${totalCount}）`, 'h2');
    if (totalCount > projects.length) {
      projectsCard.append(note(`该 App 共绑定 ${totalCount} 个项目，其中 ${projects.length} 个由你拥有管理权；需等全部绑定项目迁出（归零）后才能删除此 App。`));
    }
    if (!projects.length) {
      projectsCard.append(element('p', totalCount ? '当前没有由你管理且绑定在此 App 上的项目。' : '当前没有项目绑定在此 App 上，可直接安全删除或继续使用。', 'muted'));
    } else {
      projectsCard.append(orgBatchMigrateCard(
        { owner_id: account.scope_owner_id, owner_login: account.scope_owner_login },
        projects,
        migrationTargets,
        { fixedSourceAccount: account, testId: 'org-app-batch-migrate', heading: '批量迁移此 App 下的项目' },
        msg => draw(msg),
      ));
    }
    layout.append(projectsCard);

    // Manage credentials, rename, webhook secret, revoke, delete.
    const manageCard = card('名称、凭据维护与删除', 'h2');
    const renameRow = element('div', '', 'actions');
    const nameInput = document.createElement('input');
    nameInput.value = account.name; nameInput.setAttribute('aria-label', 'App 显示名称'); nameInput.autocomplete = 'off';
    const saveNameBtn = button('保存名称', async () => {
      const value = nameInput.value.trim();
      if (!value) { await draw('名称不能为空。', 'view-error'); return; }
      saveNameBtn.disabled = true;
      try {
        await api(`/api/org-github-apps/${encId}`, 'PATCH', { name: value });
        await draw('名称已保存。');
      } catch (err) {
        await draw(orgGithubAppError(err), 'view-error');
      } finally { saveNameBtn.disabled = false; }
    });
    renameRow.append(nameInput, saveNameBtn);

    const rotateRow = element('div', '', 'actions org-app-rotate-row');
    const keyInput = document.createElement('textarea');
    keyInput.setAttribute('aria-label', '新 RSA 私钥（PEM）');
    keyInput.placeholder = '-----BEGIN RSA PRIVATE KEY-----\n...';
    keyInput.spellcheck = false;
    const saveKeyBtn = button('轮换私钥', async () => {
      const value = keyInput.value.trim();
      if (!value) { await draw('请先粘贴新的 RSA 私钥（PEM），再点击轮换。', 'view-error'); return; }
      saveKeyBtn.disabled = true;
      try {
        await api(`/api/org-github-apps/${encId}`, 'PATCH', { private_key: value });
        await draw('私钥已轮换：后续请求立即使用新凭据。');
      } catch (err) {
        await draw(orgGithubAppError(err), 'view-error');
      } finally { saveKeyBtn.disabled = false; }
    });
    const revokeBtn = button('撤销当前私钥', async () => {
      const ok = await askConfirm({
        title: `撤销 ${account.name} 的私钥？`,
        danger: true,
        action: '撤销私钥',
        body: ['撤销后控制面立即清空封存的私钥，该 App 将无法调用 GitHub API，直至重新粘贴新私钥。'],
        run: async () => {
          try { await api(`/api/org-github-apps/${encId}/credentials/revoke`, 'POST', {}); }
          catch (err) { throw new Error(orgGithubAppError(err)); }
        },
      });
      if (ok) await draw('已撤销私钥：需要重新登记新私钥后方可继续使用。');
    }, 'quiet destructive');
    revokeBtn.disabled = !account.credentials_configured;
    rotateRow.append(keyInput, saveKeyBtn, revokeBtn);

    const firstEndpoint = (account.endpoints || [])[0];
    const webhookNodes = [];
    if (firstEndpoint) {
      const whRow = element('div', '', 'actions');
      const whInput = document.createElement('input');
      whInput.type = 'password'; whInput.autocomplete = 'new-password';
      whInput.setAttribute('aria-label', '新 Webhook Secret'); whInput.placeholder = '输入新的 Webhook 签名密钥';
      const whSave = button('更新 Webhook Secret', async () => {
        const value = whInput.value.trim();
        if (!value) { await draw('请先输入新的 Webhook Secret。', 'view-error'); return; }
        whSave.disabled = true;
        try {
          await api(`/api/org-github-apps/${encId}/endpoints/${encodeURIComponent(firstEndpoint.id)}`, 'PATCH', { webhook_secret: value });
          await draw('Webhook Secret 已更新。');
        } catch (err) {
          await draw(orgGithubAppError(err), 'view-error');
        } finally { whSave.disabled = false; }
      });
      whRow.append(whInput, whSave);
      webhookNodes.push(element('h3', '轮换 Webhook Secret', 'card-sub'), whRow);
    }

    const deleteRow = element('div', '', 'actions');
    const deleteBtn = button('删除组织专属 GitHub App', async () => {
      deleteBtn.disabled = true;
      try {
        const ok = await askConfirm({
          title: `删除组织专属 GitHub App「${account.name}」？`,
          danger: true,
          action: '确认删除',
          body: [
            '仅从本平台删除该账号及其 Webhook 入口、安装同步记录与封存凭据；GitHub 上的 App 与仓库不受影响。',
            '若仍有已登记项目绑定在此账号下，服务端会拒绝删除，请先在上方将项目批量迁移到其他账号。',
          ],
          run: async () => {
            try { await api(`/api/org-github-apps/${encId}`, 'DELETE', { confirm: true }); }
            catch (err) { throw new Error(orgGithubAppError(err)); }
          },
        });
        if (ok) location.hash = orgGithubAppsListHref();
      } finally { deleteBtn.disabled = false; }
    }, 'quiet destructive');
    deleteBtn.dataset.testid = 'org-app-delete-btn';
    deleteRow.append(deleteBtn);

    manageCard.append(
      element('h3', '修改显示名称', 'card-sub'), renameRow,
      element('h3', '轮换或撤销私钥', 'card-sub'), rotateRow,
      ...webhookNodes,
      element('h3', '删除账号', 'card-sub'),
      note(totalCount > 0 ? `当前仍有 ${totalCount} 个项目绑定在此账号，需全部迁出清零后才能删除。` : '当前无绑定项目，可安全删除。'),
      deleteRow,
    );
    layout.append(manageCard);
    container.replaceChildren(layout);
  };
  await draw('');
}

async function renderOrgGithubApps(container, request) {
  const addr = orgGithubAppsRoute();
  if (addr.id) {
    await renderOrgGithubAppDetail(container, request, addr.id, addr.created);
    return;
  }
  let mounted = container.isConnected === true;
  const isCurrent = () => {
    if (container.isConnected === true) mounted = true;
    return request === renderVersion && (!mounted || container.isConnected !== false);
  };
  let selectedOwnerId = addr.ownerId;

  const draw = async (noticeText = '', tone = 'view-success') => {
    container.replaceChildren(consoleState(t('identity.org_github_apps_loading'), t('identity.org_github_apps_loading_detail'), { tone: 'loading' }));
    let data;
    try {
      data = await api('/api/org-github-apps');
    } catch (err) {
      if (!isCurrent()) return;
      container.replaceChildren(consoleState(t('identity.org_github_apps_failed'), orgGithubAppError(err), { tone: 'error', retry: () => draw() }));
      return;
    }
    if (!isCurrent()) return;
    if (typeof notePersonalGithubApps === 'function') notePersonalGithubApps({ can_manage_org_github_apps: data.can_manage });

    const orgs = data.organizations || [];
    if (!orgs.length) {
      const empty = consoleState('暂无可管理的受信任组织', '仅被平台超级管理员加入「受信任的组织」且你具备组织或仓库管理权的组织，才支持自助创建与管理组织专属 GitHub App。');
      const back = element('a', t('identity.back_identity'), 'button-link btn-secondary');
      back.href = '#/identity';
      empty.append(back);
      container.replaceChildren(empty);
      return;
    }
    if (!selectedOwnerId || !orgs.some(o => o.owner_id === selectedOwnerId)) {
      selectedOwnerId = orgs[0].owner_id;
    }
    const currentOrg = orgs.find(o => o.owner_id === selectedOwnerId) || orgs[0];
    const orgAccounts = (data.accounts || []).filter(a => String(a.scope_owner_id) === currentOrg.owner_id);
    const orgProjects = (data.org_projects || {})[currentOrg.owner_id] || [];
    const orgTargets = (data.org_migration_targets || {})[currentOrg.owner_id] || [];

    const layout = element('div', '', 'org-github-apps-layout');
    layout.dataset.testid = 'org-github-apps-console';

    if (noticeText) {
      const flash = element('p', noticeText, `${tone} flash`);
      flash.setAttribute('role', tone === 'view-error' ? 'alert' : 'status');
      layout.append(flash);
    }

    // Header & organization selector card.
    const headCard = card('组织专属 GitHub App', 'h2');
    headCard.append(note('为受信任组织创建和管理专属 GitHub App。组织专属 App 严格隔离在本组织范围内，禁止跨组织纳管仓库，且不会影响平台默认共享 App。'));
    if (orgs.length > 1) {
      const select = document.createElement('select');
      select.setAttribute('aria-label', '选择受信任组织');
      select.dataset.testid = 'org-github-apps-org-select';
      for (const org of orgs) {
        select.add(new Option(`${org.owner_login}（专属 App ${org.app_count}/${org.app_limit}）`, org.owner_id));
      }
      select.value = currentOrg.owner_id;
      select.addEventListener('change', () => {
        selectedOwnerId = select.value;
        void draw('');
      });
      headCard.append(field('当前管理的受信任组织', select));
    } else {
      headCard.append(facts([
        ['受信任组织', `${currentOrg.owner_login}（ID ${currentOrg.owner_id}）`],
        ['专属 App 配额', `${currentOrg.app_count} / ${currentOrg.app_limit}`],
      ]));
    }
    layout.append(headCard);

    // Existing org-exclusive GitHub Apps list.
    const listCard = card(`${currentOrg.owner_login} 的专属 GitHub App（${orgAccounts.length}）`, 'h2');
    listCard.dataset.testid = 'org-github-apps-list';
    if (!orgAccounts.length) {
      listCard.append(element('p', '当前组织尚未创建专属 GitHub App。可在下方通过 GitHub App Manifest 一键创建，或手动接入已属于本组织的 GitHub App。', 'muted'));
    } else {
      const list = element('div', '', 'rows settings-rows');
      list.setAttribute('role', 'list');
      for (const acc of orgAccounts) {
        const line = element('div', '', 'row has-actions');
        line.setAttribute('role', 'listitem');
        line.dataset.testid = `org-app-row-${acc.id}`;
        const content = element('div', '', 'row-content');
        const status = element('div', '', 'row-state');
        const actions = element('div', '', 'actions');
        const mentionText = acc.app_slug ? ` · @${acc.app_slug}` : '';
        const syncSummaryText = acc.sync?.error
          ? `同步失败（${acc.sync.error}）`
          : acc.sync?.synced_at
            ? `已同步 ${acc.sync.repositories ?? 0} 个仓库`
            : '尚未同步安装';
        content.append(
          element('strong', acc.name),
          element('p', `GitHub App · App ID ${acc.app_id}${mentionText} · 已绑定 ${acc.project_count} 个项目 · ${syncSummaryText}`),
        );
        status.append(
          orgGithubAppScopeBadge(acc),
          acc.credentials_configured ? badge('凭据已配置', 'success') : badge('凭据已撤销', 'warning'),
        );
        const detailLink = element('a', '管理详情', 'button-link btn-secondary');
        detailLink.href = orgGithubAppsDetailHref(acc.id);
        const syncQuick = button('同步安装', async () => {
          syncQuick.disabled = true;
          try {
            const res = await api(`/api/org-github-apps/${encodeURIComponent(acc.id)}/sync`, 'POST', {});
            if (typeof forgetConsoleGaps === 'function') forgetConsoleGaps();
            await draw(`已同步 ${acc.name}：覆盖 ${res?.result?.repositories ?? 0} 个本组织仓库。`);
          } catch (err) {
            await draw(orgGithubAppError(err), 'view-error');
          } finally { syncQuick.disabled = false; }
        }, 'quiet');
        syncQuick.disabled = !acc.credentials_configured;
        actions.append(syncQuick, detailLink);
        line.append(content, status, actions);
        list.append(line);
      }
      listCard.append(list);
    }
    layout.append(listCard);

    // Create new org-exclusive GitHub App (Manifest primary + optional manual register).
    const createCard = card('创建或接入本组织专属 GitHub App', 'h2');
    createCard.dataset.testid = 'org-github-apps-create';
    const atLimit = currentOrg.app_count >= currentOrg.app_limit;
    if (atLimit) {
      createCard.append(element('p', `该组织已达到专属 GitHub App 数量上限（${currentOrg.app_limit} 个），请先迁移并删除不再使用的旧 App。`, 'view-warning'));
    } else {
      // 1) Primary path: GitHub App Manifest one-click creation.
      const manifestBox = element('div', '', 'org-app-manifest-box');
      manifestBox.append(
        element('h3', '方式一：通过 GitHub App Manifest 一键创建（推荐）', 'card-sub'),
        note('无需手动填写权限、事件订阅或复制私钥。提交后在 GitHub 确认创建，回调将严格核验归属组织 ID 并自动封存凭据（不会影响平台默认 App）。'),
      );
      if (!data.public_origin_configured) {
        manifestBox.append(element('p', '当前平台尚未配置并验证公网 HTTPS 入口，请联系超级管理员在「系统设置 → 公网与外部接入」完成后再使用一键创建。', 'view-warning'));
      } else {
        const mForm = element('form', '', 'project-form');
        mForm.dataset.testid = 'org-manifest-form';
        const nameInput = input('name', `${currentOrg.owner_login}-launchpad-bot`, { required: true, maxlength: 100 });
        nameInput.setAttribute('aria-label', '新 GitHub App 名称');
        const mErr = element('p', '', 'view-error'); mErr.setAttribute('role', 'alert');
        const mConfirmHost = element('div', '');
        const prepareBtn = element('button', '准备 GitHub 创建确认页', 'btn-primary');
        prepareBtn.type = 'submit';
        prepareBtn.dataset.testid = 'org-manifest-prepare';
        const prepareRow = element('div', '', 'actions');
        prepareRow.append(prepareBtn);
        mForm.append(
          field('新 GitHub App 名称', nameInput),
          note(`将创建在 ${currentOrg.owner_type === 'User' ? '个人账号' : '组织'}「${currentOrg.owner_login}」名下，默认私有（仅限本组织使用），固定申请完整仓库级权限与事件订阅（默认不申请组织级权限）。`),
          mErr,
          prepareRow,
        );
        mForm.addEventListener('submit', async event => {
          event.preventDefault();
          prepareBtn.disabled = true; mErr.textContent = '';
          try {
            const prepared = await api('/api/org-github-apps/manifest', 'POST', {
              owner_id: currentOrg.owner_id,
              name: nameInput.value.trim(),
              public: false,
            });
            const goForm = element('form', '', 'org-app-confirm-form');
            goForm.method = 'POST';
            goForm.action = prepared.create_url;
            const hiddenManifest = element('textarea', '');
            hiddenManifest.name = 'manifest';
            hiddenManifest.value = JSON.stringify(prepared.manifest);
            hiddenManifest.hidden = true;
            const goBtn = element('button', '前往 GitHub 确认创建 ↗', 'btn-primary');
            goBtn.type = 'submit';
            goBtn.dataset.testid = 'org-manifest-submit-github';
            goForm.append(
              hiddenManifest,
              element('p', '固定权限：Contents／Issues／Pull requests／Commit statuses／Actions／Checks／Workflows 写，Metadata 读（默认不申请组织级权限）；订阅 issues、pull_request、issue_comment、pull_request_review、pull_request_review_comment、check_run、check_suite、status、workflow_run、push 和 release。', 'muted'),
              element('p', `目标创建地址：${prepared.create_url}`, 'muted'),
              element('p', '点击后将跳转到 GitHub 确认页；确认完成后会自动返回本页面并引导安装到本组织。', 'muted'),
              goBtn,
            );
            mConfirmHost.replaceChildren(goForm);
          } catch (err) {
            mErr.textContent = orgGithubAppError(err);
          } finally {
            prepareBtn.disabled = false;
          }
        });
        manifestBox.append(mForm, mConfirmHost);
      }
      createCard.append(manifestBox);

      // 2) Secondary collapsible path: manual registration of an existing org-owned GitHub App.
      const manualFold = element('details', '', 'fold');
      manualFold.dataset.testid = 'org-manual-register-fold';
      manualFold.append(element('summary', '方式二：手动接入本组织已有的 GitHub App'));
      const manualForm = element('form', '', 'project-form');
      manualForm.dataset.testid = 'org-manual-register-form';
      const manName = input('name', '', { required: true, maxlength: 100, placeholder: '例如：组织自建机器人' });
      const manAppId = input('app_id', '', { required: true, maxlength: 32, placeholder: 'GitHub App 数字 ID' });
      const manKey = document.createElement('textarea');
      manKey.name = 'private_key'; manKey.required = true; manKey.spellcheck = false; manKey.placeholder = '-----BEGIN RSA PRIVATE KEY-----\n...';
      const manSecret = input('webhook_secret', '', { type: 'password', required: true, autocomplete: 'new-password', placeholder: 'Webhook 签名密钥' });
      const manErr = element('p', '', 'view-error'); manErr.setAttribute('role', 'alert');
      const manSubmit = element('button', '校验归属并接入', 'btn-secondary');
      manSubmit.type = 'submit';
      manSubmit.dataset.testid = 'org-manual-register-submit';
      const manSubmitRow = element('div', '', 'actions');
      manSubmitRow.append(manSubmit);
      manualForm.append(
        note('保存前服务端会用私钥签名调用 GitHub /app 接口，严格校验该 App 的所有者 ID 等于当前受信任组织 ID，不匹配将直接拒绝。'),
        field('显示名称', manName),
        field('App ID', manAppId),
        field('RSA 私钥（PEM）', manKey),
        field('Webhook Secret', manSecret),
        manErr,
        manSubmitRow,
      );
      manualForm.addEventListener('submit', async event => {
        event.preventDefault();
        manSubmit.disabled = true; manErr.textContent = '';
        try {
          const res = await api('/api/org-github-apps', 'POST', {
            owner_id: currentOrg.owner_id,
            name: manName.value.trim(),
            app_id: manAppId.value.trim(),
            private_key: manKey.value.trim(),
            webhook_secret: manSecret.value.trim(),
          });
          location.hash = orgGithubAppsDetailHref(res.account.id);
        } catch (err) {
          manErr.textContent = orgGithubAppError(err);
        } finally {
          manSubmit.disabled = false;
        }
      });
      manualFold.append(manualForm);
      createCard.append(manualFold);
    }
    layout.append(createCard);

    // Org-wide batch project migration (between platform-shared and org-exclusive apps).
    layout.append(orgBatchMigrateCard(
      currentOrg,
      orgProjects,
      orgTargets,
      { testId: 'org-batch-migrate', heading: `${currentOrg.owner_login} 项目批量迁移` },
      msg => draw(msg),
    ));

    const footerActions = element('div', '', 'actions');
    const backIdentity = element('a', t('identity.back_identity'), 'button-link quiet');
    backIdentity.href = '#/identity';
    footerActions.append(backIdentity);
    layout.append(footerActions);

    container.replaceChildren(layout);
  };

  await draw('');
}
