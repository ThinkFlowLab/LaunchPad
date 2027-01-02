const permissionNames = { contents: 'Contents', issues: 'Issues', pull_requests: 'Pull requests', statuses: 'Commit statuses', actions: 'Actions', checks: 'Checks', metadata: 'Metadata', workflows: 'Workflows' };
const eventPermissionNotes = {
  workflow_run: 'permissions.event_note.workflow_run', check_run: 'permissions.event_note.check_run', check_suite: 'permissions.event_note.check_suite',
  status: 'permissions.event_note.status', push: 'permissions.event_note.push', release: 'permissions.event_note.release',
};
const eventNames = { issues: 'Issues', pull_request: 'Pull request', issue_comment: 'Issue comment', pull_request_review: 'Pull request review', pull_request_review_comment: 'Pull request review comment', check_run: 'Check run', check_suite: 'Check suite', status: 'Status', workflow_run: 'Workflow run', push: 'Push', release: 'Release' };
const accessNames = { read: 'Read-only', write: 'Read and write', admin: 'Admin' }, roleNames = { read: 'Read', triage: 'Triage', write: 'Write' };
const featureNames = { review: 'projects.list.gap.feature.review', review_threads: 'projects.list.gap.feature.review_threads', development: 'projects.list.gap.feature.development', ci_reads: 'projects.list.gap.feature.ci_reads', ci_checks: 'projects.list.gap.feature.ci_checks', board: 'projects.list.gap.feature.board', release: 'projects.list.gap.feature.release', ci_changes: 'projects.list.gap.feature.ci_changes', actions_failures: 'projects.list.gap.feature.actions_failures', actions_dispatch: 'projects.list.gap.feature.actions_dispatch' };
const featureImpact = {
  review: 'github_gaps.impact.feature.review', review_threads: 'github_gaps.impact.feature.review_threads', development: 'github_gaps.impact.feature.development',
  ci_reads: 'github_gaps.impact.feature.ci_reads', ci_checks: 'github_gaps.impact.feature.ci_checks', board: 'github_gaps.impact.feature.board',
  release: 'github_gaps.impact.feature.release', ci_changes: 'github_gaps.impact.feature.ci_changes', actions_failures: 'github_gaps.impact.feature.actions_failures',
  actions_dispatch: 'github_gaps.impact.feature.actions_dispatch',
};
const eventImpact = {
  issues: 'github_gaps.impact.event.issues', issue_comment: 'github_gaps.impact.event.issue_comment', pull_request: 'github_gaps.impact.event.pull_request',
  pull_request_review: 'github_gaps.impact.event.pull_request_review', pull_request_review_comment: 'github_gaps.impact.event.pull_request_review_comment',
  check_run: 'github_gaps.impact.event.check_run', check_suite: 'github_gaps.impact.event.check_suite', status: 'github_gaps.impact.event.status',
  workflow_run: 'github_gaps.impact.event.workflow_run', push: 'github_gaps.impact.event.push', release: 'github_gaps.impact.event.release',
};
const featureName = feature => featureNames[feature] ? t(featureNames[feature]) : feature;
function githubGapTranslation(key, fallback = '') {
  const text = t(key); return text === key ? fallback : text;
}
function githubGapAccessText(value) {
  const level = value ? accessNames[value] || value : 'No access';
  const key = value ? accessNames[value] ? `github_gaps.access.${value}` : '' : 'github_gaps.access.none';
  return key ? t(key, { level }) : level;
}
function githubGapEventNote(name) {
  return eventPermissionNotes[name] ? githubGapTranslation(eventPermissionNotes[name]) : '';
}
/** Whether a repository uses a feature. For a list of repositories it is the strongest state among them. */
function featureState(row, feature) {
  if (Array.isArray(row)) return ['on', 'manual'].find(state => row.some(one => featureState(one, feature) === state)) || 'off';
  const active = !!row.enabled, on = { review: row.review_enabled, review_threads: row.review_enabled, development: row.development_enabled, ci_reads: row.review_enabled || row.development_enabled,
    ci_checks: row.review_enabled || row.development_enabled, board: row.board_enabled, actions_failures: row.actions_failures_enabled }[feature];
  if (feature === 'release' || feature === 'ci_changes') return row.registered === false ? 'off' : 'manual';
  if (feature === 'actions_dispatch') return active ? 'manual' : 'off';
  return feature === 'board' ? on ? 'on' : 'off' : active && on ? 'on' : 'off';
}
function githubGapImpactParts(gaps, row) {
  const parts = [], seen = new Set(), add = text => {
    if (text && !seen.has(text)) { seen.add(text); parts.push(text); }
  };
  for (const gap of gaps) {
    if (!['permission', 'event', 'role', 'account'].includes(gap.kind)) continue;
    if (gap.kind === 'event') {
      let impact = githubGapTranslation(eventImpact[gap.name], t('github_gaps.impact.event_fallback'));
      if (row && gap.features?.length) {
        const features = gap.features.map(feature => t('github_gaps.feature_state_item', { feature: featureName(feature), state: t('github_gaps.state.' + featureState(row, feature)) })).join(t('projects.list.gap.features'));
        impact = t('github_gaps.impact.event_with_features', { impact, features });
      }
      add(impact);
      continue;
    }
    if (!gap.features?.length) { add(t('github_gaps.impact.baseline')); continue; }
    for (const feature of gap.features) {
      const impact = githubGapTranslation(featureImpact[feature], t('github_gaps.impact.feature_fallback'));
      add(row ? t('github_gaps.impact.feature_with_state', { feature: featureName(feature), state: t('github_gaps.state.' + featureState(row, feature)), impact }) : impact);
    }
  }
  return parts;
}
function githubGapImpact(gaps, row) {
  const parts = githubGapImpactParts(gaps, row);
  return parts.length ? parts.join(t('github_gaps.impact_separator')) + t('github_gaps.sentence_end') : '';
}
function githubGapSafeUrl(value) {
  try {
    const url = new URL(String(value || ''));
    return url.protocol === 'https:' && !url.username && !url.password ? url.href : '';
  } catch { return ''; }
}
function githubGapInstallationUrl(options) {
  const direct = githubGapSafeUrl(options.installationUrl);
  if (direct) return direct;
  const id = String(options.installationId || ''), host = String(options.githubHost || 'github.com');
  if (!/^[1-9]\d*$/.test(id) || !/^[a-z0-9.-]+$/i.test(host) || host.includes('..')) return '';
  const origin = `https://${host}`, login = String(options.targetLogin || '');
  if (options.targetType === 'Organization' && login) return `${origin}/organizations/${encodeURIComponent(login)}/settings/installations/${id}`;
  if (options.targetType === 'User') return `${origin}/settings/installations/${id}`;
  return '';
}
function githubGapLink(label, href) {
  const link = element('a', label); link.href = href; link.target = '_blank'; link.rel = 'noopener'; return link;
}
function githubGapLinkOrPath(label, href, path) {
  const safe = githubGapSafeUrl(href);
  return safe ? githubGapLink(label, safe) : element('span', path, 'github-gap-path');
}
function githubGapRequirement(gap) {
  const text = gap.kind === 'permission'
    ? t('github_gaps.requirement_permission', { permission: permissionNames[gap.name] || gap.name, required: githubGapAccessText(gap.required), current: githubGapAccessText(gap.current) })
    : t('github_gaps.requirement_event', { event: eventNames[gap.name] || gap.name });
  const item = element('li', text), note = gap.kind === 'event' ? githubGapEventNote(gap.name) : '';
  if (note) item.append(element('span', note, 'github-gap-requirement-note'));
  return item;
}
function githubGapGuidance(gaps, options = {}) {
  const relevant = (gaps || []).filter(gap => ['permission', 'event'].includes(gap.kind));
  if (!relevant.length) return null;
  const permissions = relevant.filter(gap => gap.kind === 'permission'), events = relevant.filter(gap => gap.kind === 'event');
  const box = element('section', '', 'github-gap-guidance'); box.dataset.testid = 'github-gap-guidance';
  const impact = element('div', '', 'github-gap-impact');
  impact.append(element('strong', t('github_gaps.impact_title')), element('p', githubGapImpact(relevant, options.row)));
  const steps = element('ol', '', 'github-gap-steps'), appStep = element('li');
  const stepKey = permissions.length ? events.length ? 'github_gaps.step_app_mixed' : 'github_gaps.step_app_permissions' : 'github_gaps.step_app_events';
  const requirements = element('ul', '', 'github-gap-requirements');
  for (const gap of [...permissions, ...events]) requirements.append(githubGapRequirement(gap));
  appStep.append(element('p', t(stepKey)), requirements); steps.append(appStep);
  if (permissions.length) steps.append(element('li', t('github_gaps.step_install')));
  const recheck = element('li', t(options.recheck === 'check' ? 'github_gaps.step_recheck_check' : 'github_gaps.step_recheck_sync'));
  recheck.setAttribute('value', '3'); steps.append(recheck);
  const links = element('div', '', 'github-gap-links'); links.append(element('strong', t('github_gaps.links_title')));
  links.append(githubGapLinkOrPath(t('permissions.open_settings'), options.appPermissionsUrl, t('github_gaps.app_page_path')));
  if (permissions.length) {
    // An App can be installed by several owners; each of them has to approve what the App asks for.
    for (const target of options.installations || [options]) {
      const owner = target.targetLogin || '', label = owner ? t('github_gaps.open_installation_named', { owner }) : t('github_gaps.open_installation');
      const pathKey = target.targetType === 'Organization' ? 'github_gaps.installation_page_path_org' : target.targetType === 'User' ? 'github_gaps.installation_page_path_user' : 'github_gaps.installation_page_path_generic';
      links.append(githubGapLinkOrPath(label, githubGapInstallationUrl(target), t(pathKey, { owner: owner || t('github_gaps.installation_owner_unknown') })));
    }
  }
  box.append(impact, steps, links); return box;
}
