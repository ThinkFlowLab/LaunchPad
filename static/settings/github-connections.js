// Unified Global Settings -> GitHub connections view (#/settings/github).
// Combines bot accounts (GitHub Apps & Token accounts) and installation archives into one
// expandable Bot -> Organization -> Repository tree table so super administrators can see
// at a glance how many organizations and repositories each App covers and drill into details.

const githubConnectionsUiState = {
  expandedAccounts: new Set(),
  expandedOrgs: new Set(),
  query: '',
};

function ghColHeader(caption, className = '') {
  const cell = element('th', caption, className);
  cell.scope = 'col';
  return cell;
}

function ghCell(label, ...children) {
  const td = element('td', '');
  td.dataset.label = label;
  td.append(...children);
  return td;
}

function ghAccountScopeText(account) {
  if (account?.scope_owner_id) {
    return t('settings.github.scope_org', { owner: account.scope_owner_login || account.scope_owner_id });
  }
  return t('settings.github.scope_platform');
}

function ghCredentialSourceText(account) {
  const base = account.type === 'github_app'
    ? t('settings.github.source_github_app')
    : t('settings.github.source_token');
  return account.credentials_configured
    ? base
    : base + t('settings.github.source_revoked_suffix');
}

function ghOrgStatusBadge(org) {
  const status = org.status || 'pending_sync';
  if (status === 'token_access') return badge(t('settings.github.org_status_token'), 'neutral');
  const tone = status === 'active'
    ? 'success'
    : status === 'suspended'
      ? 'warning'
      : status === 'deleted'
        ? 'danger'
        : 'info';
  return badge(installationStatusName(status), tone);
}

function ghOrgTargetTypeText(type) {
  if (type === 'Organization') return t('settings.github.target_type_org');
  if (type === 'User') return t('settings.github.target_type_user');
  return type || t('settings.installations.scope_pending');
}

function ghOrgScopeText(org) {
  if (org.status === 'token_access') return t('settings.github.scope_token_repos');
  if (org.has_archive || org.repository_selection) return installationScopeName(org.repository_selection);
  return t('settings.installations.scope_pending');
}

function ghSplitGaps(org, account) {
  const gaps = org.access_gaps;
  if (gaps === null || gaps === undefined) return { unread: true, baseline: [], optional: [] };
  const isToken = account?.type === 'bot_account' || org.status === 'token_access';
  const relevant = isToken ? gaps.filter(g => g.kind !== 'account') : gaps;
  const baseline = [];
  const optional = [];
  for (const gap of relevant) {
    const feats = Array.isArray(gap.features) ? gap.features : [];
    const isBaseline = isToken
      || feats.length === 0
      || feats.includes('review')
      || feats.includes('development');
    if (isBaseline) baseline.push(gap);
    else optional.push(gap);
  }
  return { unread: false, baseline, optional };
}

function ghRenderGapDetails(org, account, gaps, baseline) {
  const box = element('div', '', 'gh-gap-details' + (baseline ? ' endpoint-warning' : ''));
  const guidance = githubGapGuidance(gaps, {
    appPermissionsUrl: account?.app_permissions_url, installationId: org.installation_id,
    targetType: org.target_type, targetLogin: org.target_login, githubHost: org.github_host, recheck: 'sync',
  });
  if (guidance) box.append(guidance);
  const other = gaps.filter(gap => !['permission', 'event'].includes(gap.kind));
  if (other.length) {
    const gapText = other.map(gapWhat).join(t('settings.installations.grant_separator'));
    const blocked = [...new Set(other.flatMap(gap => (gap.features || []).map(feature => translatedOr('permissions.feature.' + feature, featureNames[feature] || feature))))].join(t('settings.installations.grant_separator'));
    box.append(element('p', blocked ? t('settings.github.org_gaps_detail', { gaps: gapText, features: blocked }) : t('settings.github.org_gaps_detail_only', { gaps: gapText })));
  }
  return box;
}

function ghGapSummaryBadge(org, account) {
  if (org.status === 'deleted') return badge(t('settings.github.gaps_historical'), 'neutral');
  const split = ghSplitGaps(org, account);
  if (split.unread) {
    return badge(
      org.permissions_checked_at
        ? t('settings.github.gaps_events_unread')
        : t('settings.github.gaps_unread'),
      'neutral',
    );
  }
  if (split.baseline.length > 0) {
    return badge(t('settings.github.gaps_missing', { count: split.baseline.length }), 'warning');
  }
  if (split.optional.length > 0) {
    return badge(t('settings.github.gaps_baseline_ok'), 'success');
  }
  return badge(t('settings.github.gaps_ok'), 'success');
}

function ghApproverText(evidence) {
  if (!evidence?.approval) return t('settings.installations.approver_unknown');
  if (evidence.approval.status === 'unknown' || evidence.approval.label === '批准者未知') {
    return t('settings.installations.approver_unknown');
  }
  return evidence.approval.label || t('settings.installations.approver_unknown');
}

function ghInstallationDetailHref(org) {
  if (!org?.has_archive || !org.app_id || !org.installation_id) return null;
  return '#/settings/installations/' + [org.github_host || 'github.com', org.app_id, org.installation_id].map(encodeURIComponent).join('/');
}

function ghInstallationSyncEndpoint(org) {
  if (!org?.has_archive || !org.app_id || !org.installation_id) return null;
  return '/api/installations/archive/' + [org.github_host || 'github.com', org.app_id, org.installation_id].map(encodeURIComponent).join('/') + '/sync';
}

// Build a graceful fallback topology when an environment or mock only exposes /api/accounts (+ /api/installations/archive).
function fallbackGithubConnectionsTopology(registeredAccounts, archiveInstallations = []) {
  const list = Array.isArray(registeredAccounts) ? registeredAccounts : [];
  const archives = Array.isArray(archiveInstallations) ? archiveInstallations : [];
  const accountsById = new Map(list.map(a => [String(a.id), a]));
  const appsByAppId = new Map();
  for (const a of list) {
    if (a.type === 'github_app' && a.app_id) {
      const arr = appsByAppId.get(String(a.app_id)) || [];
      arr.push(a);
      appsByAppId.set(String(a.app_id), arr);
    }
  }
  const archivesByAccount = new Map();
  const unmatched = [];
  for (const item of archives) {
    const inst = item.installation || {};
    const targetId = item.target?.id ? String(item.target.id) : null;
    const direct = item.account_id ? accountsById.get(String(item.account_id)) : null;
    const owner = (direct && direct.type === 'github_app')
      ? direct
      : (appsByAppId.get(String(inst.app_id || '')) || []).find(a => a.scope_owner_id && targetId && String(a.scope_owner_id) === targetId)
        || (appsByAppId.get(String(inst.app_id || '')) || []).find(a => !a.scope_owner_id)
        || null;
    const normalized = {
      key: `${inst.github_host || 'github.com'}/${inst.app_id}/${inst.installation_id}`,
      kind: 'installation',
      has_archive: true,
      installation_id: String(inst.installation_id || ''),
      installation_ref: `${inst.github_host || 'github.com'}/${inst.app_id}/${inst.installation_id}`,
      github_host: inst.github_host || 'github.com',
      app_id: inst.app_id ? String(inst.app_id) : null,
      target_id: targetId,
      target_login: item.target?.login || null,
      target_type: item.target?.type || null,
      trusted: false,
      status: item.status || 'pending_sync',
      completeness: item.completeness || null,
      repository_selection: item.repository_selection || null,
      execution_blocked: Boolean(item.execution_blocked),
      last_success_at: item.last_success_at || null,
      error: item.error || null,
      permissions: item.permissions || {},
      events: item.events || [],
      projection_version: item.projection_version ?? null,
      scope_version: item.scope_version ?? null,
      permissions_version: item.permissions_version ?? null,
      evidence: item.evidence || null,
      access_gaps: null,
      permissions_checked_at: item.last_success_at || null,
      permissions_stale: false,
      repository_count: 0,
      total_repository_count: 0,
      registered_project_count: 0,
      enabled_project_count: 0,
      covered_registered_count: 0,
      repositories: [],
    };
    if (owner) {
      const arr = archivesByAccount.get(String(owner.id)) || [];
      arr.push(normalized);
      archivesByAccount.set(String(owner.id), arr);
    } else {
      unmatched.push(normalized);
    }
  }

  let totalOrgs = 0;
  let totalRepos = 0;
  let totalProjects = 0;
  const enriched = list.map(acct => {
    const orgs = [...(archivesByAccount.get(String(acct.id)) || [])];
    for (const seen of acct.installations || []) {
      const existing = orgs.find(o => o.installation_id && String(o.installation_id) === String(seen.installation_id));
      if (existing) {
        existing.repository_count = Number(seen.repositories) || existing.repository_count;
        existing.access_gaps = seen.access_gaps ?? existing.access_gaps;
        existing.permissions_checked_at = seen.permissions_checked_at ?? existing.permissions_checked_at;
        existing.permissions_stale = Boolean(seen.permissions_stale);
      } else {
        orgs.push({
          key: `inst:${acct.id}:${seen.installation_id}`,
          kind: 'installation',
          has_archive: false,
          installation_id: String(seen.installation_id),
          installation_ref: null,
          github_host: 'github.com',
          app_id: acct.app_id ? String(acct.app_id) : null,
          target_id: null,
          target_login: seen.owner_login || null,
          target_type: null,
          trusted: false,
          status: seen.installed ? 'active' : 'deleted',
          completeness: null,
          repository_selection: null,
          execution_blocked: !seen.installed,
          last_success_at: null,
          error: null,
          permissions: {},
          events: [],
          projection_version: null,
          scope_version: null,
          permissions_version: null,
          evidence: null,
          access_gaps: seen.access_gaps ?? null,
          permissions_checked_at: seen.permissions_checked_at || null,
          permissions_stale: Boolean(seen.permissions_stale),
          repository_count: Number(seen.repositories) || 0,
          total_repository_count: Number(seen.repositories) || 0,
          registered_project_count: 0,
          enabled_project_count: 0,
          covered_registered_count: 0,
          repositories: [],
        });
      }
    }
    const activeOrgs = orgs.filter(o => o.status !== 'deleted');
    const repoCount = orgs.reduce((sum, o) => sum + Number(o.repository_count || 0), 0);
    const projectCount = Number(acct.project_count || 0);
    totalOrgs += activeOrgs.length;
    totalRepos += repoCount;
    totalProjects += projectCount;
    return {
      ...acct,
      sync: { synced_at: null, error: null, repositories: null },
      organization_count: activeOrgs.length,
      total_organization_count: orgs.length,
      suspended_organization_count: orgs.filter(o => o.status === 'suspended').length,
      deleted_organization_count: orgs.filter(o => o.status === 'deleted').length,
      repository_count: repoCount,
      registered_project_count: projectCount,
      enabled_project_count: 0,
      covered_registered_count: 0,
      attention_count: acct.credentials_configured ? 0 : 1,
      organizations: orgs,
    };
  });

  return {
    contract_version: 1,
    summary: {
      accounts: enriched.length,
      github_apps: enriched.filter(a => a.type === 'github_app').length,
      bot_accounts: enriched.filter(a => a.type === 'bot_account').length,
      organizations: totalOrgs,
      mounted_organizations: totalOrgs,
      repositories: totalRepos,
      mounted_repositories: totalRepos,
      registered_projects: totalProjects,
      enabled_projects: 0,
      unmatched_installations: unmatched.length,
    },
    accounts: enriched,
    unmatched_installations: unmatched,
  };
}

function ghMatchesQuery(textValue, needle) {
  if (!needle) return true;
  return String(textValue || '').toLowerCase().includes(needle);
}

function ghFilterAccountEntry(account, needle) {
  if (!needle) return { matched: true, accountMatch: false, orgs: account.organizations || [] };
  const accountMatch = [
    account.name,
    account.app_id,
    account.app_slug,
    account.actor_login,
    account.scope_owner_login,
    account.scope_owner_id,
    account.id,
  ].some(v => ghMatchesQuery(v, needle));
  if (accountMatch) return { matched: true, accountMatch: true, orgs: account.organizations || [] };
  const matchedOrgs = [];
  for (const org of account.organizations || []) {
    const orgMatch = [org.target_login, org.target_id, org.installation_id, org.installation_ref].some(v => ghMatchesQuery(v, needle));
    const repos = (org.repositories || []).filter(repo => ghMatchesQuery(repo.full_name, needle) || ghMatchesQuery(repo.repository_id, needle));
    if (orgMatch) matchedOrgs.push({ ...org, _matchedRepos: null, _autoExpand: false });
    else if (repos.length) matchedOrgs.push({ ...org, repositories: repos, _matchedRepos: repos, _autoExpand: true });
  }
  return { matched: matchedOrgs.length > 0, accountMatch: false, orgs: matchedOrgs };
}

function ghFilterUnmatchedGroup(group, needle) {
  if (!needle) return { matched: true, orgs: group.organizations };
  if (ghMatchesQuery(group.app_id, needle)) return { matched: true, orgs: group.organizations };
  const matchedOrgs = [];
  for (const org of group.organizations) {
    const orgMatch = [org.target_login, org.target_id, org.installation_id, org.installation_ref].some(v => ghMatchesQuery(v, needle));
    const repos = (org.repositories || []).filter(repo => ghMatchesQuery(repo.full_name, needle) || ghMatchesQuery(repo.repository_id, needle));
    if (orgMatch) matchedOrgs.push({ ...org, _autoExpand: false });
    else if (repos.length) matchedOrgs.push({ ...org, repositories: repos, _autoExpand: true });
  }
  return { matched: matchedOrgs.length > 0, orgs: matchedOrgs };
}

function ghRenderRepoTable(org, account) {
  const repos = org.repositories || [];
  const box = element('div', '', 'gh-subsection');
  box.append(element('h4', t('settings.github.repos_heading', { count: repos.length }), 'gh-subhead'));
  if (!repos.length) {
    box.append(element('p', org.has_archive ? t('settings.installations.repos_empty') : t('settings.github.repos_empty_generic'), 'muted'));
    return box;
  }
  const captions = [
    t('settings.github.repo_col_name'),
    t('settings.github.repo_col_visibility'),
    t('settings.github.repo_col_project'),
    t('settings.github.repo_col_coverage'),
    t('settings.github.repo_col_synced'),
  ];
  const table = element('table', '', 'rule-table gh-repo-table');
  tableCaption(table, t('settings.github.repos_caption', {
    org: org.target_login || t('settings.installations.target_pending'),
    count: repos.length,
  }));
  const thead = document.createElement('thead');
  const headRow = element('tr', '');
  for (const cap of captions) headRow.append(ghColHeader(cap));
  thead.append(headRow);
  const tbody = document.createElement('tbody');
  table.append(thead, tbody);

  for (const repo of repos) {
    const tr = element('tr', '', 'gh-repo-row');
    tr.dataset.repositoryId = repo.repository_id;

    const nameCell = element('div', '', 'gh-repo-name-cell');
    if (repo.registered) {
      const linkNode = settingsLink('#/projects/' + encodeURIComponent(repo.repository_id) + '/basic', repo.full_name);
      linkNode.className = 'gh-repo-link';
      nameCell.append(linkNode);
    } else {
      nameCell.append(element('strong', repo.full_name, 'gh-repo-plain'));
    }
    if (repo.hidden) nameCell.append(' ', badge(t('settings.github.repo_hidden'), 'neutral'));

    const projectCell = element('div', '', 'gh-badge-stack');
    if (repo.registered) {
      projectCell.append(repo.enabled
        ? badge(t('settings.github.project_enabled'), 'success')
        : badge(t('settings.github.project_disabled'), 'warning'));
      if (account && !repo.bound_here && repo.bound_account_id) {
        projectCell.append(badge(t('settings.github.bound_elsewhere', {
          name: repo.bound_account_name || repo.bound_account_id,
        }), 'info'));
      }
    } else {
      projectCell.append(badge(t('settings.github.project_not_started'), 'neutral'));
    }

    const coverageBadge = repo.present
      ? badge(t('settings.github.coverage_present'), 'success')
      : repo.registered
        ? badge(t('settings.github.coverage_registered_only'), 'neutral')
        : badge(t('settings.github.coverage_removed'), 'warning');

    const syncCell = element('div', '', 'gh-repo-sync-cell');
    syncCell.append(element('span', repo.last_success_at ? timestamp(repo.last_success_at) : t('settings.installations.not_synced'), 'muted'));
    if (repo.registered) {
      const settingsAnchor = settingsLink('#/projects/' + encodeURIComponent(repo.repository_id) + '/basic', t('settings.github.open_project_settings'));
      syncCell.append(settingsAnchor);
    }

    tr.append(
      ghCell(captions[0], nameCell),
      ghCell(captions[1], repo.private ? t('settings.installations.private_yes') : t('settings.installations.private_no')),
      ghCell(captions[2], projectCell),
      ghCell(captions[3], coverageBadge),
      ghCell(captions[4], syncCell),
    );
    tbody.append(tr);
  }
  const wrap = element('div', '', 'rule-table-wrap');
  wrap.append(table);
  box.append(wrap);
  return box;
}

function ghRenderOrgArchiveFacts(org, account) {
  const box = element('div', '', 'gh-subsection gh-archive-panel');
  box.append(element('h4', t('settings.github.archive_heading'), 'gh-subhead'));
  const evidence = org.evidence || {};
  const granted = installationGrantText(org.permissions);
  const person = value => installationPerson(value, 'person_unknown');
  const rows = [
    [t('settings.installations.fact_account'), account
      ? (account.type === 'github_app'
        ? t('settings.installations.account_app', { name: account.name, app: account.app_id })
        : account.name)
      : t('settings.installations.account_unmatched')],
    [t('settings.installations.fact_source'), evidence.creation_event_id
      ? t('settings.installations.source_event')
      : t('settings.installations.source_missing')],
    [t('settings.installations.fact_target_id'), org.target_id || t('settings.installations.scope_pending')],
    [t('settings.installations.fact_target_type'), ghOrgTargetTypeText(org.target_type)],
    [t('settings.installations.fact_status'), installationStatusName(org.status)],
    [t('settings.installations.fact_scope'), installationScopeName(org.repository_selection)],
    [t('settings.installations.fact_completeness'), org.completeness ? installationCompletenessName(org.completeness) : t('settings.installations.scope_pending')],
    [t('settings.installations.fact_execution'), org.execution_blocked
      ? t('settings.installations.execution_blocked')
      : t('settings.installations.execution_allowed')],
    [t('settings.installations.fact_sender'), person(evidence.sender)],
    [t('settings.installations.fact_requester'), person(evidence.requester)],
    [t('settings.installations.fact_approver'), ghApproverText(evidence)],
    [t('settings.installations.fact_evidence'), evidence.history_missing
      ? t('settings.installations.evidence_missing')
      : t('settings.installations.evidence_kept')],
    [t('settings.installations.fact_last_sync'), org.last_success_at
      ? timestamp(org.last_success_at)
      : t('settings.installations.never_synced')],
  ];
  if (org.projection_version != null || org.scope_version != null || org.permissions_version != null) {
    rows.push([t('settings.installations.fact_versions'), t('settings.installations.versions_value', {
      projection: org.projection_version ?? 0,
      scope: org.scope_version ?? 0,
      permissions: org.permissions_version ?? 0,
    })]);
  }
  const gridFacts = facts(rows);
  gridFacts.classList.add('gh-archive-facts-grid');
  box.append(gridFacts, facts([[t('settings.installations.fact_granted'), granted || t('settings.installations.permissions_missing')]]));
  const split = ghSplitGaps(org, account);
  const shownGaps = [...split.baseline, ...split.optional];
  if (shownGaps.length) box.append(ghRenderGapDetails(org, account, shownGaps, split.baseline.length));
  if (!evidence.requester) box.append(note(t('settings.installations.requester_note')));
  if (org.error) box.append(element('p', t('settings.installations.sync_error', { message: org.error }), 'view-error'));
  return box;
}

function ghRenderOrgTable(account, orgs, options) {
  const { setBanner, reloadTopology } = options;
  const section = element('div', '', 'gh-subsection');
  section.append(element('h3', t('settings.github.orgs_heading', { count: orgs.length }), 'gh-subhead'));
  if (!orgs.length) {
    const emptyKey = account?.type === 'bot_account'
      ? 'settings.github.orgs_empty_token'
      : 'settings.github.orgs_empty_app';
    section.append(element('p', t(emptyKey), 'muted'));
    return section;
  }

  const captions = [
    t('settings.github.org_col_target'),
    t('settings.github.org_col_status'),
    t('settings.github.org_col_scope'),
    t('settings.github.org_col_repos'),
    t('settings.github.org_col_health'),
    t('settings.github.org_col_actions'),
  ];
  const table = element('table', '', 'rule-table gh-org-table');
  tableCaption(table, t('settings.github.orgs_caption', {
    account: account ? account.name : t('settings.github.unmatched_title'),
    count: orgs.length,
  }));
  const thead = document.createElement('thead');
  const headRow = element('tr', '');
  for (const cap of captions) headRow.append(ghColHeader(cap));
  thead.append(headRow);
  const tbody = document.createElement('tbody');
  table.append(thead, tbody);

  for (const org of orgs) {
    const orgStateKey = `${account ? account.id : 'unmatched'}::${org.key}`;
    const isExpanded = Boolean(org._autoExpand) || githubConnectionsUiState.expandedOrgs.has(orgStateKey);
    const tr = element('tr', '', 'gh-org-row' + (isExpanded ? ' is-expanded' : ''));
    tr.dataset.orgKey = orgStateKey;

    const detailTr = element('tr', '', 'gh-expand-row gh-org-expand-row');
    detailTr.hidden = !isExpanded;
    const detailTd = element('td', '', 'gh-expand-cell');
    detailTd.colSpan = 6;
    detailTr.append(detailTd);

    let drawerBuilt = false;
    const ensureDrawer = () => {
      if (drawerBuilt) return;
      drawerBuilt = true;
      const drawer = element('div', '', 'gh-drawer gh-org-drawer');
      drawer.append(ghRenderRepoTable(org, account));
      if (org.has_archive) {
        drawer.append(ghRenderOrgArchiveFacts(org, account));
      } else {
        const split = ghSplitGaps(org, account);
        const shownGaps = [...split.baseline, ...split.optional];
        if (shownGaps.length) drawer.append(ghRenderGapDetails(org, account, shownGaps, split.baseline.length));
      }
      detailTd.replaceChildren(drawer);
    };

    const toggleBtn = document.createElement('button');
    toggleBtn.type = 'button';
    toggleBtn.className = 'quiet gh-tree-toggle';
    toggleBtn.setAttribute('aria-expanded', String(isExpanded));
    toggleBtn.setAttribute('aria-label', t('settings.github.toggle_org', {
      name: org.target_login || t('settings.installations.target_pending'),
    }));
    const caret = element('span', '', 'gh-tree-caret');
    caret.setAttribute('aria-hidden', 'true');
    toggleBtn.append(caret);

    const setOrgExpanded = next => {
      if (next) {
        githubConnectionsUiState.expandedOrgs.add(orgStateKey);
        ensureDrawer();
      } else {
        githubConnectionsUiState.expandedOrgs.delete(orgStateKey);
      }
      tr.classList.toggle('is-expanded', next);
      detailTr.hidden = !next;
      toggleBtn.setAttribute('aria-expanded', String(next));
    };
    toggleBtn.addEventListener('click', event => {
      event.stopPropagation();
      setOrgExpanded(detailTr.hidden);
    });
    tr.addEventListener('click', event => {
      if (event.target.closest('a,button,input,select,summary,details')) return;
      setOrgExpanded(detailTr.hidden);
    });

    // Col 1: Organization / Target
    const targetWrap = element('div', '', 'gh-tree-main');
    const targetCopy = element('div', '', 'gh-tree-copy');
    const titleLine = element('div', '', 'gh-title-line');
    const targetName = org.target_login || t('settings.installations.target_pending');
    const nameEl = element('strong', targetName, 'gh-org-name');
    nameEl.title = targetName;
    titleLine.append(nameEl);
    if (org.target_type) titleLine.append(badge(ghOrgTargetTypeText(org.target_type), 'neutral'));
    if (org.trusted) titleLine.append(badge(t('settings.github.badge_trusted_org'), 'info'));
    const subParts = [];
    if (org.installation_id) subParts.push(t('settings.github.installation_id_short', { id: org.installation_id }));
    else if (org.status === 'token_access') subParts.push(t('settings.github.token_owner_sub'));
    if (org.target_id) subParts.push(`ID ${org.target_id}`);
    targetCopy.append(titleLine);
    if (subParts.length) targetCopy.append(element('p', subParts.join(' · '), 'muted gh-subline'));
    targetWrap.append(toggleBtn, targetCopy);

    // Col 2: Installation status
    const statusStack = element('div', '', 'gh-badge-stack');
    statusStack.append(ghOrgStatusBadge(org));
    if (org.execution_blocked && org.status !== 'deleted') {
      statusStack.append(badge(t('settings.github.badge_blocked'), 'danger'));
    }

    // Col 3: Scope
    const scopeEl = element('span', ghOrgScopeText(org));

    // Col 4: Repository counts
    const repoMetric = element('div', '', 'gh-metric-cell');
    repoMetric.append(element('strong', t('settings.github.count_repos', { count: Number(org.repository_count || 0) })));
    const repoSub = [];
    const enabledCount = Number(org.enabled_project_count || 0);
    const regCount = Number(org.registered_project_count || 0);
    const coveredReg = Number(org.covered_registered_count || 0);
    if (regCount > 0) {
      repoSub.push(enabledCount === regCount
        ? t('settings.github.metric_enabled', { count: enabledCount })
        : t('settings.github.metric_reg_enabled', { registered: regCount, enabled: enabledCount }));
    } else if (coveredReg > 0) {
      repoSub.push(t('settings.github.metric_covered_projects', { count: coveredReg }));
    }
    const historicalRepos = Math.max(0, Number(org.total_repository_count || 0) - Number(org.repository_count || 0));
    if (historicalRepos > 0) repoSub.push(t('settings.github.metric_removed_repos', { count: historicalRepos }));
    if (repoSub.length) repoMetric.append(element('span', repoSub.join(' · '), 'muted gh-metric-sub'));

    // Col 5: Permissions & sync freshness
    const healthCell = element('div', '', 'gh-health-cell');
    healthCell.append(ghGapSummaryBadge(org, account));
    const orgGapSplit = ghSplitGaps(org, account);
    if (!orgGapSplit.unread && !orgGapSplit.baseline.length && orgGapSplit.optional.length > 0 && org.status !== 'deleted') {
      healthCell.append(element('span', t('settings.github.gaps_optional_note', { count: orgGapSplit.optional.length }), 'muted gh-metric-sub'));
    }
    const syncText = org.last_success_at ? timestamp(org.last_success_at) : t('settings.installations.never_synced');
    const syncLine = org.completeness
      ? `${syncText} · ${installationCompletenessName(org.completeness)}`
      : syncText;
    healthCell.append(element('span', syncLine, 'muted gh-metric-sub'));
    if (org.error) healthCell.append(element('span', t('settings.installations.sync_error', { message: org.error }), 'view-error gh-inline-error'));

    // Col 6: Actions
    const actions = element('div', '', 'actions gh-row-actions');
    const syncEndpoint = ghInstallationSyncEndpoint(org);
    if (syncEndpoint && account?.credentials_configured) {
      const resyncBtn = button(t('settings.installations.resync'), async event => {
        event.stopPropagation();
        resyncBtn.disabled = true;
        try {
          await api(syncEndpoint, 'POST', {});
          setBanner(t('settings.installations.resync_queued'), false);
          await reloadTopology();
        } catch (err) {
          setBanner(t('settings.installations.resync_failed', { message: installationErrorText(err) }), true);
          resyncBtn.disabled = false;
        }
      }, 'quiet');
      actions.append(resyncBtn);
    }
    const detailHref = ghInstallationDetailHref(org);
    if (detailHref) {
      actions.append(settingsLink(detailHref, t('settings.installations.view_detail')));
    }

    tr.append(
      ghCell(captions[0], targetWrap),
      ghCell(captions[1], statusStack),
      ghCell(captions[2], scopeEl),
      ghCell(captions[3], repoMetric),
      ghCell(captions[4], healthCell),
      ghCell(captions[5], actions),
    );
    if (isExpanded) ensureDrawer();
    tbody.append(tr, detailTr);
  }

  const wrap = element('div', '', 'rule-table-wrap');
  wrap.append(table);
  section.append(wrap);
  return section;
}

function ghRenderAccountDrawer(account, orgs, options) {
  const drawer = element('div', '', 'gh-drawer gh-account-drawer');
  const metaFacts = [
    [t('settings.github.meta_credential_source'), ghCredentialSourceText(account)],
    [t('settings.github.meta_scope'), account.scope_owner_id
      ? t('settings.github.scope_org_detail', {
        owner: account.scope_owner_login || account.scope_owner_id,
        id: account.scope_owner_id,
      })
      : t('settings.github.scope_platform_detail')],
  ];
  const mentionIdentity = account.app_slug
    ? `@${account.app_slug} / @${account.app_slug}[bot]`
    : account.actor_login
      ? `@${account.actor_login}`
      : null;
  if (mentionIdentity) metaFacts.push([t('settings.github.meta_mention'), mentionIdentity]);
  const endpoints = account.endpoints || [];
  if (endpoints.length) {
    metaFacts.push([
      t('settings.github.meta_webhooks'),
      endpoints.map(ep => `${ep.webhook_path}${ep.secret_configured === false ? ` (${t('settings.github.secret_missing')})` : ''}`).join(' , '),
    ]);
  }
  metaFacts.push([
    t('settings.github.meta_last_sync'),
    account.sync?.synced_at ? timestamp(account.sync.synced_at) : t('settings.installations.never_synced'),
  ]);
  if (account.created_by_name) metaFacts.push([t('settings.github.meta_created_by'), account.created_by_name]);

  const metaBox = element('div', '', 'gh-account-meta');
  metaBox.append(facts(metaFacts));
  if (account.sync?.error) {
    metaBox.append(element('p', t('settings.installations.sync_error', { message: account.sync.error }), 'view-error'));
  }
  if (account.type === 'github_app') {
    if (account.credentials_configured) {
      if (typeof appPermissionCheck === 'function') metaBox.append(appPermissionCheck(account));
    } else {
      metaBox.append(note(t('settings.installations.credential_revoked_list')));
    }
  }
  drawer.append(metaBox, ghRenderOrgTable(account, orgs, options));
  return drawer;
}

function ghRenderSummaryStrip(topology, onboarding) {
  const s = topology.summary || {};
  const strip = element('div', '', 'gh-summary-grid');
  strip.dataset.testid = 'github-connections-summary';

  const makeStat = (label, value, sub, tone = '') => {
    const item = element('div', '', 'gh-stat' + (tone ? ' gh-stat-' + tone : ''));
    item.append(
      element('span', label, 'gh-stat-label'),
      element('strong', String(value), 'gh-stat-value'),
    );
    if (sub) item.append(element('span', sub, 'gh-stat-sub muted'));
    return item;
  };

  const appsCount = Number(s.github_apps ?? 0);
  const tokensCount = Number(s.bot_accounts ?? 0);
  const unmatchedCount = Number(s.unmatched_installations ?? 0);
  const onboardingApp = onboarding?.app || null;
  const publicOrigin = onboarding?.public_address?.origin || '';
  const webhookMismatch = Boolean(onboardingApp?.webhook_url && publicOrigin && !onboardingApp.webhook_url.startsWith(publicOrigin + '/'));
  const onboardingAccount = onboardingApp
    ? (topology.accounts || []).find(a => a.id === onboardingApp.account_id)
    : null;

  strip.append(
    makeStat(
      t('settings.github.stat_bots'),
      Number(s.accounts ?? (topology.accounts || []).length),
      t('settings.github.stat_bots_sub', { apps: appsCount, tokens: tokensCount }),
    ),
    makeStat(
      t('settings.github.stat_orgs'),
      Number(s.organizations ?? 0),
      unmatchedCount > 0
        ? t('settings.github.stat_orgs_unmatched', { count: unmatchedCount })
        : t('settings.github.stat_orgs_sub'),
      unmatchedCount > 0 ? 'warning' : '',
    ),
    makeStat(
      t('settings.github.stat_repos'),
      Number(s.repositories ?? 0),
      t('settings.github.stat_repos_sub', {
        registered: Number(s.registered_projects ?? 0),
        enabled: Number(s.enabled_projects ?? 0),
      }),
    ),
    makeStat(
      t('settings.github.stat_default_app'),
      onboardingAccount?.name || onboardingApp?.slug || t('settings.github.stat_default_unset'),
      webhookMismatch
        ? t('settings.github.stat_webhook_mismatch')
        : onboardingApp
          ? t('settings.github.stat_default_ready', { app: onboardingApp.app_id })
          : t('settings.github.stat_default_hint'),
      webhookMismatch ? 'warning' : '',
    ),
  );
  return strip;
}

function githubConnectionsCard(view, reloadAll) {
  const section = settingsCard(t('settings.github.connections_title'), 'h2');
  section.dataset.testid = 'github-connections-card';
  const body = element('div', '', 'gh-connections-body');
  section.append(body);

  let bannerText = '';
  let bannerError = false;

  const setBanner = (textValue, failed = false) => {
    bannerText = textValue;
    bannerError = failed;
    const node = body.querySelector('.gh-status-banner');
    if (node) {
      node.className = 'gh-status-banner ' + (failed ? 'view-error' : 'view-success');
      node.hidden = !textValue;
      announceSave(node, textValue, failed);
    }
  };

  const render = () => {
    const topology = view.topology;
    const allAccounts = topology.accounts || [];
    const unmatchedList = topology.unmatched_installations || [];

    // Group unmatched archive installations by app_id so orphan records stay structured like any other App.
    const unmatchedGroupsMap = new Map();
    for (const inst of unmatchedList) {
      const appId = String(inst.app_id || 'unknown');
      const existing = unmatchedGroupsMap.get(appId) || { key: `unmatched:${appId}`, app_id: appId, organizations: [] };
      existing.organizations.push(inst);
      unmatchedGroupsMap.set(appId, existing);
    }
    const unmatchedGroups = [...unmatchedGroupsMap.values()];

    const needle = githubConnectionsUiState.query.trim().toLowerCase();
    const filteredAccounts = allAccounts
      .map(account => ({ account, filter: ghFilterAccountEntry(account, needle) }))
      .filter(entry => entry.filter.matched);
    const filteredUnmatched = unmatchedGroups
      .map(group => ({ group, filter: ghFilterUnmatchedGroup(group, needle) }))
      .filter(entry => entry.filter.matched);

    const allRowKeys = [
      ...filteredAccounts.map(e => `acct:${e.account.id}`),
      ...filteredUnmatched.map(e => e.group.key),
    ];
    const allExpanded = allRowKeys.length > 0 && allRowKeys.every(k => githubConnectionsUiState.expandedAccounts.has(k));

    // Header bar: intro + search + Expand/Collapse all + Sync all + Add account
    const head = element('div', '', 'gh-toolbar');
    const search = document.createElement('input');
    search.type = 'search';
    search.className = 'gh-search';
    search.value = githubConnectionsUiState.query;
    search.autocomplete = 'off';
    search.placeholder = t('settings.github.search_placeholder');
    search.setAttribute('aria-label', t('settings.github.search_placeholder'));
    search.addEventListener('input', () => {
      githubConnectionsUiState.query = search.value;
      renderTableOnly();
    });

    const toolbarActions = element('div', '', 'actions gh-toolbar-actions');
    const toggleAllBtn = button(
      allExpanded ? t('settings.github.collapse_all') : t('settings.github.expand_all'),
      () => {
        const currentKeys = [
          ...allAccounts.map(a => `acct:${a.id}`),
          ...unmatchedGroups.map(g => g.key),
        ];
        const currentlyAllOpen = currentKeys.length > 0 && currentKeys.every(k => githubConnectionsUiState.expandedAccounts.has(k));
        if (currentlyAllOpen) {
          githubConnectionsUiState.expandedAccounts.clear();
          githubConnectionsUiState.expandedOrgs.clear();
        } else {
          for (const acct of allAccounts) {
            githubConnectionsUiState.expandedAccounts.add(`acct:${acct.id}`);
            for (const org of acct.organizations || []) {
              githubConnectionsUiState.expandedOrgs.add(`${acct.id}::${org.key}`);
            }
          }
          for (const group of unmatchedGroups) {
            githubConnectionsUiState.expandedAccounts.add(group.key);
            for (const org of group.organizations) {
              githubConnectionsUiState.expandedOrgs.add(`unmatched::${org.key}`);
            }
          }
        }
        renderTableOnly();
      },
      'quiet',
    );
    toggleAllBtn.dataset.testid = 'github-toggle-all';
    toggleAllBtn.disabled = !allAccounts.length && !unmatchedGroups.length;

    const syncAllBtn = button(t('settings.github.sync_all'), async () => {
      syncAllBtn.disabled = true;
      setBanner('', false);
      try {
        await api('/api/installations/sync', 'POST', {});
        if (typeof forgetConsoleGaps === 'function') forgetConsoleGaps();
        if (typeof syncConsoleShell === 'function') syncConsoleShell(projectRoute());
        await reloadAll(t('settings.github.sync_all_done'), false);
      } catch (err) {
        setBanner(t('settings.github.sync_failed', { message: installationErrorText(err) }), true);
        syncAllBtn.disabled = false;
      }
    }, 'quiet');
    syncAllBtn.dataset.testid = 'github-sync-all';

    const addBtn = button(t('settings.github.add_account'), () => openEditor('accounts'), '');
    addBtn.dataset.testid = 'github-add-account';

    toolbarActions.append(toggleAllBtn, syncAllBtn, addBtn);
    head.append(search, toolbarActions);

    const banner = element('p', bannerText, 'gh-status-banner ' + (bannerError ? 'view-error' : 'view-success'));
    banner.hidden = !bannerText;
    banner.setAttribute('role', bannerError ? 'alert' : 'status');

    const tableHost = element('div', '', 'gh-table-host');

    const renderTableOnly = () => {
      const q = githubConnectionsUiState.query.trim().toLowerCase();
      const visAccounts = allAccounts
        .map(account => ({ account, filter: ghFilterAccountEntry(account, q) }))
        .filter(entry => entry.filter.matched);
      const visUnmatched = unmatchedGroups
        .map(group => ({ group, filter: ghFilterUnmatchedGroup(group, q) }))
        .filter(entry => entry.filter.matched);

      const keys = [
        ...visAccounts.map(e => `acct:${e.account.id}`),
        ...visUnmatched.map(e => e.group.key),
      ];
      const everyOpen = keys.length > 0 && keys.every(k => githubConnectionsUiState.expandedAccounts.has(k));
      toggleAllBtn.textContent = everyOpen ? t('settings.github.collapse_all') : t('settings.github.expand_all');
      toggleAllBtn.disabled = !keys.length;

      if (!allAccounts.length && !unmatchedGroups.length) {
        tableHost.replaceChildren(element('p', t('settings.github.empty_accounts'), 'muted'));
        return;
      }
      if (!visAccounts.length && !visUnmatched.length) {
        tableHost.replaceChildren(element('p', t('settings.github.search_empty'), 'muted'));
        return;
      }

      const captions = [
        t('settings.github.col_bot'),
        t('settings.github.col_scope'),
        t('settings.github.col_orgs'),
        t('settings.github.col_repos'),
        t('settings.github.col_status'),
        t('settings.github.col_actions'),
      ];
      const table = element('table', '', 'rule-table gh-tree-table');
      tableCaption(table, t('settings.github.table_caption'));
      const thead = document.createElement('thead');
      const headRow = element('tr', '');
      const colClasses = ['gh-col-bot', 'gh-col-scope', 'gh-col-orgs', 'gh-col-repos', 'gh-col-status', 'gh-col-actions'];
      captions.forEach((cap, idx) => headRow.append(ghColHeader(cap, colClasses[idx])));
      thead.append(headRow);
      const tbody = document.createElement('tbody');
      table.append(thead, tbody);

      const onboardingApp = view.onboarding?.app || null;
      const publicOrigin = view.onboarding?.public_address?.origin || '';

      for (const { account, filter } of visAccounts) {
        const acctKey = `acct:${account.id}`;
        const autoExpand = Boolean(q && !filter.accountMatch);
        const isExpanded = autoExpand || githubConnectionsUiState.expandedAccounts.has(acctKey);

        const tr = element('tr', '', 'gh-account-row' + (isExpanded ? ' is-expanded' : ''));
        tr.dataset.accountId = account.id;

        const detailTr = element('tr', '', 'gh-expand-row gh-account-expand-row');
        detailTr.hidden = !isExpanded;
        const detailTd = element('td', '', 'gh-expand-cell');
        detailTd.colSpan = 6;
        detailTr.append(detailTd);

        let drawerBuilt = false;
        const ensureDrawer = () => {
          if (drawerBuilt) return;
          drawerBuilt = true;
          detailTd.replaceChildren(ghRenderAccountDrawer(account, filter.orgs, {
            setBanner,
            reloadTopology: () => reloadAll('', false),
          }));
        };

        const toggleBtn = document.createElement('button');
        toggleBtn.type = 'button';
        toggleBtn.className = 'quiet gh-tree-toggle';
        toggleBtn.setAttribute('aria-expanded', String(isExpanded));
        toggleBtn.setAttribute('aria-label', t('settings.github.toggle_account', { name: account.name }));
        const caret = element('span', '', 'gh-tree-caret');
        caret.setAttribute('aria-hidden', 'true');
        toggleBtn.append(caret);

        const setExpanded = next => {
          if (next) {
            githubConnectionsUiState.expandedAccounts.add(acctKey);
            ensureDrawer();
          } else {
            githubConnectionsUiState.expandedAccounts.delete(acctKey);
          }
          tr.classList.toggle('is-expanded', next);
          detailTr.hidden = !next;
          toggleBtn.setAttribute('aria-expanded', String(next));
          const allNow = keys.length > 0 && keys.every(k => githubConnectionsUiState.expandedAccounts.has(k));
          toggleAllBtn.textContent = allNow ? t('settings.github.collapse_all') : t('settings.github.expand_all');
        };
        toggleBtn.addEventListener('click', event => {
          event.stopPropagation();
          setExpanded(detailTr.hidden);
        });
        tr.addEventListener('click', event => {
          if (event.target.closest('a,button,input,select,summary,details')) return;
          setExpanded(detailTr.hidden);
        });

        // Col 1: Bot / App name + type/id + default onboarding pill
        const botWrap = element('div', '', 'gh-tree-main');
        const botCopy = element('div', '', 'gh-tree-copy');
        const nameEl = element('strong', account.name, 'gh-account-name');
        nameEl.title = account.name;
        const subText = account.type === 'github_app'
          ? t('settings.github.sub_github_app', { app: account.app_id || '—' }) + (account.app_slug ? ` · @${account.app_slug}` : '')
          : t('settings.github.sub_token_account') + (account.actor_login ? ` · @${account.actor_login}` : '');
        const subEl = element('p', subText, 'muted gh-subline');
        subEl.title = subText;
        botCopy.append(nameEl, subEl);
        const isDefaultOnboarding = Boolean(onboardingApp && onboardingApp.account_id === account.id);
        const isGithubLogin = Boolean(account.used_for_github_login);
        const webhookMismatch = isDefaultOnboarding && Boolean(onboardingApp.webhook_url && publicOrigin && !onboardingApp.webhook_url.startsWith(publicOrigin + '/'));
        if (isDefaultOnboarding || isGithubLogin || webhookMismatch) {
          const flags = element('div', '', 'gh-inline-flags');
          if (isDefaultOnboarding) flags.append(badge(t('settings.github.badge_onboarding_default'), 'info'));
          if (isGithubLogin) flags.append(badge(t('settings.github.badge_github_login'), 'info'));
          if (webhookMismatch) flags.append(badge(t('settings.github.badge_webhook_mismatch'), 'warning'));
          botCopy.append(flags);
        }
        botWrap.append(toggleBtn, botCopy);

        // Col 2: Scope
        const scopeBadge = badge(ghAccountScopeText(account), account.scope_owner_id ? 'info' : 'neutral');

        // Col 3: Mounted organizations count
        const orgMetric = element('div', '', 'gh-metric-cell');
        const orgCount = Number(account.organization_count || 0);
        orgMetric.append(element('strong', t('settings.github.count_orgs', { count: orgCount })));
        const orgNotes = [];
        if (Number(account.suspended_organization_count || 0) > 0) {
          orgNotes.push(t('settings.github.metric_suspended_orgs', { count: account.suspended_organization_count }));
        }
        if (Number(account.deleted_organization_count || 0) > 0) {
          orgNotes.push(t('settings.github.metric_deleted_orgs', { count: account.deleted_organization_count }));
        }
        if (orgNotes.length) orgMetric.append(element('span', orgNotes.join(' · '), 'muted gh-metric-sub'));

        // Col 4: Mounted repositories count
        const repoMetric = element('div', '', 'gh-metric-cell');
        const repoCount = Number(account.repository_count || 0);
        repoMetric.append(element('strong', t('settings.github.count_repos', { count: repoCount })));
        const regProjects = Number(account.registered_project_count ?? account.project_count ?? 0);
        const enabledProjects = Number(account.enabled_project_count ?? 0);
        const coveredRegistered = Number(account.covered_registered_count ?? 0);
        let repoSubText = '';
        if (regProjects > 0) {
          repoSubText = enabledProjects === regProjects
            ? t('settings.github.metric_enabled', { count: enabledProjects })
            : t('settings.github.metric_reg_enabled', { registered: regProjects, enabled: enabledProjects });
        } else if (coveredRegistered > 0) {
          repoSubText = t('settings.github.metric_covered_projects', { count: coveredRegistered });
        } else if (repoCount > 0) {
          repoSubText = t('settings.github.metric_none_started');
        }
        if (repoSubText) repoMetric.append(element('span', repoSubText, 'muted gh-metric-sub'));

        // Col 5: Connection health status
        const statusStack = element('div', '', 'gh-badge-stack');
        statusStack.append(account.credentials_configured
          ? badge(t('settings.github.cred_configured'), 'success')
          : badge(t('settings.github.cred_revoked'), 'warning'));
        if (account.sync?.error) {
          statusStack.append(badge(t('settings.github.status_sync_error'), 'danger'));
        } else if ((account.organizations || []).some(o => o.status !== 'deleted' && (o.execution_blocked || o.status === 'suspended'))) {
          statusStack.append(badge(t('settings.github.status_org_blocked'), 'danger'));
        } else if ((account.organizations || []).some(o => o.status !== 'deleted' && ghSplitGaps(o, account).baseline.length > 0)) {
          statusStack.append(badge(t('settings.github.status_has_gaps'), 'warning'));
        }

        // Col 6: Row actions
        const actions = element('div', '', 'actions gh-row-actions');
        if (account.credentials_configured) {
          const syncBtn = button(t('settings.github.action_sync'), async event => {
            event.stopPropagation();
            syncBtn.disabled = true;
            setBanner('', false);
            try {
              await api('/api/accounts/' + encodeURIComponent(account.id) + '/sync', 'POST', {});
              if (typeof forgetConsoleGaps === 'function') forgetConsoleGaps();
              await reloadAll(t('settings.github.sync_account_done', { name: account.name }), false);
            } catch (err) {
              setBanner(t('settings.github.sync_failed', { message: installationErrorText(err) }), true);
              syncBtn.disabled = false;
            }
          }, 'quiet');
          actions.append(syncBtn);
        }
        actions.append(
          settingsLink('#/settings/accounts/' + encodeURIComponent(account.id), t('settings.github.action_detail')),
          button(t('settings.github.action_delete'), event => {
            event.stopPropagation();
            deleteAccount(account).catch(error);
          }, 'quiet destructive'),
        );

        tr.append(
          ghCell(captions[0], botWrap),
          ghCell(captions[1], scopeBadge),
          ghCell(captions[2], orgMetric),
          ghCell(captions[3], repoMetric),
          ghCell(captions[4], statusStack),
          ghCell(captions[5], actions),
        );
        if (isExpanded) ensureDrawer();
        tbody.append(tr, detailTr);
      }

      // Unmatched / Orphan installation archive groups (App deleted or unregistered, archive kept as evidence).
      for (const { group, filter } of visUnmatched) {
        const isExpanded = Boolean(q) || githubConnectionsUiState.expandedAccounts.has(group.key);
        const tr = element('tr', '', 'gh-account-row gh-unmatched-row' + (isExpanded ? ' is-expanded' : ''));
        tr.dataset.unmatchedAppId = group.app_id;

        const detailTr = element('tr', '', 'gh-expand-row gh-account-expand-row');
        detailTr.hidden = !isExpanded;
        const detailTd = element('td', '', 'gh-expand-cell');
        detailTd.colSpan = 6;
        detailTr.append(detailTd);

        let drawerBuilt = false;
        const ensureDrawer = () => {
          if (drawerBuilt) return;
          drawerBuilt = true;
          const drawer = element('div', '', 'gh-drawer gh-account-drawer gh-unmatched-drawer');
          drawer.append(
            note(t('settings.installations.account_unmatched')),
            ghRenderOrgTable(null, filter.orgs, { setBanner, reloadTopology: () => reloadAll('', false) }),
          );
          detailTd.replaceChildren(drawer);
        };

        const toggleBtn = document.createElement('button');
        toggleBtn.type = 'button';
        toggleBtn.className = 'quiet gh-tree-toggle';
        toggleBtn.setAttribute('aria-expanded', String(isExpanded));
        toggleBtn.setAttribute('aria-label', t('settings.github.toggle_unmatched', { app: group.app_id }));
        const caret = element('span', '', 'gh-tree-caret');
        caret.setAttribute('aria-hidden', 'true');
        toggleBtn.append(caret);

        const setExpanded = next => {
          if (next) {
            githubConnectionsUiState.expandedAccounts.add(group.key);
            ensureDrawer();
          } else {
            githubConnectionsUiState.expandedAccounts.delete(group.key);
          }
          tr.classList.toggle('is-expanded', next);
          detailTr.hidden = !next;
          toggleBtn.setAttribute('aria-expanded', String(next));
        };
        toggleBtn.addEventListener('click', event => {
          event.stopPropagation();
          setExpanded(detailTr.hidden);
        });
        tr.addEventListener('click', event => {
          if (event.target.closest('a,button,input,select,summary,details')) return;
          setExpanded(detailTr.hidden);
        });

        const botWrap = element('div', '', 'gh-tree-main');
        const botCopy = element('div', '', 'gh-tree-copy');
        const labelText = t('settings.github.unmatched_row_title', { app: group.app_id });
        const nameEl = element('strong', labelText, 'gh-account-name');
        nameEl.title = labelText;
        botCopy.append(nameEl, element('p', t('settings.installations.account_unmatched'), 'muted gh-subline'));
        botWrap.append(toggleBtn, botCopy);

        const repoSum = group.organizations.reduce((sum, o) => sum + Number(o.repository_count || 0), 0);
        tr.append(
          ghCell(captions[0], botWrap),
          ghCell(captions[1], badge(t('settings.github.scope_unmatched'), 'warning')),
          ghCell(captions[2], element('strong', t('settings.github.count_orgs', { count: group.organizations.length }))),
          ghCell(captions[3], element('strong', t('settings.github.count_repos', { count: repoSum }))),
          ghCell(captions[4], badge(t('settings.github.status_unmatched'), 'warning')),
          ghCell(captions[5], element('span', '—', 'muted')),
        );
        if (isExpanded) ensureDrawer();
        tbody.append(tr, detailTr);
      }

      const wrap = element('div', '', 'rule-table-wrap');
      wrap.append(table);
      tableHost.replaceChildren(wrap);
    };

    body.replaceChildren(
      note(t('settings.github.connections_intro')),
      ghRenderSummaryStrip(topology, view.onboarding),
      head,
      banner,
      tableHost,
    );
    renderTableOnly();
  };

  render();
  return { section, render, setBanner };
}

// GitHub login, edited with the wizard's own form (static/onboarding/login-form.js) so the two never write it differently.
// The connections tab is super administrators' only; the server checks the same on every write.
function githubLoginSettingsBody(view, redraw) {
  const login = view.onboarding?.github_login;
  if (!login) return [note(t('settings.github.login_unavailable'))];
  if (typeof githubLoginForm !== 'function') return [note(t('settings.github.login_form_missing'))];
  return [githubLoginForm(login, view.onboarding.app, {
    context: 'settings',
    onSaved: (next, _payload, message) => { view.onboarding.github_login = next; redraw(message); },
    onChanged: next => { view.onboarding.github_login = next; },
  })];
}

async function renderGithubConnectionsPage(request) {
  let onboarding, topology, limits;
  const loadData = async () => {
    const [onb, conn, lim] = await Promise.all([
      api('/api/onboarding').catch(err => (err && err.status === 404 ? { app: null, public_address: null } : Promise.reject(err))),
      api('/api/github/connections').catch(async err => {
        // Graceful fallback for unit-test harnesses that mock /api/accounts or /api/installations/archive without /api/github/connections.
        if (err && err.status && err.status !== 404) throw err;
        const [accRes, archRes] = await Promise.all([
          api('/api/accounts').catch(accErr => (accErr && accErr.status === 404 ? { accounts: [] } : Promise.reject(accErr))),
          api('/api/installations/archive').catch(() => ({ installations: [] })),
        ]);
        return fallbackGithubConnectionsTopology(accRes.accounts || [], archRes.installations || []);
      }),
      api('/api/github/rate-limits').catch(() => null),
    ]);
    return { onboarding: onb, topology: conn, limits: lim };
  };
  ({ onboarding, topology, limits } = await loadData());
  const view = settingsView = {
    request,
    onboarding,
    accounts: topology.accounts || [],
    topology,
    models: [],
    limits,
  };
  if (typeof accounts !== 'undefined' && Array.isArray(view.accounts)) {
    accounts = view.accounts;
  }

  let connectionsWidget = null;
  let onboardingCard = null;
  let loginCard = null;
  let pacingCard = null;
  let rateLimitsCard = null;

  const reloadAll = async (noticeText = '', failed = false) => {
    const fresh = await loadData();
    if (request !== renderVersion) return;
    view.onboarding = fresh.onboarding;
    view.topology = fresh.topology;
    view.accounts = fresh.topology.accounts || [];
    view.limits = fresh.limits;
    if (typeof accounts !== 'undefined') accounts = view.accounts;
    connectionsWidget.render();
    if (noticeText) connectionsWidget.setBanner(noticeText, failed);
    onboardingCard.redraw('');
    loginCard.redraw('');
    pacingCard.redraw('');
    rateLimitsCard.redraw('');
  };

  connectionsWidget = githubConnectionsCard(view, reloadAll);
  onboardingCard = liveCard(t('settings.github.onboarding_app_title'), redraw => appBody(view, msg => {
    redraw(msg);
    connectionsWidget.render();
  }), 'h2');
  loginCard = liveCard(t('settings.github.login_title'), redraw => githubLoginSettingsBody(view, redraw), 'h2');
  loginCard.section.dataset.testid = 'settings-github-login';
  pacingCard = liveCard(t('settings.github.pacing_title'), redraw => pacingStatusBody(view, redraw, () => {
    if (rateLimitsCard) rateLimitsCard.redraw('');
  }), 'h2');
  rateLimitsCard = liveCard(t('settings.github.rate_limits_title'), redraw => rateLimitBody(view, redraw, () => {
    if (pacingCard) pacingCard.redraw('');
  }), 'h2');

  return [connectionsWidget.section, onboardingCard.section, loginCard.section, pacingCard.section, rateLimitsCard.section];
}
