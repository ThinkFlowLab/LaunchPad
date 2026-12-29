// Personal Agent API Tokens & Skill setup page (#/identity/agent-tokens).
const AGENT_TOKEN_STATUS_COPY = {
  active: ['有效', 'status-success'],
  expired: ['已过期', 'status-warning'],
  revoked: ['已撤销', 'status-neutral'],
};

const ALL_AGENT_SCOPE_IDS = ['read', 'tasks', 'knowledge', 'board', 'config'];

const AGENT_SCOPE_COPY = {
  read: {
    short: '只读与个人事件',
    label: '只读与个人事件（read）',
    desc: '查看项目、配置、任务与日志、知识库、Skill、概览、定时、用量和审计；并可自助管理本人个人 Agent 事件订阅、48h 通知中心与 WS/SSE 实时推送',
  },
  tasks: {
    short: '任务与派单',
    label: '任务与派单（tasks）',
    desc: '创建与控制受控任务、管理仓库概览目标与看护评估、领取和回写个人派单，以及上传可贴进 Issue/PR 的图片（拿到链接的人都能查看）',
  },
  knowledge: {
    short: '项目知识',
    label: '项目知识（knowledge）',
    desc: '按版本创建、更新、删除或恢复项目知识文档（自动脱敏已登记凭据）',
  },
  board: {
    short: '公开看板',
    label: '公开看板（board）',
    desc: '配置公开看板、读写看板脚本与数据、管理 OIDC 上传规则，以及试跑/发布自定义静态站标签页',
  },
  config: {
    short: '项目配置与凭据占位',
    label: '项目配置与凭据占位（config）',
    desc: '更新项目策略、Manager、Skill、项目电脑、定时与事件触发规则，查看或仅新增凭据占位（永不读出或覆写已有密钥）',
  },
};

const AGENT_TOKEN_DAY_MS = 24 * 3600_000;
const AGENT_TOKEN_MAX_DAYS = 365;
const AGENT_TOKEN_REPO_PREVIEW_LIMIT = 8;

function agentTokenErrorMessage(err) {
  const code = err?.code || err?.error || '';
  const mapped = {
    invalid_token_scopes: '请至少选择一项有效权限。',
    invalid_project_ids: '所选仓库范围无效，请重新选择。',
    repository_forbidden: '所选仓库包含当前账号无权访问的仓库，请刷新后重试。',
    invalid_expires_in_days: '有效期或延期天数必须在 1–365 天之间。',
    agent_token_expiry_exceeds_limit: '延期后的到期时间不能超过距今 365 天，可直接选择「延至 365 天」。',
    agent_token_limit_reached: '有效令牌数量已达上限（20 个），请先删除不再使用的令牌。',
    agent_token_not_found: '令牌不存在或已被删除，请刷新页面。',
  }[code];
  return mapped || readErrorText(err);
}

function agentTokenCopyText(text, trigger, onFailure) {
  const original = trigger.textContent;
  const finish = label => {
    trigger.textContent = label;
    setTimeout(() => { trigger.textContent = original; }, 1600);
  };
  if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
    navigator.clipboard.writeText(text).then(
      () => finish('已复制'),
      () => {
        if (typeof onFailure === 'function') {
          onFailure(finish);
        } else {
          finish('复制失败');
        }
      },
    );
    return;
  }
  const area = document.createElement('textarea');
  area.value = text;
  area.setAttribute('readonly', '');
  area.style.position = 'fixed';
  area.style.opacity = '0';
  document.body.append(area);
  area.select();
  try { finish(document.execCommand('copy') ? '已复制' : '复制失败'); }
  catch { finish('复制失败'); }
  finally { area.remove(); }
}

function agentTokenCodeBox(title, code, copyLabel = '复制') {
  const box = element('div', '', 'agent-token-snippet');
  const head = element('div', '', 'agent-token-snippet-head');
  const copyBtn = element('button', copyLabel, 'btn-secondary');
  copyBtn.type = 'button';
  copyBtn.addEventListener('click', () => agentTokenCopyText(code, copyBtn));
  head.append(element('strong', title), copyBtn);
  const pre = element('pre', code, 'agent-token-code');
  box.append(head, pre);
  return box;
}

function agentTokenTime(value) {
  if (!value) return '尚未使用';
  if (typeof identityTime === 'function') return identityTime(value);
  return timestamp(value) || String(value);
}

function agentTokenRemainingText(expiresAt, status) {
  const ms = Date.parse(expiresAt || '');
  const now = Date.now();
  if (status === 'expired' || !Number.isFinite(ms) || ms <= now) return '已过期';
  const days = Math.max(1, Math.ceil((ms - now) / AGENT_TOKEN_DAY_MS));
  return `剩余约 ${days} 天`;
}

function agentApiOrigin(endpoints) {
  const raw = endpoints?.base_url || endpoints?.bootstrap_url || endpoints?.docs_url || '';
  const match = /^(https?:\/\/[^/]+)/i.exec(String(raw));
  if (match) return match[1].replace(/\/+$/, '');
  return (location.origin || '').replace(/\/+$/, '');
}

function agentAbsoluteUrl(raw, fallbackPath, origin) {
  const value = typeof raw === 'string' && raw.trim() ? raw.trim() : fallbackPath;
  if (/^https?:\/\//i.test(value)) return value;
  const path = value.startsWith('/') ? value : '/' + value;
  return origin ? `${origin}${path}` : path;
}

function orderedAgentScopes(scopes) {
  const set = new Set(Array.isArray(scopes) ? scopes : []);
  return ALL_AGENT_SCOPE_IDS.filter(id => set.has(id));
}

function hasAllDefaultAgentScopes(record) {
  const scopes = Array.isArray(record?.scopes) ? record.scopes : [];
  return ALL_AGENT_SCOPE_IDS.every(id => scopes.includes(id));
}

function agentScopeChipText(scopeId) {
  const copy = AGENT_SCOPE_COPY[scopeId];
  return copy ? `${copy.short} (${scopeId})` : String(scopeId);
}

function buildAgentPastePrompt(endpoints, options = {}) {
  const lang = options.lang === 'en' ? 'en' : 'zh';
  const origin = agentApiOrigin(endpoints);
  const bootstrapUrl = agentAbsoluteUrl(endpoints?.bootstrap_url, '/docs/agent-bootstrap.md', origin);
  const docsUrl = agentAbsoluteUrl(endpoints?.docs_url, '/docs/agent-api.md', origin);
  const toolsRefUrl = agentAbsoluteUrl(endpoints?.tools_reference_url, '/docs/agent-skill/references/tools.md', origin);
  const workflowsRefUrl = agentAbsoluteUrl(endpoints?.workflows_reference_url, '/docs/agent-skill/references/workflows.md', origin);
  const manifestUrl = agentAbsoluteUrl(endpoints?.skill_manifest_url, '/docs/agent-skill/manifest.json', origin);
  const discoveryUrl = agentAbsoluteUrl(endpoints?.base_url, '/api/agent/v1', origin);
  const mcpUrl = agentAbsoluteUrl(endpoints?.mcp_url, '/api/agent/v1/mcp', origin);

  const selected = options.selectedToken && options.selectedToken.token ? options.selectedToken : null;
  const projectNames = options.projectNames instanceof Map ? options.projectNames : new Map();
  const record = selected?.record || null;
  const allScopes = record ? hasAllDefaultAgentScopes(record) : true;
  const scopesText = record && Array.isArray(record.scopes) && record.scopes.length
    ? record.scopes.join(', ')
    : ALL_AGENT_SCOPE_IDS.join(', ');
  const projectIds = record && Array.isArray(record.project_ids) && record.project_ids.length
    ? record.project_ids
    : null;

  if (lang === 'en') {
    let tokenClause = 'Use my Personal Agent API Token: <YOUR_LAUNCHPAD_TOKEN> (or read it from $LAUNCHPAD_TOKEN). ';
    if (selected) {
      const scopeHint = allScopes && !projectIds
        ? 'all Agent API permissions across all my authorized projects'
        : `scopes: ${scopesText}; projects: ${projectIds ? projectIds.map(id => projectNames.get(String(id)) || `#${id}`).join(', ') : 'all authorized projects'}`;
      tokenClause = `Use my Personal Agent API Token: ${selected.token} (${scopeHint}). `;
    }
    return `Please connect to and operate my Launchpad instance at ${origin || '<LAUNCHPAD_URL>'}. `
      + `Start by fetching the bootstrap guide at ${bootstrapUrl} `
      + `(additional docs on demand: full manual ${docsUrl} , tool catalog ${toolsRefUrl} , workflow recipes ${workflowsRefUrl} , discovery JSON ${discoveryUrl} ). `
      + tokenClause
      + 'Send `Authorization: Bearer <token>` on every request, and never print, log, commit, or expose this token in output, repository files, knowledge notes, or board scripts. '
      + `You can work immediately with zero installation via the standard Web API: call \`GET ${discoveryUrl}/whoami\` to verify identity, scopes, and accessible projects; `
      + `\`GET ${discoveryUrl}/tools\` to inspect permitted tools and exact JSON Schemas; `
      + `and \`POST ${discoveryUrl}/tools/<tool_name>\` with the tool's JSON arguments as the request body `
      + `(MCP Streamable HTTP is also available at ${mcpUrl} , and an installable Skill manifest is at ${manifestUrl} ). `
      + 'Please verify connectivity first, summarize my accessible projects and permissions, and let me know once you are ready for my next instruction.';
  }

  let tokenClause = '我的个人 Agent API 令牌为：<请替换为你的 bpat_... 个人令牌>（或直接读取环境变量 $LAUNCHPAD_TOKEN），';
  if (selected) {
    const scopeHint = allScopes && !projectIds
      ? '拥有当前账号的全部 Agent API 权限与全部已授权项目'
      : `授权范围：${scopesText}；项目范围：${projectIds ? projectIds.map(id => projectNames.get(String(id)) || `#${id}`).join('、') : '全部已授权项目'}`;
    tokenClause = `我的个人 Agent API 令牌为：${selected.token}（${scopeHint}），`;
  }
  return `请帮我连接并操作 Launchpad 平台（实例地址：${origin || '<LAUNCHPAD_URL>'}）。`
    + `请先直接通过 URL 读取接入指南 ${bootstrapUrl} `
    + `（按需查阅完整文档 ${docsUrl} 、工具目录 ${toolsRefUrl} 、工作流示例 ${workflowsRefUrl} 与发现接口 ${discoveryUrl} ）。`
    + tokenClause
    + '请求时统一携带请求头 Authorization: Bearer <令牌>，严禁在日志、代码、知识库、看板脚本或回复中打印、提交或泄露该令牌。'
    + `你可以零安装直接通过标准 Web API 开始工作：先调用 GET ${discoveryUrl}/whoami 确认身份、权限范围与可访问项目，`
    + `再用 GET ${discoveryUrl}/tools 查看允许调用的工具及完整 JSON Schema，`
    + `然后向 POST ${discoveryUrl}/tools/<工具名> 直接传入参数 JSON 执行`
    + `（同样支持 MCP Streamable HTTP：${mcpUrl} ，或按 ${manifestUrl} 安装本地 Skill）。`
    + '请先验证连接并汇报我当前可操作的项目和权限范围，确认就绪后等待我的指令。';
}

function buildAgentSkillInstallCommand(endpoints) {
  const base = agentApiOrigin(endpoints) || location.origin;
  return [
    'mkdir -p ~/.agents/skills/launchpad/references ~/.agents/skills/launchpad/scripts',
    `curl -fsSL "${base}/docs/agent-skill/SKILL.md" -o ~/.agents/skills/launchpad/SKILL.md`,
    `curl -fsSL "${base}/docs/agent-skill/references/tools.md" -o ~/.agents/skills/launchpad/references/tools.md`,
    `curl -fsSL "${base}/docs/agent-skill/references/workflows.md" -o ~/.agents/skills/launchpad/references/workflows.md`,
    `curl -fsSL "${base}/docs/agent-skill/scripts/launchpad.py" -o ~/.agents/skills/launchpad/scripts/launchpad.py`,
    'chmod +x ~/.agents/skills/launchpad/scripts/launchpad.py',
  ].join(' && \\\n  ');
}

function buildAgentMcpSnippet(endpoints) {
  const mcpUrl = endpoints?.mcp_url || `${location.origin}/api/agent/v1/mcp`;
  return JSON.stringify({
    mcpServers: {
      launchpad: {
        type: 'http',
        url: mcpUrl,
        headers: {
          Authorization: 'Bearer ${LAUNCHPAD_TOKEN}',
        },
      },
    },
  }, null, 2);
}

function buildAgentCurlSnippet(endpoints) {
  const baseUrl = endpoints?.base_url || `${location.origin}/api/agent/v1`;
  return `export LAUNCHPAD_URL="${baseUrl.replace(/\/api\/agent\/v1$/, '')}"\n`
    + 'export LAUNCHPAD_TOKEN="<替换为你的 bpat_... 令牌>"\n\n'
    + `curl -fsS "${baseUrl}/whoami" \\\n  -H "Authorization: Bearer $LAUNCHPAD_TOKEN"`;
}

function defaultAgentTokenName() {
  const now = new Date();
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, '0');
  const d = String(now.getDate()).padStart(2, '0');
  return `Agent 令牌 ${y}-${m}-${d}`;
}

function appendAgentRepoChips(target, repoEntries, expanded, onToggleExpand) {
  if (!repoEntries.length) {
    target.append(element('span', '暂无已授权仓库', 'muted'));
    return target;
  }
  const visible = expanded ? repoEntries : repoEntries.slice(0, AGENT_TOKEN_REPO_PREVIEW_LIMIT);
  for (const item of visible) {
    const cls = item.stale ? 'agent-token-chip agent-token-chip-warn' : 'agent-token-chip';
    target.append(element('span', item.label, cls));
  }
  if (repoEntries.length > AGENT_TOKEN_REPO_PREVIEW_LIMIT) {
    const rest = repoEntries.length - AGENT_TOKEN_REPO_PREVIEW_LIMIT;
    const moreBtn = element('button', expanded ? '收起' : `展开其余 ${rest} 个`, 'btn-text agent-token-inline-btn');
    moreBtn.type = 'button';
    moreBtn.addEventListener('click', event => {
      event?.stopPropagation?.();
      onToggleExpand();
    });
    target.append(moreBtn);
  }
  return target;
}

function createScopeSelector({ initialScopes, testId, onChange }) {
  const selected = new Set(orderedAgentScopes(initialScopes));
  const section = element('div', '', 'agent-token-picker-section');
  if (testId) section.dataset.testid = testId;

  const head = element('div', '', 'agent-token-picker-head');
  const titleEl = element('span', '', 'agent-token-picker-title');
  const tools = element('div', '', 'agent-token-picker-tools');
  const selectAllBtn = element('button', '全选', 'btn-text agent-token-inline-btn');
  selectAllBtn.type = 'button';
  selectAllBtn.dataset.scopePreset = 'all';
  const readOnlyBtn = element('button', '仅只读（含事件订阅）', 'btn-text agent-token-inline-btn');
  readOnlyBtn.type = 'button';
  readOnlyBtn.dataset.scopePreset = 'read';
  tools.append(selectAllBtn, readOnlyBtn);
  head.append(titleEl, tools);

  const grid = element('div', '', 'agent-token-scope-grid');
  const entries = new Map();

  const syncUi = () => {
    titleEl.textContent = `权限范围（已选 ${selected.size} / ${ALL_AGENT_SCOPE_IDS.length}）`;
    for (const [id, { labelEl, checkbox }] of entries) {
      const checked = selected.has(id);
      checkbox.checked = checked;
      labelEl.classList.toggle('is-checked', checked);
    }
  };

  for (const scopeId of ALL_AGENT_SCOPE_IDS) {
    const info = AGENT_SCOPE_COPY[scopeId];
    const labelEl = element('label', '', 'agent-token-scope-option');
    labelEl.dataset.scopeOption = scopeId;
    const checkbox = document.createElement('input');
    checkbox.type = 'checkbox';
    checkbox.name = 'scopes';
    checkbox.value = scopeId;
    checkbox.checked = selected.has(scopeId);
    checkbox.addEventListener('change', () => {
      if (checkbox.checked) selected.add(scopeId);
      else selected.delete(scopeId);
      syncUi();
      onChange?.(orderedAgentScopes([...selected]));
    });
    const copy = element('div', '', 'agent-token-scope-copy');
    copy.append(element('strong', info.label), element('span', info.desc));
    labelEl.append(checkbox, copy);
    grid.append(labelEl);
    entries.set(scopeId, { labelEl, checkbox });
  }

  selectAllBtn.addEventListener('click', () => {
    for (const id of ALL_AGENT_SCOPE_IDS) selected.add(id);
    syncUi();
    onChange?.(orderedAgentScopes([...selected]));
  });
  readOnlyBtn.addEventListener('click', () => {
    selected.clear();
    selected.add('read');
    syncUi();
    onChange?.(orderedAgentScopes([...selected]));
  });

  syncUi();
  section.append(head, grid);
  return {
    element: section,
    getScopes: () => orderedAgentScopes([...selected]),
    setScopes: next => {
      selected.clear();
      for (const id of orderedAgentScopes(next)) selected.add(id);
      syncUi();
    },
  };
}

function createProjectSelector({ projects, initialProjectIds, namePrefix, testId, onChange }) {
  const validProjectIds = new Set(projects.map(p => String(p.id)));
  const rawInitial = Array.isArray(initialProjectIds) && initialProjectIds.length
    ? initialProjectIds.map(id => String(id))
    : null;
  let mode = rawInitial ? 'selected' : 'all';
  const selectedIds = new Set(rawInitial ? rawInitial.filter(id => validProjectIds.has(id)) : []);
  const staleIds = rawInitial ? rawInitial.filter(id => !validProjectIds.has(id)) : [];
  let previewExpanded = false;
  let filterQuery = '';

  const section = element('div', '', 'agent-token-picker-section');
  if (testId) section.dataset.testid = testId;

  const contentHost = element('div', '', 'agent-token-picker-section');
  const notify = () => {
    onChange?.({ mode, projectIds: mode === 'all' ? null : [...selectedIds].sort() });
  };

  const renderContent = () => {
    if (mode === 'all') {
      const box = element('div', '', 'agent-token-repo-preview');
      box.dataset.testid = `${testId || namePrefix}-all-preview`;
      const lead = projects.length
        ? `当前覆盖 ${projects.length} 个已授权仓库（后续新授权仓库自动纳入）：`
        : '当前账号暂无已授权仓库，获得授权后将自动生效。';
      box.append(element('span', lead));
      if (projects.length) {
        appendAgentRepoChips(
          box,
          projects.map(p => ({ label: p.full_name, stale: false })),
          previewExpanded,
          () => { previewExpanded = !previewExpanded; renderContent(); },
        );
      }
      contentHost.replaceChildren(box);
      return;
    }

    const box = element('div', '', 'agent-token-repo-picker');
    box.dataset.testid = `${testId || namePrefix}-selected-picker`;
    const head = element('div', '', 'agent-token-picker-head');
    const countEl = element('span', `已选 ${selectedIds.size} / ${projects.length} 个仓库`, 'agent-token-picker-title');
    const tools = element('div', '', 'agent-token-picker-tools');
    const allBtn = element('button', '全选', 'btn-text agent-token-inline-btn');
    allBtn.type = 'button';
    allBtn.disabled = !projects.length;
    const clearBtn = element('button', '清空', 'btn-text agent-token-inline-btn');
    clearBtn.type = 'button';
    clearBtn.disabled = !projects.length;
    tools.append(allBtn, clearBtn);
    head.append(countEl, tools);
    box.append(head);

    if (staleIds.length) {
      box.append(
        element(
          'p',
          `注意：该令牌原包含 ${staleIds.length} 个当前无权访问的仓库（${staleIds.map(id => `#${id}`).join('、')}），调整仓库范围并保存后将自动移除。`,
          'agent-token-warn-note',
        ),
      );
    }

    if (!projects.length) {
      box.append(element('p', '当前账号暂无可指定的已授权仓库，请改选「全部已授权仓库」。', 'muted'));
      contentHost.replaceChildren(box);
      return;
    }

    const grid = element('div', '', 'agent-token-repo-grid');
    const renderGrid = () => {
      const q = filterQuery.trim().toLowerCase();
      const filtered = q ? projects.filter(p => String(p.full_name).toLowerCase().includes(q)) : projects;
      const items = [];
      for (const repo of filtered) {
        const repoId = String(repo.id);
        const opt = element('label', '', 'agent-token-repo-option');
        opt.dataset.projectOption = repoId;
        const cb = document.createElement('input');
        cb.type = 'checkbox';
        cb.name = 'project_ids';
        cb.value = repoId;
        cb.checked = selectedIds.has(repoId);
        opt.classList.toggle('is-checked', cb.checked);
        cb.addEventListener('change', () => {
          if (cb.checked) selectedIds.add(repoId);
          else selectedIds.delete(repoId);
          opt.classList.toggle('is-checked', cb.checked);
          countEl.textContent = `已选 ${selectedIds.size} / ${projects.length} 个仓库`;
          notify();
        });
        opt.append(cb, element('span', repo.full_name));
        items.push(opt);
      }
      if (!items.length) {
        items.push(element('p', '没有匹配的仓库。', 'muted'));
      }
      grid.replaceChildren(...items);
    };

    if (projects.length > 8) {
      const search = document.createElement('input');
      search.type = 'search';
      search.className = 'agent-token-repo-search';
      search.placeholder = '按仓库名筛选…';
      search.value = filterQuery;
      search.addEventListener('input', () => {
        filterQuery = search.value;
        renderGrid();
      });
      box.append(search);
    }

    allBtn.addEventListener('click', () => {
      for (const repo of projects) selectedIds.add(String(repo.id));
      countEl.textContent = `已选 ${selectedIds.size} / ${projects.length} 个仓库`;
      renderGrid();
      notify();
    });
    clearBtn.addEventListener('click', () => {
      selectedIds.clear();
      countEl.textContent = `已选 ${selectedIds.size} / ${projects.length} 个仓库`;
      renderGrid();
      notify();
    });

    renderGrid();
    box.append(grid);
    contentHost.replaceChildren(box);
  };

  const modeField = segmentedField(
    '仓库范围',
    [
      ['all', `全部已授权仓库（${projects.length}）`, '覆盖当前账号全部已授权仓库，权限变动自动同步'],
      ['selected', '仅指定仓库', '仅允许该令牌访问下方勾选的仓库'],
    ],
    {
      name: `${namePrefix}_project_mode`,
      value: mode,
      onChange: nextMode => {
        mode = nextMode === 'selected' ? 'selected' : 'all';
        renderContent();
        notify();
      },
    },
  );

  renderContent();
  section.append(modeField, contentHost);
  return {
    element: section,
    getValue: () => ({ mode, projectIds: mode === 'all' ? null : [...selectedIds].sort() }),
    resetToAll: () => {
      mode = 'all';
      selectedIds.clear();
      filterQuery = '';
      modeField.value = 'all';
      renderContent();
    },
  };
}

function buildTokenRenewalPreview(tok, renewalValue) {
  const nowMs = Date.now();
  const curExpMs = Date.parse(tok.expires_at || '');
  const baseMs = Math.max(Number.isFinite(curExpMs) ? curExpMs : nowMs, nowMs);
  const currentLine = `当前到期：${agentTokenTime(tok.expires_at)}（${agentTokenRemainingText(tok.expires_at, tok.status)}）`;
  if (!renewalValue || renewalValue === 'none') return currentLine;
  let nextMs = curExpMs;
  if (renewalValue.startsWith('extend:')) {
    const days = Number(renewalValue.slice(7));
    if (Number.isFinite(days) && days > 0) nextMs = baseMs + days * AGENT_TOKEN_DAY_MS;
  } else if (renewalValue.startsWith('reset:')) {
    const days = Number(renewalValue.slice(6));
    if (Number.isFinite(days) && days > 0) nextMs = nowMs + days * AGENT_TOKEN_DAY_MS;
  }
  const suffix = tok.status === 'expired' ? '（保存后重新生效）' : '';
  return `${currentLine} → 延期后到期：${agentTokenTime(new Date(nextMs).toISOString())}${suffix}`;
}

async function renderAgentTokensPage(panel, current) {
  let stateData;
  let selectedTokenId = null;
  let editingTokenId = null;
  let loadingSecretId = null;
  let promptLang = typeof currentLocale === 'function' && currentLocale() === 'en' ? 'en' : 'zh';
  let includeTokenInPrompt = true;
  let statusNotice = '';
  let actionError = '';
  const secretCache = new Map();
  const revealedTokenIds = new Set();
  const expandedRepoRows = new Set();
  const draft = { project: '', token: '', issue: '', request: '' };

  panel.replaceChildren(consoleState('正在载入 Agent API 与 Skill 配置…', '读取个人令牌与接入地址。', { tone: 'loading' }));

  const loadData = async () => {
    stateData = await api('/api/identity/tokens');
  };

  const ensureTokenSecret = async tokenId => {
    if (!tokenId) return null;
    if (secretCache.has(tokenId)) return secretCache.get(tokenId);
    loadingSecretId = tokenId;
    const res = await api('/api/identity/tokens/' + encodeURIComponent(tokenId) + '/secret');
    if (loadingSecretId === tokenId) loadingSecretId = null;
    if (res && typeof res.token === 'string') {
      secretCache.set(tokenId, res.token);
      return res.token;
    }
    return null;
  };

  const pickDefaultSelectable = tokens => {
    const first = (tokens || []).find(t => t.status === 'active' && t.viewable !== false);
    return first ? first.id : null;
  };

  try {
    await loadData();
  } catch (err) {
    if (current()) {
      panel.replaceChildren(consoleState('无法载入 Agent API 令牌', agentTokenErrorMessage(err), {
        tone: 'error',
        retry: () => renderAgentTokensPage(panel, current),
      }));
    }
    return;
  }
  if (!current()) return;

  selectedTokenId = pickDefaultSelectable(stateData.tokens);
  if (selectedTokenId) {
    try {
      await ensureTokenSecret(selectedTokenId);
    } catch {
      loadingSecretId = null;
    }
  }
  if (!current()) return;

  const paint = () => {
    if (!current()) return;
    const data = stateData;
    const tokens = (Array.isArray(data.tokens) ? data.tokens : []).filter(t => t.status !== 'revoked');
    const projects = Array.isArray(data.projects) ? data.projects : [];
    const endpoints = data.endpoints || {};
    const projectNames = new Map(projects.map(p => [String(p.id), p.full_name]));

    if (editingTokenId && !tokens.some(t => t.id === editingTokenId)) {
      editingTokenId = null;
    }

    const selectedRecord = tokens.find(t => t.id === selectedTokenId && t.status === 'active' && t.viewable !== false) || null;
    if (!selectedRecord && selectedTokenId) selectedTokenId = null;
    const selectedSecret = selectedRecord ? (secretCache.get(selectedRecord.id) || null) : null;

    const getPastePromptText = () => buildAgentPastePrompt(endpoints, {
      lang: promptLang,
      selectedToken: includeTokenInPrompt && selectedRecord && selectedSecret
        ? { token: selectedSecret, record: selectedRecord }
        : null,
      projectNames,
    });

    const selectTokenForPrompt = async tok => {
      if (!tok || tok.status !== 'active' || tok.viewable === false) return;
      actionError = '';
      selectedTokenId = tok.id;
      includeTokenInPrompt = true;
      if (secretCache.has(tok.id)) {
        statusNotice = `已选入令牌「${tok.name}」并填入下方「一键复制给 Agent」提示词。`;
        paint();
        return;
      }
      loadingSecretId = tok.id;
      paint();
      try {
        await ensureTokenSecret(tok.id);
        if (!current()) return;
        statusNotice = `已选入令牌「${tok.name}」并填入下方「一键复制给 Agent」提示词。`;
      } catch (err) {
        if (!current()) return;
        loadingSecretId = null;
        actionError = agentTokenErrorMessage(err);
      }
      if (current()) paint();
    };

    const layout = element('div', '', 'agent-tokens-layout');

    // =========================================================================
    // Section 1: Create Token (with visible Scopes & Repositories) + Token List
    // =========================================================================
    const activeCount = tokens.filter(t => t.status === 'active').length;
    const tokensCard = card(`我的 Agent 令牌（${activeCount} 个有效）`);
    tokensCard.dataset.testid = 'agent-tokens-manage-card';
    tokensCard.append(
      element(
        'p',
        '创建令牌时可查看并按需收窄权限与仓库范围（默认勾选全部受控 Agent API 权限并覆盖全部已授权仓库，实时受控于你的有效授权，绝不开放账号/全局运维及密钥明文接口）。已创建的令牌支持随时查看仓库与权限、在线修改权限与仓库范围、延期或删除。',
        'muted agent-tokens-lead',
      ),
    );

    if (statusNotice) {
      const noticeEl = element('p', statusNotice, 'agent-token-feedback');
      noticeEl.setAttribute('role', 'status');
      tokensCard.append(noticeEl);
    }

    const errEl = element('p', actionError || '', 'view-error');
    errEl.setAttribute('role', 'alert');
    errEl.hidden = !actionError;
    tokensCard.append(errEl);

    // Token creation form with Name, TTL, Permissions (scopes), and Repositories (project_ids)
    const form = document.createElement('form');
    form.className = 'agent-token-create-panel agent-token-form';
    form.dataset.testid = 'agent-token-create-form';

    const createTop = element('div', '', 'agent-token-create-bar');

    const nameField = element('label', '', 'agent-token-field');
    nameField.append(element('span', '新建令牌名称（选填）'));
    const nameInput = document.createElement('input');
    nameInput.name = 'name';
    nameInput.maxLength = 80;
    nameInput.placeholder = '留空自动命名，如：本机 Claude Code';
    nameField.append(nameInput);

    const ttlSelect = segmentedField(
      '有效期',
      [[7, '7 天'], [30, '30 天（推荐）'], [90, '90 天'], [365, '365 天']],
      { name: 'expires_in_days', value: '30' },
    );

    const submitBtn = element('button', '新建令牌', 'btn-primary agent-token-create-submit');
    submitBtn.type = 'submit';
    createTop.append(nameField, ttlSelect, submitBtn);

    const createScopes = createScopeSelector({
      initialScopes: ALL_AGENT_SCOPE_IDS,
      testId: 'agent-token-create-scopes',
    });
    const createProjects = createProjectSelector({
      projects,
      initialProjectIds: null,
      namePrefix: 'create',
      testId: 'agent-token-create-projects',
    });

    const createErrEl = element('p', '', 'view-error');
    createErrEl.setAttribute('role', 'alert');
    createErrEl.hidden = true;

    form.append(createTop, createScopes.element, createProjects.element, createErrEl);
    form.addEventListener('submit', async e => {
      e.preventDefault();
      if (submitBtn.disabled) return;
      createErrEl.hidden = true;
      createErrEl.textContent = '';
      actionError = '';
      statusNotice = '';

      const chosenScopes = createScopes.getScopes();
      if (!chosenScopes.length) {
        createErrEl.textContent = '请至少选择一项权限范围。';
        createErrEl.hidden = false;
        return;
      }
      const { mode: projectMode, projectIds: chosenProjectIds } = createProjects.getValue();
      if (projectMode === 'selected' && (!chosenProjectIds || !chosenProjectIds.length)) {
        createErrEl.textContent = '选择「仅指定仓库」时请至少勾选一个仓库。';
        createErrEl.hidden = false;
        return;
      }

      submitBtn.disabled = true;
      const tokenName = nameInput.value.trim() || defaultAgentTokenName();
      try {
        const created = await api('/api/identity/tokens', 'POST', {
          name: tokenName,
          expires_in_days: Number(ttlSelect.value) || 30,
          scopes: chosenScopes,
          project_ids: projectMode === 'selected' ? chosenProjectIds : null,
        });
        if (!current()) return;
        if (created?.record?.id && typeof created.token === 'string') {
          secretCache.set(created.record.id, created.token);
          selectedTokenId = created.record.id;
          revealedTokenIds.add(created.record.id);
          includeTokenInPrompt = true;
          statusNotice = `已新建令牌「${created.record.name}」并自动填入下方提示词，可直接一键复制给 Agent。`;
        }
        await loadData();
        if (current()) paint();
      } catch (err) {
        if (!current()) return;
        createErrEl.textContent = agentTokenErrorMessage(err);
        createErrEl.hidden = false;
        submitBtn.disabled = false;
      }
    });
    tokensCard.append(form);

    // Existing tokens list
    if (!tokens.length) {
      tokensCard.append(element('p', '你还没有签发任何个人令牌。点击上方「新建令牌」即可生成并自动填入下方提示词。', 'muted'));
    } else {
      const list = element('div', '', 'agent-token-list');
      for (const tok of tokens) {
        const isActive = tok.status === 'active';
        const isViewable = isActive && tok.viewable !== false;
        const isSelected = isViewable && selectedTokenId === tok.id;
        const isEditing = editingTokenId === tok.id;
        const isRevealed = isViewable && revealedTokenIds.has(tok.id);
        const cachedSecret = secretCache.get(tok.id) || null;

        const rowClasses = ['row', 'agent-token-row'];
        if (isViewable && !isEditing) rowClasses.push('is-selectable');
        if (isSelected) rowClasses.push('is-selected');
        if (isEditing) rowClasses.push('is-editing');
        if (!isActive) rowClasses.push('is-inactive');

        const row = element('article', '', rowClasses.join(' '));
        row.dataset.tokenId = tok.id;
        row.dataset.selected = isSelected ? 'true' : 'false';

        const rowTop = element('div', '', 'agent-token-row-top');
        const head = element('div', '', 'agent-token-row-head');
        const [statusLabel, statusClass] = AGENT_TOKEN_STATUS_COPY[tok.status] || [tok.status, 'status-neutral'];
        const badge = element('span', statusLabel, `status ${statusClass}`);
        head.append(element('strong', tok.name), badge);
        if (isSelected) {
          head.append(element('span', '已填入下方提示词', 'status status-info'));
        } else if (isActive && !isViewable) {
          head.append(element('span', '旧版未存明文', 'status status-warning'));
        }

        const body = element('div', '', 'agent-token-row-body');
        body.append(head);

        if (isRevealed && cachedSecret) {
          body.append(element('code', cachedSecret, 'agent-token-secret-inline'));
        } else {
          const maskedRow = element('div', '', 'agent-token-row-head');
          maskedRow.append(element('code', `${tok.token_prefix}.••••••••`, 'agent-token-prefix'));
          if (isActive && !isViewable) {
            maskedRow.append(element('span', '旧版令牌无法再次查看明文，建议新建一个可重复查看的令牌', 'muted'));
          }
          body.append(maskedRow);
        }

        // Always display structured Permissions and Repositories on every token
        const details = element('div', '', 'agent-token-details');

        const scopeList = orderedAgentScopes(tok.scopes);
        const scopeRow = element('div', '', 'agent-token-detail-row');
        scopeRow.dataset.testid = 'agent-token-row-scopes';
        scopeRow.append(element('span', '权限', 'agent-token-detail-label'));
        const scopeChips = element('div', '', 'agent-token-chips');
        scopeChips.append(
          element(
            'span',
            hasAllDefaultAgentScopes(tok) ? `全部 ${ALL_AGENT_SCOPE_IDS.length} 项` : `${scopeList.length} / ${ALL_AGENT_SCOPE_IDS.length} 项`,
            'agent-token-chip agent-token-chip-summary',
          ),
        );
        for (const s of scopeList) {
          scopeChips.append(element('span', agentScopeChipText(s), 'agent-token-chip agent-token-chip-scope'));
        }
        scopeRow.append(scopeChips);

        const hasPinnedProjects = Array.isArray(tok.project_ids) && tok.project_ids.length > 0;
        const repoRow = element('div', '', 'agent-token-detail-row');
        repoRow.dataset.testid = 'agent-token-row-projects';
        repoRow.append(element('span', '仓库', 'agent-token-detail-label'));
        const repoWrap = element('div', '', 'agent-token-chips');
        if (hasPinnedProjects) {
          repoWrap.append(
            element('span', `仅指定（${tok.project_ids.length} 个）`, 'agent-token-chip agent-token-chip-summary'),
          );
          const entries = tok.project_ids.map(id => {
            const key = String(id);
            const name = projectNames.get(key);
            return name ? { label: name, stale: false } : { label: `#${key}（无权访问）`, stale: true };
          });
          appendAgentRepoChips(repoWrap, entries, expandedRepoRows.has(tok.id), () => {
            if (expandedRepoRows.has(tok.id)) expandedRepoRows.delete(tok.id);
            else expandedRepoRows.add(tok.id);
            paint();
          });
        } else {
          repoWrap.append(
            element('span', `全部已授权（${projects.length} 个）`, 'agent-token-chip agent-token-chip-summary'),
          );
          appendAgentRepoChips(
            repoWrap,
            projects.map(p => ({ label: p.full_name, stale: false })),
            expandedRepoRows.has(tok.id),
            () => {
              if (expandedRepoRows.has(tok.id)) expandedRepoRows.delete(tok.id);
              else expandedRepoRows.add(tok.id);
              paint();
            },
          );
        }
        repoRow.append(repoWrap);

        details.append(scopeRow, repoRow);
        body.append(details);

        const metaParts = [
          `到期：${agentTokenTime(tok.expires_at)}（${agentTokenRemainingText(tok.expires_at, tok.status)}）`,
          `最近使用：${agentTokenTime(tok.last_used_at)}`,
        ];
        body.append(element('p', metaParts.join(' ｜ '), 'agent-token-row-meta'));

        if (isViewable && !isEditing) {
          body.addEventListener('click', () => {
            if (selectedTokenId !== tok.id) void selectTokenForPrompt(tok);
          });
        }
        rowTop.append(body);

        const actions = element('div', '', 'agent-token-row-actions');
        if (isActive && isViewable) {
          const pickBtn = element('button', isSelected ? '已填入提示词' : '填入提示词', isSelected ? 'btn-secondary' : 'btn-primary');
          pickBtn.type = 'button';
          pickBtn.disabled = isSelected;
          pickBtn.dataset.tokenAction = 'select';
          pickBtn.addEventListener('click', event => {
            event?.stopPropagation?.();
            void selectTokenForPrompt(tok);
          });

          const toggleBtn = element('button', isRevealed ? '隐藏' : '查看', 'btn-secondary');
          toggleBtn.type = 'button';
          toggleBtn.dataset.tokenAction = 'toggle';
          toggleBtn.addEventListener('click', async event => {
            event?.stopPropagation?.();
            actionError = '';
            if (revealedTokenIds.has(tok.id)) {
              revealedTokenIds.delete(tok.id);
              paint();
              return;
            }
            toggleBtn.disabled = true;
            try {
              await ensureTokenSecret(tok.id);
              if (!current()) return;
              revealedTokenIds.add(tok.id);
            } catch (err) {
              if (!current()) return;
              actionError = agentTokenErrorMessage(err);
            }
            if (current()) paint();
          });

          const copyBtn = element('button', '复制令牌', 'btn-secondary');
          copyBtn.type = 'button';
          copyBtn.dataset.tokenAction = 'copy';
          copyBtn.addEventListener('click', async event => {
            event?.stopPropagation?.();
            actionError = '';
            if (secretCache.has(tok.id)) {
              agentTokenCopyText(secretCache.get(tok.id), copyBtn);
              return;
            }
            copyBtn.disabled = true;
            try {
              const secret = await ensureTokenSecret(tok.id);
              if (!current()) return;
              copyBtn.disabled = false;
              if (secret) {
                agentTokenCopyText(secret, copyBtn, finish => {
                  revealedTokenIds.add(tok.id);
                  paint();
                  finish('已展开，请点复制');
                });
              }
            } catch (err) {
              if (!current()) return;
              actionError = agentTokenErrorMessage(err);
              paint();
            }
          });

          actions.append(pickBtn, toggleBtn, copyBtn);
        }

        const editBtn = element('button', isEditing ? '收起编辑' : '修改权限 / 延期', 'btn-secondary');
        editBtn.type = 'button';
        editBtn.dataset.tokenAction = 'edit';
        editBtn.addEventListener('click', event => {
          event?.stopPropagation?.();
          actionError = '';
          editingTokenId = isEditing ? null : tok.id;
          paint();
        });
        actions.append(editBtn);

        const deleteBtn = element('button', '删除', 'btn-danger');
        deleteBtn.type = 'button';
        deleteBtn.dataset.tokenAction = 'delete';
        deleteBtn.addEventListener('click', async event => {
          event?.stopPropagation?.();
          if (!confirm(`确认删除令牌「${tok.name}」？删除后使用该令牌的 Agent 将立即失去访问权限且无法恢复。`)) return;
          deleteBtn.disabled = true;
          actionError = '';
          statusNotice = '';
          try {
            await api('/api/identity/tokens/' + encodeURIComponent(tok.id), 'DELETE', {});
            if (!current()) return;
            secretCache.delete(tok.id);
            revealedTokenIds.delete(tok.id);
            if (editingTokenId === tok.id) editingTokenId = null;
            await loadData();
            if (!current()) return;
            if (selectedTokenId === tok.id) {
              selectedTokenId = pickDefaultSelectable(stateData.tokens);
              if (selectedTokenId) {
                try { await ensureTokenSecret(selectedTokenId); } catch { loadingSecretId = null; }
              }
            }
            statusNotice = `已删除令牌「${tok.name}」。`;
            if (current()) paint();
          } catch (err) {
            if (!current()) return;
            actionError = agentTokenErrorMessage(err);
            paint();
          }
        });
        actions.append(deleteBtn);
        rowTop.append(actions);
        row.append(rowTop);

        if (isEditing) {
          const editForm = document.createElement('form');
          editForm.className = 'agent-token-edit-panel';
          editForm.dataset.testid = 'agent-token-edit-form';
          editForm.addEventListener('click', event => event?.stopPropagation?.());

          const editHead = element('div', '', 'agent-token-edit-head');
          editHead.append(
            element('strong', `修改令牌「${tok.name}」`),
            element('p', '修改权限、仓库范围或延期后立即生效（含已连接的 WebSocket / SSE 推送），令牌密钥本身保持不变。'),
          );

          const editNameField = element('label', '', 'agent-token-field');
          editNameField.append(element('span', '令牌名称'));
          const editNameInput = document.createElement('input');
          editNameInput.name = 'name';
          editNameInput.maxLength = 80;
          editNameInput.required = true;
          editNameInput.value = tok.name;
          editNameField.append(editNameInput);

          const editScopes = createScopeSelector({
            initialScopes: tok.scopes,
            testId: 'agent-token-edit-scopes',
          });

          let projectDirty = false;
          const editProjects = createProjectSelector({
            projects,
            initialProjectIds: tok.project_ids,
            namePrefix: `edit_${tok.id}`,
            testId: 'agent-token-edit-projects',
            onChange: () => { projectDirty = true; },
          });

          const nowMs = Date.now();
          const curExpMs = Date.parse(tok.expires_at || '');
          const baseMs = Math.max(Number.isFinite(curExpMs) ? curExpMs : nowMs, nowMs);
          const maxExpMs = nowMs + AGENT_TOKEN_MAX_DAYS * AGENT_TOKEN_DAY_MS;
          const exceedsMax = days => baseMs + days * AGENT_TOKEN_DAY_MS > maxExpMs;

          const previewEl = element('p', buildTokenRenewalPreview(tok, 'none'), 'agent-token-renewal-preview');
          previewEl.dataset.testid = 'agent-token-renewal-preview';

          let renewalVal = 'none';
          const renewalSelect = segmentedField(
            '有效期延期',
            [
              ['none', '不延期', '保持当前到期时间不变'],
              ['extend:7', '+7 天', exceedsMax(7) ? '已接近 365 天上限，可直接选「延至 365 天」' : '在当前到期时间（已过期则从今天）基础上延长 7 天', exceedsMax(7)],
              ['extend:30', '+30 天', exceedsMax(30) ? '已接近 365 天上限，可直接选「延至 365 天」' : '在当前到期时间（已过期则从今天）基础上延长 30 天', exceedsMax(30)],
              ['extend:90', '+90 天', exceedsMax(90) ? '已接近 365 天上限，可直接选「延至 365 天」' : '在当前到期时间（已过期则从今天）基础上延长 90 天', exceedsMax(90)],
              ['reset:365', '延至 365 天', '从今天起重新计算 365 天（最长有效期）'],
            ],
            {
              name: `edit_renewal_${tok.id}`,
              value: 'none',
              testId: 'agent-token-edit-renewal',
              onChange: nextVal => {
                renewalVal = nextVal || 'none';
                previewEl.textContent = buildTokenRenewalPreview(tok, renewalVal);
              },
            },
          );

          const editErrEl = element('p', '', 'view-error');
          editErrEl.setAttribute('role', 'alert');
          editErrEl.hidden = true;

          const editActions = element('div', '', 'agent-token-edit-actions');
          const saveBtn = element('button', '保存修改', 'btn-primary');
          saveBtn.type = 'submit';
          saveBtn.dataset.tokenAction = 'save-edit';
          const cancelBtn = element('button', '取消', 'btn-secondary');
          cancelBtn.type = 'button';
          cancelBtn.dataset.tokenAction = 'cancel-edit';
          cancelBtn.addEventListener('click', () => {
            editingTokenId = null;
            paint();
          });
          editActions.append(saveBtn, cancelBtn);

          editForm.append(
            editHead,
            editNameField,
            editScopes.element,
            editProjects.element,
            renewalSelect,
            previewEl,
            editErrEl,
            editActions,
          );

          editForm.addEventListener('submit', async e => {
            e.preventDefault();
            if (saveBtn.disabled) return;
            editErrEl.hidden = true;
            editErrEl.textContent = '';

            const nextName = editNameInput.value.trim();
            if (!nextName) {
              editErrEl.textContent = '令牌名称不能为空。';
              editErrEl.hidden = false;
              return;
            }
            const nextScopes = editScopes.getScopes();
            if (!nextScopes.length) {
              editErrEl.textContent = '请至少选择一项权限范围。';
              editErrEl.hidden = false;
              return;
            }
            const { mode: nextProjectMode, projectIds: nextProjectIds } = editProjects.getValue();
            if (projectDirty && nextProjectMode === 'selected' && (!nextProjectIds || !nextProjectIds.length)) {
              editErrEl.textContent = '选择「仅指定仓库」时请至少勾选一个仓库。';
              editErrEl.hidden = false;
              return;
            }

            const payload = {};
            if (nextName !== tok.name) payload.name = nextName;
            const prevScopes = orderedAgentScopes(tok.scopes);
            if (JSON.stringify(nextScopes) !== JSON.stringify(prevScopes)) {
              payload.scopes = nextScopes;
            }
            if (projectDirty) {
              const prevProjectIds = Array.isArray(tok.project_ids) && tok.project_ids.length
                ? [...tok.project_ids].map(String).sort()
                : null;
              const targetProjectIds = nextProjectMode === 'selected' ? nextProjectIds : null;
              if (JSON.stringify(targetProjectIds) !== JSON.stringify(prevProjectIds)) {
                payload.project_ids = targetProjectIds;
              }
            }
            const chosenRenewal = renewalVal || renewalSelect.value || 'none';
            if (chosenRenewal.startsWith('extend:')) {
              payload.extend_days = Number(chosenRenewal.slice(7));
            } else if (chosenRenewal.startsWith('reset:')) {
              payload.expires_in_days = Number(chosenRenewal.slice(6));
            }

            if (!Object.keys(payload).length) {
              editErrEl.textContent = '未检测到修改内容。';
              editErrEl.hidden = false;
              return;
            }

            saveBtn.disabled = true;
            try {
              const updated = await api('/api/identity/tokens/' + encodeURIComponent(tok.id), 'PATCH', payload);
              if (!current()) return;
              editingTokenId = null;
              await loadData();
              if (!current()) return;
              if (!selectedTokenId && updated?.record?.status === 'active' && updated?.record?.viewable !== false) {
                selectedTokenId = tok.id;
                try { await ensureTokenSecret(tok.id); } catch { loadingSecretId = null; }
              }
              const updatedName = updated?.record?.name || nextName;
              statusNotice = `已更新令牌「${updatedName}」。`;
              if (current()) paint();
            } catch (err) {
              if (!current()) return;
              editErrEl.textContent = agentTokenErrorMessage(err);
              editErrEl.hidden = false;
              saveBtn.disabled = false;
            }
          });

          row.append(editForm);
        }

        list.append(row);
      }
      tokensCard.append(list);
    }

    // =========================================================================
    // Section 2: One-Click Copy-Paste Prompt for Any AI Agent
    // =========================================================================
    const promptCard = card('一键复制给 Agent（粘贴即可工作）');
    promptCard.classList.add('agent-prompt-card');
    promptCard.dataset.testid = 'agent-paste-prompt-card';
    promptCard.append(
      element('p', '直接复制下面这段话粘贴给 Claude Code、Codex、Cursor、Antigravity 或任意支持网页/HTTP 请求的 Agent，它会自动通过 URL 读取最新文档、校验身份权限并开始帮你操作 Launchpad。', 'muted agent-prompt-lead'),
    );

    const promptPreview = element('pre', getPastePromptText(), 'agent-token-code agent-prompt-preview');
    promptPreview.dataset.testid = 'agent-paste-prompt-text';

    const promptBar = element('div', '', 'agent-prompt-bar');
    const langGroup = element('div', '', 'agent-prompt-lang');
    langGroup.setAttribute('role', 'group');
    langGroup.setAttribute('aria-label', '提示词语言');
    const zhBtn = element('button', '中文提示词', 'quiet');
    zhBtn.type = 'button';
    zhBtn.dataset.promptLang = 'zh';
    zhBtn.setAttribute('aria-pressed', promptLang === 'zh' ? 'true' : 'false');
    const enBtn = element('button', 'English Prompt', 'quiet');
    enBtn.type = 'button';
    enBtn.dataset.promptLang = 'en';
    enBtn.setAttribute('aria-pressed', promptLang === 'en' ? 'true' : 'false');
    const syncPromptPreview = () => {
      zhBtn.setAttribute('aria-pressed', promptLang === 'zh' ? 'true' : 'false');
      enBtn.setAttribute('aria-pressed', promptLang === 'en' ? 'true' : 'false');
      promptPreview.textContent = getPastePromptText();
    };
    zhBtn.addEventListener('click', () => { promptLang = 'zh'; syncPromptPreview(); });
    enBtn.addEventListener('click', () => { promptLang = 'en'; syncPromptPreview(); });
    langGroup.append(zhBtn, enBtn);

    const copyPromptBtn = element('button', '一键复制给 Agent', 'btn-primary');
    copyPromptBtn.type = 'button';
    copyPromptBtn.dataset.testid = 'agent-copy-prompt';
    copyPromptBtn.addEventListener('click', () => agentTokenCopyText(getPastePromptText(), copyPromptBtn));
    promptBar.append(langGroup, copyPromptBtn);

    const promptStatus = element('div', '', 'agent-prompt-status');
    if (selectedRecord && selectedSecret) {
      const selectedInfo = element('div', '', 'agent-prompt-selected');
      selectedInfo.append(
        element('span', '当前已填入令牌：'),
        element('strong', selectedRecord.name),
        element('code', `${selectedRecord.token_prefix}…`, 'agent-token-prefix'),
      );
      const toggleLabel = element('label', '', 'agent-prompt-toggle');
      const toggleCb = document.createElement('input');
      toggleCb.type = 'checkbox';
      toggleCb.checked = includeTokenInPrompt;
      toggleCb.dataset.testid = 'agent-prompt-include-token';
      toggleCb.addEventListener('change', () => {
        includeTokenInPrompt = toggleCb.checked;
        syncPromptPreview();
      });
      toggleLabel.append(toggleCb, element('span', '包含完整令牌（取消勾选可复制通用模板）'));
      promptStatus.append(selectedInfo, toggleLabel);
    } else if (selectedRecord && loadingSecretId === selectedRecord.id) {
      promptStatus.append(element('span', `正在读取已选令牌「${selectedRecord.name}」…`, 'muted'));
    } else {
      promptStatus.append(element('span', '尚未选中可用令牌：在上方新建一个令牌或点选已有有效令牌，即可自动填入此处（当前为占位符模板）。', 'muted'));
    }
    promptCard.append(promptBar, promptStatus, promptPreview);

    // =========================================================================
    // Section 3: Manual Integration Guide & Reference Docs (Last)
    // =========================================================================
    const manualCard = card('手动接入与文档说明');
    manualCard.dataset.testid = 'agent-manual-guide-card';
    manualCard.append(
      element('p', '如果你希望为支持 HTTP MCP 的客户端手动配置远程 MCP、将 Skill 安装到本地目录，或通过 curl / 脚本直接调用标准 Web API，可参考以下文档链接与配置片段（均共享同一套受控工具集与权限边界）。', 'muted'),
    );

    const docActions = element('div', '', 'actions agent-manual-links');
    const bootstrapDocLink = element('a', 'Agent 快速接入文档（URL）', 'button-link btn-secondary');
    bootstrapDocLink.href = endpoints.bootstrap_url || '/docs/agent-bootstrap.md';
    bootstrapDocLink.target = '_blank';
    bootstrapDocLink.rel = 'noopener';
    const apiDocLink = element('a', '阅读完整 Agent API 文档', 'button-link btn-secondary');
    apiDocLink.href = endpoints.docs_url || '/docs/agent-api.md';
    apiDocLink.target = '_blank';
    apiDocLink.rel = 'noopener';
    const skillLink = element('a', '查看 SKILL.md', 'button-link btn-secondary');
    skillLink.href = endpoints.skill_url || '/docs/agent-skill/SKILL.md';
    skillLink.target = '_blank';
    skillLink.rel = 'noopener';
    const manifestLink = element('a', 'Skill 清单 JSON', 'button-link btn-text');
    manifestLink.href = endpoints.skill_manifest_url || '/docs/agent-skill/manifest.json';
    manifestLink.target = '_blank';
    manifestLink.rel = 'noopener';
    const boardIngestLink = element('a', '看板 OIDC 上传发现 JSON', 'button-link btn-text');
    boardIngestLink.href = endpoints.board_ingest_url || '/api/board-ingest/v1';
    boardIngestLink.target = '_blank';
    boardIngestLink.rel = 'noopener';
    docActions.append(bootstrapDocLink, apiDocLink, skillLink, manifestLink, boardIngestLink);

    manualCard.append(
      docActions,
      agentTokenCodeBox('1. 一键安装 Agent Skill（~/.agents/skills/launchpad/）', buildAgentSkillInstallCommand(endpoints), '复制安装命令'),
      agentTokenCodeBox('2. MCP Streamable HTTP 配置（Claude Code / Codex / Cursor / Antigravity）', buildAgentMcpSnippet(endpoints), '复制 MCP 配置'),
      agentTokenCodeBox('3. 标准 Web API 验证（curl）', buildAgentCurlSnippet(endpoints), '复制 curl 示例'),
    );

    const jobs = personalJobsCard(projects, tokens, draft, () => current() && layout.isConnected);
    layout.append(tokensCard, promptCard, jobs, manualCard);
    panel.replaceChildren(layout);
  };

  paint();
}

function personalJobsCard(projects, tokens, draft, current) {
  const box = card('派给我的本地 Agent');
  box.dataset.testid = 'personal-jobs';
  const path = '/api/identity/personal-jobs';
  const labels = { queued: '待接单', running: '进行中', completed: '已完成', failed: '未完成', cancelled: '已取消' };
  const form = element('form', '', 'personal-job-form');
  const field = (name, label, tag) => {
    const group = element('label', '', 'agent-token-field');
    const control = document.createElement(tag);
    control.name = name;
    control.value = draft[name];
    control.addEventListener(tag === 'select' ? 'change' : 'input', () => { draft[name] = control.value; });
    group.append(element('span', label), control);
    form.append(group);
    return control;
  };
  const project = field('project', '目标项目', 'select');
  project.required = true;
  project.add(new Option('请选择项目', ''));
  for (const repo of projects) project.add(new Option(repo.full_name, repo.id));
  project.value = projects.some(p => p.id === draft.project) ? draft.project : '';
  const token = field('token', '接单令牌', 'select');
  token.required = true;
  const issue = field('issue', 'Issue 编号（选填）', 'input');
  issue.type = 'number';
  issue.min = '1';
  const request = field('request', '任务说明与验收标准', 'textarea');
  request.maxLength = 4000;
  request.required = true;
  request.rows = 3;
  request.placeholder = '写明预期结果、范围和约束，请勿粘贴令牌或密钥';
  const submit = element('button', '派单', 'btn-primary');
  submit.type = 'submit';
  const feedback = element('p', '', 'muted');
  feedback.setAttribute('role', 'status');
  const list = element('div', '', 'agent-token-list');
  const refresh = element('button', '刷新进度', 'btn-secondary');
  refresh.type = 'button';
  const bar = element('div', '', 'agent-prompt-bar');
  bar.append(feedback, refresh);
  form.append(submit);
  box.append(element('p', '仅本人和所选令牌可查看。请在本地客户端使用接单指令，派单不会自动启动程序或授予仓库写权限。', 'muted'), form, bar, list);

  const errorMessage = error => ({
    personal_job_contains_secret: '内容疑似包含凭据，请移除后再试。',
    personal_job_token_unavailable: '令牌已失效或无权接收本项目的任务。',
    personal_job_limit: '本项目最多同时等待或执行 20 单，请先取消不再需要的任务。',
    personal_job_revision_conflict: '进度已有变化，请刷新后重试。',
    capability_forbidden: '需要本项目的任务写入权限。',
  })[error.code] || readErrorText(error);

  const open = job => job.state === 'queued' || job.state === 'running';
  let generation = 0, timer;
  const renderJob = job => {
    const row = element('article', '', 'agent-token-row');
    const rowTop = element('div', '', 'agent-token-row-top');
    const body = element('div', '', 'agent-token-row-body');
    const client = tokens.find(t => t.id === job.token_id && t.status === 'active');
    body.append(element('strong', labels[job.state] + (job.issue_number ? ' · Issue #' + job.issue_number : '')),
      element('div', job.request, 'personal-job-text'));
    if (job.summary) body.append(element('div', job.summary, 'agent-token-feedback personal-job-text'));
    const pr = job.pr_number ? ' · Agent 报告 PR #' + job.pr_number : '';
    body.append(element('div', (client?.name || '令牌已失效') + pr + ' · ' + agentTokenTime(job.updated_at), 'muted'));
    rowTop.append(body);
    if (!open(job)) {
      row.append(rowTop);
      return row;
    }
    const actions = element('div', '', 'agent-token-row-actions');
    if (client && job.state === 'queued') {
      const copy = element('button', '复制接单指令', 'btn-secondary');
      copy.addEventListener('click', () => agentTokenCopyText(
        `请使用已配置的 LaunchPad 个人令牌调用 personal_jobs_list，project 为 ${job.project}，只处理编号 ${job.id}。核对仓库 full_name、Issue 和要求。有 read 权限时先用 project_get_config 和 knowledge_search 核对项目规则。使用 personal_job_update 及当前 expected_revision 执行 claim，成功后再开始工作。用 progress 回写进度，完成时用 complete 提交 summary 和可选 pr_number，失败用 fail。每次使用最新 revision，冲突或取消时停止。请勿输出令牌，也不要把任务转发到群聊。`, copy));
      actions.append(copy);
    }
    const cancel = element('button', '取消派单', 'btn-secondary');
    cancel.addEventListener('click', async () => {
      if (!confirm('取消后不再接受进度回写。已启动的本地进程需要在本机停止。')) return;
      cancel.disabled = true;
      try {
        await api(path, 'POST', { project: job.project, job_id: job.id, action: 'cancel', expected_revision: job.revision });
        if (current() && project.value === job.project) await reload();
      } catch (error) {
        cancel.disabled = false;
        if (current() && project.value === job.project) feedback.textContent = errorMessage(error);
      }
    });
    actions.append(cancel);
    rowTop.append(actions);
    row.append(rowTop);
    return row;
  };
  async function reload() {
    clearTimeout(timer);
    const version = ++generation;
    if (!project.value) return;
    try {
      const { jobs } = await api(path + '?project=' + encodeURIComponent(project.value));
      if (!current() || version !== generation) return;
      list.replaceChildren(...jobs.map(renderJob));
      const active = jobs.filter(open).length;
      feedback.textContent = active ? `${active} 单等待或执行中，自动刷新进度` : jobs.length ? '最近的派单' : '当前项目暂无派单';
      if (active) timer = setTimeout(() => { if (current()) void reload(); }, 5000);
    } catch (error) {
      if (!current() || version !== generation) return;
      list.replaceChildren();
      feedback.textContent = errorMessage(error);
    }
  }
  function selectProject() {
    const allowed = tokens.filter(t => t.status === 'active' && t.scopes.includes('tasks') &&
      (!t.project_ids || t.project_ids.includes(project.value)));
    token.replaceChildren();
    if (allowed.length > 1) token.add(new Option('请选择接单令牌', ''));
    for (const item of allowed) token.add(new Option(item.name + ' · ' + item.token_prefix, item.id));
    if (allowed.some(t => t.id === draft.token)) token.value = draft.token;
    if (!allowed.length) token.add(new Option('需要本项目的 tasks 令牌', ''));
    submit.disabled = token.disabled = !project.value || !allowed.length;
    refresh.disabled = !project.value;
    list.replaceChildren();
    feedback.textContent = project.value ? '正在读取派单…' : '选择项目查看派单';
    void reload();
  }
  project.addEventListener('change', selectProject);
  refresh.addEventListener('click', reload);
  form.addEventListener('submit', async e => {
    e.preventDefault();
    if (submit.disabled) return;
    submit.disabled = true;
    project.disabled = issue.disabled = request.disabled = token.disabled = true;
    try {
      await api(path, 'POST', { project: project.value, token_id: token.value, request: request.value,
        ...(issue.value ? { issue_number: Number(issue.value) } : {}) });
      if (!current()) return;
      draft.request = request.value = '';
      draft.issue = issue.value = '';
      await reload();
    } catch (error) {
      if (current()) feedback.textContent = errorMessage(error);
    } finally { submit.disabled = project.disabled = issue.disabled = request.disabled = token.disabled = false; }
  });
  selectProject();
  return box;
}
