function githubAddresses(saved, app, mode) {
  const origin = saved.origin || location.origin;
  const activeMode = mode || saved.application_type || 'oauth_app';
  const row = (url, where) => {
    const value = element('span', '');
    value.append(element('code', url), element('span', where, 'muted'));
    return value;
  };
  const loginWhere = t(activeMode === 'github_app' ? 'github_login.addr.login_where_app' : 'github_login.addr.login_where_oauth');
  const list = facts([
    [t('github_login.addr.login'), row(saved.callback_url || origin + '/auth/github/callback', loginWhere)],
    [t('github_login.addr.setup'), row(origin + '/onboarding/github/setup', t('github_login.addr.setup_where'))],
    [t('github_login.addr.register'), row('/onboarding/github/callback', t('github_login.addr.register_where'))],
    ['Webhook URL', row(app?.webhook_url || origin + '/hooks/github/<account_id>/<endpoint_id>', t('github_login.addr.webhook_where'))],
  ]);
  list.classList.add('login-addresses');
  return [note(t('github_login.addr.intro')), list];
}
