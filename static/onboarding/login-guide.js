// Login supports two modes: reusing an existing platform-shared GitHub App or one of the registered independent OAuth Apps.
function githubLoginGuide(saved, controls) {
  const steps = element('ol', '', 'login-guide');
  const step = (title, ...nodes) => {
    const item = element('li', '');
    item.append(element('strong', title), ...nodes);
    steps.append(item);
  };
  step(t('github_login.guide.create_title'),
    link('https://github.com/settings/applications/new', t('github_login.guide.create_link')),
    note(t('github_login.guide.create_where')),
    note(t('github_login.guide.create_fields')),
    facts([['Homepage URL', saved.origin || location.origin]]),
    element('code', saved.callback_url, 'github-login-callback'),
    note(t('github_login.guide.create_scope')));
  step(t('github_login.guide.pick_title'),
    link('https://github.com/settings/developers', t('github_login.guide.pick_link')),
    note(t('github_login.guide.pick_note')),
    controls.oauthApps,
    note(t('github_login.guide.secret_note')));
  step(t('github_login.guide.save_title'),
    controls.enabled,
    note(t('github_login.guide.save_note')),
    controls.revoke);
  return steps;
}

function githubAppLoginGuide(saved, availableApps, selectedApp, secretReady, controls, inSettings = false) {
  const steps = element('ol', '', 'login-guide');
  const step = (title, ...nodes) => {
    const item = element('li', '');
    item.append(element('strong', title), ...nodes);
    steps.append(item);
  };

  const selectNodes = [
    note(t('github_login.app_guide.only_shared')),
  ];
  if (!availableApps.length) {
    // The settings page reaches the wizard step by its address; the wizard moves to it in place.
    const goStep2 = inSettings
      ? settingsLink('#/settings/onboarding/1', t('github_login.app_guide.go_step2_settings'))
      : button(t('github_login.app_guide.go_step2_wizard'), () => wizardNext(1), 'quiet');
    selectNodes.push(
      element('p', t('github_login.app_guide.none'), 'endpoint-warning'),
      goStep2,
    );
  } else {
    selectNodes.push(controls.account);
    if (selectedApp) {
      const appFacts = [
        [t('github_login.app_guide.fact_name'), selectedApp.name],
        ['App ID', selectedApp.app_id],
        ...(selectedApp.app_slug ? [['Slug', selectedApp.app_slug]] : []),
        [t('github_login.app_guide.fact_oauth'), t(selectedApp.oauth_client_id && selectedApp.oauth_secret_configured
          ? 'github_login.app_guide.oauth_manifest'
          : selectedApp.oauth_client_id
            ? 'github_login.app_guide.oauth_need_secret'
            : 'github_login.app_guide.oauth_manual')],
      ];
      selectNodes.push(facts(appFacts));
      if (!selectedApp.credentials_configured) {
        selectNodes.push(element('p', t('github_login.app_guide.revoked'), 'endpoint-warning'));
      }
      selectNodes.push(selectedApp.settings_url
        ? link(selectedApp.settings_url, t('github_login.app_guide.open_settings'))
        : link('https://github.com/settings/apps', t('github_login.app_guide.open_apps')));
    }
  }
  step(t('github_login.app_guide.pick_title'), ...selectNodes);

  step(t('github_login.app_guide.callback_title'),
    note(t('github_login.app_guide.callback_where')),
    facts([['Homepage URL', saved.origin || location.origin]]),
    element('code', saved.callback_url, 'github-login-callback'),
    note(t('github_login.app_guide.callback_note')));

  const credentialNodes = [];
  if (selectedApp?.oauth_client_id) {
    credentialNodes.push(note(t('github_login.app_guide.client_auto')));
  } else {
    credentialNodes.push(note(t('github_login.app_guide.client_manual')));
  }
  credentialNodes.push(controls.client);
  credentialNodes.push(note(t(secretReady ? 'github_login.app_guide.secret_ready' : 'github_login.app_guide.secret_missing')));
  credentialNodes.push(controls.secret);
  credentialNodes.push(note(t('github_login.app_guide.secret_scope')));
  step(t('github_login.app_guide.credentials_title'), ...credentialNodes);

  step(t('github_login.guide.save_title'),
    controls.enabled,
    note(t('github_login.app_guide.save_note')),
    controls.revoke);

  return steps;
}
