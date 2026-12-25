// Personal profile page (#/identity/profile, #78). A person edits how the assistant addresses and answers them, what
// they follow, and when personal notifications wait. An empty field means the default, so nothing needs a reset button.
// Drafts stay local until saved; revisions protect concurrent edits (409 keeps the draft).
(function () {
  const PROFILE_DEFAULT = { language: 'zh-CN', timezone: 'Asia/Shanghai', detail: 'standard' };
  const PROFILE_WEEKDAYS = [1, 2, 3, 4, 5, 6, 7];
  const PROFILE_MAX_WINDOWS = 7;
  const PROFILE_MAX_REPOSITORIES = 10;
  let profileState = null;
  let profileGuardInstalled = false;
  let profileFieldSeq = 0;

  function profileClone(value) { return value == null ? value : JSON.parse(JSON.stringify(value)); }
  function profileDefaultAddress() {
    return (typeof me !== 'undefined' && me && (typeof userDisplayName === 'function' ? userDisplayName(me) : (me.display_name || me.username))) || '';
  }
  function profileStateFor() {
    const userId = String(me.id);
    if (!profileState || profileState.ownerId !== userId) {
      profileState?.controller?.abort();
      profileState = {
        ownerId: userId, generation: 0, controller: null, saving: null, stale: false,
        revision: '0', hasProfile: false, unavailable: 0, draft: null, baseline: null,
      };
    }
    return profileState;
  }
  /** What the form shows: free text and lists as stored (empty when unset), choices as they take effect. */
  function profileDraftFrom(response) {
    const stored = response.profile || {}, effective = response.effective || {}, focus = stored.focus || {};
    return {
      address: stored.address || '', background: stored.background || '', timezone: stored.timezone || '',
      language: effective.language || PROFILE_DEFAULT.language,
      detail: effective.reporting?.detail || PROFILE_DEFAULT.detail,
      topics: (focus.topics || []).join('\n'),
      repository_ids: (focus.repository_ids || []).map(String),
      quiet_hours: profileClone(stored.quiet_hours || []),
    };
  }
  /** The draft as it would be stored, so typing a space or ticking a box twice is not a change. */
  function profileValues(draft) {
    return {
      address: draft.address.trim(), background: draft.background.trim(), timezone: draft.timezone.trim(),
      language: draft.language, detail: draft.detail,
      topics: draft.topics.split(/[\n,，]/).map(value => value.trim()).filter(Boolean),
      repository_ids: [...draft.repository_ids].sort(),
      quiet_hours: draft.quiet_hours,
    };
  }
  /** Only the changed fields; an emptied one is sent as null, which returns it to the default. */
  function profilePatch(state) {
    const now = profileValues(state.draft), was = profileValues(state.baseline), patch = {};
    const changed = key => JSON.stringify(now[key]) !== JSON.stringify(was[key]);
    const orNull = value => (value.length ? value : null);
    for (const key of ['address', 'background', 'timezone', 'language', 'quiet_hours']) if (changed(key)) patch[key] = orNull(now[key]);
    if (changed('detail')) patch.reporting = { detail: now.detail };
    for (const key of ['topics', 'repository_ids']) if (changed(key)) patch.focus = { ...patch.focus, [key]: orNull(now[key]) };
    return patch;
  }
  function profileDirty(state) { return !!(state && state.draft && Object.keys(profilePatch(state)).length); }
  function profileApplyResponse(state, response) {
    state.revision = String(response.revision ?? '0');
    state.hasProfile = !!response.has_profile;
    state.unavailable = Number(response.unavailable_repository_count || 0);
    state.draft = profileDraftFrom(response);
    state.baseline = profileClone(state.draft);
    state.stale = false;
  }
  function profileInstallGuards() {
    if (profileGuardInstalled || typeof window === 'undefined') return;
    profileGuardInstalled = true;
    window.addEventListener('beforeunload', event => {
      if (profileDirty(profileState)) { event.preventDefault(); event.returnValue = ''; }
    });
    document.addEventListener('click', event => {
      if (!profileDirty(profileState)) return;
      const link = event.target && event.target.closest ? event.target.closest('a[href]') : null;
      if (!link) return;
      const href = link.getAttribute('href') || '';
      if (!href.startsWith('#/') || href === '#/identity/profile') return;
      if (!window.confirm(t('profile.unsaved_confirm'))) { event.preventDefault(); event.stopImmediatePropagation(); }
    }, true);
  }
  function profileZoneKnown(zone) {
    try { new Intl.DateTimeFormat('en-US', { timeZone: zone }); return true; } catch { return false; }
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
  /** Reads the profile and draws it. Returns false when the page was left meanwhile. */
  async function profileLoad(state, current, panel) {
    state.controller?.abort();
    state.controller = new AbortController();
    const generation = ++state.generation, live = () => current() && state.ownerId === String(me.id) && generation === state.generation;
    try {
      const response = await api('/api/me/profile', 'GET', undefined, { signal: state.controller.signal });
      if (!live()) return false;
      profileApplyResponse(state, response);
    } catch (err) {
      if (!live() || err?.name === 'AbortError') return false;
      throw err;
    }
    profileDraw(panel, state, current);
    return true;
  }

  async function renderProfilePage(panel, current) {
    profileInstallGuards();
    const state = profileStateFor();
    if (state.saving || !profileDirty(state)) panel.replaceChildren(consoleState(t('profile.loading'), t('profile.loading_detail'), { tone: 'loading' }));
    if (state.saving) { await state.saving; if (!current() || state.ownerId !== String(me.id)) return; }
    // Unsaved edits survive leaving the page and a language switch; otherwise every visit shows what is stored now.
    if (profileDirty(state)) { state.generation++; profileDraw(panel, state, current); return; }
    try { await profileLoad(state, current, panel); }
    catch (err) { panel.replaceChildren(consoleState(t('profile.load_failed'), readErrorText(err), { tone: 'error', retry: () => { render().catch(error); } })); }
  }

  /** After a 409: the next save writes only the fields edited here, and discarding reads what the other place saved. */
  function profileAdoptRevision(state, err) {
    const latest = err?.code === 'profile_revision_conflict' ? err.detail?.current_revision : null;
    if (latest == null) return false;
    state.revision = String(latest);
    return state.stale = true;
  }
  async function profileSave(state) {
    try { profileApplyResponse(state, await api('/api/me/profile', 'PUT', { revision: state.revision, patch: profilePatch(state) })); }
    catch (err) { profileAdoptRevision(state, err); throw err; }
  }

  function profileCard(title, help) {
    const section = card(title, 'h2');
    section.append(element('p', help, 'muted'));
    return section;
  }
  /** Caption, control and one line of help. A segmented control brings its own caption. */
  function profileField(caption, control, help) {
    const row = element('div', '', 'profile-field'), id = 'profile-field-' + ++profileFieldSeq;
    control.id = id;
    const label = element('label', caption); label.htmlFor = id;
    row.append(label, control);
    if (help) { const text = element('p', help, 'muted'); text.id = id + '-help'; control.setAttribute('aria-describedby', text.id); row.append(text); }
    return row;
  }
  function profileText(tag, value, { placeholder = '', maxLength, testId, onInput }) {
    const control = element(tag); control.value = value; control.placeholder = placeholder; control.dataset.testid = testId;
    if (maxLength) control.maxLength = maxLength;
    if (tag === 'textarea') control.rows = 2; else control.type = 'text';
    control.addEventListener('input', () => onInput(control.value));
    return control;
  }

  function profileDraw(panel, state, current) {
    const draft = state.draft;
    const form = element('form', '', 'profile-page');
    form.dataset.testid = 'profile-form';
    form.noValidate = true;
    const bar = consoleSaveBar({
      saveLabel: t('profile.save'), discardLabel: t('profile.discard'), testid: 'profile-save-bar',
      onDiscard: () => { void discard(); },
    });
    bar.setAttribute('aria-label', t('profile.save_bar'));
    bar.saveButton.type = 'submit';
    const changed = () => {
      const dirty = profileDirty(state);
      if (dirty || !state.stale) bar.messageEl.textContent = '';
      bar.refresh({ dirty, status: dirty ? t('profile.dirty') : state.hasProfile ? t('profile.saved') : t('profile.unset') });
    };
    const busy = on => { form.inert = on; bar.refresh({ busy: on, ...(on ? { status: t('profile.saving') } : {}) }); };
    const failed = err => { busy(false); changed(); bar.messageEl.textContent = profileErrorText(err); };
    async function discard() {
      if (!state.stale) { state.draft = profileClone(state.baseline); profileDraw(panel, state, current); return; }
      busy(true);
      try { await profileLoad(state, current, panel); } catch (err) { failed(err); }
    }
    form.addEventListener('submit', async event => {
      event.preventDefault();
      if (state.saving || !profileDirty(state)) return;
      busy(true);
      const saved = profileSave(state).then(() => null, err => err);
      state.saving = saved;
      const err = await saved;
      state.saving = null;
      if (!current() || state.ownerId !== String(me.id)) return;
      if (err) failed(err); else profileDraw(panel, state, current);
    });

    // How the assistant answers.
    const answers = profileCard(t('profile.answers'), t('profile.answers_help'));
    const basics = element('div', '', 'profile-basics');
    const address = profileText('input', draft.address, { placeholder: profileDefaultAddress(), maxLength: 40, testId: 'profile-address', onInput: value => { draft.address = value; changed(); } });
    const choice = (key, caption, values) => {
      const control = segmentedField(caption, values, { name: 'profile_' + key, value: draft[key], testId: 'profile-' + key });
      control.addEventListener('change', () => { draft[key] = control.value; changed(); });
      return control;
    };
    basics.append(
      profileField(t('profile.address'), address, t('profile.address_help')),
      choice('language', t('profile.language'), [['zh-CN', t('profile.language.zh')], ['en', t('profile.language.en')]]),
      choice('detail', t('profile.detail_label'), ['concise', 'standard', 'thorough'].map(value => [value, t('profile.detail.' + value)])),
    );
    const background = profileText('textarea', draft.background, { placeholder: t('profile.background_placeholder'), maxLength: 200, testId: 'profile-background', onInput: value => { draft.background = value; changed(); } });
    answers.append(basics, profileField(t('profile.background'), background, t('profile.background_help')));

    // What the person follows.
    const focus = profileCard(t('profile.focus'), t('profile.focus_help'));
    const topics = profileText('textarea', draft.topics, { placeholder: t('profile.focus_topics_placeholder'), testId: 'profile-focus-topics', onInput: value => { draft.topics = value; changed(); } });
    focus.append(profileField(t('profile.focus_topics'), topics, t('profile.focus_topics_help')), profileRepositories(state, changed));

    const quiet = profileCard(t('profile.quiet_hours'), t('profile.quiet_hours_help'));
    quiet.dataset.testid = 'profile-quiet-hours';
    quiet.append(...profileQuiet(draft, changed));

    form.append(bar, answers, focus, quiet);
    if (state.hasProfile) {
      const clear = element('div', '', 'profile-clear');
      const remove = button(t('profile.delete'), () => askConfirm({
        title: t('profile.delete_title'), body: [t('profile.delete_help')], action: t('profile.delete_confirm'), cancelLabel: t('profile.delete_cancel'), progress: t('profile.saving'), danger: true,
        run: async () => {
          try { await api('/api/me/profile?revision=' + encodeURIComponent(state.revision), 'DELETE'); }
          catch (err) { throw new Error(profileAdoptRevision(state, err) ? t('profile.delete_conflict') : profileErrorText(err)); }
          if (current() && state.ownerId === String(me.id)) await profileLoad(state, current, panel);
        },
      }), 'btn-danger');
      remove.dataset.testid = 'profile-delete';
      clear.append(element('p', t('profile.delete_help'), 'muted'), remove);
      form.append(clear);
    }
    changed();
    panel.replaceChildren(form, ...(me && me.role === 'super_admin' ? [profileAdminFold(current, state)] : []));
  }

  function profileRepositories(state, changed) {
    const draft = state.draft, group = element('div', '', 'profile-field'), caption = element('p', '', 'profile-caption');
    caption.id = 'profile-repositories-caption';
    group.setAttribute('role', 'group'); group.setAttribute('aria-labelledby', caption.id);
    group.append(caption);
    const known = (Array.isArray(repositories) ? repositories : []).map(repo => [String(repo.id), repo.full_name || String(repo.id)]);
    const options = [...known, ...draft.repository_ids.filter(id => !known.some(([value]) => value === id)).map(id => [id, id])];
    const list = element('div', '', 'profile-repositories'); list.dataset.testid = 'profile-focus-repositories';
    const boxes = [];
    const refresh = () => {
      const count = draft.repository_ids.length;
      caption.textContent = t('profile.focus_repos', { count, max: PROFILE_MAX_REPOSITORIES });
      for (const box of boxes) box.disabled = !box.checked && count >= PROFILE_MAX_REPOSITORIES;
    };
    for (const [id, name] of options) {
      const label = element('label'), box = element('input'); box.type = 'checkbox'; box.value = id; box.checked = draft.repository_ids.includes(id);
      box.addEventListener('change', () => {
        draft.repository_ids = box.checked ? [...draft.repository_ids, id] : draft.repository_ids.filter(value => value !== id);
        refresh(); changed();
      });
      boxes.push(box); label.append(box, element('span', name)); list.append(label);
    }
    group.append(options.length ? list : element('p', t('profile.focus_repos_empty'), 'muted'));
    if (state.unavailable > 0) group.append(element('p', t('profile.unavailable_repos', { count: state.unavailable }), 'muted'));
    refresh();
    return group;
  }

  function profileQuiet(draft, changed) {
    const list = element('div', '', 'profile-windows'), status = element('p', '', 'profile-quiet-status'), zoneError = element('p', '', 'view-error');
    list.dataset.testid = 'profile-quiet-list'; status.dataset.testid = 'profile-quiet-status'; status.setAttribute('role', 'status'); zoneError.setAttribute('role', 'alert');
    const zones = element('datalist'); zones.id = 'profile-timezones';
    for (const zone of Intl.supportedValuesOf?.('timeZone') || []) { const option = element('option'); option.value = zone; zones.append(option); }
    const refresh = () => {
      const zone = draft.timezone.trim(), known = !zone || profileZoneKnown(zone);
      zoneError.textContent = known ? '' : t('profile.timezone_invalid');
      timezone.setAttribute('aria-invalid', String(!known));
      add.hidden = draft.quiet_hours.length >= PROFILE_MAX_WINDOWS;
      const now = profilePolicy(draft, Date.now());
      status.textContent = !draft.quiet_hours.length ? t('profile.quiet_none')
        : !known ? ''
          : now.allowed ? t('profile.quiet_now_allowed')
            : now.next === null ? t('profile.quiet_always') : t('profile.quiet_now', { time: timestampAt(now.next, zone || PROFILE_DEFAULT.timezone).slice(0, 16) });
    };
    const edited = () => { refresh(); changed(); };
    const timezone = profileText('input', draft.timezone, { placeholder: PROFILE_DEFAULT.timezone, maxLength: 100, testId: 'profile-timezone', onInput: value => { draft.timezone = value; edited(); } });
    timezone.setAttribute('list', zones.id);
    const drawWindows = () => list.replaceChildren(...draft.quiet_hours.map((window, index) => {
      const row = element('div', '', 'profile-window'); row.setAttribute('role', 'group'); row.setAttribute('aria-label', t('profile.window', { index: index + 1 }));
      const nextDay = element('span', '', 'muted profile-window-next');
      const showNextDay = () => { nextDay.textContent = window.end && window.end < window.start ? t('profile.window_next_day') : ''; };
      const time = key => {
        const input = element('input'); input.type = 'time'; input.value = window[key]; input.setAttribute('aria-label', t('profile.window_' + key));
        input.addEventListener('change', () => { window[key] = input.value; showNextDay(); edited(); });
        return input;
      };
      const times = element('div', '', 'profile-window-times'); times.append(time('start'), element('span', '–', 'muted'), time('end'), nextDay);
      const days = element('div', '', 'profile-days');
      for (const day of PROFILE_WEEKDAYS) {
        const label = element('label'), box = element('input'); box.type = 'checkbox'; box.value = String(day); box.checked = window.days.includes(day);
        box.addEventListener('change', () => {
          window.days = PROFILE_WEEKDAYS.filter(value => (value === day ? box.checked : window.days.includes(value)));
          edited();
        });
        label.append(box, element('span', t('profile.weekday.' + day))); days.append(label);
      }
      const remove = button(t('profile.remove_window'), () => { draft.quiet_hours.splice(index, 1); drawWindows(); edited(); add.focus(); });
      row.append(times, days, remove); showNextDay();
      return row;
    }));
    const add = button(t('profile.add_window'), () => {
      draft.quiet_hours.push({ start: '22:00', end: '08:00', days: [...PROFILE_WEEKDAYS] });
      drawWindows(); edited(); list.lastElementChild.querySelector('input').focus();
    }, 'btn-secondary');
    add.dataset.testid = 'profile-quiet-add';
    const zoneField = profileField(t('profile.timezone'), timezone, t('profile.timezone_help')); zoneField.classList.add('profile-timezone'); zoneField.append(zoneError, zones);
    const rules = element('details', '', 'profile-rules'); rules.append(element('summary', t('profile.quiet_rules')));
    const items = element('ul'); for (const key of ['limit', 'subscription', 'retry']) items.append(element('li', t('profile.quiet_rules.' + key))); rules.append(items);
    drawWindows(); refresh();
    return [status, list, add, zoneField, rules];
  }

  /** Super admins see who has a profile and when it changed, never its content. Read when opened. */
  function profileAdminFold(current, state) {
    const fold = element('details', '', 'side-card profile-admin'); fold.dataset.testid = 'profile-superadmin';
    const list = element('div'); list.dataset.testid = 'profile-superadmin-list';
    fold.append(element('summary', t('profile.superadmin_title')), element('p', t('profile.superadmin_help'), 'muted'), list);
    fold.addEventListener('toggle', () => {
      if (!fold.open || list.childElementCount) return;
      list.append(element('p', t('profile.superadmin_loading'), 'muted'));
      void profileLoadAdminMeta(list, current, state);
    });
    return fold;
  }

  async function profileLoadAdminMeta(list, current, state) {
    try {
      const data = await api('/api/users');
      if (!current() || state.ownerId !== String(me.id)) return;
      const users = data.users || [];
      list.replaceChildren();
      if (!users.length) { list.append(element('p', t('profile.superadmin_empty'), 'muted')); return; }
      const table = element('table', '', 'project-table');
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
        const updated = element('td', timestamp(meta.updated_at).slice(0, 16) || '—');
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
