// Why an account change was refused, in words instead of the bare server code.
function accountChangeMessage(err) {
  const code = err.code || String(err.message).replace(/^\d+\s*·\s*/, '');
  if (code === 'account_has_projects') return '这个账号下还有已登记的项目，请先在本页将它们批量迁移到其他账号（或先处理这些项目），才能删除账号。';
  if (code === 'account_used_for_github_login') return '这个 GitHub App 当前正用于控制台 GitHub 登录认证，请先在「系统设置 → GitHub 接入 → GitHub 登录」切换为其他认证方式或停用登录，再删除该账号。';
  if (code === 'account_not_found') return '这个账号已经不存在，请刷新机器人账号列表。';
  if (code === 'invalid_rsa_private_key') return '这不是有效的 RSA 私钥：GitHub App 账号要保存 App 的私钥（PEM），不是令牌。';
  if (code === 'conflicting_credentials') return '一个账号只能用一种凭据：GitHub App 账号保存私钥，Token 账号保存 Token。';
  if (code === 'confirmation_required') return '删除账号需要再确认一次。';
  if (typeof accountSwitchErrorMessage === 'function') return accountSwitchErrorMessage(err);
  return readErrorText(err);
}
// A registered account row: where its authorization comes from and the way to its own page, in one line. Only a link is
// added, so the list keeps making exactly the requests the console already made at start. The install target lives on the
// installation detail page, which reads the archive directly.
function accountProfileLine(account) {
  const line = accountLine(account), content = line.querySelector('.row-content'), actions = line.querySelector('.actions');
  const source = account.type === 'github_app' ? 'GitHub App 安装（私钥换安装临时令牌）' : '用户 Token（按 Token 所属用户的仓库权限）';
  const origin = element('p', `凭据来源：${source}${account.credentials_configured ? '' : ' · 已撤销，需要重新登记'}`); origin.title = origin.textContent; content.append(origin);
  if (actions) actions.prepend(settingsLink('#/settings/accounts/' + encodeURIComponent(account.id), '详情'));
  return line;
}
// One account: what it is, which projects use it, where GitHub posts, and the three changes the API already offered
// (rename, rotate the credential, remove the account). Every request of this page happens here and nowhere in the list.
async function accountDetail(request, id) {
  const section = settingsCard('账号详情'), content = element('div', ''), back = settingsLink('#/settings/github', '返回 GitHub 接入');
  section.append(back, content);
  const draw = async (notice, tone = 'view-success') => {
    content.replaceChildren(element('p', '正在加载…', 'muted'));
    try {
      const [detail, installations] = await Promise.all([api('/api/accounts/' + encodeURIComponent(id)), api('/api/installations')]);
      const account = detail.account;
      const projects = Array.isArray(detail.projects)
        ? detail.projects
        : (installations.repositories || []).filter(row => row.account_id === id && row.registered);
      const migrationTargets = Array.isArray(detail.migration_targets) ? detail.migration_targets : [];
      content.replaceChildren(...(notice ? [element('p', notice, tone)] : []), ...accountDetailBody(account, projects, migrationTargets, draw));
    } catch (err) { content.replaceChildren(note('读不到这个账号：' + accountChangeMessage(err))); }
  };
  await draw('');
  return [section];
}
function accountBatchMigrateSection(account, projects, migrationTargets, redraw) {
  const section = element('section', '', 'account-batch-migrate');
  section.dataset.testid = 'account-batch-migrate';
  section.append(
    element('h3', '批量迁移项目', 'card-sub'),
    note('将此账号下的已登记项目原子迁移到另一个已安装的 GitHub App 或机器人账号，无损保留全部历史任务、策略、角色、密钥、项目笔记、公开看板与虚拟电脑；迁移清零后即可安全删除旧账号。'),
  );
  if (!migrationTargets.length) {
    section.append(element('p', '当前没有其他可迁移的目标账号。请先在「系统设置 → GitHub 接入」中添加并安装新的 GitHub App，同步安装列表后再执行批量迁移。', 'muted'));
    return section;
  }
  const id = encodeURIComponent(account.id);
  const controls = element('div', '', 'account-migrate-controls');
  const targetSelect = document.createElement('select');
  targetSelect.setAttribute('aria-label', '迁移目标账号');
  targetSelect.dataset.testid = 'account-migrate-target';
  for (const target of migrationTargets) {
    const scopeText = target.scope_owner_id ? `组织专属：${target.scope_owner_login || target.scope_owner_id}` : '平台共享';
    const kind = target.type === 'github_app' ? `GitHub App${target.app_id ? ` · App ID ${target.app_id}` : ''}` : '用户 Token';
    const summary = target.credentials_configured
      ? `${target.ready_count}/${projects.length} 个项目已安装就绪`
      : '凭据未配置';
    targetSelect.add(new Option(`${target.name}（${scopeText}）· ${kind}（${summary}）`, target.id));
  }
  const preferred = migrationTargets.find(t => t.credentials_configured && t.ready_count > 0) || migrationTargets[0];
  if (preferred) targetSelect.value = preferred.id;
  controls.append(field('选择目标账号', targetSelect));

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
      const confirmed = await confirmDialog({
        title: `批量迁移 ${chosenIds.length} 个项目到 ${target.name}？`,
        action: '确认迁移',
        body: [
          `将从「${account.name}」原子迁移至「${target.name}」：${chosenNames.join('、')}。`,
          '全部历史任务、策略、角色、密钥、项目笔记、公开看板与虚拟电脑均无损保留；@ 提及触发名立即自适应为新账号（同时保留 @bot）。',
          '若任意所选项目出现并发运行任务或安装状态变化，整批迁移将原子取消，不会产生部分迁移。',
        ],
        run: async () => {
          try {
            result = await api(`/api/accounts/${id}/migrate-projects`, 'POST', {
              target_account_id: target.id,
              repository_ids: chosenIds,
            });
          } catch (err) {
            throw new Error(accountChangeMessage(err));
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
        const tail = result.source_remaining_projects === 0
          ? '；当前账号下已无绑定项目，现可安全删除旧账号。'
          : `；当前账号还剩 ${result.source_remaining_projects} 个项目。`;
        await redraw(`已迁移 ${result.migrated_count} 个项目到 ${target.name}${tail}`);
      }
    } finally {
      syncButton();
    }
  }, 'btn-primary');
  migrateBtn.dataset.testid = 'account-migrate-submit';
  actions.append(migrateBtn);

  const syncButton = () => {
    const selectedCount = tableHost.querySelectorAll('input[type="checkbox"]:checked:not(:disabled)').length;
    migrateBtn.textContent = `迁移所选项目（${selectedCount}）`;
    migrateBtn.disabled = selectedCount === 0;
  };

  const renderTable = () => {
    const target = migrationTargets.find(t => t.id === targetSelect.value);
    const table = element('table', '', 'rule-table account-migrate-table'), thead = document.createElement('thead'), tbody = document.createElement('tbody'), head = element('tr', '');
    tableCaption(table, `将 ${account.name} 下的项目迁移至 ${target?.name || '目标账号'} 的安装就绪状态`);
    for (const caption of ['选择', '项目', '任务状态', '目标账号就绪状态']) head.append(columnHeader(caption));
    thead.append(head); table.append(thead, tbody);
    for (const project of projects) {
      const row = element('tr', '');
      const candidate = (project.available_accounts || []).find(c => c.account_id === target?.id) || null;
      const running = Number(project.running_tasks || 0);
      let statusBadge, eligible = false;
      if (!target?.credentials_configured) {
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
      row.append(
        cell('选择', box),
        cell('项目', project.full_name),
        cell('任务状态', running > 0 ? `运行中 ${running} 项` : '空闲'),
        cell('目标账号就绪状态', statusBadge),
      );
      tbody.append(row);
    }
    const wrap = element('div', '', 'rule-table-wrap');
    wrap.append(table);
    tableHost.replaceChildren(wrap);
    syncButton();
  };

  targetSelect.addEventListener('change', renderTable);
  renderTable();
  section.append(controls, tableHost, actions);
  return section;
}

function accountDetailBody(account, projects, migrationTargets, redraw) {
  const nodes = [], isApp = account.type === 'github_app', id = encodeURIComponent(account.id);
  const mentionIdentity = account.app_slug
    ? `@${account.app_slug} / @${account.app_slug}[bot]`
    : account.actor_login
      ? `@${account.actor_login}`
      : null;
  const scopeLabel = account.scope_owner_id
    ? `组织专属：${account.scope_owner_login || account.scope_owner_id}（ID ${account.scope_owner_id}，仅限该组织使用）`
    : '平台共享（可覆盖任意已安装组织）';
  nodes.push(element('h3', account.name, 'card-sub'),
    facts([['类型', isApp ? `GitHub App · App ID ${account.app_id}` : '用户 Token'],
      ['作用域', scopeLabel],
      ['凭据', account.credentials_configured ? '凭据已配置' : '凭据已撤销，需要重新登记'],
      ...(account.used_for_github_login ? [['GitHub 登录认证', '当前用于控制台 GitHub 登录（删除前需先在「系统设置 → GitHub 接入 → GitHub 登录」切换或停用）']] : []),
      ...(mentionIdentity ? [['自适应 @ 提及', mentionIdentity]] : []),
      ...(account.created_by_name ? [['创建人', account.created_by_name]] : []),
      ['登记时间', account.created_at ? timestamp(account.created_at) : '未记录']]));
  // The count is the server's own registered-repository count; the names are the rows this page read alongside it.
  const named = Number(account.project_count ?? projects.length), projectSection = element('section', '');
  projectSection.append(element('h3', `使用项目（${named}）`, 'card-sub'));
  if (!projects.length) projectSection.append(element('p', named ? `已登记 ${named} 个项目，但这一页没有读到它们的名字（安装列表可能分页），到项目页查看。` : '这个账号还没有已登记的项目。', 'muted'));
  else for (const project of projects) projectSection.append(element('p', project.full_name));
  nodes.push(projectSection);
  if (projects.length) nodes.push(accountBatchMigrateSection(account, projects, migrationTargets, redraw));
  // The installations this credential reaches come with the account view, so naming them adds no request of its own. An
  // installation GitHub stopped listing stays as history, a grant that was never read says so instead of "no gaps", and a
  // bot account states it has none at all because a user token does not go through an installation.
  const installs = account.installations || [], installSection = element('section', '');
  installSection.append(element('h3', `关联安装（${installs.length}）`, 'card-sub'));
  if (!installs.length) installSection.append(element('p', isApp
    ? '这个账号还没有关联的 GitHub 安装：同步安装列表后会出现，零仓库的安装也会保留。'
    : '用户 Token 账号按 Token 所属用户的仓库权限访问，没有 GitHub 安装；关联安装只属于 GitHub App 账号。', 'muted'));
  else {
    const table = element('table', '', 'rule-table'), head = element('tr', ''), thead = document.createElement('thead'), tbody = document.createElement('tbody');
    tableCaption(table, `关联安装（${installs.length}）：这个凭据能到达的 GitHub 安装、它还在不在、缺哪些权限，以及缺口会挡住什么`);
    for (const caption of ['安装', '目标', '状态', '仓库', '缺什么', '会挡住什么']) head.append(columnHeader(caption));
    thead.append(head); table.append(thead, tbody);
    for (const installation of installs) {
      const gaps = installation.access_gaps, row = element('tr', '');
      const cell = (label, value) => { const td = element('td'); td.dataset.label = label; td.append(value); return td; };
      // The installation number is the way into its archive, so the account page reaches the evidence it names.
      const ref = ['github.com', account.app_id, installation.installation_id].map(encodeURIComponent).join('/');
      row.append(cell('安装', settingsLink('#/settings/installations/' + ref, `安装 ${installation.installation_id}`)),
        cell('目标', installation.owner_login || '待同步'),
        cell('状态', installation.installed ? '仍在安装里' : 'GitHub 已移除，保留为历史'),
        cell('仓库', `${Number(installation.repositories) || 0} 个`),
        // A gap reading has two halves: the grant and the event table. The cell names whichever half is missing instead
        // of calling a grant that was read "unread", and neither half is ever turned into "no gaps".
        cell('缺什么', gaps === null ? (installation.permissions_checked_at ? '授权已读，事件表还没读，缺什么无法判断' : '授权未读取，缺什么无法判断')
          : gaps.length ? gaps.map(gapWhat).join('；') : '没有缺口'),
        cell('会挡住什么', gaps === null ? '不知道' : gaps.length ? [...new Set(gaps.flatMap(gap => gap.features.map(feature => featureNames[feature] || feature)))].join('、') : '不影响已开启的功能'));
      tbody.append(row);
    }
    const wrap = element('div', '', 'rule-table-wrap'); wrap.append(table); installSection.append(wrap);
    // Freshness is stated per account, and the reason for it is named: a grant read before a change at GitHub is stale,
    // while a grant that was read without the event table is incomplete — the two need different words.
    for (const installation of installs) if (installation.permissions_checked_at) {
      const read = timestamp(installation.permissions_checked_at);
      if (installation.access_gaps === null)
        installSection.append(element('p', `安装 ${installation.installation_id} 的授权是 ${read} 读到的，但那一次没有读到事件表，缺什么要等事件表回来才能判断；同步一次安装列表再读。`, 'endpoint-warning'));
      else if (installation.permissions_stale)
        installSection.append(element('p', `安装 ${installation.installation_id} 的授权是 ${read} 读到的，之后可能在 GitHub 上改过；到「项目接入」重新同步再读一次。`, 'endpoint-warning'));
    }
    const unread = installs.filter(installation => !installation.permissions_checked_at);
    if (unread.length) installSection.append(element('p', `安装 ${unread.map(installation => installation.installation_id).join('、')} 还没有读到授权，因此上面的「缺什么」不能当成「没有缺口」；同步一次安装列表再读。`, 'endpoint-warning'));
  }
  nodes.push(installSection);
  const endpointSection = element('section', ''); endpointSection.append(element('h3', `Webhook 入口（${(account.endpoints || []).length}）`, 'card-sub'));
  if (!(account.endpoints || []).length) endpointSection.append(element('p', '还没有 Webhook 入口。', 'muted'));
  else {
    const table = element('table', '', 'rule-table'), head = element('tr', ''), thead = document.createElement('thead'), body = document.createElement('tbody'), table_ = table;
    for (const caption of ['路径', '密钥']) head.append(element('th', caption));
    thead.append(head); table_.append(thead, body);
    for (const endpoint of account.endpoints) {
      const row = element('tr', ''), path = element('td', endpoint.webhook_path), secret = element('td', '');
      path.dataset.label = '路径'; secret.dataset.label = '密钥';
      secret.append(endpoint.secret_configured ? badge('已配置', 'success') : badge('未配置', 'danger'));
      row.append(path, secret); body.append(row);
    }
    const wrap = element('div', '', 'rule-table-wrap'); wrap.append(table_); endpointSection.append(wrap);
  }
  nodes.push(endpointSection);

  // A rename goes through the account PATCH; the page repeats the saved name only after the server agreed.
  const rename = element('div', '', 'actions'), nameField = document.createElement('input');
  nameField.value = account.name; nameField.setAttribute('aria-label', '账号名称'); nameField.autocomplete = 'off';
  const saveName = button('保存名称', async () => {
    saveName.disabled = true;
    try { await api('/api/accounts/' + id, 'PATCH', { name: nameField.value.trim() }); await redraw('名称已保存'); }
    catch (err) { await redraw(accountChangeMessage(err), 'view-error'); }
    finally { saveName.disabled = false; }
  });
  rename.append(nameField, saveName); nodes.push(element('h3', '改名', 'card-sub'), rename);

  // A new credential replaces the sealed one; the server validates it, so a wrong key is refused in words.
  const rotate = element('div', '', 'actions'), credentialField = document.createElement(isApp ? 'textarea' : 'input');
  credentialField.setAttribute('aria-label', isApp ? '新私钥（PEM）' : '新 Token');
  credentialField.setAttribute('autocomplete', 'new-password'); credentialField.spellcheck = false;
  if (!isApp) credentialField.type = 'password';
  const saveCredential = button('保存凭据', async () => {
    // The server ignores an empty credential and answers 200 with the account unchanged, so an empty field never reaches
    // it: saying "saved" there would claim a rotation that did not happen.
    const value = credentialField.value.trim();
    if (!value) { await redraw(isApp ? '先粘贴 App 的私钥（PEM），再保存；留空不会替换现在的私钥。' : '先粘贴新的 Token，再保存；留空不会替换现在的 Token。', 'view-error'); return; }
    saveCredential.disabled = true;
    try { await api('/api/accounts/' + id, 'PATCH', isApp ? { private_key: value } : { token: value }); await redraw('凭据已保存：之后的请求使用新凭据。'); }
    catch (err) { await redraw(accountChangeMessage(err), 'view-error'); }
    finally { saveCredential.disabled = false; }
  });
  rotate.append(credentialField, saveCredential); nodes.push(element('h3', '轮换凭据', 'card-sub'), rotate);

  // Removal is confirmed in the console's own dialog, which keeps the server's refusal in place so it can be retried.
  const remove = element('div', '', 'actions'), deleteAccount = button('删除账号', async () => {
    deleteAccount.disabled = true;
    try {
      const removed = await confirmDialog({ title: `删除账号 ${account.name}？`, danger: true, action: '删除',
        body: ['只从本控制台删除这个账号；GitHub 上的 App 安装和仓库不会被改动。',
          '账号的 Webhook 入口、安装列表和封存的凭据一起删除；项目还登记在这个账号下、或该 App 正用于 GitHub 登录认证时，服务端会拒绝。'],
        run: async () => { try { await api('/api/accounts/' + id, 'DELETE', { confirm: true }); } catch (err) { throw new Error(accountChangeMessage(err)); } } });
      if (removed) location.hash = '#/settings/github';
    } finally { deleteAccount.disabled = false; }
  }, 'danger');
  remove.append(deleteAccount); nodes.push(remove);
  return nodes;
}
