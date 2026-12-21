// Personal Agent API Tokens & Skill setup page (#/identity/agent-tokens).
const AGENT_TOKEN_STATUS_COPY = {
  active: ['有效', 'status-success'],
  expired: ['已过期', 'status-warning'],
  revoked: ['已撤销', 'status-neutral'],
};

const ALL_AGENT_SCOPE_IDS = ['read', 'tasks', 'knowledge', 'board', 'config'];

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

function hasAllDefaultAgentScopes(record) {
  const scopes = Array.isArray(record?.scopes) ? record.scopes : [];
  return ALL_AGENT_SCOPE_IDS.every(id => scopes.includes(id));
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

async function renderAgentTokensPage(panel, current) {
  let stateData;
  let selectedTokenId = null;
  let loadingSecretId = null;
  let promptLang = typeof currentLocale === 'function' && currentLocale() === 'en' ? 'en' : 'zh';
  let includeTokenInPrompt = true;
  let statusNotice = '';
  let actionError = '';
  const secretCache = new Map();
  const revealedTokenIds = new Set();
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
      panel.replaceChildren(consoleState('无法载入 Agent API 令牌', readErrorText(err), {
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
        actionError = readErrorText(err);
      }
      if (current()) paint();
    };

    const layout = element('div', '', 'agent-tokens-layout');

    // =========================================================================
    // Section 1: Existing Tokens List + Streamlined New Token Creation
    // =========================================================================
    const activeCount = tokens.filter(t => t.status === 'active').length;
    const tokensCard = card(`我的 Agent 令牌（${activeCount} 个有效）`);
    tokensCard.dataset.testid = 'agent-tokens-manage-card';
    tokensCard.append(
      element(
        'p',
        '新建令牌默认拥有当前账号的全部 Agent API 权限并覆盖全部已授权项目（实时受控于你的有效授权，不开放账号/全局运维及密钥明文接口）。已签发令牌可随时查看、复制、直接删除，点选任意有效令牌即可自动填入下方一键复制提示词。',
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

    // Inline 1-row quick creation form (no scope/project checkboxes)
    const form = document.createElement('form');
    form.className = 'agent-token-create-bar agent-token-form';
    form.dataset.testid = 'agent-token-create-form';

    const nameField = element('label', '', 'agent-token-field');
    nameField.append(element('span', '新建令牌名称（选填）'));
    const nameInput = document.createElement('input');
    nameInput.name = 'name';
    nameInput.maxLength = 80;
    nameInput.placeholder = '留空自动命名，如：本机 Claude Code';
    nameField.append(nameInput);

    const ttlField = element('label', '', 'agent-token-field');
    ttlField.append(element('span', '有效期'));
    const ttlSelect = document.createElement('select');
    ttlSelect.name = 'expires_in_days';
    for (const [days, label] of [[7, '7 天'], [30, '30 天（推荐）'], [90, '90 天'], [365, '365 天']]) {
      const opt = new Option(label, String(days));
      if (days === 30) opt.selected = true;
      ttlSelect.add(opt);
    }
    ttlField.append(ttlSelect);

    const submitBtn = element('button', '新建令牌', 'btn-primary agent-token-create-submit');
    submitBtn.type = 'submit';

    form.append(nameField, ttlField, submitBtn);
    form.addEventListener('submit', async e => {
      e.preventDefault();
      if (submitBtn.disabled) return;
      submitBtn.disabled = true;
      actionError = '';
      statusNotice = '';
      const tokenName = nameInput.value.trim() || defaultAgentTokenName();
      try {
        const created = await api('/api/identity/tokens', 'POST', {
          name: tokenName,
          expires_in_days: Number(ttlSelect.value) || 30,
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
        actionError = readErrorText(err);
        submitBtn.disabled = false;
        paint();
      }
    });
    tokensCard.append(form);

    // Existing tokens list
    if (!tokens.length) {
      tokensCard.append(element('p', '你还没有签发任何个人令牌。点击上方「新建令牌」即可一键生成并自动填入下方提示词。', 'muted'));
    } else {
      const list = element('div', '', 'agent-token-list');
      for (const tok of tokens) {
        const isActive = tok.status === 'active';
        const isViewable = isActive && tok.viewable !== false;
        const isSelected = isViewable && selectedTokenId === tok.id;
        const isRevealed = isViewable && revealedTokenIds.has(tok.id);
        const cachedSecret = secretCache.get(tok.id) || null;

        const rowClasses = ['row', 'agent-token-row'];
        if (isViewable) rowClasses.push('is-selectable');
        if (isSelected) rowClasses.push('is-selected');
        if (!isActive) rowClasses.push('is-inactive');

        const row = element('article', '', rowClasses.join(' '));
        row.dataset.tokenId = tok.id;
        row.dataset.selected = isSelected ? 'true' : 'false';

        const head = element('div', '', 'agent-token-row-head');
        const [statusLabel, statusClass] = AGENT_TOKEN_STATUS_COPY[tok.status] || [tok.status, 'status-neutral'];
        const badge = element('span', statusLabel, `status ${statusClass}`);
        head.append(element('strong', tok.name), badge);
        if (isSelected) {
          const picked = element('span', '已填入下方提示词', 'status status-info');
          head.append(picked);
        } else if (isActive && !isViewable) {
          head.append(element('span', '旧版未存明文', 'status status-warning'));
        }

        const body = element('div', '', 'agent-token-row-body');
        body.append(head);

        if (isRevealed && cachedSecret) {
          const secretEl = element('code', cachedSecret, 'agent-token-secret-inline');
          body.append(secretEl);
        } else {
          const maskedRow = element('div', '', 'agent-token-row-head');
          maskedRow.append(element('code', `${tok.token_prefix}.••••••••`, 'agent-token-prefix'));
          if (isActive && !isViewable) {
            maskedRow.append(element('span', '旧版令牌无法再次查看明文，建议新建一个可重复查看的令牌', 'muted'));
          }
          body.append(maskedRow);
        }

        const metaParts = [
          `到期：${agentTokenTime(tok.expires_at)}`,
          `最近使用：${agentTokenTime(tok.last_used_at)}`,
        ];
        if (!hasAllDefaultAgentScopes(tok) || (Array.isArray(tok.project_ids) && tok.project_ids.length)) {
          const projSummary = Array.isArray(tok.project_ids) && tok.project_ids.length
            ? tok.project_ids.map(id => projectNames.get(String(id)) || `#${id}`).join('、')
            : '全部已授权项目';
          metaParts.push(`范围：${(tok.scopes || []).join(', ')} · ${projSummary}`);
        } else {
          metaParts.push('权限：全部 Agent API 权限 · 全部已授权项目');
        }
        body.append(element('p', metaParts.join(' ｜ '), 'agent-token-row-meta'));

        if (isViewable) {
          body.addEventListener('click', () => {
            if (selectedTokenId !== tok.id) void selectTokenForPrompt(tok);
          });
        }
        row.append(body);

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
              actionError = readErrorText(err);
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
              actionError = readErrorText(err);
              paint();
            }
          });

          actions.append(pickBtn, toggleBtn, copyBtn);
        }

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
            actionError = readErrorText(err);
            paint();
          }
        });
        actions.append(deleteBtn);
        row.append(actions);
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
    const body = element('div', '', 'agent-token-row-body');
    const client = tokens.find(t => t.id === job.token_id && t.status === 'active');
    body.append(element('strong', labels[job.state] + (job.issue_number ? ' · Issue #' + job.issue_number : '')),
      element('div', job.request, 'personal-job-text'));
    if (job.summary) body.append(element('div', job.summary, 'agent-token-feedback personal-job-text'));
    const pr = job.pr_number ? ' · Agent 报告 PR #' + job.pr_number : '';
    body.append(element('div', (client?.name || '令牌已失效') + pr + ' · ' + agentTokenTime(job.updated_at), 'muted'));
    row.append(body);
    if (!open(job)) return row;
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
    row.append(actions);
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
