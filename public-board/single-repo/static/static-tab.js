/* Custom static-site tab bridge & iframe renderer for the single-repo public board.
 * Zero external dependencies, strict same-slug relative URL validation, and postMessage sanitization. */
(() => {
  'use strict';

  const PRESIGNED_URL_PATTERNS = [
    /[?&]X-Amz-Signature=[^&\s"'<>]+/i,
    /[?&]X-Amz-Credential=[^&\s"'<>]+/i,
    /[?&]X-Amz-Security-Token=[^&\s"'<>]+/i,
    /[?&]AWSAccessKeyId=[^&\s"'<>]+/i,
    /[?&]OSSAccessKeyId=[^&\s"'<>]+/i,
    /[?&]X-Obs-Signature=[^&\s"'<>]+/i,
    /[?&]X-Obs-Security-Token=[^&\s"'<>]+/i,
    /[?&]X-Goog-Signature=[^&\s"'<>]+/i,
    /[?&]X-Goog-Credential=[^&\s"'<>]+/i,
    /[?&]q-signature=[^&\s"'<>]+/i,
    /[?&](?:AccessKeyId=[^&\s"'<>]+&(?:[^&\s"'<>]+&)*Signature=[^&\s"'<>]+|Signature=[^&\s"'<>]+&(?:[^&\s"'<>]+&)*AccessKeyId=[^&\s"'<>]+)/i,
    /[?&](?:Expires=\d{9,12}&(?:[^&\s"'<>]+&)*Signature=[^&\s"'<>]+|Signature=[^&\s"'<>]+&(?:[^&\s"'<>]+&)*Expires=\d{9,12})/i,
    /[?&](?:sv=\d{4}-\d{2}-\d{2}&(?:[^&\s"'<>]+&)*sig=[^&\s"'<>]+|sig=[^&\s"'<>]+&(?:[^&\s"'<>]+&)*sv=\d{4}-\d{2}-\d{2})/i,
  ];

  const STATIC_TAB_MIN_HEIGHT = 240;
  const STATIC_TAB_MAX_HEIGHT = 20000;
  const STATIC_TAB_DEFAULT_HEIGHT = 560;

  const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

  function safeUrl(raw) {
    if (typeof raw !== 'string') return null;
    const trimmed = raw.trim();
    if (!trimmed || trimmed.length > 2048 || /[\x00-\x1f\x7f\s]/.test(trimmed)) return null;
    let decoded = trimmed;
    try { decoded = decodeURIComponent(trimmed); } catch { /* keep raw */ }
    for (const re of PRESIGNED_URL_PATTERNS) {
      if (re.test(trimmed) || re.test(decoded)) return null;
    }
    if (trimmed.startsWith('https://') || trimmed.startsWith('http://')) {
      try {
        const parsed = new URL(trimmed);
        if ((parsed.protocol !== 'https:' && parsed.protocol !== 'http:') || parsed.username || parsed.password) return null;
        return trimmed;
      } catch {
        return null;
      }
    }
    if (trimmed.startsWith('//') || /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(trimmed)) return null;
    const pathOnly = trimmed.split(/[?#]/)[0];
    if (trimmed.includes('\\') || pathOnly.split('/').some((seg) => seg === '..' || /^%2e%2e$/i.test(seg) || /^%2e\.$/i.test(seg) || /^\.%2e$/i.test(seg))) return null;
    return trimmed;
  }

  /**
   * Validates custom static-site entry paths strictly: must stay relative to this repository's
   * `./apps/<slug>/` directory on the independent public-board origin.
   */
  function safeStaticTabUrl(raw, slug) {
    if (typeof slug !== 'string' || !/^[a-z0-9][a-z0-9-]{0,31}$/.test(slug)) return null;
    const base = safeUrl(raw);
    if (!base) return null;
    if (base.startsWith('http://') || base.startsWith('https://') || base.startsWith('/')) return null;
    const normalized = base.startsWith('./') ? base : `./${base}`;
    const expectedPrefix = `./apps/${slug}/`;
    if (!normalized.startsWith(expectedPrefix)) return null;
    return normalized;
  }

  /**
   * Validates an embedded report widget iframe URL strictly against either live `./apps/<slug>/`
   * or an immutable archived period directory `./report-archives/<periodKey>/apps/<slug>/`.
   */
  function safeReportWidgetUrl(entryRaw, slug, opts = {}) {
    if (typeof slug !== 'string' || !/^[a-z0-9][a-z0-9-]{0,31}$/.test(slug)) return null;
    let basePrefix = `./apps/${slug}/`;
    if (opts.archiveBasePath) {
      const cleanArch = String(opts.archiveBasePath).trim();
      const archRe = /^\.\/report-archives\/([A-Za-z0-9._%-]{2,64})\/apps\/([a-z0-9][a-z0-9-]{0,31})\/$/;
      const m = archRe.exec(cleanArch);
      if (!m || m[2] !== slug) return null;
      basePrefix = cleanArch;
    }
    const rawEntry = typeof entryRaw === 'string' ? entryRaw.trim() : '';
    const cleanedEntry = rawEntry.replace(/^\.\/+/, '');
    if (cleanedEntry.startsWith('/') || cleanedEntry.startsWith('//') || /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(cleanedEntry)) {
      return null;
    }
    const combined = `${basePrefix}${cleanedEntry}`;
    const verified = safeUrl(combined);
    if (!verified || !verified.startsWith(basePrefix)) return null;
    return verified;
  }

  /**
   * Sanitizes a sub-route hash segment exchanged between the single-repo shell and a static-tab iframe.
   * Returns `''` for empty hash, a clean relative sub-hash string, or `null` if invalid/unsafe.
   */
  function sanitizeSubHash(raw) {
    if (raw == null) return '';
    if (typeof raw !== 'string') return null;
    const trimmed = raw.trim().replace(/^[#/]+/, '');
    if (!trimmed) return '';
    if (trimmed.length > 256 || /[\x00-\x1f\x7f\s\\]/.test(trimmed)) return null;
    if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(trimmed)) return null;
    if (trimmed.split('/').some((seg) => seg === '..' || /^%2e%2e$/i.test(seg))) return null;
    return trimmed;
  }

  function clampFrameHeight(raw) {
    if (typeof raw !== 'number' || !Number.isFinite(raw)) return null;
    return Math.round(Math.max(STATIC_TAB_MIN_HEIGHT, Math.min(STATIC_TAB_MAX_HEIGHT, raw)));
  }

  /**
   * Validates an incoming `postMessage` payload from a mounted static-tab iframe.
   * Supports `board:resize` (height in CSS px) and `board:hash` (sub-route anchor sync).
   */
  function parseStaticTabMessage(data, expectedSlug) {
    if (!data || typeof data !== 'object' || Array.isArray(data)) return null;
    if (data.slug !== undefined && String(data.slug) !== String(expectedSlug)) return null;
    if (data.type === 'board:resize') {
      const height = clampFrameHeight(data.height);
      return height == null ? null : { type: 'board:resize', height };
    }
    if (data.type === 'board:hash') {
      if (typeof data.hash !== 'string') return null;
      const hash = sanitizeSubHash(data.hash);
      return hash === null ? null : { type: 'board:hash', hash, push: data.push === true };
    }
    return null;
  }

  function buildStaticTabFrameUrl(extMeta, opts = {}) {
    const defaultBase = extMeta?.slug ? `./apps/${extMeta.slug}/` : '';
    const safeBase = safeStaticTabUrl(extMeta?.app_path || defaultBase, extMeta?.slug);
    if (!safeBase) return null;
    const params = [];
    if (Number.isSafeInteger(Number(extMeta.revision)) && Number(extMeta.revision) > 0) {
      params.push(`rev=${encodeURIComponent(String(extMeta.revision))}`);
    }
    if (extMeta.last_collected_at) {
      params.push(`ts=${encodeURIComponent(String(extMeta.last_collected_at))}`);
    }
    if (opts.reloadNonce) {
      params.push(`r=${encodeURIComponent(String(opts.reloadNonce))}`);
    }
    const sep = safeBase.includes('?') ? '&' : '?';
    const withQuery = params.length ? `${safeBase}${sep}${params.join('&')}` : safeBase;
    const subHash = sanitizeSubHash(opts.subHash);
    return subHash ? `${withQuery}#${subHash}` : withQuery;
  }

  function renderExtensionBanners(extMeta) {
    const banners = [];
    if (extMeta.last_status === 'failed' || extMeta.last_status === 'rejected') {
      const errDetail = extMeta.last_error ? `：${esc(extMeta.last_error)}` : '';
      banners.push(`<div class="banner warn ext-banner"><span class="icon">⚠</span><div><div class="title">最近一次构建${extMeta.last_status === 'rejected' ? '未通过安全校验' : '失败'}</div><div>系统已保留上次健康静态站快照${errDetail}</div></div></div>`);
    }
    return banners.join('');
  }

  function renderStaticTab(extMeta, extState, helpers = {}) {
    const dateFn = helpers.date || ((iso) => iso || '—');
    const agoFn = helpers.ago || (() => '');
    const bannersHtml = renderExtensionBanners(extMeta);

    if (helpers.independentOrigin !== true) {
      return `${bannersHtml}<div class="banner warn ext-banner"><span class="icon">🔒</span><div><div class="title">${esc(extMeta.title)} 需要独立公开看板域名</div><div>当前看板正运行在共享控制台域名下，基于同源隔离策略已禁止嵌入自定义静态站标签；请先在控制台「全局设置 → 公网接入」配置并验证独立公开看板域名。</div></div></div>`;
    }
    if (!extMeta.published) {
      return `${bannersHtml}<div class="banner info ext-banner"><span class="icon">ℹ</span><div><div class="title">${esc(extMeta.title)} 尚未发布静态站</div><div>请在控制台触发构建发布（或等待定时 / Webhook 触发）。</div></div></div>`;
    }
    const frameSrc = buildStaticTabFrameUrl(extMeta, {
      subHash: helpers.subHash || '',
      reloadNonce: helpers.reloadNonce || 0,
    });
    const openHref = buildStaticTabFrameUrl(extMeta, { subHash: helpers.subHash || '' });
    if (!frameSrc || !openHref) {
      return `${bannersHtml}<div class="banner error ext-banner"><span class="icon">⛔</span><div><div class="title">静态站入口路径无效</div><div>自定义静态站入口必须位于同仓相对目录 <code>./apps/${esc(extMeta.slug)}/</code> 下。</div></div></div>`;
    }
    const collectedMeta = extMeta.last_collected_at
      ? `构建于 ${dateFn(new Date(Number(extMeta.last_collected_at)).toISOString())}${agoFn(new Date(Number(extMeta.last_collected_at)).toISOString()) ? `（${agoFn(new Date(Number(extMeta.last_collected_at)).toISOString())}）` : ''}`
      : '';
    const frameKey = `${extMeta.revision ?? 1}:${extMeta.last_collected_at ?? ''}:${helpers.reloadNonce || 0}:1`;
    const initialHeight = clampFrameHeight(extState?.appHeight) || STATIC_TAB_DEFAULT_HEIGHT;
    const modeLabel = extMeta.routing_mode === 'spa' ? '静态站 · SPA' : '静态站';
    const openLinkHtml = `<a class="btn small" data-ext-app-open="${esc(extMeta.slug)}" href="${esc(openHref)}" target="_blank" rel="noopener">在新标签页打开 ↗</a>`;

    return `<div class="ext-app-banner-slot">${bannersHtml}</div>`
      + `<div class="ext-app-bar">`
      + `<div class="ext-app-title"><h2>${esc(extMeta.title)}</h2><span class="badge info">${esc(modeLabel)}</span>${collectedMeta ? `<span class="muted small">${esc(collectedMeta)}</span>` : ''}</div>`
      + `<div class="ext-app-actions">${openLinkHtml}</div>`
      + `</div>`
      + `<div class="ext-app-frame-wrap">`
      + `<div class="ext-app-loading" data-ext-app-loading="${esc(extMeta.slug)}"><span class="spinner"></span>正在载入静态页面…</div>`
      + `<iframe class="ext-app-frame" data-ext-app-frame="${esc(extMeta.slug)}" data-ext-app-key="${esc(frameKey)}" src="${esc(frameSrc)}" title="${esc(extMeta.title)}（自定义静态站标签）" referrerpolicy="same-origin" loading="lazy" style="height:${initialHeight}px"></iframe>`
      + `</div>`;
  }

  window.GSBStaticTab = {
    safeUrl,
    safeStaticTabUrl,
    safeReportWidgetUrl,
    sanitizeSubHash,
    clampFrameHeight,
    parseStaticTabMessage,
    buildStaticTabFrameUrl,
    renderExtensionBanners,
    renderStaticTab,
  };
})();
