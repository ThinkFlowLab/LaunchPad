// Personal Skill Library (#/me/skills) & Personal Delegates / GitHub Delegation (#/me/delegates).

const PD_TRIGGER_EVENT_LABELS = [
  ['pull_request.review_requested', 'PR 请求审校 (review_requested)'],
  ['check_run.completed', 'Check Run 完成 (check_run.completed)'],
  ['pull_request_review.submitted', 'PR Review 提交 (pull_request_review.submitted)'],
  ['pull_request.labeled', 'PR 添加标签 (pull_request.labeled)'],
  ['pull_request.synchronize', 'PR 推送新提交 (pull_request.synchronize)'],
  ['pull_request.ready_for_review', 'PR 转为 Ready (ready_for_review)'],
  ['pull_request.reopened', 'PR 重新打开 (reopened)'],
  ['issue_comment.created', 'PR 评论复议 (issue_comment.created)'],
];

const PD_NATIVE_ROLES = ['admin', 'maintain', 'write', 'triage', 'read'];

const PD_CAPABILITY_META = [
  { id: 'pr.review.comment', label: '提交 Review 评论', short: 'Review 评论', allowAutonomous: true, note: '以本人身份在 PR 上提交普通 Review 评论' },
  { id: 'pr.review.approve', label: '提交 Review Approve', short: 'Approve', allowAutonomous: true, note: '以本人身份提交正式 APPROVED（可满足 CODEOWNERS）' },
  { id: 'pr.review.request_changes', label: '提交 Request Changes', short: 'Request Changes', allowAutonomous: true, note: '以本人身份要求修改（阻塞合入）' },
  { id: 'pr.label.write', label: '增删 PR 标签', short: '标签', allowAutonomous: true, note: '可限定允许操作的标签，留空表示不限制标签名' },
  { id: 'pr.merge', label: '合入 PR / 入队', short: '合入', allowAutonomous: false, note: '只能由你本人在飞书合入确认卡里当场确认；平台禁止个人代理自动合入' },
];

// State names and fields follow WorkingAppCoverageState / WorkingAppDelegationGroup in src/personal-delegates/auth.ts;
// pdCoverageGroupBox renders the one action each state allows.
const PD_COVERAGE_STATES = {
  ready: { label: '已授权', badge: 'pd-badge-ok' },
  login_app_available: { label: '可直接复用登录 App', badge: 'pd-badge-info' },
  oauth_required: { label: '待前往该工作 App 授权', badge: 'pd-badge-warn' },
  oauth_unconfigured: { label: '该 App 缺少 OAuth 配置', badge: 'pd-badge-danger' },
  unsupported_token_account: { label: '令牌账号，不支持个人授权', badge: 'pd-badge' },
};

// Segments of the source-permission selector, least to most: the override-only "inherit", then the three stored modes.
const PD_GRANT_MODES = {
  inherit: { title: '继承', modeTag: '跟随通用策略', icon: 'inherit', tone: 0, standalone: true, detail: '这个仓库不单独设置这一项，沿用该 App 的通用策略。' },
  disabled: { title: '关闭', modeTag: '不可用', icon: 'lockOff', tone: 0, detail: '不能以你的身份执行这项操作。' },
  interactive: { title: '本人确认', modeTag: '当场确认', icon: 'shieldLock', tone: 2, detail: '只有你本人当场确认时可用，个人代理不能自动执行。' },
  autonomous: { title: '自动代理', modeTag: '代理可自动执行', icon: 'rocket', tone: 4, detail: '个人代理也可以自动执行；你本人当场确认的操作同样可用。' },
};

// Where an effective mode comes from; same values as PersonalPermissionDecision.source on the server.
const PD_PERMISSION_SOURCES = {
  repository_override: '单仓覆盖',
  account_default: 'App 通用策略',
  default_disabled: '默认关闭',
};

const PD_RUN_STATE_LABELS = {
  queued: ['排队中', 'pd-badge-info'],
  running: ['执行中', 'pd-badge-info'],
  completed: ['已完成', 'pd-badge-ok'],
  escalated: ['已转人工', 'pd-badge-warn'],
  skipped: ['已跳过', 'pd-badge'],
  failed: ['执行失败', 'pd-badge-danger'],
};

const PD_SCRIPT_MAX_BYTES = 16384;

const PD_SCRIPT_DECISION_LABELS = {
  match: ['脚本命中', 'pd-badge-ok'],
  ignore: ['脚本忽略', 'pd-badge'],
  unknown: ['脚本未知（交代理诊断）', 'pd-badge-warn'],
  error: ['脚本报错', 'pd-badge-danger'],
};

function pdUtf8Bytes(text) {
  const s = String(text || '');
  if (!s) return 0;
  if (typeof Blob === 'function') return new Blob([s]).size;
  let bytes = 0;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c < 0x80) bytes += 1;
    else if (c < 0x800) bytes += 2;
    else if (c >= 0xd800 && c <= 0xdbff) { bytes += 4; i++; }
    else bytes += 3;
  }
  return bytes;
}

function pdSchemaFieldType(def) {
  if (!def || typeof def !== 'object') return 'any';
  if (Array.isArray(def.enum) && def.enum.length) return def.enum.map(v => JSON.stringify(v)).join(' | ');
  if (Array.isArray(def.type)) return def.type.join(' | ');
  if (def.type === 'array') return (def.items ? pdSchemaFieldType(def.items) : 'any') + '[]';
  return String(def.type || 'any');
}

function pdDefaultFilterScriptTemplate() {
  return [
    '// @requires pr.changed_files',
    'function filter(event, helpers) {',
    '  const files = helpers.arr(event.data.changed_files);',
    '  const labels = helpers.arr(event.data.labels);',
    '  if (helpers.hasAnyLabel(labels, ["wip", "do-not-review"])) {',
    '    return { decision: "ignore", reason: "PR 带有暂缓审校标签" };',
    '  }',
    '  if (files.length > 0 && helpers.anyPathMatch(files, ["src/**", "db/migrations/**"])) {',
    '    return { decision: "match", reason: "改动命中核心代码目录，交个人代理审校", tags: ["core"] };',
    '  }',
    '  return { decision: "unknown", reason: "边界改动交代理审校并在私聊摘要给出脚本建议" };',
    '}',
  ].join('\n');
}

function pdParseCsv(value) {
  return String(value || '')
    .split(/[\n,]/)
    .map(s => s.trim())
    .filter(Boolean);
}

function pdFormatTime(value) {
  if (!value) return '—';
  if (typeof identityTime === 'function') return identityTime(value);
  return typeof timestamp === 'function' ? (timestamp(value) || String(value)) : String(value);
}

function pdBadge(text, cls = '') {
  return element('span', text, `pd-badge ${cls}`.trim());
}

function pdBanner(text, variant = '') {
  const box = element('div', text, `pd-banner ${variant ? 'pd-banner-' + variant : ''}`.trim());
  box.setAttribute('role', variant === 'error' ? 'alert' : 'status');
  return box;
}

function pdNormalizeAllowedActionsFromForm(reviewChecks, customLabelsCsv, customRemoveLabelsCsv) {
  const actions = [];
  for (const [key, checked] of Object.entries(reviewChecks)) {
    if (checked) actions.push(key);
  }
  for (const label of pdParseCsv(customLabelsCsv)) {
    actions.push('label.add:' + label);
  }
  for (const label of pdParseCsv(customRemoveLabelsCsv)) {
    actions.push('label.remove:' + label);
  }
  return actions;
}

function pdSplitAllowedActions(actions) {
  const list = Array.isArray(actions) ? actions : [];
  const review = {
    'review.approve': list.includes('review.approve'),
    'review.request_changes': list.includes('review.request_changes'),
    'review.comment': list.includes('review.comment'),
  };
  const addLabels = [];
  const removeLabels = [];
  for (const item of list) {
    if (item === 'label.add') continue;
    if (item === 'label.remove') continue;
    if (item.startsWith('label.add:')) addLabels.push(item.slice('label.add:'.length));
    if (item.startsWith('label.remove:')) removeLabels.push(item.slice('label.remove:'.length));
  }
  return { review, addLabels, removeLabels };
}

function pdDefaultSkillTemplate(slug) {
  const safe = slug || 'my-review-skill';
  return [
    '---',
    `name: ${safe}`,
    'description: 个人 PR 审校规范与判断标准',
    '---',
    '',
    '# 审校原则',
    '',
    '- 请在此维护属于你个人的领域审校检查项、代码风格偏好与放行/打回标准。',
    '- 本 Skill 仅归属你本人所有，其他用户与项目管理员均无法查看或修改。',
    '- 严禁在公开 GitHub Review 中原样输出本私有 Skill 内容。',
    '',
  ].join('\n');
}

// ---------------------------------------------------------------------------
// Page 1: Personal Skill Library (#/me/skills)
// ---------------------------------------------------------------------------

async function renderPersonalSkillsPage(panel, current) {
  panel.replaceChildren(consoleState('正在载入个人 Skill…', '读取仅归属你本人的私有 Skill 库。', { tone: 'loading' }));
  let listed;
  try {
    listed = await api('/api/me/skills');
  } catch (err) {
    if (!current()) return;
    panel.replaceChildren(consoleState('无法读取个人 Skill 库', readErrorText(err), { tone: 'error', retry: () => renderPersonalSkillsPage(panel, current) }));
    return;
  }
  if (!current()) return;

  const stack = element('div', '', 'pd-stack');
  stack.dataset.testid = 'personal-skills-page';

  const intro = card('我的个人 Skill 库', 'h2');
  intro.append(
    note('个人 Skill 按你的账号完全隔离（scope_kind = personal），项目管理员和其他成员均不可见。托管给个人代理后，运行时以只读方式挂载到隔离容器内。'),
  );
  const topActions = element('div', '', 'actions');
  const createBtn = element('button', '新建个人 Skill', 'btn-primary');
  createBtn.type = 'button';
  createBtn.dataset.testid = 'personal-skill-create-btn';
  const toDelegates = element('a', '前往个人代理与授权', 'button-link btn-secondary');
  toDelegates.href = '#/me/delegates';
  topActions.append(createBtn, toDelegates);
  intro.append(topActions);

  const feedback = element('div');
  const editorSlot = element('div');
  const listCard = card(`已托管的个人 Skill（${listed.total ?? listed.skills.length}）`, 'h2');

  const openEditor = async (existingSlug) => {
    editorSlot.replaceChildren();
    let detail = null;
    if (existingSlug) {
      editorSlot.append(consoleState('正在加载 Skill 内容…', existingSlug, { tone: 'loading' }));
      try {
        detail = await api('/api/me/skills/' + encodeURIComponent(existingSlug));
      } catch (err) {
        if (!current()) return;
        editorSlot.replaceChildren(pdBanner(readErrorText(err), 'error'));
        return;
      }
      if (!current()) return;
      editorSlot.replaceChildren();
    }

    const editCard = card(existingSlug ? `编辑个人 Skill：${existingSlug}` : '新建个人 Skill', 'h3');
    const form = element('form', '', 'pd-form');
    form.dataset.testid = 'personal-skill-form';

    const slugField = element('label', '', 'pd-field');
    slugField.append(element('span', 'Skill 标识（slug，小写字母/数字/连字符）'));
    const slugInput = element('input');
    slugInput.type = 'text';
    slugInput.name = 'slug';
    slugInput.required = true;
    slugInput.placeholder = '例如 codeowner-backend-review';
    slugInput.value = existingSlug || '';
    slugInput.disabled = Boolean(existingSlug);
    slugField.append(slugInput);

    const existingFiles = Array.isArray(detail?.version?.files) ? detail.version.files : [];
    const skillMdFile = existingFiles.find(f => f.path === 'SKILL.md');
    const extraFiles = existingFiles.filter(f => f.path !== 'SKILL.md');

    const mdField = element('label', '', 'pd-field');
    mdField.append(element('span', 'SKILL.md 内容（需包含 frontmatter 中的 name 与 description）'));
    const mdArea = element('textarea');
    mdArea.name = 'skill_md';
    mdArea.required = true;
    mdArea.rows = 14;
    mdArea.value = skillMdFile?.content ?? pdDefaultSkillTemplate(existingSlug || '');
    mdField.append(mdArea);

    const formFeedback = element('div');
    const formActions = element('div', '', 'actions');
    const saveBtn = element('button', existingSlug ? '保存新版本' : '创建个人 Skill', 'btn-primary');
    saveBtn.type = 'submit';
    const cancelBtn = element('button', '取消', 'btn-secondary');
    cancelBtn.type = 'button';
    cancelBtn.addEventListener('click', () => editorSlot.replaceChildren());
    formActions.append(saveBtn, cancelBtn);

    form.append(slugField, mdField, formFeedback, formActions);
    form.addEventListener('submit', async ev => {
      ev.preventDefault();
      saveBtn.disabled = true;
      formFeedback.replaceChildren();
      try {
        const files = [
          { path: 'SKILL.md', content: mdArea.value },
          ...extraFiles.map(f => ({ path: f.path, content: f.content, encoding: f.encoding || 'utf8' })),
        ];
        if (existingSlug) {
          await api('/api/me/skills/' + encodeURIComponent(existingSlug), 'PUT', {
            expected_version: detail.skill.latest_version,
            files,
          });
        } else {
          await api('/api/me/skills', 'POST', {
            slug: slugInput.value.trim(),
            files,
          });
        }
        if (current()) await renderPersonalSkillsPage(panel, current);
      } catch (err) {
        if (!current()) return;
        formFeedback.replaceChildren(pdBanner(readErrorText(err), 'error'));
        saveBtn.disabled = false;
      }
    });
    editCard.append(form);
    editorSlot.append(editCard);
  };

  createBtn.addEventListener('click', () => { void openEditor(null); });

  if (!listed.skills?.length) {
    listCard.append(note('还没有个人 Skill。点击上方「新建个人 Skill」创建你的专属 Codeowner / Maintainer 审校规范。'));
  } else {
    for (const skill of listed.skills) {
      const row = element('div', '', 'pd-subcard');
      row.dataset.testid = `personal-skill-row-${skill.slug}`;
      const head = element('div', '', 'pd-card-header');
      const titleWrap = element('div', '', 'pd-badges');
      titleWrap.append(
        element('strong', skill.name || skill.slug),
        pdBadge(`v${skill.latest_version}`, 'pd-badge-info'),
        pdBadge(skill.slug),
      );
      const actions = element('div', '', 'actions');
      const editBtn = element('button', '编辑', 'btn-secondary');
      editBtn.type = 'button';
      editBtn.addEventListener('click', () => { void openEditor(skill.slug); });
      const versionsBtn = element('button', '版本历史', 'btn-text');
      versionsBtn.type = 'button';
      const delBtn = element('button', '删除', 'btn-danger');
      delBtn.type = 'button';

      const versionsSlot = element('div');
      versionsBtn.addEventListener('click', async () => {
        if (versionsSlot.childElementCount) { versionsSlot.replaceChildren(); return; }
        versionsSlot.replaceChildren(element('p', '正在读取版本历史…', 'muted'));
        try {
          const data = await api('/api/me/skills/' + encodeURIComponent(skill.slug) + '/versions');
          if (!current()) return;
          const wrap = element('div', '', 'pd-runs-list');
          for (const v of data.versions || []) {
            wrap.append(element('div', `v${v.version} · ${v.file_count} 个文件 · ${pdFormatTime(v.created_at)} · hash ${String(v.content_hash || '').slice(0, 10)}`, 'pd-code'));
          }
          versionsSlot.replaceChildren(wrap);
        } catch (err) {
          if (current()) versionsSlot.replaceChildren(pdBanner(readErrorText(err), 'error'));
        }
      });

      delBtn.addEventListener('click', async () => {
        if (!confirm(`确定删除个人 Skill「${skill.slug}」吗？若仍有个人代理引用它，删除将被拒绝。`)) return;
        delBtn.disabled = true;
        feedback.replaceChildren();
        try {
          await api('/api/me/skills/' + encodeURIComponent(skill.slug) + '?expected_version=' + encodeURIComponent(skill.latest_version), 'DELETE', {});
          if (current()) await renderPersonalSkillsPage(panel, current);
        } catch (err) {
          if (!current()) return;
          const msg = err?.code === 'skill_in_use'
            ? `无法删除「${skill.slug}」：仍有个人代理正在引用该 Skill，请先在「个人代理与授权」中解除引用。`
            : readErrorText(err);
          feedback.replaceChildren(pdBanner(msg, 'error'));
          delBtn.disabled = false;
        }
      });

      actions.append(editBtn, versionsBtn, delBtn);
      head.append(titleWrap, actions);
      row.append(
        head,
        element('p', skill.description || '无描述', 'muted'),
        element('p', `ID: ${skill.id} · 文件数: ${skill.file_count ?? 1} · 更新于 ${pdFormatTime(skill.updated_at)}`, 'muted'),
        versionsSlot,
      );
      listCard.append(row);
    }
  }

  stack.append(intro, feedback, editorSlot, listCard);
  panel.replaceChildren(stack);
}

// ---------------------------------------------------------------------------
// Page 2: Personal Delegates, Working-App Delegation & Source Permissions (#/me/delegates)
// ---------------------------------------------------------------------------

function pdLink(text, href, cls, testid = '') {
  const link = element('a', text, cls);
  link.href = href;
  if (/^https?:/.test(href)) { link.target = '_blank'; link.rel = 'noopener noreferrer'; }
  if (testid) link.dataset.testid = testid;
  return link;
}

/**
 * One working App in the authorization card: its coverage state, the single action that moves it forward
 * (authorize, reuse the login App, or ask an administrator to finish the App's OAuth setup), and its repositories.
 */
function pdCoverageGroupBox(group, { onEnableLoginApp = null, onRevoke = null } = {}) {
  const state = PD_COVERAGE_STATES[group.state] || { label: String(group.state), badge: 'pd-badge' };
  const box = element('div', '', 'pd-subcard');
  box.dataset.testid = `working-app-group-${group.account_id}`;
  box.dataset.state = String(group.state);
  const head = element('div', '', 'pd-card-header');
  const left = element('div', '', 'pd-badges');
  left.append(element('strong', group.account_name || group.account_id), pdBadge(state.label, state.badge));
  if (group.is_login_app) left.append(pdBadge('控制台登录用 App', 'pd-badge-info'));
  if (group.app_id) left.append(pdBadge(`App #${group.app_id}`));
  const right = element('div', '', 'actions');
  const details = [];
  const callbackChip = () => element('code', group.expected_callback_url, 'pd-code-chip');

  if (group.state === 'ready') {
    if (group.delegation) {
      details.push(element('p', `授权方式：${group.delegation.auth_kind === 'login_app_reuse' ? '复用登录 App' : '工作 App OAuth'} · 最近更新：${pdFormatTime(group.delegation.updated_at)}`, 'muted'));
    }
    if (group.delegation?.id && onRevoke) {
      const revokeBtn = element('button', '撤销个人授权', 'btn-danger');
      revokeBtn.type = 'button';
      revokeBtn.addEventListener('click', () => onRevoke(group, revokeBtn));
      right.append(revokeBtn);
    }
  } else if (group.state === 'login_app_available') {
    const reuseBtn = element('button', '开启复用登录 App', 'btn-primary');
    reuseBtn.type = 'button';
    reuseBtn.dataset.testid = 'working-app-enable-login';
    if (onEnableLoginApp) reuseBtn.addEventListener('click', () => onEnableLoginApp(group, reuseBtn));
    right.append(reuseBtn);
    details.push(note('这是控制台登录用的 GitHub App，可以直接复用你登录时的授权，不必再跳转 GitHub。'));
  } else if (group.state === 'oauth_required') {
    if (group.auth_start_url) right.append(pdLink('前往该工作 App 授权', group.auth_start_url, 'button-link btn-primary', 'working-app-authorize'));
    if (group.expected_callback_url) {
      const hint = note('将跳转到 GitHub，以你本人身份授权该 App。若 GitHub 提示回调地址无效，请管理员在该 App 的 Callback URL 中加入 ');
      hint.append(callbackChip());
      details.push(hint);
    }
  } else if (group.state === 'oauth_unconfigured') {
    const hint = pdBanner(group.expected_callback_url
      ? '该工作 App 缺少 OAuth 凭据（Client ID 与 Client Secret）或回调地址，暂时不能授权。请平台管理员补全凭据，并在 GitHub App 设置页的 Callback URL 中加入：'
      : '该工作 App 缺少 OAuth 凭据（Client ID 与 Client Secret），暂时不能授权；平台公网地址也尚未验证，验证后才能确定要登记的回调地址。', 'warn');
    hint.dataset.testid = 'working-app-oauth-setup';
    if (group.expected_callback_url) hint.append(callbackChip());
    details.push(hint);
    if (group.settings_url) details.push(pdLink('打开 GitHub App 设置页', group.settings_url, 'button-link btn-secondary', 'working-app-settings'));
  } else if (group.state === 'unsupported_token_account') {
    details.push(note('这些仓库由令牌账号接入，不是 GitHub App，个人代理与飞书个人合入不能代你操作。'));
  }

  head.append(left, right);
  const repoBadges = element('div', '', 'pd-badges');
  for (const r of group.repositories || []) {
    repoBadges.append(pdBadge(`${r.full_name} (${r.github_role}${r.is_org_owner ? '/org_owner' : ''})`));
  }
  box.append(head, repoBadges, ...details);
  return box;
}

function pdPermissionKey(accountId, repositoryId, capability) {
  return [accountId, repositoryId || '', capability].join('\n');
}

/** Saved rows from GET /api/me/github-permissions, keyed by App + repository ('' = App default) + capability. */
function pdPermissionRows(entries) {
  const rows = new Map();
  for (const e of entries || []) {
    rows.set(pdPermissionKey(String(e.account_id), e.repository_id == null ? '' : String(e.repository_id), e.capability), {
      grant_mode: e.grant_mode,
      label_allowlist: Array.isArray(e.constraints?.label_allowlist) ? [...e.constraints.label_allowlist] : [],
    });
  }
  return rows;
}

/** Same precedence as evaluatePersonalGitHubPermission: repository override > App default > default disabled. */
function pdEffectivePermission(rows, accountId, repositoryId, capability) {
  const own = repositoryId ? rows.get(pdPermissionKey(accountId, repositoryId, capability)) : null;
  if (own) return { mode: own.grant_mode, source: 'repository_override', label_allowlist: own.label_allowlist };
  const fallback = rows.get(pdPermissionKey(accountId, '', capability));
  if (fallback) return { mode: fallback.grant_mode, source: 'account_default', label_allowlist: fallback.label_allowlist };
  return { mode: 'disabled', source: 'default_disabled', label_allowlist: [] };
}

/**
 * PUT /api/me/github-permissions entries that turn `saved` into `draft`; only rows that changed are sent.
 * A missing row means different things per level: for a repository it means "inherit" (a row that is gone is sent as
 * `inherit` and the server deletes it, while a new explicit row, even "disabled", must be written to override the
 * policy); for an App default it is the same as "disabled", so switching between the two writes nothing.
 */
function pdPermissionChanges(saved, draft) {
  const none = { grant_mode: 'disabled', label_allowlist: [] };
  const same = (a, b) => a.grant_mode === b.grant_mode && a.label_allowlist.join('\n') === b.label_allowlist.join('\n');
  const explicit = (target, row) => ({ ...target, grant_mode: row.grant_mode, constraints: row.label_allowlist.length ? { label_allowlist: row.label_allowlist } : {} });
  const changes = [];
  for (const key of new Set([...saved.keys(), ...draft.keys()])) {
    const [accountId, repositoryId, capability] = key.split('\n');
    const before = saved.get(key), after = draft.get(key);
    const target = { account_id: accountId, repository_id: repositoryId || null, capability };
    if (repositoryId) {
      if (!after) { if (before) changes.push({ ...target, grant_mode: 'inherit' }); }
      else if (!before || !same(before, after)) changes.push(explicit(target, after));
      continue;
    }
    if (!same(before || none, after || none)) changes.push(explicit(target, after || none));
  }
  return changes;
}

function pdModeChip(mode) {
  const chip = element('span', PD_GRANT_MODES[mode]?.title || String(mode), 'pd-mode-chip');
  chip.dataset.mode = String(mode);
  return chip;
}

/** Compact summary shown on a collapsed App row: enabled general capabilities and overridden repositories in `rows`. */
function pdAppPermissionSummary(rows, accountId) {
  const targetAccount = String(accountId);
  let generalEnabled = 0;
  for (const meta of PD_CAPABILITY_META) {
    const row = rows.get(pdPermissionKey(targetAccount, '', meta.id));
    if (row && row.grant_mode !== 'disabled') generalEnabled++;
  }
  const overrideRepos = new Set();
  for (const key of rows.keys()) {
    const [acc, repositoryId] = key.split('\n');
    if (acc === targetAccount && repositoryId) overrideRepos.add(repositoryId);
  }
  if (!generalEnabled && !overrideRepos.size) return '全部默认关闭';
  const parts = [generalEnabled ? `通用已开 ${generalEnabled} 项` : '通用默认关闭'];
  if (overrideRepos.size) parts.push(`${overrideRepos.size} 个单仓覆盖`);
  return parts.join(' · ');
}

let pdPermissionLadderSeq = 0;

/**
 * The source permission card. Only authorized, usable working Apps (`state === 'ready'`) are shown, each inside a
 * collapsible `<details>` block (collapsed by default) with a live summary of its general policy and repository
 * overrides. Edits stay in a draft scoped to those visible Apps until the save bar sends only the changed rows.
 */
function pdPermissionCard(groups, permissions, current) {
  const permCard = card('个人 GitHub 源头权限表', 'h2');
  permCard.dataset.testid = 'personal-permissions-card';
  permCard.append(note('按已完成个人授权的工作 GitHub App 设置允许以你本人 GitHub 身份执行的操作：点击对应 App 展开后，先定该 App 的通用策略，再按需给单个仓库覆盖。单仓覆盖里选「继承」的项跟随通用策略；什么都没设的项默认关闭。'));
  const legend = element('ul', '', 'pd-mode-legend');
  for (const [mode, text] of [
    ['disabled', '不能以你的身份执行。'],
    ['interactive', '只有你本人当场确认时可用。目前只有飞书私聊或群聊里的合入确认卡（合入 PR / 入队）走这一档。'],
    ['autonomous', '个人代理也可以自动执行，并包含本人确认。Review 评论、Approve、Request Changes 和增删标签目前只由个人代理自动执行，要让代理做这些事需选这一档。'],
  ]) {
    const item = element('li');
    item.append(pdModeChip(mode), element('span', text));
    legend.append(item);
  }
  permCard.append(legend, note('控制台目前没有按这张表代你写 GitHub 的入口。个人合入走你的 GitHub 原生权限，不受项目给 Bot 设定的权限上限限制。'));

  const appGroups = groups.filter(g => g.state === 'ready');
  if (!appGroups.length) {
    const hasPendingWorkApp = groups.some(g => g.state !== 'unsupported_token_account');
    permCard.append(note(hasPendingWorkApp
      ? '当前还没有已完成个人授权的可用工作 App；先在上方完成对应工作 GitHub App 的个人授权后，即可在此配置权限。'
      : '绑定 GitHub 并接入至少一个由工作 GitHub App 管理的仓库后，即可在此配置。'));
    return permCard;
  }

  const visibleAccountIds = new Set(appGroups.map(g => String(g.account_id)));
  const scopedPermissionRows = entries => pdPermissionRows(
    (entries || []).filter(e => visibleAccountIds.has(String(e.account_id))),
  );
  let saved = scopedPermissionRows(permissions);
  let draft = new Map(saved);
  // Overrides added on the page that have no explicit capability yet (nothing to save until one is set).
  const added = new Map();
  // Preserve which App <details> blocks the user has expanded across re-renders (add/remove override, save, discard).
  const expandedApps = new Set();
  let refreshers = [];
  const body = element('div', '', 'pd-perm-apps');

  const refreshSaveBar = () => {
    const dirty = pdPermissionChanges(saved, draft).length > 0;
    saveBar.refresh({ dirty, status: dirty ? '有未保存的更改' : '已保存' });
  };
  const changed = () => { for (const refresh of refreshers) refresh(); refreshSaveBar(); };
  // The table is locked while saving: the response replaces the draft, so an edit made meanwhile would be lost.
  const lock = locked => {
    body.inert = locked;
    if (locked) body.setAttribute('aria-busy', 'true');
    else body.removeAttribute('aria-busy');
  };
  const save = async () => {
    const changes = pdPermissionChanges(saved, draft);
    if (!changes.length) return;
    saveBar.messageEl.textContent = '';
    saveBar.refresh({ busy: true, status: '正在保存…' });
    lock(true);
    try {
      await api('/api/me/github-permissions', 'PUT', { permissions: changes });
      const refreshed = await api('/api/me/github-permissions');
      if (!current()) return;
      saved = scopedPermissionRows(refreshed.permissions);
      draft = new Map(saved);
      added.clear();
      renderBody();
      saveBar.refresh({ busy: false, dirty: false, status: '已保存' });
    } catch (err) {
      if (!current()) return;
      saveBar.messageEl.textContent = readErrorText(err);
      saveBar.refresh({ busy: false, status: '保存失败，修改仍保留在页面上' });
    } finally {
      lock(false);
    }
  };
  const saveBar = consoleSaveBar({
    status: '已保存',
    saveLabel: '保存权限设置',
    onSave: () => { void save(); },
    onDiscard: () => { draft = new Map(saved); added.clear(); renderBody(); refreshSaveBar(); },
    testid: 'perm-save-bar',
  });

  // One capability row: label, segmented selector, and (for overrides) what is in effect and where it comes from.
  const capabilityRow = (group, repositoryId, meta) => {
    const accountId = String(group.account_id);
    const key = pdPermissionKey(accountId, repositoryId, meta.id);
    const slug = meta.id.replace(/\./g, '-');
    const row = element('div', '', 'pd-perm-row');
    row.dataset.capability = slug;
    const cap = element('div', '', 'pd-perm-cap');
    cap.append(element('strong', meta.label), element('span', meta.note, 'muted'));

    let allowlist = null;
    const ladder = automationLadder({
      name: `pd_perm_${++pdPermissionLadderSeq}`,
      ariaLabel: `${meta.label}的授权模式`,
      options: [...(repositoryId ? ['inherit'] : []), 'disabled', 'interactive', ...(meta.allowAutonomous ? ['autonomous'] : [])]
        .map(value => ({ value, ...PD_GRANT_MODES[value] })),
      value: draft.get(key)?.grant_mode || (repositoryId ? 'inherit' : 'disabled'),
      compact: true,
      showSummary: false,
      onChange: mode => {
        if (repositoryId && mode === 'inherit') draft.delete(key);
        else draft.set(key, { grant_mode: mode, label_allowlist: allowlist ? pdParseCsv(allowlist.value) : [] });
        changed();
      },
    });
    ladder.dataset.testid = `perm-mode-${slug}`;
    const control = element('div', '', 'pd-perm-control');
    control.append(ladder);

    if (meta.id === 'pr.label.write') {
      allowlist = element('input');
      allowlist.type = 'text';
      allowlist.placeholder = '允许的标签，逗号分隔（留空不限）';
      allowlist.setAttribute('aria-label', '允许操作的标签白名单');
      allowlist.dataset.testid = 'perm-label-allowlist';
      allowlist.value = (draft.get(key)?.label_allowlist || []).join(', ');
      allowlist.addEventListener('input', () => {
        const labels = pdParseCsv(allowlist.value);
        const existing = draft.get(key);
        if (existing) draft.set(key, { ...existing, label_allowlist: labels });
        else if (!repositoryId) draft.set(key, { grant_mode: 'disabled', label_allowlist: labels });
        changed();
      });
      control.append(allowlist);
    }

    const effective = element('div', '', 'pd-perm-effective-note');
    effective.dataset.testid = 'perm-effective';
    const refresh = () => {
      const own = draft.get(key);
      // An inherited capability uses the policy's allowlist, so the override's own list is only editable when set explicitly.
      if (allowlist) allowlist.hidden = Boolean(repositoryId) && !own;
      if (!repositoryId) { effective.hidden = true; return; }
      const result = pdEffectivePermission(draft, accountId, repositoryId, meta.id);
      const labels = meta.id === 'pr.label.write' && result.mode !== 'disabled'
        ? [element('span', result.label_allowlist.length ? `标签：${result.label_allowlist.join('、')}` : '标签不限', 'muted')]
        : [];
      effective.replaceChildren(element('span', '生效', 'muted'), pdModeChip(result.mode), element('span', `来自${PD_PERMISSION_SOURCES[result.source]}`, 'muted'), ...labels);
    };
    refreshers.push(refresh);
    refresh();
    row.append(cap, control, effective);
    return row;
  };

  const appBlock = group => {
    const accountId = String(group.account_id);
    const repos = group.repositories || [];
    const repoName = id => repos.find(r => String(r.repository_id) === id)?.full_name || `仓库 #${id}（当前无访问权限）`;
    const box = element('details', '', 'pd-perm-app');
    box.dataset.testid = `perm-app-${accountId}`;
    box.open = expandedApps.has(accountId);
    box.addEventListener('toggle', () => {
      if (box.open) expandedApps.add(accountId);
      else expandedApps.delete(accountId);
    });
    const state = PD_COVERAGE_STATES[group.state] || { label: String(group.state), badge: 'pd-badge' };
    const summary = element('summary', '', 'pd-perm-app-summary');
    summary.dataset.testid = `perm-app-summary-${accountId}`;
    const summaryMain = element('span', '', 'pd-perm-app-summary-main');
    summaryMain.append(
      element('span', group.account_name || accountId, 'pd-perm-app-title'),
      pdBadge(state.label, state.badge),
      pdBadge(`${repos.length} 个仓库`),
    );
    const digest = element('span', '', 'pd-perm-app-digest');
    digest.dataset.testid = `perm-app-digest-${accountId}`;
    summary.append(summaryMain, digest);
    refreshers.push(() => {
      digest.textContent = pdAppPermissionSummary(draft, accountId);
    });

    const content = element('div', '', 'pd-perm-app-body');

    const general = element('div', '', 'pd-perm-level');
    general.dataset.testid = `perm-general-${accountId}`;
    general.append(element('h4', '通用策略'), note('该 App 下所有仓库的默认值。'));
    for (const meta of PD_CAPABILITY_META) general.append(capabilityRow(group, '', meta));

    const overrides = element('div', '', 'pd-perm-level pd-perm-overrides');
    overrides.dataset.testid = `perm-overrides-${accountId}`;
    overrides.append(element('h4', '单仓覆盖'));
    const overridden = new Set(added.get(accountId) || []);
    for (const key of draft.keys()) {
      const [acc, repositoryId] = key.split('\n');
      if (acc === accountId && repositoryId) overridden.add(repositoryId);
    }
    const ordered = [...overridden].sort((a, b) => repoName(a).localeCompare(repoName(b)));
    if (!ordered.length) overrides.append(note('还没有单仓覆盖，所有仓库都按通用策略执行。'));
    for (const repositoryId of ordered) {
      const item = element('div', '', 'pd-perm-override');
      item.dataset.testid = `perm-override-${repositoryId}`;
      const itemHead = element('div', '', 'pd-card-header');
      const remove = element('button', '删除覆盖', 'btn-text');
      remove.type = 'button';
      remove.dataset.testid = 'perm-override-remove';
      remove.addEventListener('click', () => {
        for (const meta of PD_CAPABILITY_META) draft.delete(pdPermissionKey(accountId, repositoryId, meta.id));
        added.get(accountId)?.delete(repositoryId);
        renderBody();
        refreshSaveBar();
      });
      itemHead.append(element('strong', repoName(repositoryId)), remove);
      item.append(itemHead);
      for (const meta of PD_CAPABILITY_META) item.append(capabilityRow(group, repositoryId, meta));
      overrides.append(item);
    }
    const candidates = repos.filter(r => !overridden.has(String(r.repository_id)));
    if (candidates.length) {
      const addRow = element('div', '', 'pd-perm-add');
      const select = element('select');
      select.setAttribute('aria-label', `选择 ${group.account_name || accountId} 下要单独设置的仓库`);
      select.dataset.testid = 'perm-override-repo';
      for (const r of candidates) {
        const option = element('option', r.full_name);
        option.value = String(r.repository_id);
        select.append(option);
      }
      const addBtn = element('button', '添加单仓覆盖', 'btn-secondary');
      addBtn.type = 'button';
      addBtn.dataset.testid = 'perm-override-add';
      addBtn.addEventListener('click', () => {
        if (!select.value) return;
        if (!added.has(accountId)) added.set(accountId, new Set());
        added.get(accountId).add(select.value);
        renderBody();
      });
      addRow.append(select, addBtn);
      overrides.append(addRow);
    }

    // Effective mode of every capability in every repository of this App, from the draft (what saving would apply).
    const matrix = element('div', '', 'pd-perm-level pd-perm-matrix');
    matrix.dataset.testid = `perm-effective-${accountId}`;
    matrix.append(element('h4', '最终生效'), note('按页面上的当前设置计算，保存后生效。'));
    const scroll = element('div', '', 'pd-table-scroll');
    const table = element('table', '', 'pd-perm-table');
    const thead = element('thead');
    const headRow = element('tr');
    headRow.append(element('th', '仓库'), ...PD_CAPABILITY_META.map(meta => element('th', meta.short)));
    thead.append(headRow);
    const tbody = element('tbody');
    for (const r of repos) {
      const repositoryId = String(r.repository_id);
      const tr = element('tr');
      tr.dataset.repository = repositoryId;
      tr.append(element('td', r.full_name));
      for (const meta of PD_CAPABILITY_META) {
        const cell = element('td');
        cell.dataset.capability = meta.id.replace(/\./g, '-');
        refreshers.push(() => {
          const result = pdEffectivePermission(draft, accountId, repositoryId, meta.id);
          const source = element('span', PD_PERMISSION_SOURCES[result.source], 'pd-mode-source');
          source.dataset.source = result.source;
          cell.replaceChildren(pdModeChip(result.mode), source);
        });
        tr.append(cell);
      }
      tbody.append(tr);
    }
    table.append(thead, tbody);
    scroll.append(table);
    matrix.append(scroll);

    content.append(general, overrides, matrix);
    box.append(summary, content);
    return box;
  };

  const renderBody = () => {
    refreshers = [];
    body.replaceChildren(...appGroups.map(appBlock));
    for (const refresh of refreshers) refresh();
  };
  renderBody();
  permCard.append(saveBar, body);
  return permCard;
}

function pdConsumeAuthBanner() {
  const params = new URLSearchParams(location.search);
  const ok = params.get('delegate_auth');
  const err = params.get('delegate_error');
  if (!ok && !err) return null;
  const url = new URL(location.href);
  url.searchParams.delete('delegate_auth');
  url.searchParams.delete('delegate_error');
  history.replaceState(null, '', url.pathname + url.search + url.hash);
  if (err) return pdBanner(`工作 GitHub App 授权未完成：${err}`, 'error');
  return pdBanner('工作 GitHub App 个人授权已完成，现在可以按需配置下方源头权限表与个人代理。', 'ok');
}

async function renderPersonalDelegatesPage(panel, current) {
  const authBanner = pdConsumeAuthBanner();
  panel.replaceChildren(consoleState('正在载入个人代理与授权…', '正在读取你的个人身份、工作 App 授权、源头权限表与个人代理。', { tone: 'loading' }));

  let identityData, coverageData, permsData, delegatesData, skillsData, modelsData;
  try {
    [identityData, coverageData, permsData, delegatesData, skillsData, modelsData] = await Promise.all([
      api('/api/me/identity'),
      api('/api/me/github-delegations?return_to=' + encodeURIComponent('/#/me/delegates')),
      api('/api/me/github-permissions'),
      api('/api/me/delegates'),
      api('/api/me/skills'),
      api('/api/me/models'),
    ]);
  } catch (err) {
    if (!current()) return;
    panel.replaceChildren(consoleState('无法载入个人代理配置', readErrorText(err), { tone: 'error', retry: () => renderPersonalDelegatesPage(panel, current) }));
    return;
  }
  if (!current()) return;

  const stack = element('div', '', 'pd-stack');
  stack.dataset.testid = 'personal-delegates-page';
  if (authBanner) stack.append(authBanner);

  const identity = identityData.identity;
  const nativeRepos = Array.isArray(identityData.repositories) ? identityData.repositories : [];
  const groups = Array.isArray(coverageData.groups) ? coverageData.groups : [];
  const permissions = Array.isArray(permsData.permissions) ? permsData.permissions : [];
  const delegates = Array.isArray(delegatesData.delegates) ? delegatesData.delegates : [];
  const skills = Array.isArray(skillsData.skills) ? skillsData.skills : [];
  const models = Array.isArray(modelsData.models) ? modelsData.models : [];

  const repoById = new Map(nativeRepos.map(r => [String(r.repository_id), r]));
  const groupByAccountId = new Map(groups.map(g => [String(g.account_id), g]));

  // --- Section 1: Personal Identity & Multi-Working-App OAuth Coverage ---
  const authCard = card('个人身份与工作 GitHub App 授权', 'h2');
  authCard.dataset.testid = 'personal-delegations-card';
  const idSummary = element('div', '', 'pd-badges');
  if (identity?.github) {
    idSummary.append(pdBadge(`GitHub: @${identity.github.login} (#${identity.github.github_user_id})`, 'pd-badge-ok'));
  } else {
    idSummary.append(pdBadge('尚未绑定 GitHub 账号', 'pd-badge-danger'));
  }
  const feishuCount = Array.isArray(identity?.feishu) ? identity.feishu.length : 0;
  idSummary.append(pdBadge(feishuCount ? `已绑定飞书 (${feishuCount})` : '尚未绑定飞书（将无法收到试跑/转人工私聊提醒）', feishuCount ? 'pd-badge-ok' : 'pd-badge-warn'));
  idSummary.append(pdBadge(`可访问仓库 ${nativeRepos.length} 个`, 'pd-badge-info'));
  authCard.append(
    idSummary,
    note('个人代理与飞书个人合入直接复用各仓库绑定的工作 GitHub App（按 GitHub 原生权限执行，不新建第二套 App）。若多个仓库归属不同工作 App，请在下方逐个完成对应工作 App 的授权。'),
  );
  const authFeedback = element('div');
  authCard.append(authFeedback);

  if (!identity?.github) {
    const bindLink = element('a', '先去绑定 GitHub 账号', 'button-link btn-primary');
    bindLink.href = '#/identity';
    authCard.append(bindLink);
  } else if (!groups.length) {
    authCard.append(note('当前尚未检测到你有原生权限且已接入 LaunchPad 的仓库。'));
  } else {
    const reload = () => (current() ? renderPersonalDelegatesPage(panel, current) : undefined);
    const run = async (btn, request) => {
      btn.disabled = true;
      authFeedback.replaceChildren();
      try {
        await request();
        await reload();
      } catch (err) {
        if (current()) authFeedback.replaceChildren(pdBanner(readErrorText(err), 'error'));
        btn.disabled = false;
      }
    };
    const handlers = {
      onEnableLoginApp: (group, btn) => run(btn, () => api('/api/me/github-delegations/enable-login-app', 'POST', { account_id: group.account_id })),
      onRevoke: (group, btn) => {
        if (!confirm(`确定撤销工作 App「${group.account_name}」的个人代签授权吗？这不会退出你的控制台登录。`)) return;
        return run(btn, () => api('/api/me/github-delegations/' + encodeURIComponent(group.delegation.id), 'DELETE', {}));
      },
    };
    for (const group of groups) authCard.append(pdCoverageGroupBox(group, handlers));
  }

  // --- Section 2: Channel-Agnostic Source Personal Permission Table ---
  const permCard = pdPermissionCard(groups, permissions, current);

  // --- Section 3: Personal Delegates CRUD + Shadow Test Run + Runs History ---
  const delCard = card(`个人托管代理（${delegates.length}）`, 'h2');
  delCard.dataset.testid = 'personal-delegates-list-card';
  delCard.append(
    note('每个个人代理只加载你自己的个人 Skill，在隔离环境中按事件 + 确定性前置条件评估 PR。新建代理默认启用 Shadow（试跑）模式，验证稳定后再切 Active。触及 .github/workflows/** 或 CODEOWNERS 的 PR 永远被控制面拦截并转人工确认。'),
  );
  const delTopActions = element('div', '', 'actions');
  const newDelegateBtn = element('button', '新建个人代理', 'btn-primary');
  newDelegateBtn.type = 'button';
  newDelegateBtn.dataset.testid = 'personal-delegate-create-btn';
  const toSkills = element('a', '管理我的个人 Skill', 'button-link btn-secondary');
  toSkills.href = '#/me/skills';
  delTopActions.append(newDelegateBtn, toSkills);
  delCard.append(delTopActions);

  const delFeedback = element('div');
  const delEditorSlot = element('div');
  const delRunsSlot = element('div');
  delCard.append(delFeedback, delEditorSlot, delRunsSlot);

  const openDelegateEditor = (existing) => {
    delEditorSlot.replaceChildren();
    const editCard = card(existing ? `编辑个人代理：${existing.name}` : '新建个人代理', 'h3');
    const form = element('form', '', 'pd-form');
    form.dataset.testid = 'personal-delegate-form';

    const basicGrid = element('div', '', 'pd-form-grid');
    const nameField = element('label', '', 'pd-field');
    nameField.append(element('span', '代理名称'));
    const nameInput = element('input');
    nameInput.type = 'text';
    nameInput.required = true;
    nameInput.placeholder = '例如 Backend Codeowner 审校代理';
    nameInput.value = existing?.name || '';
    nameField.append(nameInput);

    const modeSelect = segmentedField('运行模式', [
      ['shadow', 'Shadow', '试跑：只私聊，不写 GitHub。'],
      ['active', 'Active', '满足五重护栏后代签执行。'],
    ], { name: 'pd_mode', value: existing?.mode || 'shadow' });

    const notifySelect = segmentedField('飞书私聊通知', [
      ['escalations_only', '仅需要关注时', '试跑、转人工或缺授权时提醒。'],
      ['always', '每次执行', '每次执行都发回执。'],
      ['silent', '静默', '不发私聊。'],
    ], { name: 'pd_notify_mode', value: existing?.notify_mode || 'escalations_only' });

    const modelField = element('label', '', 'pd-field');
    modelField.append(element('span', '模型覆写（可选）'));
    const modelSelect = element('select');
    const defaultModelOpt = element('option', '沿用仓库默认模型');
    defaultModelOpt.value = '';
    modelSelect.append(defaultModelOpt);
    for (const m of models) {
      const o = element('option', `${m.provider_name ? m.provider_name + ' / ' : ''}${m.model_name}${m.repository_id ? ' (项目模型)' : ' (共享模型)'}`);
      o.value = m.id;
      modelSelect.append(o);
    }
    modelSelect.value = existing?.model_override?.model_id || '';
    modelField.append(modelSelect);

    const quotaField = element('label', '', 'pd-field');
    quotaField.append(element('span', '每日运行上限 (1-500)'));
    const quotaInput = element('input');
    quotaInput.type = 'number';
    quotaInput.min = '1';
    quotaInput.max = '500';
    quotaInput.value = String(existing?.max_runs_per_day ?? 50);
    quotaField.append(quotaInput);

    const maxLinesField = element('label', '', 'pd-field');
    maxLinesField.append(element('span', '最大变更行数（超限转人工，留空不限）'));
    const maxLinesInput = element('input');
    maxLinesInput.type = 'number';
    maxLinesInput.min = '1';
    maxLinesInput.placeholder = '例如 800';
    maxLinesInput.value = existing?.max_changed_lines != null ? String(existing.max_changed_lines) : '';
    maxLinesField.append(maxLinesInput);

    basicGrid.append(nameField, modeSelect, notifySelect, modelField, quotaField, maxLinesField);

    const enabledLabel = element('label', '', 'pd-check-item');
    const enabledCheck = element('input');
    enabledCheck.type = 'checkbox';
    enabledCheck.checked = existing ? Boolean(existing.enabled) : true;
    enabledLabel.append(enabledCheck, element('span', '启用该个人代理'));

    // Repositories selector with verbatim GitHub native role & live multi-App coverage warning
    const repoSection = element('div', '', 'pd-field');
    repoSection.append(element('span', '作用仓库（仅列出你拥有 GitHub 原生权限的仓库）'));
    const repoChecklist = element('div', '', 'pd-checklist');
    const selectedRepoSet = new Set((existing?.repository_ids || []).map(String));
    const repoChecks = [];
    const coverageWarnSlot = element('div');

    const updateCoverageHint = () => {
      const chosen = repoChecks.filter(c => c.checked).map(c => c.value);
      const missingApps = new Set();
      for (const rid of chosen) {
        const repoInfo = repoById.get(rid);
        const grp = repoInfo ? groupByAccountId.get(String(repoInfo.account_id)) : null;
        if (grp && grp.state !== 'ready') missingApps.add(grp.account_name || grp.account_id);
      }
      if (missingApps.size) {
        coverageWarnSlot.replaceChildren(
          pdBanner(`提示：所选仓库涉及尚未完成个人授权的工作 App（${[...missingApps].join('、')}）。Shadow 模式仍可试跑，切 Active 前请在上方完成对应工作 App 授权。`, 'warn'),
        );
      } else {
        coverageWarnSlot.replaceChildren();
      }
    };

    for (const r of nativeRepos) {
      const lbl = element('label', '', 'pd-check-item');
      const cb = element('input');
      cb.type = 'checkbox';
      cb.value = String(r.repository_id);
      cb.checked = selectedRepoSet.has(String(r.repository_id));
      cb.addEventListener('change', updateCoverageHint);
      repoChecks.push(cb);
      lbl.append(cb, element('span', `${r.full_name} (${r.github_role})`));
      repoChecklist.append(lbl);
    }
    if (!nativeRepos.length) repoChecklist.append(element('span', '暂无可选仓库', 'muted'));
    repoSection.append(repoChecklist, coverageWarnSlot);
    updateCoverageHint();

    // Personal Skills selector (owner's own personal skills only)
    const skillSection = element('div', '', 'pd-field');
    skillSection.append(element('span', '加载的个人 Skill（仅限你本人的个人 Skill 库）'));
    const skillChecklist = element('div', '', 'pd-checklist');
    const selectedSkillSet = new Set(existing?.skill_ids || []);
    const skillChecks = [];
    for (const s of skills) {
      const lbl = element('label', '', 'pd-check-item');
      const cb = element('input');
      cb.type = 'checkbox';
      cb.value = s.id;
      cb.checked = selectedSkillSet.has(s.id);
      skillChecks.push(cb);
      lbl.append(cb, element('span', `${s.slug} (v${s.latest_version})`));
      skillChecklist.append(lbl);
    }
    if (!skills.length) skillChecklist.append(element('span', '尚无个人 Skill，可先在「我的个人 Skill」创建或仅填写下方个人指令。', 'muted'));
    skillSection.append(skillChecklist);

    // Trigger events
    const eventSection = element('div', '', 'pd-field');
    eventSection.append(element('span', '监听事件（命中后先零成本检查下方确定性前置条件；PR/Check 事件同一提交至多触发一次，PR 评论复议按评论去重并受单提交轮次上限约束）'));
    const eventChecklist = element('div', '', 'pd-checklist');
    const selectedEvents = new Set(existing?.trigger_events || ['pull_request.review_requested', 'check_run.completed']);
    const eventChecks = [];
    for (const [evKey, evLabel] of PD_TRIGGER_EVENT_LABELS) {
      const lbl = element('label', '', 'pd-check-item');
      const cb = element('input');
      cb.type = 'checkbox';
      cb.value = evKey;
      cb.checked = selectedEvents.has(evKey);
      eventChecks.push(cb);
      lbl.append(cb, element('span', evLabel));
      eventChecklist.append(lbl);
    }
    eventSection.append(eventChecklist);

    // Deterministic trigger conditions
    const cond = existing?.trigger_conditions || {};
    const condGrid = element('div', '', 'pd-form-grid');
    const checksGreenField = element('label', '', 'pd-field');
    checksGreenField.append(element('span', '前置必须全绿的 Check 名称（逗号分隔，如 launchpad/code-review）'));
    const checksGreenInput = element('input');
    checksGreenInput.type = 'text';
    checksGreenInput.value = (cond.required_checks_green || []).join(', ');
    checksGreenField.append(checksGreenInput);

    const labelsAllField = element('label', '', 'pd-field');
    labelsAllField.append(element('span', '必须已包含的自定义标签（逗号分隔，可选）'));
    const labelsAllInput = element('input');
    labelsAllInput.type = 'text';
    labelsAllInput.value = (cond.required_labels_all || []).join(', ');
    labelsAllField.append(labelsAllInput);

    const labelsNoneField = element('label', '', 'pd-field');
    labelsNoneField.append(element('span', '必须不包含的自定义标签（逗号分隔，可选）'));
    const labelsNoneInput = element('input');
    labelsNoneInput.type = 'text';
    labelsNoneInput.value = (cond.required_labels_none || []).join(', ');
    labelsNoneField.append(labelsNoneInput);

    const pathsAnyField = element('label', '', 'pd-field');
    pathsAnyField.append(element('span', '仅当改动命中这些路径时触发（glob，逗号分隔，可选）'));
    const pathsAnyInput = element('input');
    pathsAnyInput.type = 'text';
    pathsAnyInput.placeholder = '例如 src/api/**, docs/**';
    pathsAnyInput.value = (cond.changed_paths_any || []).join(', ');
    pathsAnyField.append(pathsAnyInput);

    condGrid.append(checksGreenField, labelsAllField, labelsNoneField, pathsAnyField);

    const condToggles = element('div', '', 'pd-checklist');
    const makeCondToggle = (label, checked) => {
      const lbl = element('label', '', 'pd-check-item');
      const cb = element('input'); cb.type = 'checkbox'; cb.checked = checked;
      lbl.append(cb, element('span', label));
      condToggles.append(lbl);
      return cb;
    };
    const excludeDraftCb = makeCondToggle('排除 Draft PR', cond.exclude_draft !== false);
    const reqReviewerCb = makeCondToggle('仅当本人（或所属 Team）为 Requested Reviewer', Boolean(cond.require_requested_reviewer));
    const noChangesCb = makeCondToggle('要求无未解决的 Changes Requested', Boolean(cond.require_no_changes_requested));
    const codeownersCb = makeCondToggle('要求所有命中 CODEOWNERS 已批准', Boolean(cond.require_codeowners_satisfied));

    const roleChecksWrap = element('div', '', 'pd-field');
    roleChecksWrap.append(element('span', '限制本人 GitHub 原生仓库角色（留空表示任意有效角色）'));
    const roleChecklist = element('div', '', 'pd-checklist');
    const selectedRoleSet = new Set(cond.required_github_roles || []);
    const roleChecks = [];
    for (const r of PD_NATIVE_ROLES) {
      const lbl = element('label', '', 'pd-check-item');
      const cb = element('input'); cb.type = 'checkbox'; cb.value = r; cb.checked = selectedRoleSet.has(r);
      roleChecks.push(cb);
      lbl.append(cb, element('span', r));
      roleChecklist.append(lbl);
    }
    roleChecksWrap.append(roleChecklist);

    // Comment rebuttal controls (effective when issue_comment.created is selected)
    const rebuttalSection = element('div', '', 'pd-subcard');
    rebuttalSection.dataset.testid = 'personal-delegate-rebuttal-section';
    rebuttalSection.append(
      element('strong', 'PR 评论复议与防注入护栏（勾选 issue_comment.created 时生效）'),
      note('当开发者在 PR 上回复解释或异议时触发复议（自动忽略普通 Issue、Bot 与本人评论）。默认防注入策略：评论复议仅允许发表 COMMENT 解释坚持意见；若代理建议放行（APPROVE）或改标签，默认拦截并转飞书私聊由本人拍板。'),
    );
    const rebuttalToggles = element('div', '', 'pd-checklist');
    const makeRebuttalToggle = (label, checked, testId) => {
      const lbl = element('label', '', 'pd-check-item');
      const cb = element('input');
      cb.type = 'checkbox';
      cb.checked = checked;
      cb.dataset.testid = testId;
      lbl.append(cb, element('span', label));
      rebuttalToggles.append(lbl);
      return cb;
    };
    const rebuttalMentionCb = makeRebuttalToggle(
      '仅当评论明确 @本人 GitHub 账号时触发',
      cond.rebuttal_require_mention_owner !== false,
      'pd-rebuttal-mention-owner',
    );
    const rebuttalPriorCb = makeRebuttalToggle(
      '仅对本代理或本人此前审校过的 PR 触发',
      cond.rebuttal_require_prior_delegate_review !== false,
      'pd-rebuttal-prior-review',
    );
    const rebuttalOverrideCb = makeRebuttalToggle(
      '允许评论复议直接放行/改标签（默认关闭，推荐保持关闭以防恶意评论注入）',
      Boolean(existing?.allow_comment_rebuttal_override),
      'pd-rebuttal-allow-override',
    );
    const rebuttalRoundsField = element('label', '', 'pd-field');
    rebuttalRoundsField.append(element('span', '同一提交最大复议轮次 (1–5)'));
    const rebuttalRoundsInput = element('input');
    rebuttalRoundsInput.type = 'number';
    rebuttalRoundsInput.min = '1';
    rebuttalRoundsInput.max = '5';
    rebuttalRoundsInput.value = String(cond.rebuttal_max_rounds_per_head ?? 2);
    rebuttalRoundsInput.dataset.testid = 'pd-rebuttal-max-rounds';
    rebuttalRoundsField.append(rebuttalRoundsInput);
    rebuttalSection.append(rebuttalToggles, rebuttalRoundsField);

    // Optional executable JS filter script (QuickJS WASM sandbox, strictly subordinate to the 5 platform guardrails)
    const scriptSection = element('div', '', 'pd-script-section');
    scriptSection.dataset.testid = 'personal-delegate-filter-script-section';
    const scriptTop = element('div', '', 'pd-script-header');
    scriptTop.append(element('strong', '可选：可执行筛选脚本（QuickJS WASM 沙箱）'));
    const scriptCounter = element('span', '', 'pd-script-counter muted');
    scriptCounter.dataset.testid = 'personal-delegate-script-bytes';
    scriptTop.append(scriptCounter);

    const scriptArea = element('textarea', '', 'pd-script-textarea');
    scriptArea.rows = 8;
    scriptArea.spellcheck = false;
    scriptArea.dataset.testid = 'personal-delegate-filter-script-input';
    scriptArea.value = existing?.filter_script || '';
    scriptArea.placeholder = '留空表示仅使用上方确定性前置条件；填写 function filter(event, helpers) { return { decision: "match" | "ignore" | "unknown", reason: "..." }; }';

    const updateScriptCounter = () => {
      const bytes = pdUtf8Bytes(scriptArea.value);
      scriptCounter.textContent = `${bytes} / ${PD_SCRIPT_MAX_BYTES} B`;
      scriptCounter.classList.toggle('pd-script-counter-over', bytes > PD_SCRIPT_MAX_BYTES);
    };
    scriptArea.addEventListener('input', updateScriptCounter);
    updateScriptCounter();

    const scriptErrCapField = element('label', '', 'pd-field');
    scriptErrCapField.append(element('span', '每日脚本错误升级上限（1–20，超限自动熔断跳过并私聊告警）'));
    const scriptErrCapInput = element('input');
    scriptErrCapInput.type = 'number';
    scriptErrCapInput.min = '1';
    scriptErrCapInput.max = '20';
    scriptErrCapInput.value = String(existing?.max_script_error_escalations_per_day ?? 5);
    scriptErrCapInput.dataset.testid = 'personal-delegate-script-error-cap';
    scriptErrCapField.append(scriptErrCapInput);

    const scriptActions = element('div', '', 'actions');
    const insertScriptTplBtn = element('button', '插入四态模板', 'btn-secondary');
    insertScriptTplBtn.type = 'button';
    insertScriptTplBtn.dataset.testid = 'personal-delegate-insert-template-btn';
    insertScriptTplBtn.addEventListener('click', () => {
      scriptArea.value = pdDefaultFilterScriptTemplate();
      updateScriptCounter();
    });
    const clearScriptBtn = element('button', '清空脚本', 'btn-text');
    clearScriptBtn.type = 'button';
    clearScriptBtn.addEventListener('click', () => {
      scriptArea.value = '';
      updateScriptCounter();
    });
    const dryRunScriptBtn = element('button', '试跑筛选脚本（近 7 天）', 'btn-secondary');
    dryRunScriptBtn.type = 'button';
    dryRunScriptBtn.dataset.testid = 'personal-delegate-dry-run-btn';
    scriptActions.append(insertScriptTplBtn, clearScriptBtn, dryRunScriptBtn);

    const dryRunSlot = element('div', '', 'pd-dryrun-box');
    dryRunSlot.dataset.testid = 'personal-delegate-dry-run-result';

    const schemaFold = document.createElement('details');
    schemaFold.className = 'pd-schema-box';
    schemaFold.dataset.testid = 'personal-delegate-schema-viewer';
    const schemaSummary = document.createElement('summary');
    schemaSummary.textContent = '查看所选 PR 事件 JSON Schema 与 helpers 参考（Draft 2020-12）';
    const schemaBody = element('div', '', 'pd-schema-body');
    schemaFold.append(schemaSummary, schemaBody);
    let schemaSeq = 0;

    const loadDelegateSchemas = async () => {
      const mySeq = ++schemaSeq;
      const chosenEvents = eventChecks.filter(c => c.checked).map(c => c.value);
      const q = chosenEvents.length ? '&events=' + encodeURIComponent(chosenEvents.join(',')) : '';
      schemaBody.replaceChildren(element('p', '正在加载事件 JSON Schema…', 'muted'));
      try {
        const doc = await api('/api/events/schemas?surface=personal_delegate' + q);
        if (!current() || mySeq !== schemaSeq) return;
        schemaBody.replaceChildren();
        const helperEntries = doc?.contract?.helpers && typeof doc.contract.helpers === 'object'
          ? Object.entries(doc.contract.helpers)
          : [];
        if (helperEntries.length) {
          const hWrap = element('div', '', 'pd-schema-block');
          hWrap.append(element('strong', '内置纯计算 helpers：'));
          const chips = element('div', '', 'pd-badges');
          for (const [sig, desc] of helperEntries) {
            const chip = element('code', sig, 'pd-code-chip');
            if (desc) chip.title = String(desc);
            chips.append(chip);
          }
          hWrap.append(chips);
          schemaBody.append(hWrap);
        }
        const evList = Array.isArray(doc?.events) ? doc.events : [];
        for (const evDoc of evList) {
          const evBlock = element('div', '', 'pd-schema-block');
          evBlock.append(
            element('strong', `${evDoc.label || evDoc.event_type}（${evDoc.event_type}）`),
            element('p', evDoc.description || '', 'muted'),
          );
          if (Array.isArray(evDoc.optional_dependencies) && evDoc.optional_dependencies.length) {
            const depRow = element('div', '', 'pd-badges');
            depRow.append(element('span', '可用按需依赖：', 'muted'));
            for (const dep of evDoc.optional_dependencies) {
              const label = typeof dep === 'string'
                ? dep
                : `${dep.key || ''}${Array.isArray(dep.fields) && dep.fields.length ? ` (${dep.fields.join(', ')})` : ''}`;
              const chip = element('code', label, 'pd-code-chip');
              if (dep && typeof dep === 'object' && dep.note) chip.title = String(dep.note);
              depRow.append(chip);
            }
            evBlock.append(depRow);
          }
          const fullSchema = evDoc.schema || evDoc.envelope_schema || null;
          const props = fullSchema?.properties?.data?.properties || evDoc.data_schema?.properties || {};
          const grid = element('div', '', 'pd-schema-fields');
          for (const [fname, fdef] of Object.entries(props)) {
            const cell = element('div', '', 'pd-schema-field');
            cell.append(
              element('code', `event.data.${fname}`, 'pd-code-chip'),
              element('span', pdSchemaFieldType(fdef), 'muted'),
              ...(fdef?.description ? [element('span', String(fdef.description), 'muted')] : []),
            );
            grid.append(cell);
          }
          evBlock.append(grid);
          if (fullSchema) {
            const rawFold = document.createElement('details');
            const rawSum = document.createElement('summary');
            rawSum.textContent = '展开完整 Draft 2020-12 JSON Schema 与示例';
            const copyBtn = element('button', '复制 Schema', 'btn-text');
            copyBtn.type = 'button';
            copyBtn.addEventListener('click', () => {
              const txt = JSON.stringify(fullSchema, null, 2);
              if (navigator.clipboard?.writeText) void navigator.clipboard.writeText(txt);
            });
            const pre = element('pre', JSON.stringify({ example: evDoc.example ?? null, schema: fullSchema }, null, 2), 'pd-code');
            rawFold.append(rawSum, copyBtn, pre);
            evBlock.append(rawFold);
          }
          schemaBody.append(evBlock);
        }
      } catch (err) {
        if (!current() || mySeq !== schemaSeq) return;
        schemaBody.replaceChildren(pdBanner('加载事件 Schema 失败：' + readErrorText(err), 'error'));
      }
    };
    schemaFold.addEventListener('toggle', () => {
      if (schemaFold.open) void loadDelegateSchemas();
    });
    for (const cb of eventChecks) {
      cb.addEventListener('change', () => {
        if (schemaFold.open) void loadDelegateSchemas();
      });
    }

    dryRunScriptBtn.addEventListener('click', async () => {
      dryRunScriptBtn.disabled = true;
      dryRunSlot.replaceChildren(element('p', '正在沙箱试跑近 7 天 PR 事件（0 LLM 成本）…', 'muted'));
      try {
        const res = await api('/api/me/delegates/preview-script', 'POST', {
          repository_ids: repoChecks.filter(c => c.checked).map(c => c.value),
          trigger_events: eventChecks.filter(c => c.checked).map(c => c.value),
          filter_script: scriptArea.value.trim() ? scriptArea.value : null,
          window_days: 7,
        });
        if (!current()) return;
        dryRunSlot.replaceChildren();
        const counts = res?.script_counts || { match: 0, ignore: 0, unknown: 0, error: 0 };
        const stats = element('div', '', 'pd-dryrun-stats');
        for (const [k, label] of [['match', '命中放行'], ['ignore', '脚本忽略'], ['unknown', '未知交代理'], ['error', '脚本报错']]) {
          const box = element('div', '', `pd-stat-card pd-stat-${k}`);
          box.append(element('strong', String(counts[k] ?? 0)), element('span', label, 'muted'));
          stats.append(box);
        }
        dryRunSlot.append(
          element('p', `近 ${res?.window_days ?? 7} 天扫描 ${res?.scanned_events ?? 0} 条 PR 事件，预计触发代理 ${res?.estimated_triggers ?? 0} 次（仅筛选放行，所有写动作仍受五重硬护栏约束）。`, 'muted'),
          stats,
        );
        if (Array.isArray(res?.script_dependencies) && res.script_dependencies.length) {
          dryRunSlot.append(element('p', '检测到数据依赖：' + res.script_dependencies.join(', '), 'muted'));
        }
        const samples = Array.isArray(res?.samples) ? res.samples : [];
        if (samples.length) {
          const list = element('div', '', 'pd-runs-list');
          for (const s of samples.slice(0, 8)) {
            const [dLabel, dCls] = PD_SCRIPT_DECISION_LABELS[s.decision] || [String(s.decision), 'pd-badge'];
            const item = element('div', '', 'pd-run-row');
            const head = element('div', '', 'pd-badges');
            head.append(pdBadge(dLabel, dCls), element('span', `${s.repository} · ${s.event_type}`, 'muted'));
            if (s.line != null) head.append(pdBadge(`第 ${s.line} 行`, 'pd-badge-danger'));
            if (Array.isArray(s.tags)) {
              for (const tg of s.tags) head.append(element('code', '#' + tg, 'pd-code-chip'));
            }
            item.append(head, element('p', s.reason || '', 'muted'));
            list.append(item);
          }
          dryRunSlot.append(list);
        }
      } catch (err) {
        if (!current()) return;
        dryRunSlot.replaceChildren(pdBanner('试跑失败：' + readErrorText(err), 'error'));
      } finally {
        dryRunScriptBtn.disabled = false;
      }
    });

    scriptSection.append(
      scriptTop,
      note('在上方确定性前置条件命中后于 QuickJS WASM 沙箱运行。返回 ignore 直接跳过且不占用该提交去重槽位；unknown/error 附事件 Schema 交由隔离代理评估并在私聊摘要中给出修改建议。任何筛选脚本绝不能放宽或绕过平台五重硬护栏（.github/workflows/**、CODEOWNERS、高危路径、最大行数、禁止自审与 pr.merge）。'),
      scriptActions,
      scriptArea,
      scriptErrCapField,
      schemaFold,
      dryRunSlot,
    );

    // Allowed actions (zero hardcoded label names!)
    const splitActions = pdSplitAllowedActions(existing?.allowed_actions || ['review.comment']);
    const actionSection = element('div', '', 'pd-field');
    actionSection.append(element('span', '允许代签的动作白名单（仍受上方「个人 GitHub 源头权限表」二次约束，且永不允许自动合入）'));
    const actionChecks = element('div', '', 'pd-checklist');
    const makeActCb = (label, checked) => {
      const lbl = element('label', '', 'pd-check-item');
      const cb = element('input'); cb.type = 'checkbox'; cb.checked = checked;
      lbl.append(cb, element('span', label));
      actionChecks.append(lbl);
      return cb;
    };
    const approveCb = makeActCb('review.approve', splitActions.review['review.approve']);
    const reqChangesCb = makeActCb('review.request_changes', splitActions.review['review.request_changes']);
    const commentCb = makeActCb('review.comment', splitActions.review['review.comment']);

    const labelActionsGrid = element('div', '', 'pd-form-grid');
    const addLabelsField = element('label', '', 'pd-field');
    addLabelsField.append(element('span', '允许添加的自定义标签（逗号分隔，留空则不允许打标签）'));
    const addLabelsInput = element('input');
    addLabelsInput.type = 'text';
    addLabelsInput.placeholder = '按本仓规范自定义标签名（可选）';
    addLabelsInput.value = splitActions.addLabels.join(', ');
    addLabelsField.append(addLabelsInput);

    const removeLabelsField = element('label', '', 'pd-field');
    removeLabelsField.append(element('span', '允许移除的自定义标签（逗号分隔，可选）'));
    const removeLabelsInput = element('input');
    removeLabelsInput.type = 'text';
    removeLabelsInput.value = splitActions.removeLabels.join(', ');
    removeLabelsField.append(removeLabelsInput);
    labelActionsGrid.append(addLabelsField, removeLabelsField);
    actionSection.append(actionChecks, labelActionsGrid);

    const humanPathsField = element('label', '', 'pd-field');
    humanPathsField.append(element('span', '额外高危路径（命中则强制转人工；.github/workflows/** 与 CODEOWNERS 始终由平台兜底拦截）'));
    const humanPathsInput = element('input');
    humanPathsInput.type = 'text';
    humanPathsInput.placeholder = '例如 deploy/**, infra/terraform/**';
    humanPathsInput.value = (existing?.human_only_paths || []).join(', ');
    humanPathsField.append(humanPathsInput);

    const instrField = element('label', '', 'pd-field');
    instrField.append(element('span', '补充个人指令（可选，仅你本人可见）'));
    const instrArea = element('textarea');
    instrArea.rows = 4;
    instrArea.value = existing?.instruction || '';
    instrField.append(instrArea);

    const formFeedback = element('div');
    const formActions = element('div', '', 'actions');
    const saveBtn = element('button', existing ? '保存代理配置' : '创建个人代理', 'btn-primary');
    saveBtn.type = 'submit';
    const cancelBtn = element('button', '取消', 'btn-secondary');
    cancelBtn.type = 'button';
    cancelBtn.addEventListener('click', () => delEditorSlot.replaceChildren());
    formActions.append(saveBtn, cancelBtn);

    form.append(
      basicGrid,
      enabledLabel,
      repoSection,
      skillSection,
      eventSection,
      condToggles,
      condGrid,
      roleChecksWrap,
      rebuttalSection,
      scriptSection,
      actionSection,
      humanPathsField,
      instrField,
      formFeedback,
      formActions,
    );

    form.addEventListener('submit', async ev => {
      ev.preventDefault();
      saveBtn.disabled = true;
      formFeedback.replaceChildren();
      try {
        const body = {
          name: nameInput.value.trim(),
          enabled: enabledCheck.checked,
          mode: modeSelect.value,
          notify_mode: notifySelect.value,
          model_override: modelSelect.value ? { model_id: modelSelect.value } : null,
          max_runs_per_day: Number(quotaInput.value || 50),
          max_changed_lines: maxLinesInput.value.trim() ? Number(maxLinesInput.value.trim()) : null,
          repository_ids: repoChecks.filter(c => c.checked).map(c => c.value),
          skill_ids: skillChecks.filter(c => c.checked).map(c => c.value),
          trigger_events: eventChecks.filter(c => c.checked).map(c => c.value),
          trigger_conditions: {
            exclude_draft: excludeDraftCb.checked,
            require_requested_reviewer: reqReviewerCb.checked,
            require_no_changes_requested: noChangesCb.checked,
            require_codeowners_satisfied: codeownersCb.checked,
            required_github_roles: roleChecks.filter(c => c.checked).map(c => c.value),
            required_checks_green: pdParseCsv(checksGreenInput.value),
            required_labels_all: pdParseCsv(labelsAllInput.value),
            required_labels_none: pdParseCsv(labelsNoneInput.value),
            changed_paths_any: pdParseCsv(pathsAnyInput.value),
            rebuttal_require_mention_owner: rebuttalMentionCb.checked,
            rebuttal_require_prior_delegate_review: rebuttalPriorCb.checked,
            rebuttal_max_rounds_per_head: Math.max(1, Math.min(5, Number(rebuttalRoundsInput.value || 2))),
          },
          allow_comment_rebuttal_override: rebuttalOverrideCb.checked,
          filter_script: scriptArea.value.trim() ? scriptArea.value : null,
          max_script_error_escalations_per_day: Math.max(1, Math.min(20, Number(scriptErrCapInput.value || 5))),
          allowed_actions: pdNormalizeAllowedActionsFromForm(
            {
              'review.approve': approveCb.checked,
              'review.request_changes': reqChangesCb.checked,
              'review.comment': commentCb.checked,
            },
            addLabelsInput.value,
            removeLabelsInput.value,
          ),
          human_only_paths: pdParseCsv(humanPathsInput.value),
          instruction: instrArea.value.trim(),
          ...(existing ? { expected_revision: existing.revision } : {}),
        };
        if (existing) {
          await api('/api/me/delegates/' + encodeURIComponent(existing.id), 'PATCH', body);
        } else {
          await api('/api/me/delegates', 'POST', body);
        }
        if (current()) await renderPersonalDelegatesPage(panel, current);
      } catch (err) {
        if (!current()) return;
        formFeedback.replaceChildren(pdBanner(readErrorText(err), 'error'));
        saveBtn.disabled = false;
      }
    });

    editCard.append(form);
    delEditorSlot.append(editCard);
  };

  const openDelegateRuns = async (delegate) => {
    delRunsSlot.replaceChildren(consoleState('正在载入运行记录…', delegate.name, { tone: 'loading' }));
    let runsData;
    try {
      runsData = await api('/api/me/delegates/' + encodeURIComponent(delegate.id) + '/runs?limit=20');
    } catch (err) {
      if (current()) delRunsSlot.replaceChildren(pdBanner(readErrorText(err), 'error'));
      return;
    }
    if (!current()) return;

    const runsCard = card(`运行记录与 Shadow 试跑：${delegate.name}`, 'h3');
    const closeBtn = element('button', '收起', 'btn-text');
    closeBtn.type = 'button';
    closeBtn.addEventListener('click', () => delRunsSlot.replaceChildren());

    // Manual Shadow test-run form
    const testForm = element('form', '', 'pd-form-grid');
    testForm.dataset.testid = 'personal-delegate-test-run-form';
    const testRepoField = element('label', '', 'pd-field');
    testRepoField.append(element('span', '目标仓库'));
    const testRepoSelect = element('select');
    const candidateRepos = delegate.repository_ids.length
      ? delegate.repository_ids.map(id => repoById.get(String(id))).filter(Boolean)
      : nativeRepos;
    for (const r of candidateRepos) {
      const o = element('option', r.full_name);
      o.value = String(r.repository_id);
      testRepoSelect.append(o);
    }
    testRepoField.append(testRepoSelect);

    const testPrField = element('label', '', 'pd-field');
    testPrField.append(element('span', '历史 / 开放 PR 编号'));
    const testPrInput = element('input');
    testPrInput.type = 'number';
    testPrInput.min = '1';
    testPrInput.required = true;
    testPrInput.placeholder = '例如 123';
    testPrField.append(testPrInput);

    const testActions = element('div', '', 'actions');
    const runTestBtn = element('button', '发起 Shadow 试跑', 'btn-secondary');
    runTestBtn.type = 'submit';
    const refreshRunsBtn = element('button', '刷新记录', 'btn-text');
    refreshRunsBtn.type = 'button';
    refreshRunsBtn.addEventListener('click', () => { void openDelegateRuns(delegate); });
    testActions.append(runTestBtn, refreshRunsBtn, closeBtn);
    testForm.append(testRepoField, testPrField, testActions);

    const testFeedback = element('div');
    testForm.addEventListener('submit', async ev => {
      ev.preventDefault();
      if (!testRepoSelect.value) return;
      runTestBtn.disabled = true;
      testFeedback.replaceChildren();
      try {
        await api('/api/me/delegates/' + encodeURIComponent(delegate.id) + '/test-run', 'POST', {
          repository_id: testRepoSelect.value,
          pr_number: Number(testPrInput.value),
        });
        if (current()) {
          testFeedback.replaceChildren(pdBanner('Shadow 试跑已加入队列，稍候刷新即可查看结果（不会向 GitHub 写入任何操作）。', 'ok'));
          await openDelegateRuns(delegate);
        }
      } catch (err) {
        if (current()) testFeedback.replaceChildren(pdBanner(readErrorText(err), 'error'));
        runTestBtn.disabled = false;
      }
    });

    runsCard.append(testForm, testFeedback);

    const runsList = element('div', '', 'pd-runs-list');
    const runs = Array.isArray(runsData.runs) ? runsData.runs : [];
    if (!runs.length) {
      runsList.append(note('暂无运行记录。可直接在上方输入任意 PR 编号发起一次 Shadow 试跑。'));
    } else {
      for (const r of runs) {
        const row = element('div', '', 'pd-run-row');
        const [stLabel, stCls] = PD_RUN_STATE_LABELS[r.state] || [r.state, 'pd-badge'];
        const head = element('div', '', 'pd-badges');
        head.append(
          pdBadge(stLabel, stCls),
          pdBadge(r.mode === 'active' ? 'Active' : 'Shadow', r.mode === 'active' ? 'pd-badge-ok' : 'pd-badge-info'),
          ...(r.script_decision ? [pdBadge(...(PD_SCRIPT_DECISION_LABELS[r.script_decision] || [r.script_decision, 'pd-badge']))] : []),
          ...(r.script_error_line != null ? [pdBadge(`第 ${r.script_error_line} 行`, 'pd-badge-danger')] : []),
          element('strong', `${r.repository_full_name || r.repository_id}#${r.pr_number}`),
          pdBadge(String(r.head_sha || '').slice(0, 10)),
          ...(r.trigger_comment_id != null
            ? [pdBadge(`评论 #${r.trigger_comment_id}${r.trigger_context?.author_login ? ` (@${r.trigger_context.author_login})` : ''}`, 'pd-badge-info')]
            : []),
          element('span', `${r.trigger_event} · ${pdFormatTime(r.created_at)}`, 'muted'),
        );
        row.append(head);
        if (r.script_reason) {
          const tagsText = Array.isArray(r.script_tags) && r.script_tags.length ? ` [${r.script_tags.map(t => '#' + t).join(' ')}]` : '';
          row.append(element('p', `脚本判定：${r.script_reason}${tagsText}`, 'muted'));
        }
        if (r.escalation_reason) {
          row.append(element('p', `原因 / 护栏说明：${r.escalation_reason}`, 'muted'));
        }
        if (r.decision?.summary) {
          row.append(element('div', String(r.decision.summary), 'pd-code'));
        }
        if (Array.isArray(r.github_urls) && r.github_urls.length) {
          const links = element('div', '', 'actions');
          for (const u of r.github_urls) {
            const a = element('a', '查看 GitHub 结果', 'button-link btn-text');
            a.href = u; a.target = '_blank'; a.rel = 'noopener noreferrer';
            links.append(a);
          }
          row.append(links);
        }
        runsList.append(row);
      }
    }
    runsCard.append(runsList);
    delRunsSlot.replaceChildren(runsCard);
  };

  newDelegateBtn.addEventListener('click', () => openDelegateEditor(null));

  if (!delegates.length) {
    delCard.append(note('还没有配置个人托管代理。点击「新建个人代理」即可开始（默认从 Shadow 试跑模式起步）。'));
  } else {
    for (const del of delegates) {
      const box = element('div', '', 'pd-subcard');
      box.dataset.testid = `personal-delegate-row-${del.id}`;
      const head = element('div', '', 'pd-card-header');
      const left = element('div', '', 'pd-badges');
      left.append(
        element('strong', del.name),
        pdBadge(del.enabled ? '已启用' : '已停用', del.enabled ? 'pd-badge-ok' : ''),
        pdBadge(del.mode === 'active' ? 'Active 生效' : 'Shadow 试跑', del.mode === 'active' ? 'pd-badge-ok' : 'pd-badge-info'),
        ...(del.trigger_events.includes('issue_comment.created')
          ? [pdBadge(del.allow_comment_rebuttal_override ? '评论复议（允许改判）' : '评论复议（仅评论/转人工）', del.allow_comment_rebuttal_override ? 'pd-badge-warn' : 'pd-badge-info')]
          : []),
        ...(del.filter_script ? [pdBadge('筛选脚本', 'pd-badge-info')] : []),
      );
      const right = element('div', '', 'actions');
      const editBtn = element('button', '编辑', 'btn-secondary');
      editBtn.type = 'button';
      editBtn.addEventListener('click', () => openDelegateEditor(del));

      const toggleModeBtn = element('button', del.mode === 'active' ? '切回 Shadow' : '切换 Active', 'btn-secondary');
      toggleModeBtn.type = 'button';
      toggleModeBtn.addEventListener('click', async () => {
        const nextMode = del.mode === 'active' ? 'shadow' : 'active';
        if (nextMode === 'active' && !confirm(`确定将「${del.name}」切换为 Active 模式吗？满足前置条件与五重护栏后将以你的 GitHub 身份执行允许动作。`)) return;
        toggleModeBtn.disabled = true;
        try {
          await api('/api/me/delegates/' + encodeURIComponent(del.id), 'PATCH', {
            expected_revision: del.revision,
            mode: nextMode,
          });
          if (current()) await renderPersonalDelegatesPage(panel, current);
        } catch (err) {
          if (current()) delFeedback.replaceChildren(pdBanner(readErrorText(err), 'error'));
          toggleModeBtn.disabled = false;
        }
      });

      const runsBtn = element('button', '运行记录 / 试跑', 'btn-text');
      runsBtn.type = 'button';
      runsBtn.addEventListener('click', () => { void openDelegateRuns(del); });

      const delBtn = element('button', '删除', 'btn-danger');
      delBtn.type = 'button';
      delBtn.addEventListener('click', async () => {
        if (!confirm(`确定删除个人代理「${del.name}」及其运行记录吗？`)) return;
        delBtn.disabled = true;
        try {
          await api('/api/me/delegates/' + encodeURIComponent(del.id), 'DELETE', {});
          if (current()) await renderPersonalDelegatesPage(panel, current);
        } catch (err) {
          if (current()) delFeedback.replaceChildren(pdBanner(readErrorText(err), 'error'));
          delBtn.disabled = false;
        }
      });

      right.append(editBtn, toggleModeBtn, runsBtn, delBtn);
      head.append(left, right);

      const repoNames = del.repository_ids.map(id => repoById.get(String(id))?.full_name || id);
      const summaryLines = [
        `作用仓库：${repoNames.length ? repoNames.join('、') : '未选择'}`,
        `触发事件：${del.trigger_events.length ? del.trigger_events.join('、') : '未配置'}`,
        `允许动作：${del.allowed_actions.length ? del.allowed_actions.join('、') : '无（仅转人工/空操作）'}`,
        ...(del.filter_script ? [`筛选脚本：已配置（错误日限 ${del.max_script_error_escalations_per_day ?? 5}）`] : []),
        `每日上限：${del.max_runs_per_day} 次${del.max_changed_lines ? ` · 最大变更行：${del.max_changed_lines}` : ''}`,
      ];
      box.append(head, element('p', summaryLines.join(' · '), 'muted'));
      delCard.append(box);
    }
  }

  stack.append(authCard, permCard, delCard);
  panel.replaceChildren(stack);
}
