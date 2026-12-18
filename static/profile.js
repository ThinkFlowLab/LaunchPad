// Personal profile page (#/identity/profile, #78). Lets a person view and edit their explicit presentation and
// quiet-hours preferences, preview how the assistant will address them, and clear their profile. Drafts stay local
// until saved; revisions protect concurrent edits (409 keeps the draft and offers reload or edit-and-retry).
(function () {
  const PROFILE_DEFAULT = {
    language: 'zh-CN', timezone: 'Asia/Shanghai', background: '', detail: 'standard',
    quiet_hours: [], focus_topics: [], repository_ids: [],
  };
  const PROFILE_WEEKDAYS = [1, 2, 3, 4, 5, 6, 7];
  const PROFILE_WEEKDAY_KEYS = { 1: 'profile.weekday.1', 2: 'profile.weekday.2', 3: 'profile.weekday.3', 4: 'profile.weekday.4', 5: 'profile.weekday.5', 6: 'profile.weekday.6', 7: 'profile.weekday.7' };
  let profileState = null;
  let profileGuardInstalled = false;

  function profileClone(value) { return value == null ? value : JSON.parse(JSON.stringify(value)); }
  function profileDefaultAddress() {
    return (typeof me !== 'undefined' && me && (typeof userDisplayName === 'function' ? userDisplayName(me) : (me.display_name || me.username))) || '';
  }
  function profileEmptyDraft() {
    return {
      language: PROFILE_DEFAULT.language, timezone: PROFILE_DEFAULT.timezone,
      address: profileDefaultAddress(), background: '', detail: PROFILE_DEFAULT.detail,
      quiet_hours: [], focus_topics: [], repository_ids: [],
      explicit: { language: false, timezone: false, address: false, background: false, detail: false, quiet_hours: false, focus_topics: false, repository_ids: false },
    };
  }
  function profileFreshState(userId) {
    return {
      ownerId: userId, generation: 0, controller: null, loaded: false, loading: false, saving: false,
      revision: '0', hasProfile: false, stored: {}, unavailable: 0, updatedAt: null,
      draft: profileEmptyDraft(), baseline: null, dirty: false, conflict: null, deleteConfirm: false,
    };
  }
  function profileStateFor() {
    const owner = me ? String(me.id) : '';
    if (!profileState || profileState.ownerId !== owner) {
      if (profileState && profileState.controller) profileState.controller.abort();
      profileState = profileFreshState(owner);
    }
    return profileState;
  }
  function profileDraftFrom(response) {
    const stored = response.profile && typeof response.profile === 'object' ? response.profile : {};
    const effective = response.effective || {};
    const defaultAddress = profileDefaultAddress();
    const draft = {
      language: effective.language || PROFILE_DEFAULT.language,
      timezone: effective.timezone || PROFILE_DEFAULT.timezone,
      address: effective.address != null ? String(effective.address) : defaultAddress,
      background: effective.background != null ? String(effective.background) : '',
      detail: (effective.reporting && effective.reporting.detail) || PROFILE_DEFAULT.detail,
      quiet_hours: profileClone(effective.quiet_hours || []),
      focus_topics: profileClone((effective.focus && effective.focus.topics) || []),
      repository_ids: profileClone((effective.focus && effective.focus.repository_ids) || []),
      explicit: {
        language: stored.language !== undefined,
        timezone: stored.timezone !== undefined,
        address: stored.address !== undefined,
        background: stored.background !== undefined,
        detail: !!(stored.reporting && stored.reporting.detail !== undefined),
        quiet_hours: stored.quiet_hours !== undefined,
        focus_topics: !!(stored.focus && stored.focus.topics !== undefined),
        repository_ids: !!(stored.focus && stored.focus.repository_ids !== undefined),
      },
    };
    return draft;
  }
  function profileApplyResponse(state, response) {
    state.revision = String(response.revision ?? '0');
    state.hasProfile = !!response.has_profile;
    state.updatedAt = response.updated_at || null;
    state.unavailable = Number(response.unavailable_repository_count || 0);
    state.stored = response.profile || {};
    state.draft = profileDraftFrom(response);
    state.baseline = profileClone(state.draft);
    state.dirty = false;
    state.conflict = null;
    state.deleteConfirm = false;
  }
  function profileSame(value, expected) { return JSON.stringify(value) === JSON.stringify(expected); }
  function profilePatch(state) {
    const draft = state.draft, base = state.baseline || draft, patch = {};
    const send = (field, key, value) => {
      const was = base.explicit[field], now = draft.explicit[field];
      if (now && (!was || !profileSame(draft[key], base[key]))) { patch[key] = value; return; }
      if (!now && was) patch[key] = null;
    };
    if (draft.explicit.language || base.explicit.language) {
      if (draft.explicit.language && (!base.explicit.language || draft.language !== base.language)) patch.language = draft.language;
      else if (!draft.explicit.language && base.explicit.language) patch.language = null;
    }
    if (draft.explicit.timezone || base.explicit.timezone) {
      if (draft.explicit.timezone && (!base.explicit.timezone || draft.timezone.trim() !== base.timezone)) patch.timezone = draft.timezone.trim();
      else if (!draft.explicit.timezone && base.explicit.timezone) patch.timezone = null;
    }
    if (draft.explicit.address || base.explicit.address) {
      if (draft.explicit.address && (!base.explicit.address || draft.address !== base.address)) patch.address = draft.address;
      else if (!draft.explicit.address && base.explicit.address) patch.address = null;
    }
    if (draft.explicit.background || base.explicit.background) {
      if (draft.explicit.background && (!base.explicit.background || draft.background !== base.background)) patch.background = draft.background;
      else if (!draft.explicit.background && base.explicit.background) patch.background = null;
    }
    if (draft.explicit.detail || base.explicit.detail) {
      if (draft.explicit.detail && (!base.explicit.detail || draft.detail !== base.detail)) patch.reporting = { detail: draft.detail };
      else if (!draft.explicit.detail && base.explicit.detail) patch.reporting = { detail: null };
    }
    if (draft.explicit.quiet_hours || base.explicit.quiet_hours) {
      if (draft.explicit.quiet_hours && (!base.explicit.quiet_hours || !profileSame(draft.quiet_hours, base.quiet_hours))) patch.quiet_hours = profileClone(draft.quiet_hours);
      else if (!draft.explicit.quiet_hours && base.explicit.quiet_hours) patch.quiet_hours = null;
    }
    const focus = {};
    if (draft.explicit.focus_topics || base.explicit.focus_topics) {
      if (draft.explicit.focus_topics && (!base.explicit.focus_topics || !profileSame(draft.focus_topics, base.focus_topics))) focus.topics = draft.focus_topics.slice();
      else if (!draft.explicit.focus_topics && base.explicit.focus_topics) focus.topics = null;
    }
    if (draft.explicit.repository_ids || base.explicit.repository_ids) {
      if (draft.explicit.repository_ids && (!base.explicit.repository_ids || !profileSame(draft.repository_ids, base.repository_ids))) focus.repository_ids = draft.repository_ids.slice();
      else if (!draft.explicit.repository_ids && base.explicit.repository_ids) focus.repository_ids = null;
    }
    if (Object.keys(focus).length) patch.focus = focus;
    return patch;
  }
  function profileMarkDirty(state) {
    state.dirty = Object.keys(profilePatch(state)).length > 0 || !profileSame(state.draft.quiet_hours, state.baseline ? state.baseline.quiet_hours : []);
  }
  function profileInstallGuards() {
    if (profileGuardInstalled || typeof window === 'undefined') return;
    profileGuardInstalled = true;
    window.addEventListener('beforeunload', event => {
      if (profileState && profileState.dirty) { event.preventDefault(); event.returnValue = ''; }
    });
    document.addEventListener('click', event => {
      const state = profileState;
      if (!state || !state.dirty) return;
      const link = event.target && event.target.closest ? event.target.closest('a[href]') : null;
      if (!link) return;
      const href = link.getAttribute('href') || '';
      if (!href.startsWith('#/') || href === '#/identity/profile') return;
      if (!window.confirm(t('profile.unsaved_confirm'))) { event.preventDefault(); event.stopImmediatePropagation(); }
    }, true);
  }
  function profileLocalMinute(at, timezone) {
    const parts = new Intl.DateTimeFormat('en-US', { timeZone: timezone, weekday: 'short', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(new Date(at));
    const days = { Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6, Sun: 7 };
    let day = 1, hour = 0, minute = 0;
    for (const part of parts) {
      if (part.type === 'weekday') day = days[part.value] || 1;
      else if (part.type === 'hour') hour = Number(part.value) % 24;
      else if (part.type === 'minute') minute = Number(part.value);
    }
    return { day, minute: hour * 60 + minute };
  }
  function profileMinutes(value) { return Number(String(value).slice(0, 2)) * 60 + Number(String(value).slice(3, 5)); }
  function profileQuietAt(at, timezone, windows) {
    if (!windows.length) return false;
    const { day, minute } = profileLocalMinute(at, timezone);
    const previousDay = day === 1 ? 7 : day - 1;
    for (const window of windows) {
      const start = profileMinutes(window.start), end = profileMinutes(window.end), days = window.days || [];
      if (!Number.isFinite(start) || !Number.isFinite(end) || start === end) continue;
      if (start < end) { if (days.includes(day) && minute >= start && minute < end) return true; }
      else if ((days.includes(day) && minute >= start) || (days.includes(previousDay) && minute < end)) return true;
    }
    return false;
  }
  function profilePolicy(draft, now) {
    try {
      const zones = draft.timezone.trim() || PROFILE_DEFAULT.timezone;
      if (profileQuietAt(now, zones, draft.quiet_hours)) {
        for (let at = Math.floor(now / 60000) * 60000 + 60000; at <= now + 8 * 24 * 3600000; at += 60000) {
          if (!profileQuietAt(at, zones, draft.quiet_hours)) return { allowed: false, next: at };
        }
        return { allowed: false, next: null };
      }
      return { allowed: true, next: now };
    } catch { return { allowed: false, next: null, invalid: true }; }
  }
  function profileDayLabel(day) { return t(PROFILE_WEEKDAY_KEYS[day] || 'profile.weekday.1'); }
  function profileWindowText(window) {
    const days = (window.days || []).slice().sort((a, b) => a - b).map(profileDayLabel).join(' ');
    return days + ' ' + window.start + '–' + window.end;
  }
  function profileFormatTime(value) {
    const date = value instanceof Date ? value : new Date(value);
    if (Number.isNaN(date.getTime())) return '';
    try { return date.toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' }); } catch { return date.toISOString(); }
  }

  async function renderProfilePage(panel, current) {
    profileInstallGuards();
    const state = profileStateFor();
    const generation = ++state.generation;
    const owner = String(me.id);
    if (state.controller) state.controller.abort();
    if (!state.loaded) {
      panel.replaceChildren(consoleState(t('profile.loading'), t('profile.loading_detail'), { tone: 'loading' }));
      state.loading = true;
      state.controller = new AbortController();
      try {
        const response = await api('/api/me/profile', 'GET', undefined, { signal: state.controller.signal });
        if (!current() || state.ownerId !== String(me.id) || generation !== state.generation) return;
        profileApplyResponse(state, response);
        state.loaded = true;
      } catch (err) {
        if (!current() || state.ownerId !== String(me.id) || generation !== state.generation) return;
        if (err && err.name === 'AbortError') return;
        panel.replaceChildren(consoleState(t('profile.load_failed'), readErrorText(err), { tone: 'error', retry: () => { state.loaded = false; render().catch(error); } }));
        return;
      } finally { state.loading = false; }
    }
    if (!current() || state.ownerId !== owner || generation !== state.generation) return;
    profileDraw(panel, state, current);
  }

  function profileDraw(panel, state, current) {
    if (state.saving) { state.saving = false; }
    const fragment = document.createDocumentFragment();
    const head = element('section', '', 'profile-page');
    head.dataset.testid = 'profile-page';
    head.append(element('h2', t('profile.title')));
    head.append(element('p', t('profile.intro'), 'muted'));
    fragment.append(head);

    const feedback = element('div', '', 'profile-feedback'); feedback.setAttribute('role', 'status'); feedback.setAttribute('aria-live', 'polite'); feedback.dataset.testid = 'profile-feedback';
    const conflictBox = element('div', '', 'profile-conflict'); conflictBox.dataset.testid = 'profile-conflict'; conflictBox.hidden = true;
    const form = element('form', '', 'profile-form');
    form.dataset.testid = 'profile-form';
    form.noValidate = true;

    function setFeedback(text, tone) {
      feedback.replaceChildren();
      feedback.setAttribute('role', tone === 'error' ? 'alert' : 'status');
      feedback.setAttribute('aria-live', tone === 'error' ? 'assertive' : 'polite');
      if (text) feedback.append(element('span', text, tone === 'error' ? 'view-error' : 'view-success'));
    }
    function fieldRow(labelText, control, helpText, explicitFlag, resetField) {
      const row = element('div', '', 'profile-field');
      const label = element('label', labelText);
      const controlId = 'profile-' + Math.random().toString(36).slice(2);
      control.id = controlId; label.htmlFor = controlId;
      row.append(label);
      control.dataset.explicit = explicitFlag ? 'true' : 'false';
      row.append(control);
      const meta = element('div', '', 'profile-field-meta');
      if (explicitFlag) meta.append(element('span', t('profile.custom'), 'status status-info'));
      else meta.append(element('span', t('profile.default'), 'status'));
      if (resetField) {
        const reset = element('button', t('profile.reset_default'), 'btn-text');
        reset.type = 'button'; reset.dataset.testid = 'profile-reset-' + resetField;
        reset.addEventListener('click', () => {
          state.draft.explicit[resetField] = false;
          if (resetField === 'language') state.draft.language = PROFILE_DEFAULT.language;
          else if (resetField === 'timezone') state.draft.timezone = PROFILE_DEFAULT.timezone;
          else if (resetField === 'address') state.draft.address = profileDefaultAddress();
          else if (resetField === 'background') state.draft.background = '';
          else if (resetField === 'detail') state.draft.detail = PROFILE_DEFAULT.detail;
          else if (resetField === 'focus_topics') state.draft.focus_topics = [];
          else if (resetField === 'repository_ids') state.draft.repository_ids = [];
          profileMarkDirty(state);
          profileRedraw();
        });
        meta.append(reset);
      }
      row.append(meta);
      if (helpText) row.append(element('p', helpText, 'muted'));
      return row;
    }
    function markExplicit(field) {
      state.draft.explicit[field] = true;
      profileMarkDirty(state);
      profileUpdateLive();
    }

    // Language
    const language = element('select', '');
    language.dataset.testid = 'profile-language';
    for (const [value, key] of [['zh-CN', 'profile.language.zh'], ['en', 'profile.language.en']]) {
      const option = element('option', t(key)); option.value = value; if (state.draft.language === value) option.selected = true; language.append(option);
    }
    language.addEventListener('change', () => { state.draft.language = language.value; markExplicit('language'); profileRedraw(); });
    form.append(fieldRow(t('profile.language'), language, t('profile.language_help'), state.draft.explicit.language, 'language'));

    // Timezone
    const timezone = element('input'); timezone.type = 'text'; timezone.value = state.draft.timezone; timezone.maxLength = 100; timezone.dataset.testid = 'profile-timezone';
    timezone.addEventListener('input', () => { state.draft.timezone = timezone.value; markExplicit('timezone'); });
    form.append(fieldRow(t('profile.timezone'), timezone, t('profile.timezone_help'), state.draft.explicit.timezone, 'timezone'));

    // Address
    const address = element('input'); address.type = 'text'; address.value = state.draft.address; address.dataset.testid = 'profile-address';
    address.addEventListener('input', () => { state.draft.address = address.value; markExplicit('address'); });
    form.append(fieldRow(t('profile.address'), address, t('profile.address_help'), state.draft.explicit.address, 'address'));

    // Background
    const background = element('textarea'); background.value = state.draft.background; background.rows = 3; background.dataset.testid = 'profile-background';
    background.addEventListener('input', () => { state.draft.background = background.value; markExplicit('background'); });
    form.append(fieldRow(t('profile.background'), background, t('profile.background_help'), state.draft.explicit.background, 'background'));

    // Reporting detail
    const detail = element('select', ''); detail.dataset.testid = 'profile-detail';
    for (const [value, key] of [['concise', 'profile.detail.concise'], ['standard', 'profile.detail.standard'], ['thorough', 'profile.detail.thorough']]) {
      const option = element('option', t(key)); option.value = value; if (state.draft.detail === value) option.selected = true; detail.append(option);
    }
    detail.addEventListener('change', () => { state.draft.detail = detail.value; markExplicit('detail'); profileRedraw(); });
    form.append(fieldRow(t('profile.detail_label'), detail, t('profile.detail_help'), state.draft.explicit.detail, 'detail'));

    // Focus topics
    const topics = element('textarea'); topics.rows = 2; topics.value = state.draft.focus_topics.join('\n'); topics.dataset.testid = 'profile-focus-topics';
    const readTopics = () => topics.value.split(/\n|,/).map(value => value.trim()).filter(Boolean);
    topics.addEventListener('input', () => { state.draft.focus_topics = readTopics(); markExplicit('focus_topics'); });
    form.append(fieldRow(t('profile.focus_topics'), topics, t('profile.focus_topics_help'), state.draft.explicit.focus_topics, 'focus_topics'));

    // Focus repositories
    const repoField = element('div', '', 'profile-field');
    repoField.append(element('span', t('profile.focus_repos')));
    const repoGrid = element('div', '', 'profile-repo-grid');
    repoGrid.dataset.testid = 'profile-focus-repositories';
    const repoOptions = Array.isArray(repositories) ? repositories : [];
    if (repoOptions.length) {
      for (const repo of repoOptions) {
        const id = String(repo.id);
        const label = element('label', '');
        const box = element('input'); box.type = 'checkbox'; box.value = id; box.checked = state.draft.repository_ids.includes(id);
        box.addEventListener('change', () => {
          const selected = new Set(state.draft.repository_ids);
          if (box.checked) selected.add(id); else selected.delete(id);
          state.draft.repository_ids = [...selected].filter(value => repoOptions.some(item => String(item.id) === value) || state.draft.repository_ids.includes(value));
          markExplicit('repository_ids');
          profileUpdateLive();
        });
        label.append(box, document.createTextNode(' ' + (repo.full_name || id)));
        repoGrid.append(label);
      }
    } else {
      const input = element('input'); input.type = 'text'; input.value = state.draft.repository_ids.join('\n'); input.dataset.testid = 'profile-focus-repositories-input';
      input.placeholder = t('profile.focus_repos_placeholder');
      input.addEventListener('input', () => { state.draft.repository_ids = input.value.split(/\n|,/).map(value => value.trim()).filter(Boolean); markExplicit('repository_ids'); });
      repoGrid.append(input);
    }
    repoField.append(repoGrid);
    if (state.unavailable > 0) repoField.append(element('p', t('profile.unavailable_repos', { count: state.unavailable }), 'muted profile-warning'));
    const repoMeta = element('div', '', 'profile-field-meta');
    repoMeta.append(element('span', state.draft.explicit.repository_ids ? t('profile.custom') : t('profile.default'), 'status'));
    const repoReset = element('button', t('profile.reset_default'), 'btn-text'); repoReset.type = 'button'; repoReset.dataset.testid = 'profile-reset-repository_ids';
    repoReset.addEventListener('click', () => { state.draft.explicit.repository_ids = false; state.draft.repository_ids = []; profileMarkDirty(state); profileRedraw(); });
    repoMeta.append(repoReset); repoField.append(repoMeta);
    repoField.append(element('p', t('profile.focus_repos_help'), 'muted'));
    form.append(repoField);

    // Quiet hours
    const quietField = element('div', '', 'profile-field');
    quietField.dataset.testid = 'profile-quiet-hours';
    quietField.append(element('span', t('profile.quiet_hours')));
    quietField.append(element('p', t('profile.quiet_hours_help'), 'muted'));
    const quietMeta = element('div', '', 'profile-field-meta');
    const quietStateLabel = element('span', state.draft.explicit.quiet_hours ? t('profile.custom') : t('profile.default'), 'status');
    quietMeta.append(quietStateLabel);
    const quietReset = element('button', t('profile.reset_default'), 'btn-text'); quietReset.type = 'button'; quietReset.dataset.testid = 'profile-reset-quiet_hours';
    quietReset.addEventListener('click', () => { state.draft.explicit.quiet_hours = false; state.draft.quiet_hours = []; profileMarkDirty(state); profileRedraw(); });
    quietMeta.append(quietReset); quietField.append(quietMeta);
    const quietList = element('div', '', 'profile-quiet-list');
    quietList.dataset.testid = 'profile-quiet-list';
    if (!state.draft.quiet_hours.length) quietList.append(element('p', t('profile.quiet_none'), 'muted'));
    state.draft.quiet_hours.forEach((window, index) => {
      const row = element('div', '', 'profile-quiet-row');
      const start = element('input'); start.type = 'time'; start.value = window.start || '22:00'; start.required = true; start.dataset.testid = 'profile-quiet-start-' + index;
      start.addEventListener('change', () => { window.start = start.value; markExplicit('quiet_hours'); });
      const end = element('input'); end.type = 'time'; end.value = window.end || '08:00'; end.required = true; end.dataset.testid = 'profile-quiet-end-' + index;
      end.addEventListener('change', () => { window.end = end.value; markExplicit('quiet_hours'); });
      row.append(element('label', t('profile.window_start')), start, element('label', t('profile.window_end')), end);
      const days = element('div', '', 'profile-quiet-days');
      for (const day of PROFILE_WEEKDAYS) {
        const label = element('label', '');
        const box = element('input'); box.type = 'checkbox'; box.value = String(day); box.checked = (window.days || []).includes(day);
        box.addEventListener('change', () => {
          const selected = new Set(window.days || []);
          if (box.checked) selected.add(day); else selected.delete(day);
          window.days = [...selected].sort((a, b) => a - b);
          markExplicit('quiet_hours');
          profileUpdateLive();
        });
        label.append(box, document.createTextNode(' ' + profileDayLabel(day)));
        days.append(label);
      }
      row.append(days);
      const remove = element('button', t('profile.remove_window'), 'btn-text'); remove.type = 'button'; remove.dataset.testid = 'profile-quiet-remove-' + index;
      remove.addEventListener('click', () => { state.draft.quiet_hours.splice(index, 1); markExplicit('quiet_hours'); profileRedraw(); });
      row.append(remove);
      quietList.append(row);
    });
    quietField.append(quietList);
    if (state.draft.quiet_hours.length < 7) {
      const add = element('button', t('profile.add_window'), 'btn-secondary'); add.type = 'button'; add.dataset.testid = 'profile-quiet-add';
      add.addEventListener('click', () => {
        state.draft.quiet_hours.push({ start: '22:00', end: '08:00', days: [1, 2, 3, 4, 5, 6, 7] });
        markExplicit('quiet_hours');
        profileRedraw();
      });
      quietField.append(add);
    }
    form.append(quietField);

    // Live preview and personal policy window
    const live = element('div', '', 'profile-live');
    live.append(element('h3', t('profile.preview')));
    const preview = element('pre', '', 'profile-preview'); preview.id = 'profile-preview'; preview.dataset.testid = 'profile-preview';
    live.append(preview);
    live.append(element('h3', t('profile.policy_title')));
    const policy = element('p', '', 'profile-policy'); policy.id = 'profile-policy'; policy.dataset.testid = 'profile-policy';
    live.append(policy);
    live.append(element('p', t('profile.policy_warning'), 'muted profile-warning'));
    live.append(element('p', t('profile.policy_exceptions'), 'muted'));
    fragment.append(form);
    fragment.append(live);

    // Actions
    const actions = element('div', '', 'profile-actions actions');
    const save = element('button', t('profile.save'), 'btn-primary'); save.type = 'submit'; save.dataset.testid = 'profile-save';
    const reload = element('button', t('profile.reload'), 'btn-secondary'); reload.type = 'button'; reload.dataset.testid = 'profile-reload';
    reload.addEventListener('click', () => { void profileReload(state, current, panel); });
    actions.append(save, reload);
    if (state.hasProfile || state.stored && Object.keys(state.stored).length) {
      const del = element('button', t('profile.delete'), 'btn-text profile-delete'); del.type = 'button'; del.dataset.testid = 'profile-delete';
      del.addEventListener('click', () => { state.deleteConfirm = true; profileRedraw(); });
      actions.append(del);
    }
    form.append(actions);

    // Delete confirmation
    if (state.deleteConfirm) {
      const confirmBox = element('div', '', 'profile-delete-confirm');
      confirmBox.dataset.testid = 'profile-delete-confirm';
      confirmBox.append(element('h3', t('profile.delete_title')));
      confirmBox.append(element('p', t('profile.delete_confirm_text')));
      const confirm = element('button', t('profile.delete_confirm'), 'btn-primary'); confirm.type = 'button'; confirm.dataset.testid = 'profile-delete-confirm-button';
      confirm.addEventListener('click', () => { void profileDelete(state, current, panel, confirm); });
      const cancel = element('button', t('profile.delete_cancel'), 'btn-secondary'); cancel.type = 'button'; cancel.dataset.testid = 'profile-delete-cancel';
      cancel.addEventListener('click', () => { state.deleteConfirm = false; profileRedraw(); });
      confirmBox.append(confirm, cancel);
      form.append(confirmBox);
    }

    form.addEventListener('submit', event => {
      event.preventDefault();
      void profileSave(state, current, panel, save, setFeedback);
    });
    fragment.append(feedback, conflictBox);

    // Super-admin user profile metadata (presence/updated time only; never profile content).
    if (me && me.role === 'super_admin') {
      const admin = element('section', '', 'profile-admin');
      admin.dataset.testid = 'profile-superadmin';
      admin.append(element('h2', t('profile.superadmin_title')));
      admin.append(element('p', t('profile.superadmin_help'), 'muted'));
      const list = element('div', '', 'profile-admin-list'); list.dataset.testid = 'profile-superadmin-list';
      list.append(element('p', t('profile.loading'), 'muted'));
      admin.append(list);
      fragment.append(admin);
      void profileLoadAdminMeta(list, current, state);
    }

    panel.replaceChildren(fragment);

    function profileUpdateLive() {
      const draft = state.draft;
      const lines = [];
      lines.push(t('profile.preview_language') + ': ' + (draft.explicit.language ? t('profile.language.' + (draft.language === 'en' ? 'en' : 'zh')) : t('profile.default')) + ' (' + draft.language + ')');
      lines.push(t('profile.preview_detail') + ': ' + draft.detail);
      lines.push(t('profile.address') + ': ' + (draft.address || t('profile.default')));
      lines.push(t('profile.background') + ': ' + (draft.background || '—'));
      lines.push(t('profile.focus_topics') + ': ' + (draft.focus_topics.length ? draft.focus_topics.join('、') : '—'));
      lines.push(t('profile.focus_repos') + ': ' + (draft.repository_ids.length ? draft.repository_ids.map(id => {
        const found = (Array.isArray(repositories) ? repositories : []).find(repo => String(repo.id) === String(id));
        return found && found.full_name ? found.full_name : id;
      }).join('、') : '—'));
      lines.push(t('profile.quiet_hours') + ': ' + (draft.quiet_hours.length ? draft.quiet_hours.map(profileWindowText).join('; ') : t('profile.quiet_none_short')));
      preview.textContent = lines.join('\n');
      const status = profilePolicy(draft, Date.now());
      policy.textContent = '';
      if (status.invalid) policy.append(element('span', t('profile.policy_timezone_invalid'), 'view-error'));
      else if (status.allowed) policy.append(element('span', t('profile.policy_now_allowed'), 'view-success'));
      else if (status.next === null) policy.append(element('span', t('profile.policy_none'), 'view-error'));
      else policy.append(element('span', t('profile.policy_now_quiet', { time: profileFormatTime(status.next) })));
      save.disabled = state.saving;
      save.textContent = state.saving ? t('profile.saving') : t('profile.save');
      quietStateLabel.textContent = state.draft.explicit.quiet_hours ? t('profile.custom') : t('profile.default');
      quietStateLabel.className = state.draft.explicit.quiet_hours ? 'status status-info' : 'status';
      repoMeta.firstChild.textContent = state.draft.explicit.repository_ids ? t('profile.custom') : t('profile.default');
      repoMeta.firstChild.className = state.draft.explicit.repository_ids ? 'status status-info' : 'status';
    }
    function profileRenderConflict() {
      conflictBox.replaceChildren();
      if (!state.conflict) { conflictBox.hidden = true; return; }
      conflictBox.hidden = false;
      conflictBox.setAttribute('role', 'alert');
      conflictBox.append(element('p', t('profile.conflict'), 'view-error'));
      const reloadBtn = element('button', t('profile.reload'), 'btn-secondary'); reloadBtn.type = 'button'; reloadBtn.dataset.testid = 'profile-conflict-reload';
      reloadBtn.addEventListener('click', () => { void profileReload(state, current, panel); });
      const retryBtn = element('button', t('profile.edit_retry'), 'btn-primary'); retryBtn.type = 'button'; retryBtn.dataset.testid = 'profile-conflict-retry';
      retryBtn.addEventListener('click', () => {
        state.revision = state.conflict && state.conflict.currentRevision != null ? String(state.conflict.currentRevision) : state.revision;
        state.conflict = null;
        profileRenderConflict();
        setFeedback(t('profile.edit_retry_ready'), '');
      });
      conflictBox.append(reloadBtn, retryBtn);
    }
    function profileRedraw() {
      // Preserve the current page position and redraw the form from the live draft.
      profileDraw(panel, state, current);
    }
    profileUpdateLive();
    profileRenderConflict();
    // Expose redraw helpers for the save/delete flows without leaking module scope.
    state._redraw = profileRedraw;
    state._setFeedback = setFeedback;
  }

  async function profileReload(state, current, panel) {
    if (state.controller) state.controller.abort();
    state.controller = new AbortController();
    const generation = ++state.generation;
    try {
      const response = await api('/api/me/profile', 'GET', undefined, { signal: state.controller.signal });
      if (!current() || state.ownerId !== String(me.id) || generation !== state.generation) return;
      profileApplyResponse(state, response);
      state.loaded = true;
      profileDraw(panel, state, current);
    } catch (err) {
      if (!current() || state.ownerId !== String(me.id) || generation !== state.generation) return;
      if (err && err.name === 'AbortError') return;
      state._setFeedback && state._setFeedback(readErrorText(err), 'error');
    }
  }

  async function profileSave(state, current, panel, button, setFeedback) {
    if (state.saving) return;
    const patch = profilePatch(state);
    if (!Object.keys(patch).length) {
      state.dirty = false;
      state._setFeedback && state._setFeedback(t('profile.no_changes'), '');
      return;
    }
    state.saving = true; button.disabled = true; button.textContent = t('profile.saving');
    setFeedback && setFeedback('', '');
    try {
      const response = await api('/api/me/profile', 'PUT', { revision: state.revision, patch });
      if (!current() || state.ownerId !== String(me.id)) return;
      profileApplyResponse(state, response);
      state.saving = false;
      profileDraw(panel, state, current);
      state._setFeedback && state._setFeedback(t('profile.saved'), '');
    } catch (err) {
      state.saving = false;
      if (!current() || state.ownerId !== String(me.id)) return;
      if (err && err.code === 'profile_revision_conflict') {
        const currentRevision = err.detail && err.detail.current_revision != null ? err.detail.current_revision : null;
        state.conflict = { currentRevision };
        state.dirty = true;
        profileDraw(panel, state, current);
        state._setFeedback && state._setFeedback(t('profile.conflict'), 'error');
        return;
      }
      button.disabled = false; button.textContent = t('profile.save');
      state._setFeedback && state._setFeedback(profileErrorText(err), 'error');
    }
  }

  async function profileDelete(state, current, panel, button) {
    button.disabled = true;
    try {
      await api('/api/me/profile?revision=' + encodeURIComponent(state.revision), 'DELETE');
      if (!current() || state.ownerId !== String(me.id)) return;
      await profileReload(state, current, panel);
      state._setFeedback && state._setFeedback(t('profile.deleted'), '');
    } catch (err) {
      button.disabled = false;
      if (!current() || state.ownerId !== String(me.id)) return;
      state._setFeedback && state._setFeedback(profileErrorText(err), 'error');
    }
  }

  async function profileLoadAdminMeta(list, current, state) {
    try {
      const data = await api('/api/users');
      if (!current() || state.ownerId !== String(me.id)) return;
      const users = data.users || [];
      list.replaceChildren();
      if (!users.length) { list.append(element('p', t('profile.superadmin_empty'), 'muted')); return; }
      const table = element('table', '', 'profile-admin-table');
      const head = element('tr');
      head.append(element('th', t('profile.superadmin_user')), element('th', t('profile.superadmin_profile')), element('th', t('profile.superadmin_updated')));
      table.append(head);
      for (const user of users) {
        const meta = user.profile_meta || { has_profile: false, updated_at: null };
        const row = element('tr');
        row.dataset.testid = 'profile-admin-row';
        const name = element('td', (user.display_name || user.username || user.id) + (user.username && user.display_name && user.display_name !== user.username ? ' @' + user.username : ''));
        const has = element('td', meta.has_profile ? t('profile.superadmin_has') : t('profile.superadmin_none'));
        has.dataset.testid = 'profile-admin-has';
        const updated = element('td', meta.updated_at ? profileFormatTime(meta.updated_at) : '—');
        row.append(name, has, updated); table.append(row);
      }
      list.append(table);
    } catch (err) {
      if (!current() || state.ownerId !== String(me.id)) return;
      list.replaceChildren(element('p', t('profile.superadmin_load_failed') + ': ' + readErrorText(err), 'view-error'));
    }
  }

  function profileErrorText(err) {
    const code = err && err.code;
    if (code) {
      const key = 'profile.error.' + code, text = t(key);
      if (text !== key) return text;
    }
    return readErrorText(err);
  }

  window.renderProfilePage = renderProfilePage;
})();
