// Shared 5-stage Delivery Mainline inline strip, stage track, and canonical gate/queue badges (#608).
// Loaded via static/views.js so Task Detail, Collaboration Workbench, Global/Project Inbox,
// Daily Workbench Home, AI Decisions, and Delivery Progress all share a single rendering contract.

const DELIVERY_STAGE_ICONS = {
  done: '✓',
  active: '●',
  blocked: '!',
  failed: '✕',
  waiting: '◷',
  skipped: '–',
  not_started: '○',
  unknown: '?',
};

const DELIVERY_STAGE_STATE_LABELS = {
  done: '已完成',
  active: '进行中',
  blocked: '受阻',
  failed: '失败',
  waiting: '等待中',
  skipped: '已跳过',
  not_started: '未进入',
  unknown: '未知',
};

function deliveryInlineIcon(name) {
  if (typeof consoleIcon !== 'function') return null;
  const svg = consoleIcon(name);
  svg.classList.add('dm-chip-icon');
  return svg;
}

const EXTERNAL_BOT_LOGINS = new Set([
  'dependabot', 'dependabot[bot]', 'renovate', 'renovate[bot]',
  'github-actions', 'github-actions[bot]', 'codecov', 'codecov[bot]',
  'sonarcloud', 'sonarcloud[bot]', 'snyk-bot', 'mergify', 'mergify[bot]',
  'pre-commit-ci', 'pre-commit-ci[bot]', 'formatting-bot', 'lint-bot',
  'stale', 'stale[bot]',
]);

function isExternalBotLogin(login) {
  const norm = typeof login === 'string' ? login.trim().toLowerCase() : '';
  return Boolean(norm && (norm.endsWith('[bot]') || EXTERNAL_BOT_LOGINS.has(norm)));
}

function isExternalBotPr(pr) {
  return Boolean(pr && !pr.is_bot_pr && (pr.is_external_bot === true || isExternalBotLogin(pr.author_login)));
}

function deriveDeliveryPrOrigin(item) {
  if (!item) return 'none';
  if (item.pr_origin === 'bot' || item.pr_origin === 'human' || item.pr_origin === 'mixed' || item.pr_origin === 'none') {
    return item.pr_origin;
  }
  const prs = Array.isArray(item.pull_requests) ? item.pull_requests : [];
  if (item.object_type === 'pr') {
    const primary = prs[0];
    return (item.is_bot_pr || item.is_external_bot || isExternalBotPr(primary)) ? 'bot' : 'human';
  }
  if (!prs.length) return (item.is_bot_pr || item.is_external_bot) ? 'bot' : 'none';
  const hasBot = prs.some(p => p.is_bot_pr || isExternalBotPr(p));
  const hasHuman = prs.some(p => !p.is_bot_pr && !isExternalBotPr(p));
  if (hasBot && hasHuman) return 'mixed';
  return hasBot ? 'bot' : 'human';
}

function renderDeliveryKindChip(objectType, number = null) {
  const isPr = objectType === 'pr';
  const chip = element('span', '', `dm-kind-chip is-${isPr ? 'pr' : 'issue'}`);
  chip.dataset.kindChip = isPr ? 'pr' : 'issue';
  const icon = deliveryInlineIcon(isPr ? 'pr' : 'issue');
  if (icon) chip.append(icon);
  const label = isPr ? 'PR' : 'Issue';
  chip.append(element('span', number != null ? `${label} #${number}` : label, 'dm-kind-chip-text'));
  return chip;
}

function renderDeliveryOriginBadge(origin, { authorLogin = null, externalBot = false, compact = false } = {}) {
  if (!origin || origin === 'none') return null;
  const author = typeof authorLogin === 'string' && authorLogin.trim() ? authorLogin.trim() : '';
  const isExtBot = origin === 'bot' && externalBot;
  const chip = element('span', '', `dm-origin-badge is-${isExtBot ? 'external-bot' : origin}`);
  chip.dataset.prOrigin = origin;
  if (isExtBot) chip.dataset.externalBot = '1';
  if (isExtBot) {
    const icon = deliveryInlineIcon('bot');
    if (icon) chip.append(icon);
    chip.append(element('span', !compact && author ? `外部 Bot · @${author}` : '外部 Bot'));
    chip.title = author ? `外部机器人账号 @${author} 提交的 PR` : '外部机器人账号提交的 PR';
  } else if (origin === 'bot') {
    const icon = deliveryInlineIcon('bot');
    if (icon) chip.append(icon);
    chip.append(element('span', 'Bot PR'));
    chip.title = '由平台 Bot 自动开发交付的 PR';
  } else if (origin === 'human') {
    const icon = deliveryInlineIcon('user');
    if (icon) chip.append(icon);
    chip.append(element('span', !compact && author ? `人类 PR · @${author}` : '人类 PR'));
    chip.title = author ? `开发者 @${author} 提交的 PR` : '人类开发者提交的 PR';
  } else if (origin === 'mixed') {
    const icon = deliveryInlineIcon('users');
    if (icon) chip.append(icon);
    chip.append(element('span', 'Bot + 人类 PR'));
    chip.title = '该 Issue 同时关联了 Bot PR 与人类 PR';
  }
  return chip;
}

const DELIVERY_ACTOR_META = {
  human: ['轮到你', 'warning'],
  bot: ['bot 处理中', 'info'],
  ci: ['等 CI', 'info'],
  github: ['等合并队列', 'info'],
  none: ['已结束', ''],
};

function deliveryQueueReasonText(reason) {
  const raw = String(reason ?? '').trim();
  if (!raw) return '';
  const up = raw.toUpperCase();
  if (up.includes('CONFLICT') || up === 'DIRTY') return '存在合并冲突';
  if (up.includes('CHECK') || up.includes('CI_FAILURE') || up.includes('STATUS')) return '队列必需检查未通过';
  if (up.includes('TIMEOUT') || up.includes('TIMED_OUT')) return '队列验证超时';
  if (up === 'INVALID_MERGE_COMMIT') return '变基结果与三方合并存在差异';
  if (up === 'HEAD_UPDATED') return 'PR 推送了新提交，需重新入队';
  if (up === 'MANUAL') return '人工移出队列';
  if (up === 'MERGE_GROUP_DESTROYED') return '合并队列验证组已结束';
  return raw;
}

function deliveryWaitText(iso) {
  if (!iso) return '';
  if (typeof waitedFor === 'function') {
    const rel = waitedFor(iso);
    if (rel) return `已等 ${rel}`;
  }
  return '';
}

function renderDeliveryStageTrack(stages, { compact = false } = {}) {
  const list = element('ol', '', compact ? 'dm-stage-track is-compact' : 'dm-stage-track is-full');
  list.setAttribute('aria-label', '五阶段交付主线');
  const arr = Array.isArray(stages) ? stages : [];
  for (const st of arr) {
    const stateKey = DELIVERY_STAGE_ICONS[st.state] ? st.state : 'waiting';
    const li = element('li', '', `dm-stage-pill is-${stateKey}`);
    li.dataset.stageKey = st.key;
    li.dataset.stageState = stateKey;
    const tipParts = [`${st.title}：${st.label}`];
    if (st.detail) tipParts.push(cardText(st.detail));
    li.title = tipParts.join(' · ');

    if (compact) {
      const head = element('span', '', 'dm-stage-compact-head');
      head.append(
        element('span', DELIVERY_STAGE_ICONS[stateKey], 'dm-stage-icon'),
        element('span', st.title, 'dm-stage-title'),
      );
      const sub = element('span', st.label, 'dm-stage-compact-label');
      li.append(head, sub);
    } else {
      const top = element('div', '', 'dm-stage-full-top');
      top.append(
        element('span', DELIVERY_STAGE_ICONS[stateKey], 'dm-stage-icon'),
        element('strong', st.title, 'dm-stage-title'),
        badge(
          DELIVERY_STAGE_STATE_LABELS[stateKey] || stateKey,
          stateKey === 'done' ? 'success'
            : stateKey === 'active' ? 'info'
              : (stateKey === 'failed' || stateKey === 'blocked') ? 'danger'
                : stateKey === 'waiting' ? 'warning' : '',
        ),
      );
      if (st.stale) top.append(badge('旧版本结论', 'neutral'));
      li.append(top);
      li.append(element('p', st.label || '—', 'dm-stage-label'));
      if (st.detail) li.append(element('p', cardText(st.detail), 'muted dm-stage-detail'));
      if (st.updated_at) li.append(element('span', timestamp(st.updated_at) || st.updated_at, 'muted dm-stage-time'));
    }
    list.append(li);
  }
  return list;
}

function deliveryMainlinePrimaryPr(mainline) {
  return Array.isArray(mainline?.pull_requests) ? (mainline.pull_requests[0] || null) : null;
}

// Canonical gate badge derived strictly from DeliveryMainline.pull_requests[0].gate:
// distinguishes configured required checks vs unconfigured repositories, and never counts skipped/neutral as passed.
function deliveryMainlineGateBadge(mainline) {
  const gate = deliveryMainlinePrimaryPr(mainline)?.gate;
  if (!gate) return null;
  if (gate.configured) {
    const r = gate.required || {};
    const items = Array.isArray(r.items) ? r.items : [];
    const namesFor = outcome => items.filter(it => it.outcome === outcome).map(it => it.name);
    if ((r.failed || 0) > 0) {
      const names = namesFor('failed');
      return {
        label: `必需检查 ${r.failed} 项失败`,
        tone: 'danger',
        title: names.length ? `失败的必需检查：${names.join('、')}` : '',
      };
    }
    if ((r.running || 0) > 0) {
      const names = namesFor('running');
      return {
        label: `必需检查运行中 (${r.passed || 0}/${r.total || 0})`,
        tone: 'info',
        title: names.length ? `运行中的必需检查：${names.join('、')}` : '',
      };
    }
    if ((r.missing || 0) > 0) {
      const names = namesFor('missing');
      return {
        label: `必需检查 ${r.missing} 项未上报`,
        tone: 'warning',
        title: names.length ? `未上报的必需检查：${names.join('、')}` : '',
      };
    }
    if ((r.skipped || 0) > 0) {
      const names = namesFor('skipped');
      return {
        label: `必需检查 ${r.skipped} 项跳过 (${r.passed || 0}/${r.total || 0})`,
        tone: 'warning',
        title: names.length ? `被跳过的必需检查（未计作通过）：${names.join('、')}` : '',
      };
    }
    if ((r.total || 0) > 0) {
      return {
        label: `必需检查 ${r.passed || 0}/${r.total} 通过`,
        tone: 'success',
        title: `分支 ${gate.base_branch || 'main'} 必需检查已全部通过`,
      };
    }
  }
  const otherItems = Array.isArray(gate.other?.items) ? gate.other.items : [];
  if ((gate.all_failed || 0) > 0) {
    const failedNames = otherItems.filter(it => it.outcome === 'failed').map(it => it.name);
    return {
      label: `检查 ${gate.all_failed} 项失败 · 未配置必需检查`,
      tone: 'danger',
      title: failedNames.length ? `失败检查：${failedNames.join('、')}` : '当前仓库未配置必需检查',
    };
  }
  if ((gate.all_running || 0) > 0) {
    return {
      label: '检查运行中 · 未配置必需检查',
      tone: 'info',
      title: '当前仓库未配置必需检查，请以仓库保护规则为准',
    };
  }
  return {
    label: '未配置必需检查',
    tone: 'warning',
    title: '未配置必需检查，无法确认是否已满足仓库合入门禁',
  };
}

// Canonical merge queue badge derived from DeliveryMainline.pull_requests[0].merge_queue, honoring locked_head_sha staleness.
function deliveryMainlineQueueBadge(mainline) {
  const pr = deliveryMainlinePrimaryPr(mainline);
  const mq = pr?.merge_queue;
  if (!pr || !mq || pr.merged || pr.github_state === 'closed') return null;
  const srcLabel = mq.source === 'launchpad' ? '平台合并队列' : 'GitHub 合并队列';
  const reasonText = deliveryQueueReasonText(mq.reason);
  const stale = Boolean(
    mq.locked_head_sha && pr.head_sha
    && String(mq.locked_head_sha).toLowerCase() !== String(pr.head_sha).toLowerCase()
    && (mq.state === 'removed' || mq.state === 'cancelled'),
  );
  let label = '';
  let tone = '';
  if (mq.state === 'queued') {
    label = mq.position ? `合并队列第 ${mq.position} 位` : '合并队列排队中';
    tone = 'info';
  } else if (mq.state === 'preparing') {
    label = '合并队列准备中';
    tone = 'info';
  } else if (mq.state === 'verifying') {
    label = '合并队列验证中';
    tone = 'info';
  } else if (mq.state === 'merging') {
    label = '合并队列合入中';
    tone = 'info';
  } else if (mq.state === 'removed') {
    label = stale ? '旧提交曾移出队列' : '已移出合并队列';
    tone = stale ? 'neutral' : 'danger';
  } else if (mq.state === 'paused') {
    label = '合并队列已暂停';
    tone = 'danger';
  } else if (mq.state === 'cancelled' && !stale) {
    label = '合并队列已取消';
    tone = 'neutral';
  } else {
    return null;
  }
  const tipParts = [srcLabel];
  if (mq.base_branch) tipParts.push(`目标分支 ${mq.base_branch}`);
  if (reasonText) tipParts.push(`原因：${reasonText}`);
  return { label, tone, title: tipParts.join(' · ') };
}

// Compact 5-stage Delivery Mainline strip embedded into Workbench cards, Inbox cards, AI Decisions, and Task Detail header.
function renderDeliveryMainlineStrip(mainline, { variant = 'card', scopeNote = '' } = {}) {
  if (!mainline || !Array.isArray(mainline.stages) || !mainline.stages.length) return null;
  const wrap = element('div', '', `dm-inline-strip is-${variant} is-bucket-${mainline.bucket || 'bot_working'}`);
  wrap.dataset.testid = 'delivery-mainline-strip';
  wrap.dataset.mainlineObject = `${mainline.object_type}:${mainline.number}`;

  const headline = mainline.headline || {};
  if (variant === 'task-header') {
    const header = element('div', '', 'dm-inline-header');
    const left = element('div', '', 'dm-inline-header-left');
    left.append(
      element('span', '所属交付主线', 'dm-inline-eyebrow'),
      renderDeliveryKindChip(mainline.object_type, mainline.number),
    );
    const waitingActor = headline.waiting_on?.actor || 'none';
    const [fallbackActorLabel, actorTone] = DELIVERY_ACTOR_META[waitingActor] || ['处理中', ''];
    const actorLabel = headline.waiting_on?.label || fallbackActorLabel;
    left.append(badge(actorLabel, actorTone));
    const waitText = deliveryWaitText(headline.waiting_on?.since || mainline.waiting_since);
    if (waitText) left.append(element('span', waitText, 'muted dm-wait-duration'));
    header.append(left);

    if (mainline.detail_url) {
      const detailLink = element('a', '打开完整交付主线 →', 'dm-inline-detail-link');
      detailLink.href = mainline.detail_url;
      detailLink.dataset.testid = 'task-mainline-link';
      header.append(detailLink);
    }
    wrap.append(header);

    if (scopeNote) {
      wrap.append(element('p', scopeNote, 'dm-inline-scope-note'));
    }
  }

  wrap.append(renderDeliveryStageTrack(mainline.stages, { compact: true }));

  if (headline.now || headline.blocked_on) {
    const footer = element('div', '', 'dm-inline-summary');
    if (headline.now) {
      footer.append(element('span', `${variant === 'task-header' ? '主线进展：' : '当前进展：'}${cardText(headline.now)}`, 'dm-inline-now'));
    }
    if (headline.blocked_on && headline.blocked_on !== headline.now) {
      footer.append(element('span', `卡点：${cardText(headline.blocked_on)}`, 'dm-inline-blocked'));
    }
    wrap.append(footer);
  }

  return wrap;
}
