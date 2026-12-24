// Progressive left-to-right segmented control for automation, capability, and permission ladders.
// `segmentedField` at the end is the plain form of it for ordinary settings.
// Built on native <input type="radio"> groups so form.elements[name].value, keyboard arrow navigation,
// fieldset:disabled inheritance, and exact accessible labels stay native while providing crisp escalating
// SVG icons, Apple-style joined segments, hover/focus work-mode tooltips, and a quiet active-mode caption.

let automationLadderSeq = 0;

const AUTOMATION_LADDER_SVG_NS = 'http://www.w3.org/2000/svg';

// Handcrafted 24x24 linear + soft duotone SVG icons expressing escalating autonomy from left to right.
const automationLadderIconSpecs = {
  eye: [
    ['path', { d: 'M2.5 12s3.5-6 9.5-6 9.5 6 9.5 6-3.5 6-9.5 6-9.5-6-9.5-6Z', fill: 'currentColor', 'fill-opacity': '0.12' }],
    ['circle', { cx: '12', cy: '12', r: '3.2', fill: 'currentColor', 'fill-opacity': '0.2' }],
    ['circle', { cx: '12', cy: '12', r: '1.15', fill: 'currentColor', stroke: 'none' }],
  ],
  comment: [
    ['path', { d: 'M4.5 6.5A2.5 2.5 0 0 1 7 4h10a2.5 2.5 0 0 1 2.5 2.5v7A2.5 2.5 0 0 1 17 16H10l-4.2 3.3A.6.6 0 0 1 4.8 18.8V16A2.5 2.5 0 0 1 4.5 13.5Z', fill: 'currentColor', 'fill-opacity': '0.14' }],
    ['path', { d: 'M8.5 8.8h7M8.5 12h4.6' }],
  ],
  issue: [
    ['circle', { cx: '10.8', cy: '12.6', r: '7', fill: 'currentColor', 'fill-opacity': '0.14' }],
    ['circle', { cx: '10.8', cy: '12.6', r: '2.1', fill: 'currentColor', stroke: 'none' }],
    ['path', { d: 'M18 3.8v5.2M15.4 6.4h5.2' }],
  ],
  pullRequest: [
    ['circle', { cx: '6.5', cy: '6.5', r: '2.2', fill: 'currentColor', 'fill-opacity': '0.22' }],
    ['circle', { cx: '6.5', cy: '17.5', r: '2.2', fill: 'currentColor', 'fill-opacity': '0.22' }],
    ['circle', { cx: '17.2', cy: '17.5', r: '2.2', fill: 'currentColor', 'fill-opacity': '0.22' }],
    ['path', { d: 'M6.5 8.7v6.6M17.2 15.3V10a3 3 0 0 0-3-3h-2.4M13.8 5 11.8 7l2 2' }],
    ['path', { d: 'M18.6 2.8l.6 1.5 1.5.6-1.5.6-.6 1.5-.6-1.5-1.5-.6 1.5-.6Z', fill: 'currentColor', stroke: 'none' }],
  ],
  mergeAuto: [
    ['circle', { cx: '6.2', cy: '6.5', r: '2.1', fill: 'currentColor', 'fill-opacity': '0.22' }],
    ['circle', { cx: '6.2', cy: '17.5', r: '2.1', fill: 'currentColor', 'fill-opacity': '0.22' }],
    ['path', { d: 'M6.2 8.6v6.8M6.2 9.2c0 3.2 2.2 5 5.4 5h1.2' }],
    ['path', { d: 'M17.8 3.6 13 11.2h3.4l-1.1 9.2 5.4-8.2h-3.4l.5-8.6Z', fill: 'currentColor', 'fill-opacity': '0.22' }],
  ],
  shieldLock: [
    ['path', { d: 'M12 3.2 5 6.2v5.4c0 4.6 3 7.8 7 9.2 4-1.4 7-4.6 7-9.2V6.2Z', fill: 'currentColor', 'fill-opacity': '0.14' }],
    ['rect', { x: '9.3', y: '11.2', width: '5.4', height: '4.4', rx: '1', fill: 'currentColor', 'fill-opacity': '0.22' }],
    ['path', { d: 'M10.5 11.2V9.8a1.5 1.5 0 0 1 3 0v1.4' }],
  ],
  splitGuard: [
    ['path', { d: 'M12 3.2 5 6.2v5.4c0 4.6 3 7.8 7 9.2 4-1.4 7-4.6 7-9.2V6.2Z', fill: 'currentColor', 'fill-opacity': '0.16' }],
    ['path', { d: 'M9 12.2 11.2 14.4 15.5 9.8' }],
  ],
  rocket: [
    ['path', { d: 'M12 3.2c2.9 2.1 4.4 5.4 4.4 9.1l-2.3 2.3H9.9l-2.3-2.3c0-3.7 1.5-7 4.4-9.1Z', fill: 'currentColor', 'fill-opacity': '0.18' }],
    ['circle', { cx: '12', cy: '9.5', r: '1.6', fill: 'currentColor', 'fill-opacity': '0.26' }],
    ['path', { d: 'M7.6 11.4 4.8 13.8v2.6l2.8-1.4M16.4 11.4l2.8 2.4v2.6l-2.8-1.4M10.4 17.4 12 20.8l1.6-3.4' }],
  ],
  lockOff: [
    ['rect', { x: '5.5', y: '10.8', width: '13', height: '9.2', rx: '2.2', fill: 'currentColor', 'fill-opacity': '0.14' }],
    ['path', { d: 'M8.5 10.8V7.8a3.5 3.5 0 0 1 7 0v3M12 14.5v2.2' }],
  ],
  taskPlus: [
    ['rect', { x: '4.2', y: '4.2', width: '12.4', height: '15.2', rx: '2.2', fill: 'currentColor', 'fill-opacity': '0.14' }],
    ['path', { d: 'M7.6 9h5.6M7.6 12.8h4' }],
    ['circle', { cx: '17', cy: '16.2', r: '3.9', fill: 'currentColor', 'fill-opacity': '0.22' }],
    ['path', { d: 'M17 14.5v3.4M15.3 16.2h3.4' }],
  ],
  controlBolt: [
    ['path', { d: 'M4.2 8h15.6M4.2 16.2h15.6' }],
    ['circle', { cx: '9.4', cy: '8', r: '2.3', fill: 'currentColor', 'fill-opacity': '0.22' }],
    ['circle', { cx: '14.6', cy: '16.2', r: '2.3', fill: 'currentColor', 'fill-opacity': '0.22' }],
    ['path', { d: 'M18.8 2.5l.5 1.3 1.3.5-1.3.5-.5 1.3-.5-1.3-1.3-.5 1.3-.5Z', fill: 'currentColor', stroke: 'none' }],
  ],
  legacyClock: [
    ['circle', { cx: '12', cy: '12', r: '8', fill: 'currentColor', 'fill-opacity': '0.14' }],
    ['path', { d: 'M12 7.8v4.4l3 1.8' }],
  ],
  atMention: [
    ['circle', { cx: '12', cy: '12', r: '3.4', fill: 'currentColor', 'fill-opacity': '0.2' }],
    ['path', { d: 'M15.4 12v1a2.4 2.4 0 0 0 4.8 0v-1a8.2 8.2 0 1 0-3.2 6.5' }],
  ],
  questionChat: [
    ['path', { d: 'M4.5 6.5A2.5 2.5 0 0 1 7 4h10a2.5 2.5 0 0 1 2.5 2.5v7A2.5 2.5 0 0 1 17 16H10l-4.2 3.3A.6.6 0 0 1 4.8 18.8V16A2.5 2.5 0 0 1 4.5 13.5Z', fill: 'currentColor', 'fill-opacity': '0.14' }],
    ['path', { d: 'M9.8 8.7a2.2 2.2 0 1 1 3.3 1.9c-.8.4-1.1.8-1.1 1.6' }],
    ['circle', { cx: '12', cy: '14.1', r: '0.85', fill: 'currentColor', stroke: 'none' }],
  ],
  radarWaves: [
    ['circle', { cx: '12', cy: '12', r: '2.4', fill: 'currentColor', 'fill-opacity': '0.28' }],
    ['path', { d: 'M8.6 8.6a4.8 4.8 0 0 0 0 6.8M15.4 8.6a4.8 4.8 0 0 1 0 6.8M5.8 5.8a8.8 8.8 0 0 0 0 12.4M18.2 5.8a8.8 8.8 0 0 1 0 12.4' }],
  ],
  memberUser: [
    ['circle', { cx: '9.8', cy: '8.2', r: '3.1', fill: 'currentColor', 'fill-opacity': '0.2' }],
    ['path', { d: 'M4.2 19a5.6 5.6 0 0 1 11.2 0', fill: 'currentColor', 'fill-opacity': '0.12' }],
    ['path', { d: 'M17.8 10.6v4.8M15.4 13h4.8' }],
  ],
  adminShield: [
    ['path', { d: 'M12 3.2 5 6.2v5.4c0 4.6 3 7.8 7 9.2 4-1.4 7-4.6 7-9.2V6.2Z', fill: 'currentColor', 'fill-opacity': '0.16' }],
    ['path', { d: 'M12 7.6l1.2 2.4 2.6.4-1.9 1.8.5 2.6-2.4-1.3-2.4 1.3.5-2.6-1.9-1.8 2.6-.4Z', fill: 'currentColor', 'fill-opacity': '0.26' }],
  ],
  // A branch dropping from the parent level: "follow the setting above".
  inherit: [
    ['rect', { x: '4', y: '3.6', width: '8.4', height: '5.6', rx: '1.6', fill: 'currentColor', 'fill-opacity': '0.16' }],
    ['path', { d: 'M8.2 9.2v5.4a2.6 2.6 0 0 0 2.6 2.6h8.4M16.4 14.4l2.8 2.8-2.8 2.8' }],
  ],
};

function ladderSvgIcon(name) {
  const svg = document.createElementNS(AUTOMATION_LADDER_SVG_NS, 'svg');
  svg.setAttribute('class', 'automation-ladder-icon');
  svg.classList.add('automation-ladder-icon');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('fill', 'none');
  svg.setAttribute('stroke', 'currentColor');
  svg.setAttribute('stroke-width', '1.9');
  svg.setAttribute('stroke-linecap', 'round');
  svg.setAttribute('stroke-linejoin', 'round');
  svg.setAttribute('aria-hidden', 'true');
  svg.setAttribute('focusable', 'false');
  for (const [tag, attrs] of automationLadderIconSpecs[name] || automationLadderIconSpecs.eye) {
    const node = document.createElementNS(AUTOMATION_LADDER_SVG_NS, tag);
    for (const [key, val] of Object.entries(attrs)) node.setAttribute(key, val);
    svg.append(node);
  }
  return svg;
}

const githubWriteLadderMeta = {
  read: { icon: 'eye', tone: 0, modeTag: '只读观察' },
  comment: { icon: 'comment', tone: 1, modeTag: '评论协作' },
  issue: { icon: 'issue', tone: 2, modeTag: 'Issue 协作' },
  develop: { icon: 'pullRequest', tone: 3, modeTag: '自动开发' },
  merge: { icon: 'mergeAuto', tone: 4, modeTag: '全自动合并' },
};

function githubWriteLadderItems(entries) {
  return entries.map(entry => {
    const value = Array.isArray(entry) ? entry[0] : entry.id;
    const title = Array.isArray(entry) ? entry[1] : entry.title;
    const detail = Array.isArray(entry) ? entry[2] : (entry.scope || entry.detail || '');
    const meta = githubWriteLadderMeta[value] || { icon: 'eye', tone: 0, modeTag: '' };
    return { value, title, detail, ...meta };
  });
}

const autoMergeLadderMeta = {
  disallow: { icon: 'shieldLock', tone: 0, modeTag: '人工确认' },
  non_bot_only: { icon: 'splitGuard', tone: 2, modeTag: '选择性自动' },
  allow_all: { icon: 'rocket', tone: 4, modeTag: '全自动合并' },
};

function autoMergeLadderItems(entries) {
  return entries.map(([value, title, detail]) => ({
    value,
    title,
    detail,
    ...(autoMergeLadderMeta[value] || { icon: 'shieldLock', tone: 0, modeTag: '' }),
  }));
}

const groupTaskLadderMeta = {
  none: { icon: 'lockOff', tone: 0, modeTag: '隔离模式' },
  read: { icon: 'eye', tone: 1, modeTag: '只读旁观' },
  create: { icon: 'taskPlus', tone: 2, modeTag: '协同派活' },
  write: { icon: 'controlBolt', tone: 4, modeTag: '完全读写' },
  custom: { icon: 'legacyClock', tone: 0, modeTag: '保留旧权限', standalone: true },
};

function groupTaskLadderItems(entries) {
  return entries.map(([value, title, detail]) => ({
    value,
    title,
    detail,
    ...(groupTaskLadderMeta[value] || { icon: 'legacyClock', tone: 0, modeTag: '' }),
  }));
}

function participationLadderItems() {
  return [
    {
      value: 'mentions',
      title: '仅回应 @',
      modeTag: '被动响应',
      icon: 'atMention',
      tone: 0,
      detail: '安静待命：只有在群里明确 @ 机器人时才回复，干扰最少、模型消耗最低。',
    },
    {
      value: 'questions',
      title: '提问或求助时回应',
      modeTag: '智能接话',
      icon: 'questionChat',
      tone: 2,
      detail: '回应 @、提问或求助的文字：除了被 @，识别到群里提出问题或求助时也会主动解答。',
    },
    {
      value: 'all',
      title: '读取每条消息按需发言',
      modeTag: '全量感知',
      icon: 'radarWaves',
      tone: 4,
      detail: '读取每条新文字后判断是否发言：持续关注群内对话，在有把握帮上忙时主动介入，模型用量更高。',
    },
  ];
}

const memberGrantLadderMeta = {
  只读: { icon: 'eye', tone: 0, modeTag: '只读访问' },
  成员: { icon: 'memberUser', tone: 2, modeTag: '成员协作' },
  项目管理员: { icon: 'adminShield', tone: 4, modeTag: '项目管理员' },
};
const memberGrantFallbackMeta = [
  { icon: 'eye', tone: 0, modeTag: '只读访问' },
  { icon: 'memberUser', tone: 2, modeTag: '成员协作' },
  { icon: 'adminShield', tone: 4, modeTag: '项目管理员' },
];

function memberGrantLadderItems(levels) {
  return levels.map(([rawLabel], index) => {
    const split = rawLabel.indexOf('：');
    const title = split > 0 ? rawLabel.slice(0, split) : rawLabel;
    const detail = split > 0 ? rawLabel.slice(split + 1) : rawLabel;
    const meta = memberGrantLadderMeta[title]
      || memberGrantFallbackMeta[levels.length === 2 && index === 1 ? 2 : Math.min(index, 2)];
    return {
      value: String(index),
      title,
      detail,
      ...meta,
    };
  });
}

function automationLadder({
  name,
  legend = '',
  ariaLabel = '',
  options = [],
  value = '',
  className = '',
  compact = false,
  disabled = false,
  progressive = true,
  showSummary = true,
  summaryNode = null,
  summaryFormatter = null,
  disabledTipText = '当前选项受项目权限上限或前置权限限制，暂不可选。',
  onChange = null,
} = {}) {
  const uid = ++automationLadderSeq;
  const root = element('fieldset', '', ['automation-ladder', compact ? 'automation-ladder-compact' : '', className].filter(Boolean).join(' '));
  root.dataset.ladder = name || String(uid);
  if (ariaLabel) root.setAttribute('aria-label', ariaLabel);

  const legendNode = legend ? element('legend', legend, 'automation-ladder-legend') : null;
  if (legendNode) root.append(legendNode);

  const track = element('div', '', 'automation-ladder-track');
  track.dataset.ladderTrack = '';
  root.append(track);

  let summaryBox = null;
  if (showSummary) {
    summaryBox = element('p', '', 'muted automation-ladder-summary automation-ladder-summary-text');
    summaryBox.dataset.ladderSummary = '';
    root.append(summaryBox);
  }

  const controls = new Map();
  let items = [];
  let steps = [];

  const selectedValue = () => {
    for (const [val, ctrl] of controls) if (ctrl.checked) return val;
    return items[0]?.value ?? '';
  };

  const sync = () => {
    const activeVal = selectedValue();
    const activeIndex = items.findIndex(item => item.value === activeVal);
    const activeItem = activeIndex >= 0 ? items[activeIndex] : items[0] || null;
    const activeStandalone = !!activeItem?.standalone;

    steps.forEach((step, idx) => {
      const item = items[idx];
      const ctrl = controls.get(item.value);
      const isCurrent = idx === activeIndex;
      const isPassed = progressive && !activeStandalone && !item.standalone && activeIndex >= 0 && idx < activeIndex;
      const isFuture = !isCurrent && !isPassed;
      const isOptionDisabled = !!ctrl?.disabled;
      const isEffectivelyDisabled = isOptionDisabled || (typeof ctrl?.matches === 'function' && ctrl.matches(':disabled'));
      step.classList.toggle('is-current', isCurrent);
      step.classList.toggle('is-passed', isPassed);
      step.classList.toggle('is-future', isFuture);
      step.classList.toggle('is-disabled', isEffectivelyDisabled);
      const disabledTip = step.querySelector('.automation-ladder-tip-disabled');
      if (disabledTip) disabledTip.hidden = !isOptionDisabled;
    });

    if (activeItem) {
      const tone = String(activeItem.tone ?? 0);
      track.dataset.activeTone = tone;
      const text = typeof summaryFormatter === 'function' ? summaryFormatter(activeItem, activeIndex, items) : (activeItem.detail || '');
      if (summaryBox) {
        summaryBox.dataset.tone = tone;
        summaryBox.textContent = text;
        summaryBox.hidden = !text;
      }
      if (summaryNode) summaryNode.textContent = text;
    }
  };

  const build = (nextOptions, initialValue) => {
    items = nextOptions.map(opt => ({ ...opt }));
    controls.clear();
    steps = [];
    const safeInitial = items.some(opt => opt.value === initialValue) ? initialValue : (items[0]?.value ?? '');
    track.dataset.steps = String(Math.max(1, items.length));
    const fragment = [];
    items.forEach((opt, idx) => {
      const safeKey = String(opt.value).replace(/[^a-zA-Z0-9_-]/g, '_');
      const inputId = `automation-ladder-${uid}-${idx}-${safeKey}`;
      const tipId = `${inputId}-tip`;
      const tone = String(opt.tone ?? Math.min(idx, 4));
      const step = element('div', '', 'automation-ladder-step');
      step.dataset.stepIndex = String(idx);
      step.dataset.tone = tone;
      step.dataset.value = opt.value;
      if (opt.standalone) step.classList.add('is-standalone');

      const card = element('div', '', 'automation-ladder-card');

      const radio = document.createElement('input');
      radio.type = 'radio';
      radio.id = inputId;
      radio.name = name;
      radio.value = opt.value;
      radio.className = 'automation-ladder-input';
      radio.checked = opt.value === safeInitial;
      radio.disabled = !!disabled || !!opt.disabled;
      if (opt.detail) radio.setAttribute('aria-describedby', tipId);
      radio.addEventListener('change', () => {
        if (!radio.checked) return;
        sync();
        onChange?.(radio.value, opt);
      });

      const titleLabel = element('label', '', 'automation-ladder-title');
      titleLabel.setAttribute('for', inputId);
      titleLabel.append(radio, element('span', opt.title));
      if (opt.icon !== null) card.append(ladderSvgIcon(opt.icon));
      card.append(titleLabel);
      step.append(card);
      controls.set(opt.value, radio);
      steps.push(step);
      fragment.push(step);
      // A plain option whose title says everything has nothing for a tooltip to add.
      if (!progressive && !opt.detail) return;

      const tip = element('div', '', 'automation-ladder-tip');
      tip.id = tipId;
      tip.setAttribute('role', 'tooltip');
      const tipHead = element('div', '', 'automation-ladder-tip-head');
      // Standalone segments (such as a leading "inherit") are not tiers, so they do not shift the tier numbers.
      const tier = items.slice(0, idx).filter(item => !item.standalone).length + 1;
      if (progressive && !opt.standalone) tipHead.append(element('span', `第 ${tier} 档`, 'automation-ladder-tip-step'));
      tipHead.append(element('strong', opt.title));
      if (opt.modeTag) tipHead.append(element('span', opt.modeTag, 'automation-ladder-tip-mode'));
      const tipBody = element('p', opt.detail || opt.title, 'automation-ladder-tip-body');
      const tipDisabled = element('p', disabledTipText, 'automation-ladder-tip-disabled');
      tipDisabled.hidden = !radio.disabled;
      tip.append(tipHead, tipBody, tipDisabled);

      step.append(tip);
    });
    track.replaceChildren(...fragment);
    sync();
  };

  build(options, value);

  root.controls = controls;
  root.sync = sync;
  root.setOptions = (nextOptions, nextValue) => build(nextOptions, nextValue);
  Object.defineProperty(root, 'value', {
    get: selectedValue,
    set: next => {
      let matched = false;
      for (const [val, ctrl] of controls) {
        const hit = val === String(next ?? '');
        ctrl.checked = hit;
        if (hit) matched = true;
      }
      if (!matched && items[0]) {
        const first = controls.get(items[0].value);
        if (first) first.checked = true;
      }
      sync();
    },
  });
  return root;
}

// A setting with a few fixed choices: the same control without icons and tiers, used where a <select> would hide a short
// list. Like a select it has `value`, fires `change` and submits under `name`. Choices are [value, title, detail]; the
// detail of the chosen one is shown under the control. Lists that come from data, and long ones, stay a <select>.
function segmentedField(label, choices, { name = '', ariaLabel = '', testId = '', className = '', ...ladder } = {}) {
  const root = automationLadder({
    // Radios without a name of their own would not exclude each other.
    name: name || `segmented_${automationLadderSeq + 1}`,
    legend: label,
    ariaLabel: ariaLabel === label ? '' : ariaLabel,
    options: segmentedOptions(choices),
    className: ['segmented-field', className].filter(Boolean).join(' '),
    compact: true,
    progressive: false,
    disabledTipText: '这个选项现在不能选。',
    ...ladder,
  });
  if (testId) root.dataset.testid = testId;
  return root;
}
const segmentedOptions = choices => choices.map(([value, title, detail = '', disabled = false]) => ({ value: String(value), title, detail, disabled, icon: null }));
