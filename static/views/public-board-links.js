// Addresses on the public board of a project, or the console page that stands in for it while there is none.
function normalizePublicBoardUrl(rawUrl) {
  const text = typeof rawUrl === 'string' ? rawUrl.trim() : '';
  if (!text) return null;
  try {
    const parsed = new URL(text);
    if (!['https:', 'http:'].includes(parsed.protocol)) return null;
    parsed.hash = '';
    return parsed.href;
  } catch {
    return null;
  }
}

function publicBoardTabUrl(boardUrl, tab = 'overview') {
  const base = normalizePublicBoardUrl(boardUrl);
  if (!base) return null;
  const safeTab = ['overview', 'management', 'issues', 'prs', 'ci'].includes(tab) ? tab : 'overview';
  return `${base}#${safeTab}`;
}

function deliveryEntryTarget(repositoryId, boardUrl, { tab = 'overview', fallback = 'board_settings' } = {}) {
  const externalUrl = publicBoardTabUrl(boardUrl, tab);
  if (externalUrl) return { href: externalUrl, external: true };
  const id = encodeURIComponent(String(repositoryId ?? ''));
  return {
    href: fallback === 'tasks' ? `#/projects/${id}/tasks` : `#/projects/${id}/integrations?tab=board`,
    external: false,
  };
}
