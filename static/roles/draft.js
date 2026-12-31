// Role settings share one draft across the overview and role pages. Only an explicit save changes the configuration.
const budgetFields = [['max_turns', '单次运行最多模型轮数', 4, 256], ['max_output_tokens', '单次输出最多 token', 256, 32768], ['max_total_tokens', '任务累计 token', 1000, 100000000], ['max_model_requests', '任务累计模型请求', 1, 10000], ['max_tool_calls', '任务累计工具调用', 1, 10000], ['max_wall_seconds', '任务累计秒数', 60, 86400]];

function roleSelect(name, value, choices, change) {
  const select = document.createElement('select'); select.name = name; select.setAttribute('aria-label', name);
  for (const choice of choices) { const [id, title, disabled] = choice; const option = new Option(title, id); option.disabled = !!disabled; select.add(option); }
  if (!Array.from(select.querySelectorAll('option')).some(option => option.value === String(value ?? ''))) select.add(new Option(`当前选项不可用：${value}`, value));
  select.value = value ?? ''; select.addEventListener('change', () => change(select.value)); return select;
}
// The same for a few fixed choices, given as [value, title, detail, disabled] and all visible at once. `name` stays the
// accessible name, as in roleSelect; a saved value that is no longer offered stays chosen and says so.
function roleSegments(label, name, value, choices, change) {
  const current = String(value ?? ''), listed = choices.some(([id]) => id === current);
  return segmentedField(label, listed ? choices : [...choices, [current, `当前选项不可用：${value}`]], { name, ariaLabel: name, value: current, onChange: change });
}
// The list states which revision is in force and whether the draft has moved away from it; every control that
// dirties the draft refreshes that line, so "saved" and "edited but not saved" are never confused.
let roleDraftStatus = null;
// A project without a configuration of its own runs the built-in defaults and follows their updates (#1068).
const roleVersionText = state => plainSaveStatus(!!state.dirty, { configured: state.data.configured !== false, unconfiguredText: rolePageText('followsDefault') });
function markRoleDirty(state) {
  state.dirty = true;
  const text = roleVersionText(state);
  document.querySelectorAll('[data-role-version]').forEach(el => { el.textContent = text; });
  if (roleDraftStatus) roleDraftStatus.textContent = text;
  // Show「保存」without waiting for a full redraw (e.g. after a prompt edit). Leaving the defaults is said at once.
  const status = state.data.configured === false ? rolePageText('defaultDirty') : text;
  if (state.saveBar) state.saveBar.refresh({ dirty: true, status, saveLabel: '保存' });
  else state.redraw?.();
}
function roleBound(control, change, state) {
  const edit = () => { change(control.type === 'checkbox' ? control.checked : control.value); markRoleDirty(state); };
  control.addEventListener('input', edit); control.addEventListener('change', edit); return control;
}
function roleText(label, object, key, state, { multiline = false, ...attributes } = {}) {
  const raw = object[key];
  const shown = key === 'responsibility' ? roleConfigDuty(object.role_id, raw) : raw;
  return field(label, roleBound((multiline ? textarea : input)(key, shown, attributes), value => { object[key] = value; }, state));
}
function requiredRoleLocked(role) {
  return ['manager', 'qa'].includes(role.role_id);
}
function requiredEnableReason(role) {
  if (!requiredRoleLocked(role)) return '';
  return rolePageText('requiredEnable')(roleConfigName(role));
}
// `reason` explains a locked required-role control (#569); `redraw` refreshes per-row list status on change (d016f0ed).
function roleCheck(label, object, key, state, disabled = false, { reason = '', redraw = null } = {}) {
  const wrap = checkbox(key, object[key], label), control = wrap.querySelector('input');
  control.disabled = disabled;
  wrap.classList.add('role-enable');
  roleBound(control, value => { object[key] = value; }, state);
  if (redraw) control.addEventListener('change', redraw);
  if (!disabled || !reason) return wrap;
  control.setAttribute('aria-disabled', 'true');
  const why = element('p', reason, 'role-enable-reason muted');
  why.setAttribute('data-testid', 'role-enable-reason');
  const block = element('div', '', 'role-enable-block');
  block.append(wrap, why);
  // One space-free id per role, so every locked row in the list points at its own reason.
  why.id = 'role-enable-reason-' + String(object.role_id || control.id || key).replace(/[^A-Za-z0-9_-]/g, '-');
  control.setAttribute('aria-describedby', why.id);
  return block;
}
function roleChoices(title, object, key, choices, state) {
  const group = element('fieldset', '', 'role-choices'); group.append(element('legend', title));
  for (const [id, caption] of choices) {
    const wrap = checkbox(key + ':' + id, (object[key] || []).includes(id), caption), control = wrap.querySelector('input');
    roleBound(control, checked => { object[key] = checked ? [...new Set([...(object[key] || []), id])] : (object[key] || []).filter(value => value !== id); if (['role_ids', 'tools'].includes(key) && !object[key].length) delete object[key]; }, state); group.append(wrap);
  }
  return group;
}
function isRoleLocalConfigSource(source) {
  return source === 'local_config' || source === 'subscription';
}
function roleModelPicker(role, state, redraw) {
  const { data } = state, backend = data.harnesses.find(entry => entry.id === role.harness_ref.id);
  const localConfig = isRoleLocalConfigSource(role.harness_ref?.model_source);
  const external = !!backend?.externalModel;
  const supportedApis = backend?.model_api || [];
  const defaultLabel = localConfig ? '模型由项目电脑内的配置决定' : external ? 'Agent 自带模型' : '继承项目默认模型';
  const select = roleSelect(role.role_id + ' 模型', localConfig ? '' : (role.model_profile_ref?.model_id || ''), [['', defaultLabel], ...(data.models || []).map(model => {
    const iface = model.protocol?.interface_type || null;
    const unsupported = iface && supportedApis.length && !supportedApis.includes(iface);
    const label = model.name + (model.provider_name ? ' · ' + model.provider_name : '') + (iface ? ` [${iface}]` : '') + (model.shared ? '（共享）' : '') + (unsupported ? '（协议不兼容）' : '');
    return [model.id, label];
  })], id => {
    markRoleDirty(state);
    role.model_profile_ref = id ? { model_id: id } : null;
  });
  if (redraw) select.addEventListener('change', redraw);
  select.disabled = external || localConfig; return select;
}
// Manager and QA run only on Pi (#1337): when a single backend declares the role's kind and the role already uses it, the
// editor shows that backend instead of offering a choice.
function roleFixedBackend(role, state) {
  const able = state.data.backends.filter(backend => backend.kinds.includes(role.kind));
  return able.length === 1 && able[0].id === role.harness_ref.id ? able[0] : null;
}
function roleBackendPicker(role, state, redraw) {
  const candidates = state.data.backends.filter(backend => backend.kinds.includes(role.kind) || backend.id === role.harness_ref.id);
  return roleSelect(role.role_id + ' Agent 后端', role.harness_ref.id, candidates.map(backend => [
    backend.id,
    backend.name + (backend.recommended ? '（推荐）' : '') + (backend.runtime_status && !backend.runtime_status.ready ? '（未就绪）' : '') + (backend.available ? '' : '（尚不可用）'),
    !backend.available || !backend.kinds.includes(role.kind),
  ]), id => {
    const info = state.data.backends.find(entry => entry.id === id);
    const supportsLocal = !!info?.supported_model_sources?.some(isRoleLocalConfigSource);
    const keepLocal = supportsLocal && isRoleLocalConfigSource(role.harness_ref?.model_source);
    role.harness_ref = supportsLocal ? { id, model_source: keepLocal ? 'local_config' : 'gateway' } : { id };
    markRoleDirty(state);
    if (state.data.harnesses.find(backend => backend.id === id)?.externalModel || keepLocal) role.model_profile_ref = null;
    redraw();
  });
}
function roleModelSourcePicker(role, state, redraw) {
  const currentSource = isRoleLocalConfigSource(role.harness_ref?.model_source) ? 'local_config' : 'gateway';
  return roleSegments('模型来源', role.role_id + ' 模型来源', currentSource, [
    ['gateway', '平台模型', '经平台统一透传网关调用。'],
    ['local_config', '项目电脑内自行配置', '用项目电脑里的配置，平台不注入模型配置。'],
  ], source => {
    role.harness_ref = { id: role.harness_ref.id, model_source: source === 'local_config' ? 'local_config' : 'gateway' };
    if (source === 'local_config') role.model_profile_ref = null;
    markRoleDirty(state);
    redraw();
  });
}
function roleBackendRuntimeBox(role, state) {
  const info = (state.data.backends || []).find(entry => entry.id === role.harness_ref.id);
  const rt = info?.runtime_status;
  if (!rt) return null;
  // #1042/#1192: a driver whose install and version are managed by its own product (one registered by integration
  // code, outside the Agent tool volume) is not a tool-volume CLI. The box states that declaration; it must not report
  // the CLI missing or send anyone to the Claude Code / Codex tool volume, which cannot install such a product.
  if (rt.source === 'declaration') {
    const declaredBox = element('div', '', 'role-backend-runtime');
    declaredBox.dataset.testid = 'backend-runtime-status';
    declaredBox.dataset.source = 'declaration';
    const declaredHead = element('p', '', 'muted');
    declaredHead.append(badge('由产品管理', 'warning'), ' ',
      `${info.name} 由产品声明管理：在项目电脑内执行，安装与版本由产品自身管理，控制台尚未检查。`);
    declaredBox.append(declaredHead, facts([
      ['执行位置', '项目电脑内（后端声明）'],
      ['安装与版本', '由产品自身管理（控制台未检查）'],
      // A declaration row does not by itself mean the driver brings its own model: a workspace/task-tools driver
      // without `externalModel` still resolves the project's model through the relay (#1192 review F6).
      ['模型中转', info.model_source === 'external_harness' ? '由产品自身管理' : '平台网关（按角色配置解析）'],
    ]));
    return declaredBox;
  }
  const cliReady = !!(rt.config_override || rt.selected_version);
  if (role.harness_ref.id === 'antigravity_cli') {
    const accounts = Array.isArray(rt.cli_subscriptions?.accounts) ? rt.cli_subscriptions.accounts : [];
    const explicitId = role.harness_ref?.subscription_account_id || '';
    const matchedAccount = explicitId ? accounts.find(a => a.id === explicitId) : accounts[0];
    const subReady = Boolean(matchedAccount);
    const overallReady = cliReady && subReady;
    const box = element('div', '', 'role-backend-runtime');
    box.dataset.testid = 'backend-runtime-status';
    const head = element('p', '', 'muted');
    const summaryText = !cliReady
      ? (rt.reason || 'Antigravity CLI 尚未安装在只读工具卷中。')
      : explicitId && !matchedAccount
        ? '此角色绑定的订阅账号已停用或不存在，请在下方切换为其他可用订阅账号。'
        : !accounts.length
          ? '尚未登录可用的 Antigravity CLI 订阅账号，请先在系统设置中完成 OAuth 登录。'
          : `Antigravity CLI 已就绪，将使用订阅账号「${matchedAccount.label}」经控制面 UDS 中转调用（零真实凭据入容器）。`;
    head.append(badge(overallReady ? '可用' : '未就绪', overallReady ? 'success' : 'warning'), ' ', summaryText);
    const unselectedVersion = rt.cli_installed ? '无可用兼容版本' : '未安装';
    box.append(head, facts([
      ['工具卷', `${rt.volume_root}（${rt.volume_present ? '已挂载' : '未挂载'}）`],
      ['兼容版本范围', rt.compatible_range || '—'],
      ['当前选用版本', rt.selected_version || (rt.config_override ? '本地路径覆盖' : unselectedVersion)],
      ['可用订阅账号', accounts.length ? `${accounts.length} 个已启用` : '暂无可用账号'],
      ['凭据隔离', '真实 OAuth 凭据仅驻留控制面数据库，容器内只注入短时占位令牌'],
    ]));
    const isAdmin = typeof me === 'object' && me && me.role === 'super_admin';
    if (!cliReady) {
      if (isAdmin) box.append(consoleLink('#/settings/computers?tab=tools', '打开工具卷设置', '安装、升级或删除 Antigravity CLI'));
      else box.append(note('请平台管理员在「系统设置 → 工作电脑与工具」中安装 Antigravity CLI。'));
    }
    if (!subReady) {
      if (isAdmin) box.append(consoleLink('#/settings/models?tab=subscriptions', '前往登录 CLI 订阅账号', '在系统设置中完成 Antigravity CLI 无头 OAuth 登录'));
      else box.append(note('请平台管理员在「系统设置 → 共享模型 → CLI 订阅账号」中登录或启用订阅账号。'));
    }
    return box;
  }
  const isLocalConfig = isRoleLocalConfigSource(role.harness_ref?.model_source);
  const localStatus = rt.subscription || null;
  const backendMeta = (state.data.harnesses || []).find(entry => entry.id === role.harness_ref.id);
  const supportedApis = backendMeta?.model_api || [];
  let roleModelReady = false, targetModelId = null, targetModelName = null, targetModelApi = null, targetSourceLabel = '', conn = null, relayText = '';
  if (isLocalConfig) {
    if (localStatus?.configured === true) {
      roleModelReady = true;
      relayText = '项目电脑内自行配置（已检测到配置文件，不注入平台模型配置）';
    } else if (localStatus?.configured === false) {
      roleModelReady = false;
      relayText = '未检测到配置文件（请先在「项目设置 → 模型」写入，否则启动任务时将拒绝执行）';
    } else {
      roleModelReady = true;
      relayText = '项目电脑内自行配置（项目电脑当前未运行，暂无法检查配置文件）';
    }
  } else if (role.model_profile_ref?.model_id) {
    const chosen = (state.data.models || []).find(entry => entry.id === role.model_profile_ref.model_id);
    if (chosen) {
      targetModelId = chosen.id; targetModelName = chosen.name; targetModelApi = chosen.protocol?.interface_type || role.model_profile_ref.api || null; targetSourceLabel = '角色指定模型'; conn = chosen.connectivity || null;
      if (targetModelApi && supportedApis.length && !supportedApis.includes(targetModelApi)) {
        roleModelReady = false;
        relayText = `${targetModelName} 使用 ${targetModelApi} 协议，${info.name} 仅支持 ${supportedApis.join('、')}（统一透传网关不做跨协议转换）`;
      } else {
        roleModelReady = true;
      }
    } else {
      relayText = '未就绪（本角色指定的模型不可用或缺少凭据）';
    }
  } else if (rt.resolved_model && rt.resolved_model.source !== 'role') {
    const chosen = (state.data.models || []).find(entry => entry.id === rt.resolved_model.id);
    targetModelId = rt.resolved_model.id; targetModelName = rt.resolved_model.name; targetModelApi = chosen?.protocol?.interface_type || null;
    targetSourceLabel = '项目默认模型';
    conn = chosen?.connectivity || rt.connectivity || null;
    if (targetModelApi && supportedApis.length && !supportedApis.includes(targetModelApi)) {
      roleModelReady = false;
      relayText = `${targetModelName} 使用 ${targetModelApi} 协议，${info.name} 仅支持 ${supportedApis.join('、')}（统一透传网关不做跨协议转换）`;
    } else {
      roleModelReady = true;
    }
  } else if (rt.config_override) {
    roleModelReady = true;
    relayText = '本地配置覆盖（连通性未探测）';
  } else {
    relayText = rt.model_count > 0
      ? `未配置项目默认模型（项目已有 ${rt.model_count} 个带密钥模型，请在项目设置选择默认模型或为本角色指定模型）`
      : '未配置（需先添加上游模型与凭据）';
  }
  if (roleModelReady && targetModelName) {
    if (conn?.state === 'ok') relayText = `已配置 ${targetModelName}（${targetSourceLabel}）· 连通正常${conn.http_status ? '（HTTP ' + conn.http_status + '）' : ''}`;
    else if (conn?.state === 'failed') relayText = `已配置 ${targetModelName}（${targetSourceLabel}）· 连通失败：${conn.detail || conn.error || '请求失败'}`;
    else relayText = `已配置 ${targetModelName}（${targetSourceLabel} · 连通性未探测）`;
  }
  const overallReady = cliReady && roleModelReady;
  const connFailed = overallReady && conn?.state === 'failed';
  const box = element('div', '', 'role-backend-runtime');
  box.dataset.testid = 'backend-runtime-status';
  const head = element('p', '', 'muted');
  const statusLabel = !overallReady ? '未就绪' : connFailed ? '连通异常' : '可用';
  const statusTone = !overallReady || connFailed ? 'warning' : 'success';
  const summaryText = !cliReady
    ? (rt.reason || `${info.name} 容器运行条件尚未就绪。`)
    : !roleModelReady
      ? relayText
      : isLocalConfig
        ? `${info.name} 已选择「项目电脑内自行配置」模式，平台不注入模型配置。`
        : connFailed
          ? `${info.name} CLI 已就绪，但模型 ${targetModelName} 连通探测或最近请求失败（${conn.detail || conn.error || '请求失败'}）。`
          : `${info.name} 容器运行配置已就绪（${conn?.state === 'ok' ? '最近连通正常' : '模型连通性未探测'}）。`;
  head.append(badge(statusLabel, statusTone), ' ', summaryText);
  const unselectedVersion = rt.cli_installed ? '无可用兼容版本' : '未安装';
  box.append(head, facts([
    ['工具卷', `${rt.volume_root}（${rt.volume_present ? '已挂载' : '未挂载'}）`],
    ['兼容版本范围', rt.compatible_range || '—'],
    ['已安装版本', rt.installed_versions?.length ? rt.installed_versions.join(', ') : (rt.config_override ? '本地配置覆盖' : '未安装')],
    ['当前选用版本', rt.selected_version || (rt.config_override ? '本地配置覆盖' : unselectedVersion)],
    [isLocalConfig ? '模型配置' : '容器内模型中转', relayText],
  ]));
  // #740 / #1260: all 4 tool-volume agents (Claude Code, Codex, iCode, WorkSwarm) are managed in global settings.
  if (!cliReady) {
    if (typeof me === 'object' && me && me.role === 'super_admin') box.append(consoleLink('#/settings/computers?tab=tools', '打开工具卷设置', '安装、升级或删除第三方 Agent 工具'));
    else box.append(note('请平台管理员在「系统设置 → 工作电脑与工具」中安装兼容版本。'));
  }
  if (overallReady && targetModelId && state.data.can_edit !== false && typeof current === 'object' && current?.id) {
    const repoId = current.id, tokenSnapshot = typeof renderToken === 'number' ? renderToken : 0;
    const probeNote = element('span', '', 'muted');
    const probeBtn = button(state.probingModel ? '正在探测…' : '探测模型连通性', async () => {
      if (state.probingModel) return;
      state.probingModel = true; probeBtn.disabled = true; probeBtn.textContent = '正在探测…'; probeNote.textContent = '';
      try {
        const res = await api(`/api/repositories/${repoId}/roles/probe-model`, 'POST', { model_id: targetModelId, role: role.role_id, workflow: state.data.workflow });
        if (res?.connectivity) {
          const modelEntry = (state.data.models || []).find(entry => entry.id === targetModelId);
          if (modelEntry) modelEntry.connectivity = res.connectivity;
          for (const b of state.data.backends || []) {
            if (b.runtime_status?.resolved_model?.id === targetModelId) b.runtime_status.connectivity = res.connectivity;
          }
        }
        state.probingModel = false;
        if (current?.id === repoId && current?.section === 'roles' && (typeof renderToken !== 'number' || renderToken === tokenSnapshot)) state.redraw?.();
      } catch (err) {
        state.probingModel = false;
        if (current?.id === repoId && current?.section === 'roles' && (typeof renderToken !== 'number' || renderToken === tokenSnapshot) && probeBtn.isConnected) {
          probeBtn.disabled = false;
          probeBtn.textContent = '探测模型连通性';
          probeNote.textContent = `探测失败：${err.message ? readErrorText(err) : (err.code || '请求错误')}`;
        }
      }
    }, 'quiet');
    probeBtn.dataset.testid = 'probe-role-model';
    probeBtn.disabled = !!state.probingModel;
    const actions = element('p', '', 'role-runtime-actions');
    actions.append(probeBtn, ' ', probeNote);
    box.append(actions);
  }
  return box;
}
function roleAntigravityConfigControls(role, state, redraw) {
  const info = (state.data.backends || []).find(entry => entry.id === 'antigravity_cli');
  const accounts = Array.isArray(info?.runtime_status?.cli_subscriptions?.accounts)
    ? info.runtime_status.cli_subscriptions.accounts
    : [];
  const explicitId = role.harness_ref?.subscription_account_id || '';
  const effectiveAccount = explicitId ? (accounts.find(a => a.id === explicitId) || null) : (accounts[0] || null);

  const wrap = element('div', '', 'role-sub-config');
  wrap.dataset.testid = 'role-antigravity-config';

  const defaultAccountLabel = accounts[0]
    ? `默认启用账号（${accounts[0].label}${accounts[0].email ? ' · ' + accounts[0].email : ''}）`
    : '默认启用账号（当前暂无可用账号）';
  const accountChoices = [
    ['', defaultAccountLabel],
    ...accounts.map(a => [
      a.id,
      `${a.label}${a.email ? ' · ' + a.email : ''}${a.user_tier ? ` [${a.user_tier}]` : ''}`,
    ]),
  ];
  const accountSelect = roleSelect(role.role_id + ' CLI 订阅账号', explicitId, accountChoices, val => {
    const nextRef = { ...role.harness_ref, id: 'antigravity_cli' };
    if (val) nextRef.subscription_account_id = val;
    else delete nextRef.subscription_account_id;
    role.harness_ref = nextRef;
    markRoleDirty(state);
    redraw();
  });
  accountSelect.dataset.testid = 'role-sub-account-select';
  wrap.append(field('CLI 订阅账号', accountSelect));

  if (effectiveAccount) {
    const quotaBox = element('div', '', 'role-sub-quota-card');
    quotaBox.dataset.testid = 'role-sub-quota-card';
    const quotaHead = element('div', '', 'role-sub-quota-head');
    const titleSpan = element('div', '', 'role-sub-quota-title');
    titleSpan.append(
      element('strong', `当前账号额度：${effectiveAccount.label}`),
      ...(effectiveAccount.email ? [element('span', effectiveAccount.email, 'muted')] : []),
      ...(effectiveAccount.user_tier ? [badge(effectiveAccount.user_tier, 'info')] : []),
    );
    quotaHead.append(titleSpan);
    if (typeof me === 'object' && me && me.role === 'super_admin') {
      const manageLink = element('a', '管理订阅账号 →', 'role-sub-manage-link');
      manageLink.href = '#/settings/models?tab=subscriptions';
      quotaHead.append(manageLink);
    }
    quotaBox.append(quotaHead);
    if (typeof renderCliSubscriptionQuota === 'function') {
      quotaBox.append(renderCliSubscriptionQuota(effectiveAccount, { compact: true }));
    }
    if (effectiveAccount.usage_checked_at) {
      quotaBox.append(element('p', `最近刷新于 ${timeText(effectiveAccount.usage_checked_at)}`, 'muted role-sub-checked-at'));
    }
    wrap.append(quotaBox);
  } else if (explicitId) {
    wrap.append(element('p', '该角色原绑定的订阅账号当前不可用（已停用或删除），请切换到其他启用账号或改为「默认启用账号」。', 'view-error'));
  }

  const models = Array.isArray(effectiveAccount?.models) ? effectiveAccount.models : [];
  const currentModelId = role.harness_ref?.model || '';
  const selectedModelMeta = models.find(m => m.id === currentModelId) || null;
  const modelChoices = [
    ['', '跟随 CLI 默认模型'],
    ...models.map(m => [m.id, `${m.display_name || m.id}${m.recommended ? '（推荐）' : ''}`]),
  ];
  const modelSelect = roleSelect(role.role_id + ' Antigravity 模型', currentModelId, modelChoices, val => {
    const nextRef = { ...role.harness_ref, id: 'antigravity_cli' };
    if (val) nextRef.model = val;
    else delete nextRef.model;
    const nextMeta = models.find(m => m.id === val);
    if (nextMeta && (!Array.isArray(nextMeta.efforts) || !nextMeta.efforts.length || (nextRef.effort && !nextMeta.efforts.includes(nextRef.effort)))) {
      delete nextRef.effort;
    }
    role.harness_ref = nextRef;
    markRoleDirty(state);
    redraw();
  });
  modelSelect.dataset.testid = 'role-sub-model-select';

  const effortMap = typeof antigravityEffortLabels === 'object' ? antigravityEffortLabels : {
    none: '关闭 (none)', low: '低 (low)', medium: '中 (medium)', high: '高 (high)', xhigh: '超高 (xhigh)', max: '最大 (max)',
  };
  const effortOrder = ['none', 'low', 'medium', 'high', 'xhigh', 'max'];
  const currentEffort = role.harness_ref?.effort || '';
  let supportedEfforts = [];
  if (selectedModelMeta) {
    supportedEfforts = Array.isArray(selectedModelMeta.efforts) ? [...selectedModelMeta.efforts] : [];
  } else {
    const union = new Set();
    for (const m of models) {
      if (Array.isArray(m.efforts)) {
        for (const e of m.efforts) union.add(e);
      }
    }
    supportedEfforts = effortOrder.filter(e => union.has(e));
  }
  if (currentEffort && !supportedEfforts.includes(currentEffort)) {
    supportedEfforts.push(currentEffort);
  }
  const effortDefaultLabel = selectedModelMeta?.default_effort
    ? `跟随模型默认（${effortMap[selectedModelMeta.default_effort] || selectedModelMeta.default_effort}）`
    : supportedEfforts.length
      ? '跟随模型默认'
      : selectedModelMeta
        ? '跟随模型默认（当前模型无独立思考档位）'
        : '跟随模型默认（当前账号模型无独立思考档位）';
  const effortChoices = [
    ['', effortDefaultLabel],
    ...supportedEfforts.map(level => [level, effortMap[level] || level]),
  ];
  const effortSelect = roleSelect(role.role_id + ' 思考强度档位', currentEffort, effortChoices, val => {
    const nextRef = { ...role.harness_ref, id: 'antigravity_cli' };
    if (val) nextRef.effort = val;
    else delete nextRef.effort;
    role.harness_ref = nextRef;
    markRoleDirty(state);
    redraw();
  });
  effortSelect.dataset.testid = 'role-sub-effort-select';
  if (!supportedEfforts.length && !currentEffort) {
    effortSelect.disabled = true;
  }

  const grid = element('div', '', 'field-grid role-sub-model-grid');
  grid.append(field('模型（可选）', modelSelect), field('思考强度档位（可选）', effortSelect));
  wrap.append(grid);
  wrap.append(note('模型与思考档位清单来自所选订阅账号的真实 CLI / ACP 探测结果；仅当所选模型支持独立思考档位时可选。'));
  return wrap;
}
const permissionModeLabels = { none: '无权限', read: '只读', write: '读写', allow: '允许', deny: '不允许', custom: '待迁移：保留原有操作' };
// A GitHub resource's write saved before the ladder (#1540): it counts through the GitHub write tier, not on its own.
const legacyGithubWriteLabel = '读写（旧配置，按「GitHub 写入」档位计）';
// The GitHub write ladder (#1540), the same tiers as the project's capability ceiling. A view may send its own options.
const githubWriteTierOptions = [['read', '只读'], ['comment', '可评论'], ['issue', '可提 Issue'], ['develop', '可开 PR'], ['merge', '可合并']];
// `defaults`, when given (a project role's built-in permissions), shows the items that differ from them and folds the rest
// under one 「与默认相同」 summary (#850); without it every item is listed, as the service roles page does.
// tier: the holder's GitHub write tier when its items do not save one yet (read from its per-resource writes); options: the
// tiers with what each allows; defaultTier: the tier of `defaults`. The tier is one more item: shown once, folded when it
// equals the default.
function permissionEditor(permissions, items, change, prefix = '', fixed = false, defaults = null, { tier = null, options = null, defaultTier = null } = {}) {
  const box = element('div', '', 'role-permissions');
  box.append(note('任务执行、虚拟电脑、已绑定技能与会话读写默认可用；项目权限上限与外部授权仍会校验。'));
  if (fixed) box.append(note('全部能力已允许；实际执行仍受当前用户授权与项目范围约束。'));
  const same = item => !!defaults && Object.hasOwn(defaults, item.id) && permissions[item.id] === defaults[item.id];
  const tierSame = !!defaults && (permissions.github_write ?? tier ?? 'read') === (defaultTier ?? 'read');
  const groups = (shown, host, withTier) => {
    for (const [group, title] of [['platform', '平台能力'], ['github', 'GitHub']]) {
      const listed = shown.filter(item => item.group === group), tierHere = group === 'github' && withTier && items.some(item => item.group === 'github');
      if (!listed.length && !tierHere) continue;
      const section = element('fieldset', '', 'role-permission-group'); section.append(element('legend', title));
      if (tierHere) section.append(githubWriteRow(permissions, change, prefix, fixed, tier, options));
      if (group === 'github') section.append(note('资源只读开放查询工具；「GitHub 写入」档位控制受控 github_write（默认仅 Manager 可写；检视结论、开 PR 等确定性任务交付由任务授权控制，不需要这里的写入档位；不能扩大 App 安装授权）。'));
      for (const item of listed) section.append(permissionRow(permissions, item, change, prefix, fixed));
      host.append(section);
    }
  };
  const differing = items.filter(item => !same(item)), rest = items.filter(same), tierItem = items.some(item => item.group === 'github') ? 1 : 0;
  if (defaults && !differing.length && tierSame) box.append(note('全部权限与这个角色的默认值相同。'));
  groups(differing, box, !tierSame);
  if (rest.length || (tierSame && tierItem)) {
    const fold = element('details', '', 'fold role-permission-defaults'); fold.setAttribute('data-testid', 'role-permission-defaults');
    fold.append(element('summary', `与默认相同的 ${rest.length + (tierSame ? tierItem : 0)} 项`)); groups(rest, fold, tierSame); box.append(fold);
  }
  return box;
}
// One GitHub write tier for the holder (#1540). Choosing one saves it and turns the per-resource items into reads only.
function githubWriteRow(permissions, change, prefix, fixed, tier, options) {
  const fallbackDetail = id => (typeof projectCeilingOptions !== 'undefined' ? projectCeilingOptions.find(([level]) => level === id)?.[2] : '') || '';
  const entries = (options?.length
    ? options.map(option => [option.id, option.title, option.scope || fallbackDetail(option.id)])
    : githubWriteTierOptions.map(([id, title]) => [id, title, fallbackDetail(id)]));
  const currentTier = permissions.github_write ?? tier ?? (fixed ? 'merge' : 'read');
  const suffix = '每条写入还要项目权限上限够到这一档；直接写分支另需项目打开「允许直接写分支」，合并按自动合并策略。';
  const ladder = automationLadder({
    name: `${(prefix || 'role').trim().replace(/[^a-zA-Z0-9_-]/g, '_')}_github_write`,
    legend: 'GitHub 写入',
    ariaLabel: prefix + 'GitHub 写入',
    options: githubWriteLadderItems(entries),
    value: currentTier,
    compact: true,
    disabled: fixed,
    disabledTipText: '该内置角色的 GitHub 写入档位固定，不可修改。',
    summaryFormatter: active => (active.detail ? active.detail + '。' : '') + suffix,
    onChange: value => { permissions.github_write = value; change(); },
  });
  const row = element('div', '', 'role-permission-row role-permission-ladder-row');
  row.append(ladder);
  if (!permissions.github_write && tier) row.append(note('这个角色的档位是按旧的逐项读写推算的；选择一档后按该档保存，各资源只保留读取。'));
  return row;
}
function permissionRow(permissions, item, change, prefix, fixed) {
  const choices = item.modes.map(mode => [mode, permissionModeLabels[mode]]);
  if (permissions[item.id] === 'custom') choices.unshift(['custom', permissionModeLabels.custom, '', true]);
  if (permissions[item.id] === 'write' && !item.modes.includes('write')) choices.push(['write', legacyGithubWriteLabel, '', true]);
  const control = roleSegments(item.name, prefix + item.name + (prefix ? '权限' : ''), permissions[item.id], choices, value => { permissions[item.id] = value; change(); });
  control.disabled = fixed || item.supported === false;
  const row = element('div', '', 'role-permission-row'); row.append(control, note(item.detail));
  if (item.supported === false) row.append(note('当前没有通用角色执行工具；仅在已有专用入口提供。'));
  if (permissions[item.id] === 'custom') {
    const detail = item.id === 'computer' ? `文件：${permissionModeLabels[permissions.legacy_repository]}；命令：${permissionModeLabels[permissions.legacy_commands]}`
      : item.id === 'project_tasks' ? `其他任务：${permissionModeLabels[permissions.legacy_project_tasks || 'none']}；协调：${permissionModeLabels[permissions.legacy_coordination || 'none']}；调度：${permissionModeLabels[permissions.legacy_nomination || 'deny']}；旧派活附带任务控制：${permissionModeLabels[permissions.legacy_delegation_controls || 'deny']}`
      : Object.entries(permissions).filter(([key,value]) => key.startsWith('legacy_' + item.id.slice(7) + '_') && value === 'allow')
        .map(([key]) => ({ read: '读取', create: '创建', reply: '评论', labels: '分类标签', publish: '发布候选', report: '追加报障', write: '全部写入' })[key.split('_').at(-1)]).filter(Boolean).join('、');
    row.append(note('旧配置保留的能力：' + (detail || '无') + '。选择新等级后按该等级生效，新增能力不会静默启用。'));
  }
  return row;
}
function rolePermissionEditor(role, state) {
  const defaults = state.data.permission_defaults?.[role.role_id] ?? state.data.role_defaults?.[role.role_id]?.permissions ?? null;
  return permissionEditor(role.permissions, state.data.permission_items || [], () => markRoleDirty(state), role.role_id + ' ', false, defaults,
    { tier: state.data.write_tiers?.[role.role_id] ?? null, options: state.data.github_write_tiers, defaultTier: state.data.default_write_tiers?.[role.role_id] ?? null });
}
// Arrays of named records merge by identity; order-sensitive lists (tools, dependencies, files) stay atomic.
// Undefined means removal. A conflicting removal cannot silently delete another editor's changes.
function mergeRoleDraft(base, draft, latest, choices = {}) {
  const conflicts = [], equal = (a, b) => JSON.stringify(a) === JSON.stringify(b), clone = value => structuredClone(value);
  const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
  const merge = (before, local, remote, path) => {
    if (equal(local, before)) return clone(remote);
    if (equal(remote, before) || equal(local, remote)) return clone(local);
    const key = path.length === 1 && ({ roles: 'role_id', skills: 'id' })[path[0]];
    if (key && [before, local, remote].every(value => Array.isArray(value) && value.every(row => object(row) && typeof row[key] === 'string'))) {
      const maps = [before, local, remote].map(rows => new Map(rows.map(row => [row[key], row]))), rows = [];
      for (const id of new Set([...remote.map(row => row[key]), ...local.map(row => row[key])])) {
        const row = merge(...maps.map(map => map.get(id)), [...path, id]); if (row !== undefined) rows.push(row);
      }
      return rows;
    }
    if ([before, local, remote].every(object)) {
      const merged = {};
      for (const key of new Set([...Object.keys(before), ...Object.keys(local), ...Object.keys(remote)])) {
        const value = merge(before[key], local[key], remote[key], [...path, key]); if (value !== undefined) merged[key] = value;
      }
      return merged;
    }
    const id = JSON.stringify(path), choice = choices[id];
    conflicts.push({ id, path, before: clone(before), draft: clone(local), latest: clone(remote), resolved: ['draft', 'latest'].includes(choice) });
    return clone(choice === 'draft' ? local : remote);
  };
  return { draft: merge(base, draft, latest, []), conflicts };
}
// The draft is the configuration in force, defaults included: the server alone defines the recommended values.
function editableRoleDraft(data) {
  const config = data.configuration;
  return {
    controller: { role: config.controller.role },
    roles: config.roles.map(role => ({ ...editableRole(role), kind: role.kind })),
  };
}
function roleComparison(state, redraw, clearFeedback) {
  const comparison = state.comparison, section = card('比较角色配置'), choices = {};
  const local = structuredClone(state.draft); delete local.deleted_roles;
  const merged = () => mergeRoleDraft(comparison.base, local, editableRoleDraft(comparison.latest), choices);
  section.append(note(`草稿基于版本 ${state.data.configuration.revision}；服务器最新版本 ${comparison.latest.configuration.revision}。未重叠的修改会合并，重叠字段须逐项选择。此操作只更新草稿，仍需保存。`));
  const status = note(''), apply = button('将修改应用到最新版本草稿', () => {
    const now = structuredClone(state.draft); delete now.deleted_roles;
    if (JSON.stringify(now) !== JSON.stringify(local)) { status.textContent = '草稿已变化，请重新读取最新版本并比较。'; apply.disabled = true; return; }
    const result = merged(); if (result.conflicts.some(row => !row.resolved)) return;
    const ids = new Set(result.draft.roles.map(role => role.role_id));
    state.draft = { ...result.draft, deleted_roles: comparison.latest.configuration.roles.filter(role => !ids.has(role.role_id)).map(role => role.role_id) };
    state.data = comparison.latest; state.base = editableRoleDraft(comparison.latest); state.conflict = false; state.comparison = null;
    markRoleDirty(state); clearFeedback(); redraw();
  });
  const conflicts = merged().conflicts;
  if (!conflicts.length) section.append(note('没有重叠修改：可以保留你的修改，同时保留服务器上其他人的更新。'));
  for (const row of conflicts) {
    const entry = element('fieldset', '', 'role-compare-field'); entry.append(element('legend', row.path.join(' › ') || '完整配置'));
    const values = element('div', '', 'role-compare-values');
    for (const [label, value] of [['原版本', row.before], ['你的草稿', row.draft], ['最新版本', row.latest]]) {
      const column = element('div'); column.append(element('strong', label), element('pre', value === undefined ? '（已移除）' : JSON.stringify(value, null, 2))); values.append(column);
    }
    entry.append(values, field('处理 ' + row.path.join(' › '), roleSelect('处理 ' + row.path.join(' › '), '', [['', '选择处理方式'], ['draft', '使用我的修改'], ['latest', '采用最新值']], value => {
      choices[row.id] = value; apply.disabled = merged().conflicts.some(row => !row.resolved);
    }))); section.append(entry);
  }
  apply.disabled = conflicts.length > 0;
  const localChanges = element('details'); localChanges.append(element('summary', '查看这份草稿与最新配置'));
  for (const [label, value] of [['你的草稿', local], ['最新配置', editableRoleDraft(comparison.latest)]]) { localChanges.append(element('h4', label), element('pre', JSON.stringify(value, null, 2))); }
  section.append(localChanges, status, apply); return section;
}
