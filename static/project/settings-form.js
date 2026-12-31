// A settings form: fields, an error line and a save button; `save` receives the form and reports through the error line.
// `after` receives the result text; without it the project page shows the text and reloads.
const projectSettingDrafts = new Map();
function settingsForm(title, nodes, save, { editable = true, caption = '保存', after = null, draftKey = null, hideActions = false, onDraftChange = null } = {}) {
  const target = current, address = location.hash;
  const live = () => current === target && location.hash === address && form.isConnected !== false;
  const section = card(title), form = document.createElement('form'), message = element('p', '', 'view-error'), submit = element('button', caption);
  form.className = 'project-form'; form.noValidate = true; submit.type = 'submit'; message.setAttribute('role', 'alert');
  const set = element('fieldset', ''); set.disabled = !editable; set.append(...nodes); form.append(set, message);
  if (editable && !hideActions) { const actions = element('div', '', 'actions form-actions'); actions.append(submit); form.append(actions); }
  else if (editable && hideActions) { submit.hidden = true; form.append(submit); }
  const key = draftKey && `${me.id}:${me.actor?.tenant_id || ''}:${target.id}:${draftKey}`;
  const draftNotice = element('p', '', 'muted'); draftNotice.setAttribute('role', 'status');
  if (key && editable) {
    // A radio group drafts the value of its checked option.
    const valueOf = control => control.type === 'checkbox' ? control.checked : control.type === 'radio' ? form.elements[control.name].value : control.value;
    const controls = form.elements && typeof form.elements[Symbol.iterator] === 'function'
      ? [...form.elements]
      : form.querySelectorAll('input,select,textarea');
    const baseline = Object.fromEntries(controls.filter(c => c.name).map(c => [c.name, valueOf(c)]));
    const draft = { ...projectSettingDrafts.get(key) };
    for (const [name, value] of Object.entries(draft)) {
      const control = form.elements[name]; if (!control) continue;
      if (control.type === 'checkbox') control.checked = value; else control.value = value;
    }
    // Restoring a radio group fires no change event, so its segmented control redraws the chosen segment here.
    for (const ladder of form.querySelectorAll('[data-ladder]')) ladder.sync?.();
    const update = () => { draftNotice.textContent = Object.keys(draft).length ? '有未保存的更改' : ''; };
    form.addEventListener('input', event => {
      const control = event.target; if (!control.name) return;
      if (valueOf(control) === baseline[control.name]) delete draft[control.name]; else draft[control.name] = valueOf(control);
      projectSettingDrafts.set(key, draft); update(); onDraftChange?.({ dirty: Object.keys(draft).length > 0 });
    });
    update(); form.prepend(draftNotice);
    const discard = async () => {
      projectSettingDrafts.delete(key); if (live()) await reloadProject();
    };
    section.settingDiscard = discard;
    if (!hideActions) {
      const discardBtn = button('放弃本组草稿', async () => {
        if (!await askConfirm({ title: '放弃未保存的设置？', body: ['仅清除此组草稿，并读取最新已保存设置。'], action: '放弃草稿' })) return;
        await discard();
      }, 'quiet');
      form.querySelector('.form-actions').append(discardBtn);
    }
  }
  section.settingForm = form; section.settingTitle = title;
  section.settingDirty = () => !!(key && Object.keys(projectSettingDrafts.get(key) || {}).length);
  section.settingClearDraft = () => { if (key) projectSettingDrafts.delete(key); };
  section.settingCommit = () => new Promise((resolve, reject) => {
    const onDone = event => { form.removeEventListener('setting-committed', onDone); resolve(event.detail); };
    form.addEventListener('setting-committed', onDone, { once: true });
    const onFail = event => { form.removeEventListener('setting-failed', onFail); reject(event.detail); };
    form.addEventListener('setting-failed', onFail, { once: true });
    form.requestSubmit();
  });
  form.addEventListener('submit', async event => {
    event.preventDefault(); if (submit.disabled || !editable || !live()) return; message.className = 'view-error'; message.textContent = '';
    const invalid = [...form.querySelectorAll('input')].find(el => !el.checkValidity());
    if (invalid) {
      const label = invalid.closest('label')?.firstChild?.textContent?.trim() || invalid.name, range = invalid.validity.rangeOverflow || invalid.validity.rangeUnderflow;
      message.textContent = range ? `${label}需在 ${invalid.min}–${invalid.max} 之间` : invalid.validity.stepMismatch ? `${label}的取值步长是 ${invalid.step}` : `${label}：${invalid.validationMessage}`; invalid.focus(); form.dispatchEvent(new CustomEvent('setting-failed', { detail: new Error(message.textContent) })); return;
    }
    const submittedDraft = key && projectSettingDrafts.get(key);
    submit.disabled = true; if (key) set.disabled = true;
    // The page re-renders after saving, so the result is shown at the top of the refreshed section.
    try {
      const done = await save(form, text => { message.className = 'view-progress'; message.textContent = text; }), text = typeof done === 'string' && done ? done : '已保存';
      if (key && projectSettingDrafts.get(key) === submittedDraft) projectSettingDrafts.delete(key);
      if (!live()) { form.dispatchEvent(new CustomEvent('setting-committed', { detail: { text, left: true } })); return; }
      form.dispatchEvent(new CustomEvent('setting-committed', { detail: { text } }));
      if (form.skipReload) return;
      if (after) await after(text); else { current.flash = text; await reloadProject(); }
    }
    catch (err) { message.className = 'view-error'; message.textContent = readErrorText(err); form.dispatchEvent(new CustomEvent('setting-failed', { detail: err })); } finally { submit.disabled = false; set.disabled = !editable; }
  });
  section.append(form); return section;
}


/** Unified read-only notice banner shared across project, system, and personal settings pages. */
function consoleReadOnlyBanner(text, { testId = 'readonly-notice', linkHref = '', linkText = '' } = {}) {
  const box = element('div', '', 'settings-readonly-banner');
  box.setAttribute('role', 'note');
  box.dataset.testid = testId;
  box.append(badge('只读', ''), element('span', text, 'settings-readonly-text'));
  if (linkHref && linkText) {
    const a = element('a', linkText, 'settings-readonly-link');
    a.href = linkHref;
    box.append(a);
  }
  return box;
}

/** Project-scoped read-only notice banner that explains the actor's real effective role and grant source. */
function projectReadOnlyBanner(areaText, {
  testId = 'readonly-notice',
  needRole = '项目管理员或超级管理员',
  repoName = current?.repository?.full_name || '',
  role = current?.myRole || null,
  sources = current?.myRoleSources || [],
} = {}) {
  let effectiveRole = role;
  let effectiveSources = Array.isArray(sources) ? sources : [];
  if (!effectiveRole && current?.id && typeof repositories !== 'undefined') {
    const matched = repositories.find(r => String(r.id) === String(current.id));
    if (matched?.my_role) effectiveRole = matched.my_role;
    if (!effectiveSources.length && Array.isArray(matched?.my_role_sources)) effectiveSources = matched.my_role_sources;
  }
  const roleLabel = effectiveRole && typeof projectRoleMeta === 'function' ? projectRoleMeta(effectiveRole).label : '';
  const sourceText = effectiveRole && typeof formatRoleSources === 'function' ? formatRoleSources(effectiveSources, effectiveRole) : '';
  const prefix = roleLabel
    ? `你在 ${repoName || '本项目'} 的当前角色为「${roleLabel}」${sourceText ? `（${sourceText}）` : ''}，`
    : '当前账号无本项目配置权限，';
  const text = `${prefix}${areaText}为只读；如需修改请联系${needRole}授权。`;
  return consoleReadOnlyBanner(text, {
    testId,
    linkHref: '#/identity',
    linkText: typeof t === 'function' ? t('role.readonly.view_my_access') : '查看我的权限 →',
  });
}

/** One sticky「保存」bar for a page that hosts several settingsForm sections (#567); supports late-mounted sections via register(). */
function attachUnifiedSettingsBar(host, sections, { dirty: dirtyFn = null, advanced = null, afterDiscard = null } = {}) {
  const list = [...sections];
  const isDirty = dirtyFn ? () => dirtyFn() || list.some(section => section.settingDirty?.()) : () => list.some(section => section.settingDirty?.());
  const extra = advanced == null ? [] : Array.isArray(advanced) ? advanced : [advanced];
  const groupHost = element('div', '', 'console-save-group-discards');
  let groupDiscards = [];

  const rebuildGroupDiscards = () => {
    const groups = list.filter(section => section.settingDiscard);
    groupDiscards = groups.length > 1 ? groups.map(section => {
      const title = section.settingTitle || '本组';
      const control = button(`放弃「${title}」的更改`, async () => {
        if (!section.settingDirty?.()) return;
        if (!await askConfirm({ title: `放弃「${title}」的更改？`, body: ['仅清除这一组的草稿，并重新读取已保存的设置；其他组的未保存更改保留。'], action: '放弃本组更改' })) return;
        await section.settingDiscard();
      }, 'quiet');
      control.dataset.testid = 'console-save-group-discard';
      control.disabled = !section.settingDirty?.();
      return { section, control };
    }) : [];
    groupHost.replaceChildren(...groupDiscards.map(group => group.control));
    groupHost.hidden = !groupDiscards.length;
    bar.classList.toggle('console-save-bar-inline-status', groupDiscards.length > 0 || extra.length > 0);
  };

  const bar = consoleSaveBar({
    status: isDirty() ? '有未保存的更改' : '已保存',
    dirty: isDirty(),
    onSave: async () => {
      const targets = list.filter(section => section.settingDirty?.());
      if (!targets.length) return;
      const texts = [];
      try {
        for (const section of targets) {
          if (section.settingForm) section.settingForm.skipReload = true;
          try { texts.push((await section.settingCommit()).text); }
          finally { if (section.settingForm) section.settingForm.skipReload = false; }
        }
      } catch (err) {
        bar.messageEl.textContent = '';
        bar.refresh({ dirty: isDirty(), status: '保存失败，请查看下方错误提示' });
        return;
      }
      current.flash = texts.filter(Boolean).pop() || '已保存';
      await reloadProject();
    },
    onDiscard: async () => {
      if (!isDirty()) return;
      if (!await askConfirm({ title: '放弃未保存的更改？', body: ['将丢弃本页未保存的修改，并重新读取已保存的设置。'], action: '放弃更改' })) return;
      for (const section of list) section.settingClearDraft?.();
      if (afterDiscard) await afterDiscard();
      else await reloadProject();
    },
    advanced: [groupHost, ...extra],
  });
  const sync = () => {
    const dirty = isDirty();
    bar.refresh({ dirty, status: dirty ? '有未保存的更改' : '已保存' });
    for (const group of groupDiscards) group.control.disabled = !group.section.settingDirty?.();
  };
  const bind = section => {
    section.settingForm?.addEventListener('input', sync);
    section.settingForm?.addEventListener('change', sync);
  };
  for (const section of list) bind(section);
  rebuildGroupDiscards();
  const register = section => {
    if (!section || list.includes(section)) return;
    list.push(section);
    bind(section);
    rebuildGroupDiscards();
    sync();
  };
  host.prepend(bar);
  return { bar, sync, register };
}
