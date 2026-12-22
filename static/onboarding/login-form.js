// The GitHub login editor. The wizard's third step and System Settings → GitHub 接入 draw this same form, so the two never
// write the configuration differently. `saved` is the github_login view of /api/onboarding; `app` is the wizard's
// repository App (its webhook URL, and the App GitHub App mode offers first).
// options.context: 'wizard' (default) or 'settings'.
// options.onSaved(view, payload, message): after the login configuration was saved; the wizard redraws the console.
// options.onChanged(view): after the list of registered OAuth Apps changed, with the view the server returned.
const githubLoginOAuthErrors = {
  github_login_oauth_app_exists: 'github_login.error.oauth_app_exists',
  github_login_oauth_app_in_use: 'github_login.error.oauth_app_in_use',
  github_login_oauth_app_not_found: 'github_login.error.oauth_app_not_found',
  github_login_oauth_app_limit: 'github_login.error.oauth_app_limit',
  invalid_github_login_oauth_app_name: 'github_login.error.oauth_app_name',
  github_login_oauth_app_required: 'github_login.error.oauth_app_required',
  invalid_github_client_id: 'github_login.error.client_id_invalid',
  github_client_id_required: 'github_login.error.client_id_required',
  github_login_secret_required: 'github_login.error.secret_required',
  invalid_github_client_secret: 'github_login.error.secret_invalid',
  invalid_github_login_oauth_app: 'github_login.error.nothing_to_save',
};
const githubLoginErrorCode = err => err?.code || String(err?.message || '').replace(/^\d+\s*·\s*/, '');

function githubLoginForm(saved, app, options = {}) {
  const inSettings = options.context === 'settings';
  let view = saved || {
    enabled: false,
    client_id: '',
    secret_configured: false,
    origin: location.origin,
    callback_url: location.origin + '/auth/github/callback',
    application_type: 'oauth_app',
    account_id: null,
    account: null,
    available_apps: [],
    oauth_app_id: null,
    oauth_apps: [],
    legacy_unlinked: false,
    migration_required: false,
    source: 'empty',
  };
  const availableApps = Array.isArray(view.available_apps) ? view.available_apps : [];
  const legacyUnlinked = Boolean(view.legacy_unlinked || view.migration_required);
  const savedIsLinkedApp = view.application_type === 'github_app' && Boolean(view.account_id);
  const initialMode = savedIsLinkedApp
    ? 'github_app'
    : view.source === 'deployment' && view.application_type === 'github_app' && availableApps.length
      ? 'github_app'
      : 'oauth_app';

  const pickInitialAppId = () => {
    if (view.account_id && availableApps.some(item => item.id === view.account_id)) return view.account_id;
    if (app?.account_id && availableApps.some(item => item.id === app.account_id)) return app.account_id;
    const ready = availableApps.find(item => item.credentials_configured);
    return (ready || availableApps[0])?.id || '';
  };

  let mode = initialMode;
  let selectedAccountId = pickInitialAppId();
  const manualAppDraftClientIds = new Map();
  if (savedIsLinkedApp && view.client_id) {
    manualAppDraftClientIds.set(view.account_id, view.client_id);
  }

  const findSelectedApp = () => availableApps.find(item => item.id === selectedAccountId) || null;
  const appSecretReady = selected => {
    if (!selected) return false;
    if (savedIsLinkedApp && view.account_id === selected.id) return Boolean(view.secret_configured);
    return Boolean(selected.oauth_secret_configured);
  };

  // GitHub App mode pastes the selected App's OAuth credentials here; OAuth App mode keeps them in the registered list.
  const client = input('client_id', '', { maxLength: 200, autocomplete: 'off' });
  const secret = input('client_secret', '', { type: 'password', autocomplete: 'new-password', maxLength: 32768 });
  const enabled = checkbox('enabled', !!view.enabled, t('github_login.enable'));
  const revoke = checkbox('revoke_secret', false, t('github_login.revoke'));
  const loginEnabled = enabled.querySelector('input');
  const revokeBox = revoke.querySelector('input');

  const accountSelect = document.createElement('select');
  accountSelect.name = 'account_id';
  accountSelect.dataset.testid = 'github-login-app-select';
  for (const item of availableApps) {
    const statusTag = !item.credentials_configured
      ? t('github_login.app_tag.revoked')
      : item.oauth_client_id && item.oauth_secret_configured
        ? t('github_login.app_tag.ready')
        : item.oauth_client_id
          ? t('github_login.app_tag.need_secret')
          : t('github_login.app_tag.need_oauth');
    const slugPart = item.app_slug ? ` (${item.app_slug})` : '';
    accountSelect.add(new Option(`${item.name}${slugPart} · App ID ${item.app_id}${statusTag}`, item.id));
  }
  if (selectedAccountId) accountSelect.value = selectedAccountId;

  const clientWrap = field('Client ID', client);
  const secretWrap = field(t('github_login.client_secret_field'), secret);
  const accountWrap = field(t('github_login.work_app_field'), accountSelect);

  // The registered login-only OAuth Apps: choose one for the login, or add, rename, re-key and delete them. Their
  // editors sit inside the login form, so their inputs carry no name and Enter runs the editor's own button.
  const oauthApps = () => (Array.isArray(view.oauth_apps) ? view.oauth_apps : []);
  // A login on an OAuth App outside the list (one the deployment's environment supplies) stays on it until a listed App
  // is chosen explicitly: the select starts on that App, and saving without a choice keeps it.
  const unlistedClientId = () => (view.application_type === 'oauth_app' && !view.oauth_app_id && view.client_id) || '';
  let selectedOAuthAppId = view.oauth_app_id || (unlistedClientId() ? '' : oauthApps()[0]?.id || '');
  const findOAuthApp = () => oauthApps().find(item => item.id === selectedOAuthAppId) || null;
  const oauthSelect = document.createElement('select');
  oauthSelect.dataset.testid = 'github-login-oauth-app-select';
  const oauthSelectWrap = field(t('github_login.oauth_select_field'), oauthSelect);
  const oauthPanel = element('div', '', 'login-oauth-apps');
  let oauthEditor = null;
  const oauthAppLabel = item => {
    const usage = item.selected ? t(view.enabled ? 'github_login.oauth_usage_active' : 'github_login.oauth_usage_selected') : '';
    return `${item.name === item.client_id ? item.name : `${item.name} · ${item.client_id}`}${item.secret_configured ? '' : t('github_login.oauth_no_secret')}${usage}`;
  };
  const changed = next => { view = next; options.onChanged?.(next); };
  const oauthError = err => {
    const key = githubLoginOAuthErrors[githubLoginErrorCode(err)];
    return key ? t(key) : readErrorText(err);
  };

  const oauthEditorGroup = (kind, label, fields, caption, run) => {
    const group = element('div', '', 'login-oauth-editor'), error = element('p', '', 'view-error'), actions = element('div', '', 'actions');
    group.dataset.editor = kind;
    group.setAttribute('role', 'group');
    group.setAttribute('aria-label', label);
    error.setAttribute('role', 'alert');
    const primary = button(caption, async () => {
      error.textContent = '';
      primary.disabled = true;
      try { await run(error); } catch (err) { error.textContent = oauthError(err); } finally { primary.disabled = false; }
    }, '');
    actions.append(primary, button(t('github_login.cancel'), () => { oauthEditor = null; drawOAuthPanel(); }));
    group.addEventListener('keydown', event => {
      if (event.key === 'Enter' && event.target?.tagName === 'INPUT') { event.preventDefault(); primary.click(); }
    });
    group.append(element('strong', label), ...fields, error, actions);
    return group;
  };
  const openOAuthAdd = () => {
    const name = input('', '', { maxLength: 100, autocomplete: 'off', placeholder: t('github_login.add.name_placeholder') });
    const id = input('', '', { maxLength: 200, autocomplete: 'off', placeholder: t('github_login.add.id_placeholder') });
    const key = input('', '', { type: 'password', autocomplete: 'new-password', maxLength: 32768, placeholder: t('github_login.add.secret_placeholder') });
    oauthEditor = oauthEditorGroup('add', t('github_login.add.title'), [
      note(t('github_login.add.note')),
      field(t('github_login.add.name_field'), name), field(t('github_login.add.id_field'), id), field(t('github_login.add.secret_field'), key),
    ], t('github_login.add.submit'), async error => {
      if (!name.value.trim() || !id.value.trim() || !key.value.trim()) { error.textContent = t('github_login.add.all_required'); return; }
      const result = await api('/api/onboarding/github-login/oauth-apps', 'POST', { name: name.value, client_id: id.value, client_secret: key.value });
      key.value = '';
      changed(result.github_login);
      selectedOAuthAppId = result.oauth_app_id;
      oauthEditor = null;
      drawOAuthPanel(t('github_login.add.done', { name: name.value.trim() }));
    });
    drawOAuthPanel();
    name.focus();
  };
  const openOAuthEdit = selected => {
    const name = input('', selected.name, { maxLength: 100, autocomplete: 'off' });
    const key = input('', '', { type: 'password', autocomplete: 'new-password', maxLength: 32768, placeholder: t('github_login.edit.secret_placeholder') });
    oauthEditor = oauthEditorGroup('edit', t('github_login.edit.title', { name: selected.name }), [
      field(t('github_login.add.name_field'), name), field(t('github_login.edit.secret_field'), key),
      note(t('github_login.edit.note')),
    ], t('github_login.edit.submit'), async error => {
      const body = {
        ...(name.value.trim() && name.value.trim() !== selected.name ? { name: name.value } : {}),
        ...(key.value.trim() ? { client_secret: key.value } : {}),
      };
      if (!Object.keys(body).length) { error.textContent = t('github_login.error.nothing_to_save'); return; }
      const result = await api('/api/onboarding/github-login/oauth-apps/' + encodeURIComponent(selected.id), 'PATCH', body);
      key.value = '';
      changed(result.github_login);
      oauthEditor = null;
      drawOAuthPanel(t('github_login.edit.done', { name: findOAuthApp()?.name || selected.name }));
    });
    drawOAuthPanel();
    name.focus();
  };
  const deleteOAuthApp = async selected => {
    if (!await askConfirm({
      title: t('github_login.delete.title', { name: selected.name }),
      body: [t('github_login.delete.body_saved'), t('github_login.delete.body_github')],
      action: t('github_login.delete.button'),
      danger: true,
    })) return;
    try {
      changed((await api('/api/onboarding/github-login/oauth-apps/' + encodeURIComponent(selected.id), 'DELETE', {})).github_login);
      if (selectedOAuthAppId === selected.id) selectedOAuthAppId = '';
      oauthEditor = null;
      drawOAuthPanel(t('github_login.delete.done', { name: selected.name }));
    } catch (err) { drawOAuthPanel('', oauthError(err)); }
  };

  const drawOAuthPanel = (flash = '', failure = '') => {
    const apps = oauthApps();
    const unlisted = unlistedClientId();
    if (!apps.some(item => item.id === selectedOAuthAppId)) selectedOAuthAppId = unlisted ? '' : apps[0]?.id || '';
    oauthSelect.replaceChildren(
      ...(unlisted ? [new Option(t('github_login.oauth_current_unlisted', { client_id: unlisted }), '')] : []),
      ...apps.map(item => new Option(oauthAppLabel(item), item.id)),
    );
    oauthSelect.value = selectedOAuthAppId;
    const nodes = [apps.length ? oauthSelectWrap : note(t('github_login.oauth_empty'))];
    const selected = findOAuthApp();
    const actions = element('div', '', 'actions login-oauth-actions');
    const add = button(t('github_login.add.title'), openOAuthAdd);
    add.dataset.testid = 'github-login-oauth-add';
    actions.append(add);
    if (selected) {
      const stamp = (at, by) => [timeText(at), by].filter(Boolean).join(' · ');
      nodes.push(facts([
        ['Client ID', selected.client_id],
        ['Client secret', t(selected.secret_configured ? 'github_login.fact.secret_saved' : 'github_login.fact.secret_missing')],
        [t('github_login.fact.usage'), t(selected.selected ? (view.enabled ? 'github_login.fact.usage_active' : 'github_login.fact.usage_selected') : 'github_login.fact.usage_none')],
        [t('github_login.fact.added'), stamp(selected.created_at, selected.created_by_name)],
        [t('github_login.fact.updated'), stamp(selected.updated_at, selected.updated_by_name)],
      ]));
      const edit = button(t('github_login.edit.button'), () => openOAuthEdit(selected));
      edit.dataset.testid = 'github-login-oauth-edit';
      const remove = button(t('github_login.delete.button'), () => deleteOAuthApp(selected), 'quiet destructive');
      remove.dataset.testid = 'github-login-oauth-delete';
      // The server refuses it too (github_login_oauth_app_in_use); the button says so before anyone asks.
      const inUse = selected.selected && view.enabled;
      remove.disabled = inUse;
      if (inUse) remove.title = t('github_login.delete.in_use');
      actions.append(edit, remove);
    }
    nodes.push(actions);
    if (oauthEditor) nodes.push(oauthEditor);
    if (flash || failure) {
      const line = element('p', flash || failure, flash ? 'view-success' : 'view-error');
      line.setAttribute('role', flash ? 'status' : 'alert');
      nodes.push(line);
    }
    oauthPanel.replaceChildren(...nodes);
  };
  oauthSelect.addEventListener('change', () => {
    selectedOAuthAppId = oauthSelect.value;
    revokeBox.checked = false;
    // An open rename belongs to the App it was opened for.
    if (oauthEditor?.dataset.editor === 'edit') oauthEditor = null;
    drawOAuthPanel();
  });

  const modeFieldset = element('fieldset', '', 'login-mode-fieldset');
  const modeLegend = element('legend', t('github_login.mode_legend'), 'login-mode-legend');
  const modeChoices = element('div', '', 'choices login-mode-choices');
  const buildChoice = (value, title, description, testid) => {
    const label = element('label', '', 'choice login-mode-choice');
    const radio = input('application_type', value, { type: 'radio', checked: mode === value });
    radio.dataset.testid = testid;
    const copy = element('span', '', 'login-mode-copy');
    copy.append(element('strong', title), element('span', description, 'muted'));
    label.append(radio, copy);
    return { label, radio };
  };
  const oauthChoice = buildChoice(
    'oauth_app',
    t('github_login.mode.oauth_title'),
    t('github_login.mode.oauth_desc'),
    'github-login-mode-oauth-app',
  );
  const githubAppChoice = buildChoice(
    'github_app',
    t('github_login.mode.app_title'),
    t('github_login.mode.app_desc'),
    'github-login-mode-github-app',
  );
  modeChoices.append(oauthChoice.label, githubAppChoice.label);
  modeFieldset.append(modeLegend, modeChoices);

  const guideHost = element('div', '', 'login-guide-host');
  const addressesHost = element('div', '', 'login-addresses-host');

  const requireClient = () => {
    const selected = findSelectedApp();
    client.required = mode === 'github_app' && loginEnabled.checked && Boolean(selected) && !selected.oauth_client_id;
  };

  const syncControls = () => {
    if (mode === 'oauth_app') {
      drawOAuthPanel();
      guideHost.replaceChildren(githubLoginGuide(view, { oauthApps: oauthPanel, enabled, revoke }));
    } else {
      const selected = findSelectedApp();
      const readySecret = appSecretReady(selected);
      if (selected?.oauth_client_id) {
        client.value = selected.oauth_client_id;
        client.readOnly = true;
        client.placeholder = '';
      } else {
        client.readOnly = false;
        client.value = selected ? (manualAppDraftClientIds.get(selected.id) || '') : '';
        client.placeholder = t('github_login.app_client_placeholder');
      }
      secret.placeholder = t(readySecret ? 'github_login.app_secret_saved_placeholder' : 'github_login.app_secret_placeholder');
      guideHost.replaceChildren(githubAppLoginGuide(view, availableApps, selected, readySecret, {
        account: accountWrap,
        client: clientWrap,
        secret: secretWrap,
        enabled,
        revoke,
      }, inSettings));
    }
    addressesHost.replaceChildren(wizardDetails(t('github_login.addresses_title'), ...githubAddresses(view, app, mode)));
    requireClient();
  };

  client.addEventListener('input', () => {
    if (mode === 'github_app' && selectedAccountId && !findSelectedApp()?.oauth_client_id) {
      manualAppDraftClientIds.set(selectedAccountId, client.value);
    }
  });
  loginEnabled.addEventListener('change', requireClient);
  revokeBox.addEventListener('change', e => {
    if (e.target.checked) loginEnabled.checked = false;
    requireClient();
  });

  const switchMode = nextMode => {
    if (mode === nextMode) return;
    mode = nextMode;
    secret.value = '';
    revokeBox.checked = false;
    if (mode === 'github_app' && !selectedAccountId && availableApps.length) {
      selectedAccountId = pickInitialAppId();
      accountSelect.value = selectedAccountId;
    }
    syncControls();
  };
  oauthChoice.radio.addEventListener('change', () => { if (oauthChoice.radio.checked) switchMode('oauth_app'); });
  githubAppChoice.radio.addEventListener('change', () => { if (githubAppChoice.radio.checked) switchMode('github_app'); });
  accountSelect.addEventListener('change', () => {
    selectedAccountId = accountSelect.value;
    secret.value = '';
    revokeBox.checked = false;
    syncControls();
  });

  syncControls();

  const notices = [];
  if (legacyUnlinked) {
    notices.push(element('p', t('github_login.notice.legacy'), 'endpoint-warning'));
  }
  if (view.source === 'deployment' && view.application_type === 'oauth_app' && view.client_id) {
    notices.push(element('p', t('github_login.notice.deployment', { client_id: view.client_id }), 'endpoint-warning'));
  }
  if (view.previous_callback_url) {
    const target = t(view.application_type === 'github_app' ? 'github_login.notice.target_app' : 'github_login.notice.target_oauth');
    notices.push(element('p', t('github_login.notice.callback_moved', { from: view.previous_callback_url, to: view.callback_url, target }), 'endpoint-warning'));
  }
  if (view.origin_source === 'local') {
    notices.push(element('p', t(inSettings ? 'github_login.notice.local_settings' : 'github_login.notice.local_wizard'), 'endpoint-warning'));
  }

  const save = async () => {
    const clear = revokeBox.checked;
    const enableLogin = loginEnabled.checked && !clear;
    const payload = mode === 'github_app'
      ? { application_type: mode, enabled: enableLogin, account_id: selectedAccountId || null, client_id: client.value, client_secret: clear ? '' : secret.value, revoke_secret: clear }
      : { application_type: mode, enabled: enableLogin, oauth_app_id: selectedOAuthAppId || null, revoke_secret: clear };
    let result;
    try {
      result = await api('/api/onboarding/github-login', 'PUT', payload);
    } catch (err) {
      const code = githubLoginErrorCode(err);
      const keys = {
        github_client_id_required: mode === 'github_app' ? 'github_login.save.app_client_required' : 'github_login.save.oauth_required',
        github_login_secret_required: mode === 'github_app' ? 'github_login.save.app_secret_required' : 'github_login.save.oauth_secret_required',
        github_login_oauth_app_required: 'github_login.save.oauth_app_required',
        github_login_oauth_app_not_found: 'github_login.save.oauth_not_found',
        github_login_account_required: 'github_login.save.account_required',
        github_app_not_found: 'github_login.save.app_not_found',
        org_scoped_app_not_allowed: 'github_login.save.org_scoped',
        github_credentials_missing: 'github_login.save.credentials_missing',
        github_login_client_id_mismatch: 'github_login.save.client_id_mismatch',
        github_login_github_app_client_id_invalid: 'github_login.save.github_app_client_id_invalid',
        github_login_https_required: inSettings ? 'github_login.save.https_settings' : 'github_login.save.https_wizard',
        invalid_admin_origin: 'github_login.save.admin_origin',
        invalid_github_client_id: 'github_login.error.client_id_invalid',
        conflicting_credentials: 'github_login.save.conflicting',
      };
      throw new Error(keys[code] ? t(keys[code]) : readErrorText(err));
    }
    secret.value = '';
    const enabledMessage = mode === 'github_app'
      ? t('github_login.save.enabled_app', { name: findSelectedApp()?.name || client.value })
      : t('github_login.save.enabled_oauth', { name: findOAuthApp()?.name || unlistedClientId() });
    const message = payload.enabled ? enabledMessage : t('github_login.save.disabled');
    if (options.onSaved) await options.onSaved(result.github_login, payload, message);
    else { await start(); notice('message', message); }
  };

  const form = element('form', '', 'project-form'), formError = element('p', '', 'view-error'), submit = element('button', t('github_login.submit'));
  formError.setAttribute('role', 'alert');
  submit.type = 'submit';
  form.append(
    note(t(inSettings ? 'github_login.intro_settings' : 'github_login.intro_wizard')),
    ...notices,
    modeFieldset,
    guideHost,
    note(t(inSettings ? 'github_login.persist_settings' : 'github_login.persist_wizard')),
    note(t('github_login.first_signin')),
    formError,
    submit,
  );
  form.addEventListener('submit', async event => {
    event.preventDefault();
    submit.disabled = true;
    formError.textContent = '';
    try { await save(); } catch (err) { formError.textContent = readErrorText(err); } finally { submit.disabled = false; }
  });

  const docLinks = element('div', '', 'login-doc-links');
  docLinks.append(
    githubLinkElement(t('github_login.doc_oauth'), 'https://docs.github.com/en/apps/oauth-apps/building-oauth-apps/creating-an-oauth-app'),
    ' · ',
    githubLinkElement(t('github_login.doc_app_token'), 'https://docs.github.com/en/apps/creating-github-apps/authenticating-with-a-github-app/generating-a-user-access-token-for-a-github-app'),
  );
  // The wizard shows it as a card of the step; the settings page already gives it one (static/settings/github-connections.js).
  const section = inSettings ? element('div', '', 'github-login-settings') : card(t('github_login.card_title'));
  section.append(form, addressesHost, docLinks);
  return section;
}
