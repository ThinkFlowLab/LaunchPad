// The pages drawn into the shared panel of #workspace: usage, personal settings, storage and system settings.
async function render() {
  // Console pages draw themselves (shell.js). A stale route must not open one of these panels over them (#365).
  if (consoleTabs.includes(tab)) return;
  const request = ++renderVersion, isIdentity = tab === 'identity' || tab === 'preferences';
  const identityTitle = /^#\/identity\/agent-tokens(?:$|\?|\/)/.test(location.hash) ? t('nav.agent_tokens')
    : /^#\/(?:me|identity)\/skills(?:$|\?|\/)/.test(location.hash) ? t('nav.personal_skills')
    : /^#\/(?:me|identity)\/delegates(?:$|\?|\/)/.test(location.hash) ? t('nav.personal_delegates')
    : /^#\/identity\/profile(?:$|\?|\/)/.test(location.hash) ? t('profile.title')
    : /^#\/identity\/memory(?:$|\?|\/)/.test(location.hash) ? t('nav.personal_memory')
    : /^#\/identity\/feishu(?:$|\?|\/)/.test(location.hash) ? t('nav.feishu') : t('identity.title');
  const settingsTitle = tab === 'settings' && typeof settingsPageTitle === 'function' ? settingsPageTitle() : null;
  $('page-title').textContent = isIdentity ? identityTitle : tab === 'storage' ? t('nav.storage') : settingsTitle || titles[tab];
  const activeNavTab = isIdentity ? 'preferences' : tab;
  document.querySelectorAll('[data-tab]').forEach(el => el.setAttribute('aria-current', el.dataset.tab === activeNavTab ? 'page' : 'false'));
  $('costs-panel').hidden = tab !== 'costs'; $('settings-panel').hidden = tab !== 'settings'; $('storage-panel').hidden = tab !== 'storage'; $('identity-panel').hidden = !isIdentity;
  $('count').textContent = t('chrome.loading');
  if (tab === 'costs') await renderCosts(request);
  else if (isIdentity) await renderIdentity();
  else if (tab === 'storage') await renderPersonalStorage(request);
  else if (tab === 'settings') await renderSettings(request);
}
