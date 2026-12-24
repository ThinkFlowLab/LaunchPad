function renderSettingsCategories(nav, activeNav) {
  const groups = visibleSettingsGroups();
  nav.replaceChildren();
  for (const [groupTitle, items] of groups) {
    if (groups.length > 1) nav.append(element('p', groupTitle, 'console-nav-label'));
    for (const [key, caption] of items) {
      const item = element('a', caption); item.href = '#/settings/' + key;
      item.dataset.testid = `settings-nav-${key}`;
      if (key === activeNav) item.setAttribute('aria-current', 'page');
      nav.append(item);
    }
  }
}

async function renderSettings(request) {
  const address = settingsRoute(), section = address.section, activeNav = section === 'onboarding' ? 'access' : section;
  const nav = element('nav', '', 'project-nav'), content = element('div', '', 'project-content'), body = element('div', '', 'project-body settings-body');
  nav.setAttribute('aria-label', t('nav.settings_categories'));
  nav.dataset.testid = 'settings-nav';
  renderSettingsCategories(nav, activeNav);

  const forbiddenDetail = !isSuperAdminUser() && (
    (section === 'github' && ['accounts', 'installations'].includes(address.subtab))
    || (section === 'organizations' && address.subtab === 'users')
    || (section === 'feishu' && address.subtab === 'conversations')
  );
  // While background GitHub permission verification is in progress, allow org/repo app pages to ask their own server endpoints.
  const verifyingOrgApps = Boolean(me?.github_verification) && (section === 'feishu' || (section === 'github' && address.subtab === 'org-apps'));
  const hadAccess = canAccessSettingsSection(section);
  if ((!hadAccess && !verifyingOrgApps) || forbiddenDetail) {
    $('count').textContent = '';
    const box = consoleState('无权访问此系统设置', '当前账号没有管理该系统设置项的权限。你可以切换到左侧可用的系统设置分类，或返回项目列表。', { tone: 'error' });
    box.dataset.testid = 'settings-forbidden';
    const actions = element('div', '', 'actions console-state-actions');
    const firstAllowed = visibleSettingsSections()[0]?.[0];
    if (firstAllowed) {
      const goAllowed = element('a', '前往可用系统设置', 'button-link btn-primary');
      goAllowed.href = '#/settings/' + firstAllowed;
      actions.append(goAllowed);
    }
    const backProjects = element('a', '返回项目列表', 'button-link btn-secondary');
    backProjects.href = '#/projects';
    actions.append(backProjects);
    box.append(actions);
    content.append(box);
    body.append(nav, content);
    $('settings-panel').replaceChildren(body);
    if (typeof syncConsoleShell === 'function') syncConsoleShell();
    return;
  }

  const showSubtabs = Object.hasOwn(settingsSubTabDefs, section) && (!address.id || (section === 'feishu' && address.subtab === 'conversations'));
  const subtabs = showSubtabs ? settingsSubTabs(section, address.subtab) : null;
  // The categories are drawn at once; the chosen category's cards follow when their data arrives.
  $('count').textContent = '';
  content.append(...(subtabs ? [subtabs] : []), element('p', '正在加载…', 'muted'));
  body.append(nav, content);
  $('settings-panel').replaceChildren(body);
  if (typeof syncConsoleShell === 'function') syncConsoleShell();
  if (isSuperAdminUser() && typeof refreshFeedbackNavBadge === 'function' && section !== 'feedback') {
    void refreshFeedbackNavBadge(request);
  }
  // The hash may only choose among declared sections: never reach the prototype chain.
  const handler = Object.hasOwn(settingsCards, section) ? settingsCards[section] : settingsCards.access;
  if (typeof handler !== 'function') return;
  let cards;
  try { cards = await handler(request, address.id, address.subtab); }
  catch (err) {
    // #976: a refused read stops on the shared error card with retry instead of leaving 正在加载… forever.
    if (request !== renderVersion) return;
    const caption = settingsErrorCaption(address);
    $('count').textContent = '读取失败';
    content.replaceChildren(...(subtabs ? [subtabs] : []), consoleState(caption + '读取失败', readErrorText(err) + '。这不是空结果，当前无法判断这里是否有数据。', { tone: 'error', retry: () => route() }));
    return;
  }
  if (request !== renderVersion) return;
  content.replaceChildren(...(subtabs ? [subtabs] : []), ...cards);
  // The organization Apps read can confirm access before session verification finishes. The shell has
  // already moved this nav into the sidebar and derives the mobile picker from its links.
  if (!hadAccess && canAccessSettingsSection(section)) {
    renderSettingsCategories(nav, activeNav);
    if (typeof syncConsoleShell === 'function') syncConsoleShell();
  }
}

// Compatibility fallback when invoked directly (normal navigation redirects #/storage -> #/settings/storage).
async function renderPersonalStorage(request) {
  const panel = $('storage-panel');
  if (!panel) return;
  const content = element('div', '', 'project-content'), body = element('div', '', 'project-body settings-body');
  $('count').textContent = '';
  content.append(element('p', '正在加载…', 'muted'));
  body.append(content);
  panel.replaceChildren(body);
  if (typeof syncConsoleShell === 'function') syncConsoleShell();
  let cards;
  try { cards = await settingsCards.storage(request, null, null, { personal: true }); }
  catch (err) {
    if (request !== renderVersion) return;
    $('count').textContent = '读取失败';
    content.replaceChildren(consoleState('存储读取失败', readErrorText(err) + '。这不是空结果，当前无法判断这里是否有数据。', { tone: 'error', retry: () => route() }));
    return;
  }
  if (request !== renderVersion) return;
  content.replaceChildren(...cards);
}

// #879: a save result is assertive only when it failed. The role and the sentence move together in one synchronous
// update: writing the text first leaves the new sentence under the old role for a rendering step (a reader can miss it),
// and setting the role in a later task has the same gap. No extra aria-live is set — role=alert and role=status already
// carry it, and a second declaration could contradict the role that was just written.
function announceSave(target, text, failed) {
  target.setAttribute('role', failed ? 'alert' : 'status');
  target.textContent = text;
}
