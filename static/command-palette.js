// #50 S2: global Cmd/Ctrl+K command palette. It reuses the permission-scoped reads the console already calls
// (`/api/repositories`, `/api/tasks?group=active`, `/api/workbench`), so unauthorized projects/tasks/PRs never enter
// the result set. No new search index, endpoint, migration or model call is added in this slice.
const COMMAND_PALETTE_GROUP_ORDER = [
  ['commands', '命令'],
  ['projects', '项目'],
  ['tasks', '进行中任务'],
  ['actions', '需我处理的 PR/Issue'],
  ['efficiency', '效率看板'],
];
const COMMAND_PALETTE_GROUP_LIMIT = 5;
const COMMAND_PALETTE_TOTAL_LIMIT = 20;

function commandPaletteItem(group, item) {
  return {
    group,
    id: item.id,
    title: String(item.title || ''),
    subtitle: String(item.subtitle || ''),
    href: String(item.href || '#'),
    keywords: String(item.keywords || ''),
    external: /^https?:\/\//i.test(String(item.href || '')),
  };
}

function buildCommandPaletteGroups(raw = {}) {
  const repositories = Array.isArray(raw.repositories) ? raw.repositories : [];
  const tasks = Array.isArray(raw.tasks) ? raw.tasks : [];
  const decisions = Array.isArray(raw.decisions) ? raw.decisions : [];
  const humanReviews = Array.isArray(raw.humanReviews) ? raw.humanReviews : [];

  const commands = [
    commandPaletteItem('commands', {
      id: 'command:new-task', title: '新建任务', subtitle: '发起一个新的 Bot 任务', href: '#/new-task',
      keywords: 'start task new issue 新建 发起 任务',
    }),
    commandPaletteItem('commands', {
      id: 'command:assistant', title: '找助手聊一聊', subtitle: '打开对话助手', href: '#/management',
      keywords: 'assistant chat 助手 对话',
    }),
  ];

  const projects = repositories.map(repo => {
    const id = String(repo.id ?? '');
    const name = String(repo.full_name || repo.name || `项目 ${id}`);
    return commandPaletteItem('projects', {
      id: `project:${id}`, title: name, subtitle: '项目 · 打开总览', href: `#/projects/${encodeURIComponent(id)}/overview`,
      keywords: `${name} ${id} ${repo.account_id || ''} ${repo.owner_id || ''} 项目 project`,
    });
  });

  const activeTasks = tasks.map(task => {
    const id = String(task.id ?? '');
    const ref = task.object_number != null ? `#${task.object_number}` : `任务 #${typeof shortId === 'function' ? shortId(id) : id.slice(0, 12)}`;
    const where = task.full_name || task.repository_id || '';
    const title = String(task.summary || ref);
    return commandPaletteItem('tasks', {
      id: `task:${id}`, title,
      subtitle: `${where ? where + ' · ' : ''}${ref} · ${projectTaskLabel(task)}`,
      href: `#/tasks/${encodeURIComponent(id)}`,
      keywords: `${title} ${where} ${ref} ${task.kind || ''} ${task.status || ''} task 任务 进行中`,
    });
  });

  const actionItems = [];
  for (const item of decisions) {
    const kind = item.source_type === 'pr' ? 'PR' : item.source_type === 'issue' ? 'Issue' : '任务';
    const ref = item.object_number != null ? `${kind} #${item.object_number}` : kind;
    const title = String(item.title || item.decision?.question || item.badge_label || '待我决定');
    const href = item.url || item.decision?.source_url
      || (item.task_id ? `#/tasks/${encodeURIComponent(String(item.task_id))}` : '#/inbox');
    actionItems.push(commandPaletteItem('actions', {
      id: `decision:${item.id || item.task_id || ref}`,
      title,
      subtitle: `待我决定 · ${item.full_name || item.repository_id || ''} · ${ref}`.replace(/ ·\s*· /g, ' · '),
      href,
      keywords: `${title} ${ref} ${item.full_name || ''} ${item.decision?.question || ''} 待决定 待处理 decision`,
    }));
  }
  for (const pr of humanReviews) {
    const ref = `PR #${pr.number}`;
    const title = String(pr.title || `Pull Request #${pr.number}`);
    const href = pr.url || (pr.repository_id ? `#/projects/${encodeURIComponent(String(pr.repository_id))}/inbox` : '#/inbox');
    actionItems.push(commandPaletteItem('actions', {
      id: `review:${pr.repository_id || ''}:${pr.number}`,
      title: `${ref} · ${title}`,
      subtitle: `待我检视 · ${pr.full_name || pr.repository_id || ''} · ${pr.is_bot_pr ? 'Bot PR' : '人类 PR'}`,
      href,
      keywords: `${ref} ${title} ${pr.full_name || ''} ${pr.is_bot_pr ? 'bot' : 'human'} 待检视 待处理 review`,
    }));
  }

  const efficiency = [
    commandPaletteItem('efficiency', {
      id: 'efficiency:global', title: '全局效率看板', subtitle: '所有项目的效率健康灯', href: '#/efficiency',
      keywords: 'efficiency dashboard 效率 看板 指标 健康灯',
    }),
  ];

  return new Map([
    ['commands', commands],
    ['projects', projects],
    ['tasks', activeTasks],
    ['actions', actionItems],
    ['efficiency', efficiency],
  ]);
}

function filterCommandPaletteGroups(groups, query) {
  const needle = String(query || '').trim().toLowerCase();
  const ordered = [];
  let total = 0;
  for (const [key, label] of COMMAND_PALETTE_GROUP_ORDER) {
    if (total >= COMMAND_PALETTE_TOTAL_LIMIT) break;
    const source = groups instanceof Map ? groups.get(key) : groups?.[key];
    const candidates = Array.isArray(source) ? source : [];
    const matched = [];
    for (const item of candidates) {
      const haystack = `${item.title} ${item.subtitle} ${item.keywords}`.toLowerCase();
      if (needle && !haystack.includes(needle)) continue;
      matched.push(item);
      if (matched.length >= COMMAND_PALETTE_GROUP_LIMIT || total + matched.length >= COMMAND_PALETTE_TOTAL_LIMIT) break;
    }
    if (matched.length) {
      ordered.push({ key, label, items: matched });
      total += matched.length;
    }
  }
  return ordered;
}

function initCommandPalette() {
  if (typeof document === 'undefined' || !document.body || $('command-palette')) return;
  const overlay = element('div', '', 'command-palette-overlay');
  overlay.id = 'command-palette';
  overlay.hidden = true;
  const dialog = element('div', '', 'command-palette-dialog');
  dialog.setAttribute('role', 'dialog');
  dialog.setAttribute('aria-modal', 'true');
  dialog.setAttribute('aria-labelledby', 'command-palette-title');
  const head = element('div', '', 'command-palette-head');
  const input = document.createElement('input');
  input.id = 'command-palette-input';
  input.type = 'search';
  input.className = 'command-palette-input';
  input.placeholder = '搜索命令、项目、进行中任务、待处理 PR/Issue 或效率看板…';
  input.setAttribute('role', 'combobox');
  input.setAttribute('aria-expanded', 'true');
  input.setAttribute('aria-controls', 'command-palette-results');
  input.setAttribute('aria-autocomplete', 'list');
  input.setAttribute('aria-labelledby', 'command-palette-title');
  input.autocomplete = 'off';
  const title = element('span', '快捷命令', 'command-palette-title');
  title.id = 'command-palette-title';
  const close = button('关闭', () => closePalette(), 'quiet command-palette-close');
  close.type = 'button';
  head.append(title, input, close);
  const results = element('div', '', 'command-palette-results');
  results.id = 'command-palette-results';
  results.setAttribute('role', 'listbox');
  results.setAttribute('aria-label', '快捷命令结果');
  const hint = element('p', '↑↓ 选择 · Enter 打开 · Esc 关闭', 'command-palette-hint');
  dialog.append(head, results, hint);
  overlay.append(dialog);
  document.body.append(overlay);

  const state = { items: [], activeIndex: -1, raw: null, loading: false, error: false, fetchedAt: 0, opener: null };
  const flatItems = () => state.items;
  const itemElementId = index => `command-palette-option-${index}`;

  function setActive(index) {
    const items = flatItems();
    if (!items.length) { state.activeIndex = -1; input.removeAttribute('aria-activedescendant'); return; }
    state.activeIndex = (index + items.length) % items.length;
    for (const node of results.querySelectorAll('[role="option"]')) node.classList.remove('is-active');
    const active = results.querySelector(`#${itemElementId(state.activeIndex)}`);
    if (active) {
      active.classList.add('is-active');
      active.setAttribute('aria-selected', 'true');
      active.scrollIntoView?.({ block: 'nearest' });
    }
    input.setAttribute('aria-activedescendant', itemElementId(state.activeIndex));
  }

  function closePalette() {
    if (overlay.hidden) return;
    overlay.hidden = true;
    document.body.classList.remove('command-palette-open');
    state.opener?.focus?.({ preventScroll: true });
  }

  function openHref(href) {
    closePalette();
    if (/^https?:\/\//i.test(href)) { window.open(href, '_blank', 'noopener'); return; }
    location.hash = href.startsWith('#') ? href : '#' + href;
  }

  function renderResults() {
    const groups = filterCommandPaletteGroups(buildCommandPaletteGroups(state.raw || {}), input.value);
    state.items = groups.flatMap(group => group.items.map(item => ({ ...item, groupLabel: group.label })));
    state.activeIndex = -1;
    results.replaceChildren();
    if (state.loading && !state.raw) {
      results.append(element('p', '正在读取可搜索的项目、任务与待处理事项…', 'command-palette-empty'));
      input.removeAttribute('aria-activedescendant');
      return;
    }
    if (state.error && !state.raw) {
      results.append(element('p', '暂时无法读取快捷命令数据，请稍后重试。', 'command-palette-empty'));
      input.removeAttribute('aria-activedescendant');
      return;
    }
    if (!groups.length) {
      results.append(element('p', '没有匹配的命令或条目。', 'command-palette-empty'));
      input.removeAttribute('aria-activedescendant');
      return;
    }
    let index = 0;
    for (const group of groups) {
      const section = element('section', '', 'command-palette-group');
      section.dataset.group = group.key;
      section.setAttribute('role', 'group');
      const labelId = `command-palette-group-${group.key}`;
      const label = element('p', group.label, 'command-palette-group-label');
      label.id = labelId;
      section.setAttribute('aria-labelledby', labelId);
      for (const item of group.items) {
        const option = element('a', '', 'command-palette-option');
        option.id = itemElementId(index);
        option.setAttribute('role', 'option');
        option.setAttribute('aria-selected', 'false');
        option.href = item.href;
        option.dataset.group = group.key;
        if (item.external) option.target = '_blank';
        if (item.external) option.rel = 'noopener';
        option.append(
          element('span', item.title, 'command-palette-option-title'),
          element('span', item.subtitle, 'command-palette-option-subtitle'),
        );
        option.addEventListener('click', event => {
          event.preventDefault();
          openHref(item.href);
        });
        option.addEventListener('mousemove', () => {
          const idx = Number(option.id.replace('command-palette-option-', ''));
          if (Number.isSafeInteger(idx) && idx !== state.activeIndex) setActive(idx);
        });
        section.append(option);
        index++;
      }
      results.append(section);
    }
    setActive(0);
  }

  async function loadPaletteData(force = false) {
    if (state.loading) return;
    if (!force && state.raw && Date.now() - state.fetchedAt < 15000) return;
    state.loading = true;
    state.error = false;
    renderResults();
    try {
      const [repos, tasks, workbench] = await Promise.all([
        api('/api/repositories').catch(() => ({ repositories: [] })),
        api('/api/tasks?group=active&limit=50&summary=1').catch(() => ({ tasks: [] })),
        api('/api/workbench?section=all&limit=50&offset=0').catch(() => ({ decisions: [], human_reviews: [] })),
      ]);
      state.raw = {
        repositories: Array.isArray(repos?.repositories) ? repos.repositories : [],
        tasks: Array.isArray(tasks?.tasks) ? tasks.tasks : [],
        decisions: Array.isArray(workbench?.decisions) ? workbench.decisions : [],
        humanReviews: Array.isArray(workbench?.human_reviews) ? workbench.human_reviews : [],
      };
      state.fetchedAt = Date.now();
    } catch {
      state.error = true;
    } finally {
      state.loading = false;
      renderResults();
    }
  }

  function openPalette() {
    if (typeof me === 'undefined' || !me) return;
    state.opener = document.activeElement;
    overlay.hidden = false;
    document.body.classList.add('command-palette-open');
    input.value = '';
    input.setAttribute('aria-expanded', 'true');
    renderResults();
    input.focus({ preventScroll: true });
    void loadPaletteData(false);
  }

  input.addEventListener('input', () => renderResults());
  input.addEventListener('keydown', event => {
    if (event.key === 'ArrowDown') { event.preventDefault(); setActive(state.activeIndex + 1); }
    else if (event.key === 'ArrowUp') { event.preventDefault(); setActive(state.activeIndex - 1); }
    else if (event.key === 'Enter') {
      event.preventDefault();
      const item = state.items[state.activeIndex];
      if (item) openHref(item.href);
    } else if (event.key === 'Escape') { event.preventDefault(); closePalette(); }
    else if (event.key === 'Tab') { event.preventDefault(); input.focus({ preventScroll: true }); }
  });
  overlay.addEventListener('mousedown', event => { if (event.target === overlay) closePalette(); });
  close.addEventListener('click', () => closePalette());
  document.addEventListener('keydown', event => {
    if (event.defaultPrevented || event.isComposing) return;
    if ((event.metaKey || event.ctrlKey) && !event.altKey && String(event.key).toLowerCase() === 'k') {
      if (typeof me === 'undefined' || !me) return;
      if (!overlay.hidden) { event.preventDefault(); closePalette(); return; }
      // A modal dialog owns its keys: the palette does not steal the shortcut or open underneath it.
      if (document.querySelector('dialog[open], [role=dialog][aria-modal=true]:not([hidden]):not(.command-palette-dialog)')) return;
      event.preventDefault();
      openPalette();
    } else if (event.key === 'Escape' && !overlay.hidden) {
      event.preventDefault();
      closePalette();
    }
  });
  const kbd = document.querySelector('.console-scope-kbd');
  if (kbd) {
    kbd.addEventListener('click', event => { event.preventDefault(); event.stopPropagation(); openPalette(); });
  }
}

if (typeof document !== 'undefined' && document.readyState !== 'loading') initCommandPalette();
else if (typeof document !== 'undefined') document.addEventListener('DOMContentLoaded', initCommandPalette);
