// Project Settings → 接入与对外 → 公开看板 (#/projects/:id/integrations?tab=board).
// Manages public board visibility (project_admin with config.write / super_admin), independent-origin status,
// manual collection trigger, and project-level board configuration (title label, thresholds, branch lines,
// internal contributors, built-in tabs).

const projectBoardTabLabels = {
  overview: '总览',
  management: '项目管理',
  issues: 'Issue',
  prs: 'PR',
  ci: 'CI',
};

const projectBoardTabOrderDefault = ['overview', 'management', 'issues', 'prs', 'ci'];

const projectBoardErrorHints = {
  board_config_revision_conflict: '看板配置已被其他人更新（版本已变化），请刷新页面读取最新配置后再保存。',
  expected_revision_required: '缺少看板配置版本号，请刷新页面后重试。',
  invalid_board_title_label: '看板副标题无效：最多 64 个字符，不能包含控制字符。',
  invalid_board_stale_days: '陈旧 Issue 天数需为 1–3650 之间的整数。',
  invalid_board_review_sla_days: 'PR 待评审超期天数需为 1–365 之间的整数。',
  invalid_board_pr_idle_days: 'PR 闲置天数需为 1–3650 之间的整数。',
  invalid_branch_line_key: '分支线标识符格式无效：仅允许小写字母、数字和连字符，须以字母或数字开头，最长 31 字符。',
  invalid_branch_line_ref: '分支名格式无效：不能包含空格、控制字符或非法 Git 引用字符。',
  duplicate_branch_line_key: '分支线标识符不能重复。',
  duplicate_branch_line_ref: '分支名不能重复。',
  invalid_branch_lines: '分支线配置无效：最多可添加 20 条分支线。',
  invalid_branch_line_historical_refs: '历史分支别名格式无效。',
  invalid_internal_contributors: '内部贡献者名单无效：请填写有效的 GitHub 用户名（最多 500 个）。',
  at_least_one_tab_required: '至少需要保留 1 个显示的内置页签。',
  invalid_builtin_tabs: '内置页签配置无效，请刷新页面后重试。',
  board_not_enabled: '公开看板尚未开启，请先开启公开看板后再触发采集。',
  board_origin_required: '需先由超级管理员在「系统设置 → 公网接入」配置公开看板独立域名后才能使用公开看板。',
  invalid_board_enabled: '公开状态参数无效，请刷新页面后重试。',
  repository_not_installed: '该仓库当前不在安装范围内，无法修改公开状态。',
  capability_forbidden: '只有超级管理员或本项目管理员可以修改看板配置。',
  repository_forbidden: '无权访问该项目的看板设置。',
};

function projectBoardErrorMessage(err) {
  const code = err?.code || '';
  if (Object.hasOwn(projectBoardErrorHints, code)) return projectBoardErrorHints[code];
  return readErrorText(err);
}

function parseProjectBoardContributors(text) {
  const raw = String(text || '')
    .split(/[\n,，\s]+/)
    .map(item => item.trim())
    .filter(Boolean);
  const seen = new Set();
  const out = [];
  for (const item of raw) {
    const lower = item.toLowerCase();
    if (seen.has(lower)) continue;
    seen.add(lower);
    out.push(item);
  }
  return out;
}

function normalizeProjectBoardTabs(raw) {
  const seen = new Set();
  const out = [];
  if (Array.isArray(raw)) {
    for (const item of raw) {
      if (!item || typeof item !== 'object') continue;
      if (!Object.hasOwn(projectBoardTabLabels, item.id) || seen.has(item.id)) continue;
      seen.add(item.id);
      out.push({ id: item.id, enabled: item.enabled !== false });
    }
  }
  for (const id of projectBoardTabOrderDefault) {
    if (seen.has(id)) continue;
    if (id === 'management') {
      const ovIdx = out.findIndex(item => item.id === 'overview');
      if (ovIdx >= 0) {
        out.splice(ovIdx + 1, 0, { id, enabled: true });
        continue;
      }
    }
    out.push({ id, enabled: true });
  }
  return out;
}

function projectBoardSection({ showVisibilityToggle = false } = {}) {
  const target = current;
  const id = String(target.id);
  const token = renderToken;
  const host = element('div', '', 'project-board-page');
  const live = () => current === target && renderToken === token && ['board', 'integrations'].includes(current.section) && host.isConnected !== false;
  let loadSeq = 0;

  const load = async (flashText = '') => {
    const seq = ++loadSeq;
    try {
      const data = await api(`/api/repositories/${encodeURIComponent(id)}/board`);
      if (!live() || seq !== loadSeq) return;
      renderBoardView(data, flashText);
    } catch (err) {
      if (!live() || seq !== loadSeq) return;
      host.replaceChildren(consoleState('看板设置读取失败', projectBoardErrorMessage(err), {
        tone: 'error',
        retry: () => load(),
        retryLabel: '重新读取看板设置',
      }));
    }
  };

  const renderBoardView = (data, flashText = '') => {
    const board = data.board || {};
    const origin = data.board_origin || {};
    const config = board.config || {};
    const canConfigure = data.can_configure === true;
    const canToggle = showVisibilityToggle && data.can_toggle_visibility === true;
    const limits = data.limits || {
      title_label_max: 64,
      stale_days: [1, 3650],
      review_sla_days: [1, 365],
      pr_idle_days: [1, 3650],
      max_branch_lines: 20,
      max_internal_contributors: 500,
    };

    const nodes = [];
    if (flashText) {
      const flash = element('p', flashText, 'view-success flash');
      flash.setAttribute('role', 'status');
      nodes.push(flash);
    }
    if (!canConfigure) {
      nodes.push(projectReadOnlyBanner('公开看板配置与项目管理周报编辑', {
        testId: 'project-board-readonly',
        role: data.my_role || target.myRole || null,
        sources: Array.isArray(data.my_role_sources) ? data.my_role_sources : (target.myRoleSources || []),
        repoName: target.repository?.full_name || '',
      }));
    }

    // Card 1: Public visibility, independent origin status, direct URL & manual collect.
    const statusCard = card('公开状态与访问入口', 'h2');
    statusCard.dataset.testid = 'project-board-visibility';
    const stateText = !board.enabled
      ? '未公开'
      : board.state === 'origin_required'
        ? '待配置独立看板域名（暂不可访问）'
        : board.state === 'published'
          ? '已公开（已生成快照）'
          : '已开启公开，等待首次采集';
    const visibilityMode = !board.enabled_explicit
      ? '跟随仓库可见性（公开仓默认开启，私有仓默认关闭）'
      : board.enabled
        ? '已手动开启（包括私有仓显式公开）'
        : '已手动关闭';
    const urlNode = (() => {
      if (!board.enabled) return '未开启公开访问';
      if (!origin.origin) return '需先配置独立公开看板域名后才能对外提供看板';
      if (!board.url) return '暂无法生成公开看板直达链接';
      const wrap = element('span', '', 'project-board-url-row');
      const anchor = link(board.url, '打开公开看板 ↗', 'button-link btn-secondary');
      anchor.setAttribute('aria-label', `打开 ${target.repository.full_name} 公开看板`);
      wrap.append(anchor, element('code', board.url));
      return wrap;
    })();
    const originNode = (() => {
      if (origin.origin) {
        const sourceText = origin.source === 'console' ? '控制台已验证' : '环境变量 BOT_PUBLIC_BOARD_ORIGIN';
        return `${origin.origin}（已跨 Origin 隔离，来源：${sourceText}）`;
      }
      const superAdmin = isSuperAdminUser();
      const wrap = element(
        'span',
        superAdmin
          ? '未配置独立看板域名（必须配置独立域名后才能使用公开看板）。'
          : '未配置独立看板域名（需先由超级管理员配置独立公开看板域名后才能开启或使用公开看板）。',
      );
      if (superAdmin) {
        const accessLink = element('a', '前往「系统设置 → 公网接入」配置');
        accessLink.href = '#/settings/access';
        wrap.append(' ', accessLink);
      }
      return wrap;
    })();

    statusCard.append(facts([
      ['公开状态', stateText],
      ['可见性策略', visibilityMode],
      ['看板直达地址', urlNode],
      ['独立看板域名', originNode],
      ['最近采集时间', board.last_collected_at ? timestamp(new Date(board.last_collected_at).toISOString()) : '尚未采集'],
    ]));

    if (board.last_error) {
      statusCard.append(note(`最近一次采集失败（${board.last_error}），系统保留上次健康快照并自动退避重试。`));
    }
    if (canToggle) {
      statusCard.append(note('公开状态与项目自动化启停独立保存：开启后无需登录即可访问单仓看板与 Dashboard 汇总，私有仓也可显式选择公开，请确认数据范围后再开启。'));
    }

    const actionFeedback = element('p', '', 'muted');
    actionFeedback.setAttribute('role', 'status');
    actionFeedback.setAttribute('aria-live', 'polite');
    const actionError = element('p', '', 'view-error');
    actionError.setAttribute('role', 'alert');

    const statusActions = element('div', '', 'project-board-status-actions');
    const editorLink = element('a', canConfigure ? '可视化编辑自定义公开看板' : '预览自定义公开看板', 'button-link btn-primary');
    editorLink.href = `#/projects/${encodeURIComponent(id)}/board-editor`;
    editorLink.dataset.testid = 'project-board-open-editor';
    statusActions.append(editorLink);
    if (canToggle) {
      const toggleBtn = button(board.enabled ? '关闭公开看板' : '开启公开看板', async () => {
        const nextEnabled = !board.enabled;
        if (!await confirmBoardVisibility(target.repository, nextEnabled)) return;
        toggleBtn.disabled = true;
        actionError.textContent = '';
        actionFeedback.textContent = '正在保存公开状态…';
        try {
          const { board: updated } = await api(`/api/repositories/${encodeURIComponent(id)}/board`, 'PATCH', { enabled: nextEnabled });
          if (!live()) return;
          if (target.installed) {
            Object.assign(target.installed, { board_enabled: updated.enabled, board_state: updated.state, board_url: updated.url });
          }
          await load(updated.enabled ? '已开启公开看板；数据允许免登录公开访问。' : '已关闭公开看板。');
        } catch (err) {
          if (!live()) return;
          actionFeedback.textContent = '';
          actionError.textContent = '公开设置保存失败：' + projectBoardErrorMessage(err);
          toggleBtn.disabled = board.installed !== true || (!board.enabled && !origin.origin);
        }
      }, board.enabled ? 'quiet destructive' : 'btn-primary');
      toggleBtn.disabled = board.installed !== true || (!board.enabled && !origin.origin);
      if (board.installed !== true) toggleBtn.title = '仓库当前不在 GitHub App 安装范围内';
      else if (!board.enabled && !origin.origin) {
        toggleBtn.title = isSuperAdminUser()
          ? '需先在「系统设置 → 公网接入」配置公开看板独立域名'
          : '需先由超级管理员配置公开看板独立域名后才能开启';
      }
      statusActions.append(toggleBtn);
    }

    if (canConfigure && board.enabled && board.installed) {
      const collectBtn = button('立即重新采集', async () => {
        collectBtn.disabled = true;
        actionError.textContent = '';
        actionFeedback.textContent = '正在提交看板采集任务…';
        try {
          await api(`/api/repositories/${encodeURIComponent(id)}/board/collect`, 'POST', {});
          if (!live()) return;
          await load('已提交立即采集请求，看板快照将在后台更新。');
        } catch (err) {
          if (!live()) return;
          actionFeedback.textContent = '';
          actionError.textContent = projectBoardErrorMessage(err);
          collectBtn.disabled = !origin.origin;
        }
      }, 'btn-secondary');
      if (!origin.origin) {
        collectBtn.disabled = true;
        collectBtn.title = '需先由超级管理员配置公开看板独立域名后才能触发采集';
      }
      statusActions.append(collectBtn);
    }

    if (statusActions.childElementCount) statusCard.append(statusActions);
    statusCard.append(actionFeedback, actionError);
    nodes.push(statusCard);

    // Card 2: Project-level basic board configuration.
    const configCard = card('基础看板配置', 'h2');
    configCard.append(note('配置本项目的看板副标题、Issue/PR 阈值、多分支线、内部贡献者口径以及内置 5 个页签（总览 / 项目管理 / Issue / PR / CI）的显示与顺序。保存后若看板已公开，系统会立即触发一次重建。'));

    const form = element('form', '', 'project-form');
    form.noValidate = true;
    const fieldset = element('fieldset', '');
    fieldset.disabled = !canConfigure;

    const titleInput = input('title_label', config.title_label || '', {
      maxLength: limits.title_label_max || 64,
      placeholder: '可选，例如：测试环境 / 社区版（留空仅显示默认标题）',
    });

    const [staleMin, staleMax] = limits.stale_days || [1, 3650];
    const [slaMin, slaMax] = limits.review_sla_days || [1, 365];
    const [idleMin, idleMax] = limits.pr_idle_days || [1, 3650];

    const staleInput = input('stale_days', config.stale_days ?? 30, { type: 'number', min: staleMin, max: staleMax, step: 1, required: true });
    const slaInput = input('review_sla_days', config.review_sla_days ?? 3, { type: 'number', min: slaMin, max: slaMax, step: 1, required: true });
    const idleInput = input('pr_idle_days', config.pr_idle_days ?? 14, { type: 'number', min: idleMin, max: idleMax, step: 1, required: true });

    const thresholdsGrid = element('div', '', 'project-board-thresholds');
    thresholdsGrid.append(
      field('陈旧 Issue 天数', staleInput),
      field('PR 待评审超期天数', slaInput),
      field('PR 闲置天数', idleInput),
    );

    // Branch lines dynamic editor.
    let branchLines = Array.isArray(config.branch_lines)
      ? config.branch_lines.map(item => ({
        key: String(item.key || ''),
        ref: String(item.ref || ''),
        ...(Array.isArray(item.historical_refs) && item.historical_refs.length ? { historical_refs: item.historical_refs } : {}),
      }))
      : [];

    const linesSection = element('div', '', 'project-board-subsection');
    linesSection.append(
      element('h3', '分支线配置'),
      note('默认分支始终作为主分支线自动包含；在此添加额外的长期维护分支（例如 release/1.2）后，单仓看板 CI 页会提供分支线切换，各分支线数据互不混合。'),
    );
    const linesList = element('div', '', 'project-board-lines-list');
    const maxLines = limits.max_branch_lines || 20;

    const addLineBtn = button('添加分支线', () => {
      if (!canConfigure || branchLines.length >= maxLines) return;
      branchLines.push({ key: '', ref: '' });
      renderBranchLines();
      const inputs = linesList.querySelectorAll('input[data-branch-field="key"]');
      inputs[inputs.length - 1]?.focus();
    }, 'quiet');

    const renderBranchLines = () => {
      linesList.replaceChildren();
      if (!branchLines.length) {
        linesList.append(note('未添加额外分支线，仅展示默认分支。'));
      } else {
        branchLines.forEach((line, index) => {
          const row = element('div', '', 'project-board-line-row');
          row.dataset.branchLineIndex = String(index);
          const keyInp = input(`branch_key_${index}`, line.key, {
            maxLength: 31,
            placeholder: '例如 release-1-2（小写字母/数字/连字符）',
          });
          keyInp.dataset.branchField = 'key';
          keyInp.addEventListener('input', () => { line.key = keyInp.value; });

          const refInp = input(`branch_ref_${index}`, line.ref, {
            maxLength: 128,
            placeholder: '例如 release/1.2',
          });
          refInp.dataset.branchField = 'ref';
          refInp.addEventListener('input', () => { line.ref = refInp.value; });

          const removeBtn = button('', () => {
            branchLines.splice(index, 1);
            renderBranchLines();
          }, 'quiet destructive');
          removeBtn.append('删除', element('span', `分支线第 ${index + 1} 项`, 'sr-only'));
          removeBtn.disabled = !canConfigure;

          row.append(
            field(`标识符 #${index + 1}`, keyInp),
            field(`分支名 #${index + 1}`, refInp),
            removeBtn,
          );
          linesList.append(row);
        });
      }
      addLineBtn.disabled = !canConfigure || branchLines.length >= maxLines;
    };
    renderBranchLines();
    linesSection.append(linesList);
    if (canConfigure) {
      const lineActions = element('div', '', 'actions');
      lineActions.append(addLineBtn);
      linesSection.append(lineActions);
    }

    // Internal contributors textarea.
    const contribSection = element('div', '', 'project-board-subsection');
    contribSection.append(
      element('h3', '内部贡献者白名单'),
      note('填写项目内部成员的 GitHub 用户名（每行或逗号分隔）。驱动多仓 Dashboard 的内部 / 外部社区贡献者口径；非机器人且不在此列表中的贡献者计为外部贡献者。'),
    );
    const contribArea = document.createElement('textarea');
    contribArea.name = 'internal_contributors';
    contribArea.rows = 4;
    contribArea.placeholder = '每行或逗号分隔一个 GitHub 用户名，例如：\nalice\nbob';
    contribArea.value = Array.isArray(config.internal_contributors) ? config.internal_contributors.join('\n') : '';
    contribSection.append(field('GitHub 用户名列表', contribArea));

    // Built-in tabs visibility & ordering.
    let builtinTabs = normalizeProjectBoardTabs(config.builtin_tabs);
    const tabsSection = element('div', '', 'project-board-subsection');
    tabsSection.append(
      element('h3', '内置页签显示与顺序'),
      note('控制单仓公开看板顶部 5 个内置页签（总览 / 项目管理 / Issue / PR / CI）的显隐和排列顺序；至少需保留 1 个显示中的页签。'),
    );
    const tabsList = element('ul', '', 'project-board-tabs-list');

    const renderBuiltinTabs = () => {
      tabsList.replaceChildren();
      builtinTabs.forEach((tabItem, index) => {
        const labelText = projectBoardTabLabels[tabItem.id] || tabItem.id;
        const li = element('li', '', 'project-board-tab-row');
        li.dataset.boardTab = tabItem.id;

        const main = element('div', '', 'project-board-tab-main');
        const checkWrap = checkbox(`builtin_tab_${tabItem.id}`, tabItem.enabled, labelText);
        const checkInput = checkWrap.querySelector('input');
        checkInput.addEventListener('change', () => {
          tabItem.enabled = checkInput.checked;
        });
        main.append(checkWrap, element('code', tabItem.id, 'project-board-tab-slug'));

        const moveActions = element('div', '', 'project-board-tab-actions');
        const upBtn = button('', () => {
          if (index <= 0) return;
          [builtinTabs[index - 1], builtinTabs[index]] = [builtinTabs[index], builtinTabs[index - 1]];
          renderBuiltinTabs();
          tabsList.querySelector(`[data-board-tab="${tabItem.id}"] button[data-move="up"]`)?.focus();
        }, 'quiet');
        upBtn.dataset.move = 'up';
        upBtn.disabled = !canConfigure || index === 0;
        upBtn.append('上移', element('span', `「${labelText}」页签`, 'sr-only'));

        const downBtn = button('', () => {
          if (index >= builtinTabs.length - 1) return;
          [builtinTabs[index], builtinTabs[index + 1]] = [builtinTabs[index + 1], builtinTabs[index]];
          renderBuiltinTabs();
          tabsList.querySelector(`[data-board-tab="${tabItem.id}"] button[data-move="down"]`)?.focus();
        }, 'quiet');
        downBtn.dataset.move = 'down';
        downBtn.disabled = !canConfigure || index === builtinTabs.length - 1;
        downBtn.append('下移', element('span', `「${labelText}」页签`, 'sr-only'));

        moveActions.append(upBtn, downBtn);
        li.append(main, moveActions);
        tabsList.append(li);
      });
    };
    renderBuiltinTabs();
    tabsSection.append(tabsList);

    fieldset.append(
      field('看板副标题 / 部署标签', titleInput),
      note('显示在单仓看板标题栏和 /boards/ 索引卡片中，最多 64 个字符。'),
      thresholdsGrid,
      linesSection,
      contribSection,
      tabsSection,
    );

    const formError = element('p', '', 'view-error');
    formError.setAttribute('role', 'alert');
    const formStatus = element('p', '', 'muted');
    formStatus.setAttribute('role', 'status');

    const submitBtn = element('button', '保存看板配置', 'btn-primary');
    submitBtn.type = 'submit';

    const resetBtn = button('恢复默认配置', async () => {
      if (!canConfigure) return;
      if (!await askConfirm({
        title: '恢复默认看板配置？',
        body: ['将重置看板副标题、阈值（30 / 3 / 14 天）、清空额外分支线、恢复内置默认内部贡献者口径，并恢复 5 个内置页签全部显示及默认顺序。', '公开可见性开关保持不变。'],
        action: '恢复并保存',
      })) return;
      submitBtn.disabled = true;
      resetBtn.disabled = true;
      formError.textContent = '';
      formStatus.textContent = '正在恢复默认看板配置…';
      try {
        await api(`/api/repositories/${encodeURIComponent(id)}/board`, 'PUT', {
          expected_revision: board.revision || 1,
          title_label: null,
          stale_days: 30,
          review_sla_days: 3,
          pr_idle_days: 14,
          branch_lines: [],
          internal_contributors: null,
          builtin_tabs: projectBoardTabOrderDefault.map(tabId => ({ id: tabId, enabled: true })),
        });
        if (!live()) return;
        await load('已恢复默认看板配置。');
      } catch (err) {
        if (!live()) return;
        formStatus.textContent = '';
        formError.textContent = projectBoardErrorMessage(err);
        if (err?.code === 'board_config_revision_conflict') {
          const reloadBtn = button('重新读取最新配置', () => load(), 'quiet');
          formError.append(' ', reloadBtn);
        }
        submitBtn.disabled = false;
        resetBtn.disabled = false;
      }
    }, 'quiet');

    const formActions = element('div', '', 'actions form-actions');
    if (canConfigure) {
      formActions.append(submitBtn, resetBtn);
    } else {
      configCard.append(note('当前账号仅有只读权限，无法修改项目看板配置。'));
    }

    form.append(fieldset, formStatus, formError, formActions);
    form.addEventListener('submit', async event => {
      event.preventDefault();
      if (!canConfigure || !live() || submitBtn.disabled) return;
      formError.textContent = '';
      formStatus.textContent = '';

      const staleVal = Number(staleInput.value);
      const slaVal = Number(slaInput.value);
      const idleVal = Number(idleInput.value);
      if (!Number.isSafeInteger(staleVal) || staleVal < staleMin || staleVal > staleMax) {
        formError.textContent = `陈旧 Issue 天数需为 ${staleMin}–${staleMax} 之间的整数。`;
        staleInput.focus();
        return;
      }
      if (!Number.isSafeInteger(slaVal) || slaVal < slaMin || slaVal > slaMax) {
        formError.textContent = `PR 待评审超期天数需为 ${slaMin}–${slaMax} 之间的整数。`;
        slaInput.focus();
        return;
      }
      if (!Number.isSafeInteger(idleVal) || idleVal < idleMin || idleVal > idleMax) {
        formError.textContent = `PR 闲置天数需为 ${idleMin}–${idleMax} 之间的整数。`;
        idleInput.focus();
        return;
      }
      if (!builtinTabs.some(item => item.enabled)) {
        formError.textContent = projectBoardErrorHints.at_least_one_tab_required;
        return;
      }

      const cleanedLines = branchLines.map(item => ({
        key: String(item.key || '').trim(),
        ref: String(item.ref || '').trim(),
        ...(Array.isArray(item.historical_refs) && item.historical_refs.length ? { historical_refs: item.historical_refs } : {}),
      }));
      for (let i = 0; i < cleanedLines.length; i++) {
        if (!cleanedLines[i].key || !cleanedLines[i].ref) {
          formError.textContent = `分支线第 ${i + 1} 项的标识符和分支名都不能为空。`;
          return;
        }
      }

      const payload = {
        expected_revision: board.revision || 1,
        title_label: titleInput.value.trim() || null,
        stale_days: staleVal,
        review_sla_days: slaVal,
        pr_idle_days: idleVal,
        branch_lines: cleanedLines,
        internal_contributors: parseProjectBoardContributors(contribArea.value),
        builtin_tabs: builtinTabs.map(item => ({ id: item.id, enabled: Boolean(item.enabled) })),
      };

      submitBtn.disabled = true;
      resetBtn.disabled = true;
      formStatus.textContent = '正在保存看板配置…';
      try {
        await api(`/api/repositories/${encodeURIComponent(id)}/board`, 'PUT', payload);
        if (!live()) return;
        await load(board.enabled ? '看板配置已保存，已触发看板重建。' : '看板配置已保存。');
      } catch (err) {
        if (!live()) return;
        formStatus.textContent = '';
        formError.textContent = projectBoardErrorMessage(err);
        if (err?.code === 'board_config_revision_conflict') {
          const reloadBtn = button('重新读取最新配置', () => load(), 'quiet');
          formError.append(' ', reloadBtn);
        }
        submitBtn.disabled = false;
        resetBtn.disabled = false;
      }
    });

    configCard.append(form);
    nodes.push(configCard);
    if (typeof projectBoardReportSection === 'function') {
      nodes.push(projectBoardReportSection({
        repoId: id,
        board,
        canConfigure,
        live,
      }));
    }
    if (typeof projectBoardExtensionsSection === 'function') {
      nodes.push(projectBoardExtensionsSection({
        repoId: id,
        board,
        boardOrigin: origin,
        canConfigure,
        isSuperAdmin: me?.role === 'super_admin',
        live,
      }));
    }
    host.replaceChildren(...nodes);
  };

  host.append(consoleState('正在读取看板设置', '正在加载项目公开看板状态与基础配置。', { tone: 'loading' }));
  void load();
  return [host];
}
