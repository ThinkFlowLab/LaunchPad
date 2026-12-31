function roleSkillRefs(role) {
  return Array.isArray(role.skill_refs)
    ? role.skill_refs.filter(ref => ref && typeof ref.skill_id === 'string' && Number.isSafeInteger(Number(ref.version)))
    : [];
}
function setRoleSkillRefs(role, refs) {
  const out = [];
  const seen = new Set();
  for (const ref of refs) {
    if (!ref || typeof ref.skill_id !== 'string') continue;
    const version = Number(ref.version) || 1;
    if (seen.has(ref.skill_id)) continue;
    seen.add(ref.skill_id);
    out.push({ skill_id: ref.skill_id, version });
  }
  role.skill_refs = out;
}
function skillLibraryMap(state) {
  return new Map((state.skillLibrary?.skills || []).map(skill => [skill.id, skill]));
}
function skillIdToSlug(skillId, byId) {
  const found = byId.get(skillId);
  if (found?.slug) return found.slug;
  const parts = String(skillId || '').split(':');
  return parts[parts.length - 1] || String(skillId || '');
}
function latestSkillVersion(skillId, state) {
  const meta = skillLibraryMap(state).get(skillId);
  if (meta && Number.isSafeInteger(Number(meta.latest_version))) return Number(meta.latest_version);
  const up = (state.data.skill_upgrades || []).find(entry => entry.skill_id === skillId);
  if (up && Number.isSafeInteger(Number(up.latest_version))) return Number(up.latest_version);
  return 1;
}
function rolePendingSkillUpgrades(role, state) {
  const byId = skillLibraryMap(state);
  const serverById = new Map((state.data.skill_upgrades || []).map(u => [u.skill_id, u]));
  const upgrades = [];
  for (const ref of roleSkillRefs(role)) {
    if (!String(ref.skill_id).startsWith('builtin:')) continue;
    const libMeta = byId.get(ref.skill_id);
    const serverMeta = serverById.get(ref.skill_id);
    const latest = Math.max(Number(libMeta?.latest_version || 0), Number(serverMeta?.latest_version || 0));
    const pinned = Number(ref.version || 0);
    if (latest > pinned) {
      upgrades.push({
        skill_id: ref.skill_id,
        slug: libMeta?.slug || serverMeta?.slug || skillIdToSlug(ref.skill_id, byId),
        name: libMeta?.name || serverMeta?.name || skillIdToSlug(ref.skill_id, byId),
        pinned_version: pinned,
        latest_version: latest,
      });
    }
  }
  return upgrades;
}
function draftPendingBuiltinSkillUpgrades(state) {
  if (state.data.configured === false) return [];
  const grouped = new Map();
  for (const role of state.draft?.roles || []) {
    for (const up of rolePendingSkillUpgrades(role, state)) {
      const existing = grouped.get(up.skill_id);
      if (existing) {
        if (!existing.role_ids.includes(role.role_id)) existing.role_ids.push(role.role_id);
        if (up.pinned_version < existing.pinned_version) existing.pinned_version = up.pinned_version;
      } else {
        grouped.set(up.skill_id, { ...up, role_ids: [role.role_id] });
      }
    }
  }
  return [...grouped.values()];
}
function roleEffectiveSkillsPreview(role, state) {
  const box = element('section', '', 'role-effective-skills');
  box.dataset.testid = 'role-effective-skills';
  box.setAttribute('aria-label', '角色生效技能预览');
  box.append(element('h5', '当前草稿生效技能'));
  const byId = skillLibraryMap(state);
  const refs = roleSkillRefs(role);
  const bySlug = new Map();
  const entries = [];
  const conflicts = [];

  for (const ref of refs) {
    const meta = byId.get(ref.skill_id);
    const slug = skillIdToSlug(ref.skill_id, byId);
    const origin = meta?.origin || (String(ref.skill_id).startsWith('builtin:') ? 'builtin' : String(ref.skill_id).startsWith('repository:') ? 'repository' : 'console');
    const prior = bySlug.get(slug);
    if (prior && (prior.skill_id !== ref.skill_id || prior.version !== ref.version)) {
      conflicts.push({ slug, a: prior, b: { skill_id: ref.skill_id, version: ref.version } });
    } else if (!prior) {
      bySlug.set(slug, { skill_id: ref.skill_id, version: ref.version });
    }
    entries.push({
      title: meta?.name || slug,
      slug,
      origin,
      detail: `v${ref.version}`,
    });
  }

  if (conflicts.length) {
    for (const c of conflicts) {
      const alert = element('p', `检测到同名 Skill 冲突：${c.slug} 同时勾选了 ${c.a.skill_id}@v${c.a.version} 和 ${c.b.skill_id}@v${c.b.version}，请只保留一个后再保存。`, 'view-error');
      alert.setAttribute('role', 'alert');
      box.append(alert);
    }
  }

  if (entries.length) {
    const ul = element('ul', '', 'role-effective-skill-list');
    for (const item of entries) {
      const li = element('li', '');
      const label = skillOriginLabels[item.origin] || item.origin;
      const tone = skillOriginTones[item.origin] || '';
      li.append(element('strong', item.title), ' ', badge(label, tone), ' ', element('span', item.detail, 'muted'));
      ul.append(li);
    }
    box.append(ul);
  } else {
    box.append(note('当前未勾选显式 Skill。'));
  }

  if (role.role_id === 'qa') {
    box.append(note('独立 QA 不自动叠加仓库 .agents/skills/，仅加载上方勾选的 Skill。'));
  } else {
    const repoPaths = (state.data.skill_sources?.repository?.paths || []).filter(p => p.endsWith('/SKILL.md'));
    if (repoPaths.length) {
      const dirs = repoPaths.map(p => p.replace(/\/SKILL\.md$/, '')).join('、');
      box.append(note(`运行时还将自动叠加可信基准分支的仓库 Skill（${dirs}）；同名以显式勾选优先。`));
    } else {
      box.append(note('运行时会自动叠加可信基准分支的 .agents/skills/（如有）。'));
    }
  }
  return box;
}
function roleSkillPicker(role, state, redraw) {
  const wrap = element('div', '', 'role-skill-picker-wrap');
  const group = element('fieldset', '', 'role-choices role-skills');
  group.dataset.testid = 'role-skills';
  group.append(element('legend', role.role_id + ' 技能'));

  const byId = skillLibraryMap(state);
  const refs = roleSkillRefs(role);
  const refById = new Map(refs.map(ref => [ref.skill_id, ref]));
  const presets = Array.isArray(state.data.skill_presets) ? state.data.skill_presets : [];

  if (presets.length) {
    const presetBar = element('div', '', 'role-skill-presets');
    presetBar.dataset.testid = 'role-skill-presets';
    presetBar.append(element('span', '一键勾选推荐技能：', 'muted'));
    for (const preset of presets) {
      const btn = button(preset.name, () => {
        const next = [...roleSkillRefs(role)];
        const presetSlugs = new Set(preset.skills || []);
        const filtered = next.filter(ref => !presetSlugs.has(skillIdToSlug(ref.skill_id, byId)));
        for (const sid of preset.skill_ids || []) {
          filtered.push({ skill_id: sid, version: latestSkillVersion(sid, state) });
        }
        setRoleSkillRefs(role, filtered);
        markRoleDirty(state);
        redraw();
      }, 'quiet');
      btn.dataset.skillPreset = preset.id;
      if (preset.description) btn.title = preset.description;
      presetBar.append(btn);
    }
    const defaultRoleSkills = state.data.role_defaults?.[role.role_id]?.skill_refs;
    if (Array.isArray(defaultRoleSkills) && defaultRoleSkills.length) {
      const restoreDefaultBtn = button('恢复本角色默认', () => {
        setRoleSkillRefs(role, defaultRoleSkills.map(ref => ({
          skill_id: ref.skill_id,
          version: latestSkillVersion(ref.skill_id, state),
        })));
        markRoleDirty(state);
        redraw();
      }, 'quiet');
      restoreDefaultBtn.dataset.testid = 'restore-role-default-skills';
      presetBar.append(restoreDefaultBtn);
    }
    group.append(presetBar);
  }

  const pendingUpgrades = rolePendingSkillUpgrades(role, state);
  if (pendingUpgrades.length) {
    const upBox = element('div', '', 'skill-upgrade-banner');
    upBox.dataset.testid = 'role-skill-upgrade-banner';
    const summary = pendingUpgrades.map(u => `${u.slug}: v${u.pinned_version} → v${u.latest_version}`).join('、');
    const upBtn = button('升级到最新内置版本', () => {
      const latestMap = new Map(pendingUpgrades.map(u => [u.skill_id, u.latest_version]));
      setRoleSkillRefs(role, roleSkillRefs(role).map(ref => (
        latestMap.has(ref.skill_id) ? { ...ref, version: latestMap.get(ref.skill_id) } : ref
      )));
      markRoleDirty(state);
      redraw();
    });
    upBtn.dataset.testid = 'upgrade-role-skills';
    upBox.append(badge('有新版本可用', 'warning'), ' ', element('span', `可升级内置 Skill：${summary}。`), ' ', upBtn);
    group.append(upBox);
  }

  const allSkills = Array.isArray(state.skillLibrary?.skills) ? [...state.skillLibrary.skills] : [];
  for (const ref of refs) {
    if (!byId.has(ref.skill_id)) {
      const slug = skillIdToSlug(ref.skill_id, byId);
      const origin = String(ref.skill_id).startsWith('builtin:') ? 'builtin' : String(ref.skill_id).startsWith('repository:') ? 'repository' : 'console';
      allSkills.push({ id: ref.skill_id, slug, name: slug, origin, latest_version: ref.version, description: '' });
    }
  }

  if (!allSkills.length) {
    group.append(note('暂无可选 Skill，请前往「技能库」新建或从仓库导入。'));
  } else {
    const list = element('ul', '', 'role-skill-list');
    list.dataset.testid = 'role-skills-list';
    for (const skill of allSkills) {
      const bound = refById.get(skill.id);
      const li = element('li', '', 'role-skill-item');
      const main = element('div', '', 'role-skill-item-main');
      const labelText = skill.name && skill.name !== skill.slug ? `${skill.name}（${skill.slug}）` : skill.slug;
      const check = checkbox(`role_skill:${role.role_id}:${skill.id}`, Boolean(bound), labelText);
      const ctrl = check.querySelector('input');
      ctrl.dataset.skillId = skill.id;
      ctrl.dataset.skillSlug = skill.slug;
      ctrl.addEventListener('change', () => {
        const cur = roleSkillRefs(role);
        if (ctrl.checked) {
          setRoleSkillRefs(role, [...cur, { skill_id: skill.id, version: Number(skill.latest_version) || 1 }]);
        } else {
          setRoleSkillRefs(role, cur.filter(r => r.skill_id !== skill.id));
        }
        markRoleDirty(state);
        redraw();
      });
      const originLabel = skillOriginLabels[skill.origin] || skill.origin;
      const originTone = skillOriginTones[skill.origin] || '';
      main.append(check, badge(originLabel, originTone));
      if (bound) {
        const maxVer = Math.max(Number(skill.latest_version || 1), Number(bound.version || 1));
        if (maxVer > 1) {
          const verChoices = [];
          for (let v = maxVer; v >= 1; v--) verChoices.push([String(v), `v${v}${v === Number(skill.latest_version) ? '（最新）' : ''}`]);
          const verSelect = roleSelect(`选择 ${skill.slug} 版本`, String(bound.version), verChoices, val => {
            setRoleSkillRefs(role, roleSkillRefs(role).map(r => (
              r.skill_id === skill.id ? { ...r, version: Number(val) } : r
            )));
            markRoleDirty(state);
            redraw();
          });
          verSelect.dataset.skillVersionSelect = skill.id;
          verSelect.classList.add('role-skill-version-select');
          main.append(verSelect);
        } else {
          main.append(element('span', `v${bound.version}`, 'muted role-skill-version-tag'));
        }
      }
      li.append(main);
      if (skill.description) li.append(element('p', skill.description, 'muted role-skill-item-desc'));
      list.append(li);
    }
    group.append(list);
  }

  const links = element('div', '', 'actions');
  links.append(
    consoleLink(`#/projects/${current.id}/roles?tab=library`, '管理技能库', '浏览内置 Skill、导入仓库 Skill 或新建控制台 Skill'),
  );
  wrap.append(group, roleEffectiveSkillsPreview(role, state), links);
  return wrap;
}
function roleModelResolution(role, state, access) {
  const region = element('section', '', 'role-model-resolution'); region.setAttribute('aria-label', '检查已保存模型');
  const repositoryId = current.id, saved = state.data.configuration.roles.find(entry => entry.role_id === role.role_id);
  region.append(element('h5', '检查已保存模型'), note('按当前已保存配置预览实际解析的模型（不保存草稿、不启动任务）。'));
  if (role.role_id === 'dev' && state.data.configured && saved?.entry_harness_source !== 'role' && saved?.harness_ref.id !== 'pi') region.append(note('尚未显式变更开发角色的后端时，检视与 Actions 开发入口仍使用 Pi；这里读取的是角色定义本身。'));
  const result = element('div'), status = note('尚未读取已保存的模型解析，当前结果未知。'); status.setAttribute('role', 'status');
  let request = 0;
  const version = state.data.configuration.revision, live = () => access.live() && region.isConnected && state.data.configuration.revision === version;
  const read = button('读取已保存模型解析', async () => {
    const sequence = ++request; read.disabled = true; result.replaceChildren(); status.textContent = '正在读取已保存配置的解析…';
    try {
      const value = await api(`/api/repositories/${repositoryId}/roles/resolve`, 'POST', { role: role.role_id, expected_revision: version });
      if (!live() || sequence !== request) return;
      const snapshot = value.snapshot, model = snapshot.model, external = model.source === 'external_harness', localConfig = model.source === 'local_config';
      const isAntigravity = snapshot.harness?.id === 'antigravity_cli';
      const factsList = element('dl');
      for (const [caption, text] of [['配置版本', snapshot.config_revision], ['角色版本', snapshot.role_revision],
        ['Agent 后端', `${harnessName(snapshot.harness.id)} · ${snapshot.harness.version}`],
        ['模型来源', isAntigravity ? 'CLI 订阅账号（控制面 UDS 中转）' : external ? '执行器自带模型' : localConfig ? '项目电脑内自行配置（不注入模型配置）' : own(modelSources, model.source) || model.source],
        ...(isAntigravity ? [
          ['订阅账号 ID', snapshot.harness.subscription_account_id || '默认启用账号'],
          ['模型名称', snapshot.harness.model || '跟随 CLI 默认模型'],
          ['思考档位', snapshot.harness.effort || '跟随模型默认'],
        ] : [
          ['模型名称', external ? '由执行器管理，不使用项目模型' : localConfig ? '由项目电脑内的配置决定' : model.name],
          ['模型标识', external || localConfig ? '不适用' : model.id],
          ['模型记录版本', external || localConfig ? '不适用' : model.version],
        ])]) {
        factsList.append(element('dt', caption), element('dd', String(text)));
      }
      result.append(factsList, note('解析标识：' + value.snapshot_id)); status.textContent = '已读取已保存配置；没有保存草稿或启动任务。';
    } catch (err) {
      if (!live() || sequence !== request) return;
      if ([401, 403].includes(err.status)) { access.failed(err); return; }
      const reasons = { role_configuration_changed: '配置版本已变化，请读取最新角色配置并比较草稿后再检查。', role_disabled: '此角色已停用。',
        role_model_not_available: '显式选择的角色模型已删除、撤销或不可访问，不会换用其他模型。', role_model_profile_changed: '角色模型的地址或名称已变化，需要重新保存角色配置。',
        model_unavailable: '继承的模型当前不可用，不会换用其他模型。', model_not_configured: '项目尚未配置可用的默认模型，且此角色未单独指定模型。',
        subscription_mode_not_implemented: '仅 Claude Code 与 Codex 支持项目电脑内自行配置模式。',
        subscription_account_required: '尚未登录可用的 Antigravity CLI 订阅账号，请平台管理员在「系统设置 → 共享模型 → CLI 订阅账号」中完成登录。',
        subscription_account_unavailable: '该角色绑定的 CLI 订阅账号已停用或不存在，请重新选择可用账号。',
        cli_subscription_binary_missing: '工具卷中尚未安装 Antigravity CLI，请先在「系统设置 → 工作电脑与工具」中安装。',
        claude_local_config_missing: '项目电脑 /workspace/home 下未找到 Claude Code 配置文件，请先在项目「模型」页写入。',
        codex_local_config_missing: '项目电脑 /workspace/home 下未找到 Codex 配置文件，请先在项目「模型」页写入。',
        harness_model_api_unsupported: '当前执行后端不支持该模型的接口协议（统一透传网关不做跨协议转换），请更换兼容协议的模型或切换执行后端。',
        harness_model_profile_unsupported: '此执行器使用自带模型，不能指定项目模型。', harness_role_unsupported: '执行器不支持此角色类型。' };
      status.textContent = `解析失败，当前结果未知：${reasons[err.code] || readErrorText(err)}${err.field ? '（配置项：' + err.field + '）' : ''}`;
    } finally { if (live() && sequence === request) read.disabled = false; }
  });
  region.append(read, status, result); return region;
}
const cumulativeBudgetKeys = ['max_total_tokens', 'max_model_requests', 'max_tool_calls', 'max_wall_seconds'];
const perRunBudgetKeys = ['max_turns', 'max_output_tokens', 'command_timeout_seconds'];
function syncRoleBudgetPolicyId(policy) {
  const hasCumulative = cumulativeBudgetKeys.some(key => policy[key] !== undefined && policy[key] !== '');
  const hasPerRun = perRunBudgetKeys.some(key => policy[key] !== undefined && policy[key] !== '');
  policy.id = hasCumulative || !hasPerRun ? 'metered' : 'bounded';
}
function roleSettingsCard(role, state, redraw, access) {
  const section = card(roleConfigName(role) + rolePageText('formSuffix'));
  section.dataset.testid = 'role-form';
  const enable = roleCheck(rolePageText('enable'), role, 'enabled', state, requiredRoleLocked(role), { reason: requiredEnableReason(role) });
  const title = section.querySelector('h3');
  const head = element('div', '', 'role-form-head');
  title.replaceWith(head);
  head.append(title, enable);
  const group = (key, title, parent = section) => {
    const box = element('section', '', 'role-editor-group'), heading = element('h4', title); box.id = `role-${role.role_id}-${key}`; heading.tabIndex = -1;
    box.append(heading); parent.append(box); return box;
  };
  const basic = group('basic', rolePageText('basic'));
  basic.append(roleText(rolePageText('displayName'), role, 'name', state, { maxLength: 80 }),
    roleText(rolePageText('duty'), role, 'responsibility', state, { multiline: true, rows: 3, maxLength: 2000 }));
  const agent = group('agent', rolePageText('agent'));
  const backendInfo = (state.data.backends || []).find(entry => entry.id === role.harness_ref.id);
  const runtimeBox = roleBackendRuntimeBox(role, state), fixedBackend = roleFixedBackend(role, state);
  agent.append(
    // What runs now: the saved configuration, or the defaults a project without one follows (#1068).
    note((state.data.configured === false ? rolePageText('statusDefault') : '已保存') + ' · 模型：' + roleModelText(state.data.preview.find(row => row.role === role.role_id))),
    fixedBackend ? note(`Agent 后端：${fixedBackend.name}（这个角色固定使用 ${fixedBackend.name}，不能切换）`) : field('Agent 后端', roleBackendPicker(role, state, redraw)),
    ...(runtimeBox ? [runtimeBox] : []),
  );
  if (backendInfo?.supported_model_sources?.some(isRoleLocalConfigSource)) {
    agent.append(roleModelSourcePicker(role, state, redraw));
    if (isRoleLocalConfigSource(role.harness_ref?.model_source)) {
      const localCfg = backendInfo.runtime_status?.subscription;
      const filesText = (localCfg?.config_files || []).join('、');
      const cfgNotice = element('div', '', 'role-local-config-notice');
      cfgNotice.dataset.testid = 'local-config-notice';
      cfgNotice.append(
        note(`模型由项目电脑内的配置决定：运行时仅临时挂载 ${filesText || '/workspace/home 下的配置文件'}，不注入平台模型配置。`),
        note(localCfg?.notice || '这些凭据存放在项目电脑的 /workspace/home 中，同一项目内任意 Agent 的原生 Shell 都可以读取。控制面不读取、不保存文件内容。'),
      );
      if (typeof current === 'object' && current?.id) {
        cfgNotice.append(consoleLink(`#/projects/${current.id}/model`, '前往「模型」页写入 CLI 配置文件', '在项目电脑 /workspace/home 中写入或删除配置文件'));
      }
      agent.append(cfgNotice);
    }
  }
  if (role.harness_ref.id === 'antigravity_cli') {
    agent.append(roleAntigravityConfigControls(role, state, redraw));
  } else {
    agent.append(field('模型', roleModelPicker(role, state, redraw)));
  }
  const saved = state.data.configuration.roles.find(entry => entry.role_id === role.role_id);
  if (role.role_id === 'dev' && state.data.configured && saved?.entry_harness_source !== 'role' && saved?.harness_ref.id !== 'pi') {
    agent.append(note('检视与 Actions 的开发执行器仍为 Pi，直到该角色的后端选择发生变更'));
  }
  const advanced = element('details', '', 'fold role-form-advanced');
  advanced.dataset.testid = 'role-form-advanced';
  advanced.open = !!state.roleFormAdvancedOpen;
  advanced.addEventListener('toggle', () => { state.roleFormAdvancedOpen = advanced.open; });
  advanced.append(element('summary', rolePageText('advanced')));
  const idLine = note(rolePageText('roleId') + '：' + role.role_id); idLine.dataset.testid = 'role-id'; advanced.append(idLine);
  group('model-extra', '模型检查', advanced).append(roleModelResolution(role, state, access));
  group('skills', '技能').append(roleSkillPicker(role, state, redraw));
  const isManagerRole = role.role_id === 'manager';
  const prompts = group('prompts', isManagerRole ? rolePageText('managerPrompts') : rolePageText('prompts'));
  const system = textarea('system_prompt', state.data.system_prompt, { rows: 6, readOnly: true }); system.setAttribute('aria-label', '系统提示词'); system.readOnly = true;
  prompts.append(field('系统提示词', system), note(rolePageText('systemNote')));
  // #1123: the role prompt opens in its reading view; the view a person picked stays while they are on this project,
  // through redraws, a discarded draft and a re-read configuration.
  const personaLabel = isManagerRole ? rolePageText('managerPromptLabel') : '角色提示词';
  const personaField = roleText(personaLabel, role, 'persona_prompt', state, { multiline: true, rows: 18, maxLength: 32000 }), promptModes = current.rolePromptModes ??= {};
  const persona = promptReader(personaField, personaField.querySelector('textarea'), { label: personaLabel, mode: promptModes[role.role_id] || 'read',
    onMode: mode => { promptModes[role.role_id] = mode; },
    assistant: typeof openManagementRequest === 'function' ? async () => {
      if (state.dirty && !await askConfirm({ title: '先离开未保存的角色配置？', body: ['管理助手读取的是已保存的角色配置，这里未保存的修改不会带过去。'], action: '打开管理助手' })) return;
      const request = isManagerRole
        ? '我想调整 Manager 角色「任务内编排提示词」里的团队协作流程（仅用于单个任务启动后，不包含外部事件分派）。请先读取 Manager 角色当前的任务内编排提示词，用 Mermaid 流程图画出现在的流程；我说明要改的地方后，再画出修改后的流程图并列出变更要点，等我确认后再保存。要调整的是：'
        : `我想调整角色「${roleConfigName(role)}」（${role.role_id}）提示词里的工作流程。请先读取这个角色当前的提示词，用 Mermaid 流程图画出现在的流程；我说明要改的地方后，再画出修改后的流程图并列出变更要点，等我确认后再保存。要调整的是：`;
      await openManagementRequest(current.id, request);
    } : null });
  prompts.append(persona, note(isManagerRole ? rolePageText('managerPromptNote') : rolePageText('promptNote')), button('恢复角色模板', async () => {
    if (!await askConfirm({ title: '恢复角色模板？', body: [`当前${isManagerRole ? '任务内编排提示词' : '角色提示词'}将替换为默认模板，保存后生效。`], action: '恢复模板' })) return;
    role.persona_prompt = (Object.hasOwn(state.data.role_templates, role.role_id) ? state.data.role_templates[role.role_id] : state.data.role_templates.observer); markRoleDirty(state); redraw();
  }));
  group('permissions', '权限', advanced).append(rolePermissionEditor(role, state));
  const budget = group('budget', '预算', advanced);
  const isCustomBudget = role.budget_policy_ref.id !== 'entry-default';
  budget.append(roleSegments('预算方式', '预算方式', isCustomBudget ? 'custom' : 'entry-default', [['entry-default', '沿用默认限制'], ['custom', '自定义限制']], mode => {
    const old = role.budget_policy_ref;
    role.budget_policy_ref = mode === 'entry-default'
      ? { id: 'entry-default' }
      : { id: 'bounded', max_turns: old.max_turns || 32, max_output_tokens: old.max_output_tokens || 4096 };
    markRoleDirty(state);
    redraw();
  }));
  budget.append(note('留空项沿用任务与模型默认上限；自定义上限仅对当前角色生效。'));
  if (isCustomBudget) {
    for (const [key, title, min, max] of budgetFields) {
      const control = input(key, role.budget_policy_ref[key] ?? '', { type: 'number', min, max, step: 1 });
      budget.append(field(title, roleBound(control, value => {
        if (value === '') delete role.budget_policy_ref[key];
        else role.budget_policy_ref[key] = Number(value);
        syncRoleBudgetPolicyId(role.budget_policy_ref);
      }, state)));
    }
  }
  if (!(state.data.required_roles || ['manager', 'qa']).includes(role.role_id)) group('danger', '删除角色', advanced).append(button('删除这个角色', async () => {
    if (!await askConfirm({ title: '删除角色 ' + roleConfigName(role) + '？', body: ['保存后该角色不再参与新任务，正在运行的角色也会停止使用工具。'], action: '删除角色' })) return;
    state.draft.roles = state.draft.roles.filter(entry => entry !== role);
    if (state.data.configuration.roles.some(entry => entry.role_id === role.role_id)) state.draft.deleted_roles = [...new Set([...(state.draft.deleted_roles || []), role.role_id])]; markRoleDirty(state); current.item = null; history.replaceState(null, '', `#/projects/${current.id}/roles`); redraw(); }, 'quiet destructive'));
  section.append(advanced);
  return section;
}
