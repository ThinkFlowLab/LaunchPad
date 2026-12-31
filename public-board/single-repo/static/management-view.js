/* GitHub 状态看板 —「项目管理」独立汇报页签渲染模块（零外部依赖、纯原生 JS）。
 * - 汇总研发与测试态势（PR / Issue / CI 与版本 / 专项测试 summary.json 聚合与定时测试平滑回退）；
 * - 展示 Roadmap 里程碑、本周计划进展 & 下周计划，以及 0..N 个全宽通栏纵向堆叠的汇报板块；
 * - 前台严禁输出「自定义」「可编辑」「自动采集」等后台管理标签；
 * - 受控 Markdown 渲染器先转义全部 HTML 字符再解析白名单语法（表格/列表/加粗/代码/安全 http(s) 链接），彻底防 XSS。 */
(() => {
  'use strict';

  const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const finite = (v) => v != null && v !== '' && Number.isFinite(Number(v));
  const pickFinite = (...vals) => {
    for (const v of vals) {
      if (finite(v)) return Number(v);
    }
    return null;
  };
  const n = (v) => (finite(v) ? Number(v).toLocaleString('zh-CN') : '—');
  const pct = (v) => (finite(v) ? `${Number(v).toFixed(1)}%` : '—');
  const hours = (h) => {
    if (!finite(h)) return '—';
    const v = Number(h);
    if (v * 60 < 1) return '<1m';
    if (v < 1) return `${Math.round(v * 60)}m`;
    if (v < 48) return `${v.toFixed(1)}h`;
    return `${(v / 24).toFixed(1)}d`;
  };
  const durSec = (s) => {
    if (!finite(s)) return '—';
    const v = Number(s);
    if (v < 60) return `${Math.round(v)}s`;
    if (v < 3600) return `${(v / 60).toFixed(1)}m`;
    return `${(v / 3600).toFixed(1)}h`;
  };
  const shortStamp = (iso) => {
    if (!iso) return '';
    const d = new Date(iso);
    if (!Number.isFinite(d.getTime())) return '';
    const mm = String(d.getMonth() + 1).padStart(2, '0');
    const dd = String(d.getDate()).padStart(2, '0');
    const hh = String(d.getHours()).padStart(2, '0');
    const mi = String(d.getMinutes()).padStart(2, '0');
    return `${mm}/${dd} ${hh}:${mi}`;
  };
  const safeHex = (color) => (/^[0-9a-f]{3,6}$/i.test(String(color || '').trim()) ? `#${String(color).trim()}` : 'var(--s1)');
  const safeHref = (href) => {
    const raw = String(href || '').trim();
    if (!/^https?:\/\//i.test(raw)) return null;
    try {
      const u = new URL(raw);
      if (u.protocol !== 'https:' && u.protocol !== 'http:') return null;
      return u.href;
    } catch {
      return null;
    }
  };
  const extLink = (href, textHtml, extra = '') => {
    const clean = safeHref(href);
    if (!clean) return textHtml;
    return `<a href="${esc(clean)}" target="_blank" rel="noopener noreferrer"${extra}>${textHtml}</a>`;
  };

  const HEALTH_META = {
    on_track: { label: '整体正常推进', tone: 'good', cls: 'is-on-track' },
    at_risk: { label: '存在风险', tone: 'warn', cls: 'is-at-risk' },
    attention: { label: '需重点关注', tone: 'bad', cls: 'is-attention' },
  };
  const ROADMAP_STATUS_META = {
    done: { label: '已完成', tone: 'good' },
    on_track: { label: '按计划', tone: 'info' },
    at_risk: { label: '有风险', tone: 'warn' },
    delayed: { label: '延期', tone: 'bad' },
    not_started: { label: '未开始', tone: 'neutral' },
  };
  const WEEKLY_STATUS_META = {
    done: { label: '已完成', tone: 'good' },
    in_progress: { label: '进行中', tone: 'info' },
    at_risk: { label: '有风险', tone: 'warn' },
    blocked: { label: '已阻塞', tone: 'bad' },
    adjusted: { label: '已调整', tone: 'warn' },
    closed: { label: '已关闭', tone: 'neutral' },
    not_started: { label: '未开始', tone: 'neutral' },
  };
  const TASK_STATUS_META = {
    done: { label: '已完成', tone: 'good' },
    in_progress: { label: '进行中', tone: 'info' },
    at_risk: { label: '有风险', tone: 'warn' },
    blocked: { label: '已阻塞', tone: 'bad' },
    closed: { label: '已关闭', tone: 'neutral' },
    not_started: { label: '未开始', tone: 'neutral' },
  };
  const CHANGE_ACTION_META = {
    adjust: { label: '调整计划', tone: 'warn' },
    defer: { label: '顺延处理', tone: 'warn' },
    close: { label: '关闭记录', tone: 'neutral' },
  };
  const FILTER_SCOPE_LABELS = {
    open: '开放中',
    recent_merged: '近 30 天已合入',
    closed_recent: '近 30 天已关闭',
    all: '开放 + 近 30 天已闭',
  };
  const rounds = (v) => (finite(v) ? `${Number(v).toFixed(Number.isInteger(Number(v)) ? 0 : 1)} 轮` : '—');
  const tipAttr = (text) => (text ? ` data-tip="${esc(text)}"` : '');

  const pill = (text, tone = 'neutral', withDot = false) => {
    const t = ['good', 'info', 'warn', 'bad', 'neutral', 'teal'].includes(tone) ? tone : 'neutral';
    return `<span class="mgmt-pill is-${t}${withDot ? ' has-dot' : ''}">${esc(text)}</span>`;
  };

  /** Linkify repo-local #123 references inside already-escaped text (only <strong> tags exist at this stage). */
  function linkifyRepoRefs(escapedText, repoUrl) {
    if (!repoUrl || !safeHref(repoUrl)) return escapedText;
    const base = repoUrl.replace(/\/+$/, '');
    return escapedText.replace(/(^|[\s(（[【,，、;；:：>])#([1-9]\d{0,6})\b/g, (_, prefix, num) => {
      const url = `${base}/issues/${num}`;
      return `${prefix}<a class="mgmt-inline-ref" href="${esc(url)}" target="_blank" rel="noopener noreferrer">#${num}</a>`;
    });
  }

  function renderRefChip(ref, repoUrl) {
    const clean = String(ref || '').trim();
    if (!clean) return '';
    const base = repoUrl && safeHref(repoUrl) ? repoUrl.replace(/\/+$/, '') : '';
    if (base && /^#[1-9]\d{0,7}$/.test(clean)) {
      const num = clean.slice(1);
      return `<a class="mgmt-ref-chip" href="${esc(`${base}/issues/${num}`)}" target="_blank" rel="noopener noreferrer">${esc(clean)}</a>`;
    }
    if (base && /^v\d+\.\d+/i.test(clean)) {
      return `<a class="mgmt-ref-chip" href="${esc(`${base}/releases/tag/${encodeURIComponent(clean)}`)}" target="_blank" rel="noopener noreferrer">${esc(clean)}</a>`;
    }
    return `<span class="mgmt-ref-chip">${esc(clean)}</span>`;
  }

  const PRESIGNED_IMG_PATTERNS = [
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
  const REPORT_ASSET_URL_RE = /^\.\/data\/report-assets\/[0-9a-f]{64}\.(?:png|jpg|gif|webp)$/;
  const DISALLOWED_IMAGE_EXT_RE = /\.(?:svg|svgz|html|htm|xhtml|xml|js|mjs)(?:$|[?#])/i;

  function safeReportImageUrl(raw) {
    const trimmed = String(raw || '').trim();
    if (!trimmed || trimmed.length > 2048 || /[\x00-\x1f\x7f\s\\]/.test(trimmed)) return null;
    let decoded = trimmed;
    try { decoded = decodeURIComponent(trimmed); } catch { /* keep raw */ }
    for (const re of PRESIGNED_IMG_PATTERNS) {
      if (re.test(trimmed) || re.test(decoded)) return null;
    }
    if (REPORT_ASSET_URL_RE.test(trimmed)) return trimmed;
    if (/^https:\/\//i.test(trimmed)) {
      try {
        const u = new URL(trimmed);
        if (u.protocol !== 'https:' || u.username || u.password) return null;
        if (DISALLOWED_IMAGE_EXT_RE.test(u.pathname)) return null;
        return u.href;
      } catch {
        return null;
      }
    }
    return null;
  }

  function renderSafeImageFigure(altText, rawSrc) {
    const cleanSrc = safeReportImageUrl(rawSrc);
    if (!cleanSrc) return null;
    const alt = String(altText || '').trim();
    const aria = alt ? `放大查看图片：${alt}` : '放大查看图片';
    return `<figure class="mgmt-md-figure"><button type="button" class="mgmt-md-img-btn" data-mgmt-lightbox-src="${esc(cleanSrc)}" data-mgmt-lightbox-alt="${esc(alt)}" aria-label="${esc(aria)}"><img src="${esc(cleanSrc)}" alt="${esc(alt)}" loading="lazy" referrerpolicy="no-referrer"></button>${alt ? `<figcaption>${esc(alt)}</figcaption>` : ''}</figure>`;
  }

  /** Renders inline Markdown subset (escaped first -> zero XSS): code, safe bitmap images, bold, safe links, #123 refs. */
  function renderInlineMarkdown(rawText, repoUrl) {
    const src = String(rawText ?? '');
    const codeTokens = [];
    // Extract inline code first so markdown syntax inside backticks is untouched.
    const withPlaceholders = src.replace(/`([^`\n]+)`/g, (_, code) => {
      const idx = codeTokens.length;
      codeTokens.push(`<code>${esc(code)}</code>`);
      return `\u0000CODE${idx}\u0000`;
    });

    const mediaTokens = [];
    const withImages = withPlaceholders.replace(/!\[([^\]]*)\]\(([^()\s]*(?:\([^()\s]*\)[^()\s]*)*)\)/g, (_, alt, url) => {
      const clean = safeReportImageUrl(url);
      if (!clean) return alt || '';
      const idx = mediaTokens.length;
      const aria = alt ? `放大查看图片：${alt}` : '放大查看图片';
      mediaTokens.push(`<button type="button" class="mgmt-md-inline-img-btn" data-mgmt-lightbox-src="${esc(clean)}" data-mgmt-lightbox-alt="${esc(alt)}" aria-label="${esc(aria)}"><img src="${esc(clean)}" alt="${esc(alt)}" loading="lazy" referrerpolicy="no-referrer"></button>`);
      return `\u0000IMG${idx}\u0000`;
    });

    const linkTokens = [];
    const withLinks = withImages.replace(/\[([^\]]+)\]\(([^()\s]*(?:\([^()\s]*\)[^()\s]*)*)\)/g, (_, label, url) => {
      const clean = safeHref(url);
      if (!clean) return label;
      const idx = linkTokens.length;
      linkTokens.push(`<a href="${esc(clean)}" target="_blank" rel="noopener noreferrer">${esc(label)}</a>`);
      return `\u0000LINK${idx}\u0000`;
    });

    let html = esc(withLinks);
    html = html.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
    html = linkifyRepoRefs(html, repoUrl);
    html = html.replace(/\u0000LINK(\d+)\u0000/g, (_, idx) => linkTokens[Number(idx)] || '');
    html = html.replace(/\u0000IMG(\d+)\u0000/g, (_, idx) => mediaTokens[Number(idx)] || '');
    html = html.replace(/\u0000CODE(\d+)\u0000/g, (_, idx) => codeTokens[Number(idx)] || '');
    return html;
  }

  function splitMarkdownTableRow(line) {
    let t = String(line ?? '').trim();
    if (t.startsWith('|')) t = t.slice(1);
    if (t.endsWith('|')) {
      let bs = 0;
      for (let i = t.length - 2; i >= 0 && t[i] === '\\'; i--) bs++;
      if (bs % 2 === 0) t = t.slice(0, -1);
    }
    const cells = [];
    let cur = '';
    for (let i = 0; i < t.length; i++) {
      const ch = t[i];
      if (ch === '\\' && i + 1 < t.length && (t[i + 1] === '|' || t[i + 1] === '\\')) {
        cur += t[i + 1];
        i++;
        continue;
      }
      if (ch === '|') {
        cells.push(cur.trim());
        cur = '';
        continue;
      }
      cur += ch;
    }
    cells.push(cur.trim());
    return cells;
  }

  function isMarkdownTableSeparator(line) {
    const cells = splitMarkdownTableRow(line);
    if (!cells.length) return false;
    return cells.every((c) => /^:?-{3,}:?$/.test(c));
  }

  /**
   * Controlled, zero-dependency, XSS-safe Markdown subset renderer:
   * supports headings (h4/h5 so page heading hierarchy h2 -> h3 -> h4 stays valid),
   * GFM tables (wrapped in .table-wrap), unordered/ordered lists, blockquotes, paragraphs,
   * bold, inline code, safe http(s) links, and repo #123 auto-links. Raw HTML is ALWAYS escaped.
   */
  function renderSafeMarkdown(markdown, repoUrl = '') {
    const raw = String(markdown ?? '').replace(/\r\n?/g, '\n').trim();
    if (!raw) return '<div class="empty">暂无内容</div>';
    const lines = raw.split('\n');
    const out = [];
    let i = 0;

    while (i < lines.length) {
      const startI = i;
      const line = lines[i];
      if (!line.trim()) {
        i++;
        continue;
      }

      // Fenced code block (``` or longer backtick fence with arbitrary info string)
      const fenceMatch = /^\s*(`{3,})(.*)$/.exec(line);
      if (fenceMatch) {
        const fenceLen = fenceMatch[1].length;
        const infoToken = (fenceMatch[2] || '').trim().split(/\s+/)[0] || '';
        const lang = infoToken.replace(/[^A-Za-z0-9_+-]/g, '').slice(0, 24);
        const closeRe = new RegExp(`^\\s*\`{${fenceLen},}\\s*$`);
        i++;
        const codeLines = [];
        while (i < lines.length && !closeRe.test(lines[i])) {
          codeLines.push(lines[i]);
          i++;
        }
        if (i < lines.length) i++;
        out.push(`<pre class="mgmt-md-code"${lang ? ` data-lang="${esc(lang)}"` : ''}><code>${esc(codeLines.join('\n'))}</code></pre>`);
        continue;
      }

      // Standalone safe bitmap image figure (![alt](url))
      const imgMatch = /^!\[([^\]]*)\]\(([^()\s]*(?:\([^()\s]*\)[^()\s]*)*)\)$/.exec(line.trim());
      if (imgMatch) {
        const fig = renderSafeImageFigure(imgMatch[1], imgMatch[2]);
        if (fig) {
          out.push(fig);
        } else if (imgMatch[1]?.trim()) {
          out.push(`<p class="mgmt-md-p">${esc(imgMatch[1].trim())}</p>`);
        }
        i++;
        continue;
      }

      // GFM table: header row + separator row
      if (line.includes('|') && i + 1 < lines.length && isMarkdownTableSeparator(lines[i + 1])) {
        const headers = splitMarkdownTableRow(line);
        const aligns = splitMarkdownTableRow(lines[i + 1]).map((c) => {
          if (c.startsWith(':') && c.endsWith(':')) return 'center';
          if (c.endsWith(':')) return 'right';
          return '';
        });
        i += 2;
        const bodyRows = [];
        while (i < lines.length && lines[i].trim() && lines[i].includes('|')) {
          bodyRows.push(splitMarkdownTableRow(lines[i]));
          i++;
        }
        const ths = headers.map((h, idx) => `<th${aligns[idx] ? ` style="text-align:${aligns[idx]}"` : ''}>${renderInlineMarkdown(h, repoUrl)}</th>`).join('');
        const trs = bodyRows.map((row) => {
          const tds = headers.map((_, idx) => `<td${aligns[idx] ? ` style="text-align:${aligns[idx]}"` : ''}>${renderInlineMarkdown(row[idx] ?? '', repoUrl)}</td>`).join('');
          return `<tr>${tds}</tr>`;
        }).join('');
        out.push(`<div class="table-wrap mgmt-md-table"><table><thead><tr>${ths}</tr></thead><tbody>${trs}</tbody></table></div>`);
        continue;
      }

      // Headings (#..###### -> h4/h5 to preserve page heading hierarchy under h2)
      const hMatch = /^(#{1,6})\s+(.+)$/.exec(line.trim());
      if (hMatch) {
        const tag = hMatch[1].length <= 2 ? 'h4' : 'h5';
        out.push(`<${tag} class="mgmt-md-heading">${renderInlineMarkdown(hMatch[2].trim(), repoUrl)}</${tag}>`);
        i++;
        continue;
      }

      // Blockquote
      if (/^\s*>\s?/.test(line)) {
        const qLines = [];
        while (i < lines.length && /^\s*>\s?/.test(lines[i])) {
          qLines.push(lines[i].replace(/^\s*>\s?/, ''));
          i++;
        }
        out.push(`<blockquote class="mgmt-md-quote">${qLines.map((l) => renderInlineMarkdown(l, repoUrl)).join('<br>')}</blockquote>`);
        continue;
      }

      // Unordered list
      if (/^\s*[-*•]\s+/.test(line)) {
        const items = [];
        while (i < lines.length && /^\s*[-*•]\s+/.test(lines[i])) {
          items.push(lines[i].replace(/^\s*[-*•]\s+/, '').trim());
          i++;
        }
        out.push(`<ul class="mgmt-md-list">${items.map((it) => `<li>${renderInlineMarkdown(it, repoUrl)}</li>`).join('')}</ul>`);
        continue;
      }

      // Ordered list
      if (/^\s*\d+\.\s+/.test(line)) {
        const items = [];
        while (i < lines.length && /^\s*\d+\.\s+/.test(lines[i])) {
          items.push(lines[i].replace(/^\s*\d+\.\s+/, '').trim());
          i++;
        }
        out.push(`<ol class="mgmt-md-list is-ordered">${items.map((it) => `<li>${renderInlineMarkdown(it, repoUrl)}</li>`).join('')}</ol>`);
        continue;
      }

      // Paragraph
      const pLines = [];
      while (
        i < lines.length
        && lines[i].trim()
        && !/^\s*```/.test(lines[i])
        && !/^!\[([^\]]*)\]\(([^()\s]*(?:\([^()\s]*\)[^()\s]*)*)\)$/.test(lines[i].trim())
        && !/^(#{1,6})\s+/.test(lines[i].trim())
        && !/^\s*>\s?/.test(lines[i])
        && !/^\s*[-*•]\s+/.test(lines[i])
        && !/^\s*\d+\.\s+/.test(lines[i])
        && !(lines[i].includes('|') && i + 1 < lines.length && isMarkdownTableSeparator(lines[i + 1]))
      ) {
        pLines.push(lines[i].trim());
        i++;
      }
      if (pLines.length) {
        out.push(`<p class="mgmt-md-p">${pLines.map((l) => renderInlineMarkdown(l, repoUrl)).join('<br>')}</p>`);
      }
      // Guarantee loop progress even for unforeseen line patterns so parsing can never hang.
      if (i === startI) {
        out.push(`<p class="mgmt-md-p">${renderInlineMarkdown(line.trim(), repoUrl)}</p>`);
        i++;
      }
    }

    return `<div class="mgmt-markdown">${out.join('')}</div>`;
  }

  function sumLastDays(arr, days) {
    if (!Array.isArray(arr) || !arr.length) return null;
    const slice = arr.slice(-days);
    return slice.reduce((acc, v) => acc + (Number.isFinite(Number(v)) ? Number(v) : 0), 0);
  }

  function pickHighlightItems(pinnedNums, primaryList, secondaryList, repoUrl, kind) {
    const byNum = new Map();
    const register = (item, sourceTag) => {
      if (item && Number.isFinite(Number(item.number)) && !byNum.has(Number(item.number))) {
        byNum.set(Number(item.number), { ...item, _source: sourceTag });
      }
    };
    for (const item of (primaryList || [])) register(item, 'primary');
    for (const item of (secondaryList || [])) register(item, 'secondary');
    const base = repoUrl && safeHref(repoUrl) ? repoUrl.replace(/\/+$/, '') : '';
    const formatMeta = (hit) => {
      if (!hit) return '';
      if (kind === 'pull') {
        if (hit.merged_at || hit._source === 'primary' && hit.state === 'merged') return '已合入';
        if (hit.draft) return '草稿';
        const ciState = hit.ci?.state || hit.ci_state || '';
        if (ciState === 'failure') return 'CI 失败';
        if (hit.waiting_review) return '待评审';
        if (ciState === 'success') return 'CI 通过';
        if (finite(hit.age_days)) return `${Math.round(Number(hit.age_days))} 天`;
        return '';
      }
      const pLabel = (hit.labels || []).find((l) => /priority[:/](p0|p1|critical|high)|^p[01]$/i.test(String(l.name || '')));
      if (pLabel) return String(pLabel.name);
      if (finite(hit.age_days)) return `${Math.round(Number(hit.age_days))} 天`;
      return '';
    };
    const out = [];
    if (Array.isArray(pinnedNums) && pinnedNums.length) {
      for (const num of pinnedNums.slice(0, 3)) {
        const hit = byNum.get(Number(num));
        if (hit) {
          out.push({ number: hit.number, title: hit.title, url: hit.url || (base ? `${base}/${kind}/${hit.number}` : ''), meta: formatMeta(hit) });
        } else if (base) {
          out.push({ number: num, title: kind === 'pull' ? `PR #${num}` : `Issue #${num}`, url: `${base}/${kind}/${num}`, meta: '' });
        }
      }
      if (out.length) return out;
    }
    for (const item of (primaryList || []).slice(0, 3)) {
      if (item && item.number != null) {
        out.push({ number: item.number, title: item.title || '', url: item.url || (base ? `${base}/${kind}/${item.number}` : ''), meta: formatMeta({ ...item, _source: 'primary' }) });
      }
    }
    if (!out.length && Array.isArray(secondaryList)) {
      for (const item of secondaryList.slice(0, 3)) {
        if (item && item.number != null) {
          out.push({ number: item.number, title: item.title || '', url: item.url || (base ? `${base}/${kind}/${item.number}` : ''), meta: formatMeta({ ...item, _source: 'secondary' }) });
        }
      }
    }
    return out;
  }

  function renderStatGrid(tiles) {
    return `<div class="mgmt-stat-grid">${tiles.map((t) => {
      const toneCls = t.tone ? ` is-${t.tone}` : '';
      return `<div class="mgmt-stat-tile">
        <span class="mgmt-stat-lbl">${esc(t.label)}</span>
        <span class="mgmt-stat-val num${toneCls}">${esc(t.value)}</span>
        <span class="mgmt-stat-sub">${esc(t.sub || '—')}</span>
      </div>`;
    }).join('')}</div>`;
  }

  function renderStackBreakdown(title, segments, opts = {}) {
    const clean = (segments || []).filter((s) => finite(s.count) && Number(s.count) >= 0);
    const total = clean.reduce((acc, s) => acc + Number(s.count), 0);
    const visibleLegend = clean.filter((s) => Number(s.count) > 0 || opts.showZero);
    const barHtml = total > 0
      ? `<div class="mgmt-stack-bar" role="img" aria-label="${esc(title)}">${clean.filter((s) => Number(s.count) > 0).map((s) => {
          const share = (Number(s.count) / total) * 100;
          return `<span style="width:${share.toFixed(1)}%;background:${s.color}" title="${esc(`${s.label}: ${n(s.count)}`)}"></span>`;
        }).join('')}</div>`
      : '';
    const legendHtml = visibleLegend.length
      ? `<div class="mgmt-stack-legend">${visibleLegend.map((s) => `<span><i style="background:${s.color}"></i>${esc(s.label)} <b class="num">${n(s.count)}</b></span>`).join('')}</div>`
      : `<div class="mgmt-sub-note">${esc(opts.emptyText || '暂无分布样本')}</div>`;
    const extraHtml = opts.extraHtml || '';
    const testidAttr = opts.testid ? ` data-testid="${esc(opts.testid)}"` : '';
    const extraCls = opts.className ? ` ${esc(opts.className)}` : '';
    return `<div class="mgmt-sub-block${extraCls}"${testidAttr}>
      <div class="mgmt-sub-head">
        <span class="mgmt-sub-title">${esc(title)}</span>
        ${opts.rightNote ? `<span class="mgmt-sub-note num">${esc(opts.rightNote)}</span>` : ''}
      </div>
      ${barHtml}
      ${legendHtml}
      ${extraHtml}
    </div>`;
  }

  // Canonical Issue label classifiers aligned with `src/pr-metrics/definitions.ts` and `collectors.py`.
  const ISSUE_FEATURE_LABEL_RE = /^(?:(?:type|kind|category)\s*[:/]\s*)?(?:feat(?:ure)?(?:[- ]request)?|new[- ]feature|enhancement|需求|新功能|功能)$/i;
  const ISSUE_BUG_LABEL_RE = /^(?:(?:type|kind|category)\s*[:/]\s*)?(?:bug(?:fix|-fix|[- ]report)?|defect|缺陷|故障)$/i;
  const ISSUE_AGING_BUCKETS = [
    { key: '<7d', label: '<7 天', lo: 0, hi: 7, color: 'var(--s3)' },
    { key: '7-30d', label: '7-30 天', lo: 7, hi: 30, color: 'var(--s1)' },
    { key: '30-90d', label: '30-90 天', lo: 30, hi: 90, color: 'var(--s4)' },
    { key: '>90d', label: '>90 天', lo: 90, hi: null, color: 'var(--s8)' },
  ];

  function classifyIssueType(labels) {
    let isFeature = false;
    let isBug = false;
    if (!Array.isArray(labels)) return { isFeature, isBug };
    for (const raw of labels) {
      const name = String(typeof raw === 'string' ? raw : raw?.name ?? '').trim();
      if (!name) continue;
      if (!isFeature && ISSUE_FEATURE_LABEL_RE.test(name)) isFeature = true;
      if (!isBug && ISSUE_BUG_LABEL_RE.test(name)) isBug = true;
      if (isFeature && isBug) break;
    }
    return { isFeature, isBug };
  }

  function parseIsoMs(iso) {
    if (typeof iso !== 'string' || !iso.trim()) return null;
    const ms = Date.parse(iso);
    return Number.isFinite(ms) ? ms : null;
  }

  function resolveAgeDays(item, refMs) {
    if (finite(item?.age_days)) return Math.max(0, Number(item.age_days));
    if (refMs == null) return null;
    const createdMs = parseIsoMs(item?.created_at);
    if (createdMs == null) return null;
    return Math.max(0, (refMs - createdMs) / 86_400_000);
  }

  function percentileAsc(sorted, q) {
    if (!sorted.length) return null;
    if (sorted.length === 1) return sorted[0];
    const pos = (q / 100) * (sorted.length - 1);
    const lo = Math.floor(pos);
    const hi = Math.ceil(pos);
    if (lo === hi) return sorted[lo];
    return sorted[lo] + (sorted[hi] - sorted[lo]) * (pos - lo);
  }

  function summarizeIssueAgingItems(items, refMs) {
    const counts = { '<7d': 0, '7-30d': 0, '30-90d': 0, '>90d': 0 };
    const ages = [];
    for (const item of (items || [])) {
      const age = resolveAgeDays(item, refMs);
      if (age == null) continue;
      ages.push(age);
      if (age < 7) counts['<7d']++;
      else if (age < 30) counts['7-30d']++;
      else if (age < 90) counts['30-90d']++;
      else counts['>90d']++;
    }
    ages.sort((a, b) => a - b);
    const med = percentileAsc(ages, 50);
    return {
      count: Array.isArray(items) ? items.length : 0,
      median_age_days: med == null ? null : Math.round(med * 10) / 10,
      oldest_age_days: ages.length ? Math.round(ages[ages.length - 1] * 10) / 10 : null,
      aging: ISSUE_AGING_BUCKETS.map((b) => ({ bucket: b.key, count: counts[b.key] })),
    };
  }

  function normalizeAgingGroup(raw) {
    if (!raw || typeof raw !== 'object') return null;
    const byKey = new Map();
    if (Array.isArray(raw.aging)) {
      for (const entry of raw.aging) {
        if (entry && typeof entry.bucket === 'string' && finite(entry.count)) {
          byKey.set(entry.bucket, Math.max(0, Number(entry.count)));
        }
      }
    }
    const aging = ISSUE_AGING_BUCKETS.map((b) => ({ bucket: b.key, count: byKey.get(b.key) ?? 0 }));
    const bucketSum = aging.reduce((acc, a) => acc + a.count, 0);
    const count = finite(raw.count) ? Math.max(0, Number(raw.count)) : bucketSum;
    return {
      count,
      median_age_days: finite(raw.median_age_days) ? Number(raw.median_age_days) : null,
      oldest_age_days: finite(raw.oldest_age_days) ? Number(raw.oldest_age_days) : null,
      aging,
    };
  }

  function resolveOpenPrAging(dhWip, prs, snap, opts = {}) {
    const b = dhWip?.aging_buckets;
    if (b && typeof b === 'object' && ['lt_24h', 'd1_3', 'd3_7', 'gt_7d'].some((k) => finite(b[k]))) {
      const lt24 = finite(b.lt_24h) ? Math.max(0, Number(b.lt_24h)) : 0;
      const d13 = finite(b.d1_3) ? Math.max(0, Number(b.d1_3)) : 0;
      const d37 = finite(b.d3_7) ? Math.max(0, Number(b.d3_7)) : 0;
      const gt7 = finite(b.gt_7d) ? Math.max(0, Number(b.gt_7d)) : 0;
      return {
        lt_24h: lt24,
        d1_3: d13,
        d3_7: d37,
        gt_7d: gt7,
        total: lt24 + d13 + d37 + gt7,
        scopeLabel: '非草稿',
      };
    }
    const rawItems = Array.isArray(prs?.items) ? prs.items : [];
    if (!rawItems.length) return null;
    const nonDraft = rawItems.filter((p) => !p?.draft);
    const pool = nonDraft.length ? nonDraft : rawItems;
    const refMs = parseIsoMs(snap?.generated_at) ?? (opts.archived ? null : Date.now());
    let lt24 = 0, d13 = 0, d37 = 0, gt7 = 0, counted = 0;
    for (const p of pool) {
      const age = resolveAgeDays(p, refMs);
      if (age == null) continue;
      counted++;
      if (age < 1) lt24++;
      else if (age < 3) d13++;
      else if (age < 7) d37++;
      else gt7++;
    }
    if (!counted) return null;
    return {
      lt_24h: lt24,
      d1_3: d13,
      d3_7: d37,
      gt_7d: gt7,
      total: counted,
      scopeLabel: nonDraft.length ? '非草稿' : '含草稿',
    };
  }

  function summarizeClosedRecentDwell(closedItems, winDays, refMs) {
    if (!Array.isArray(closedItems) || !closedItems.length) {
      return { total: null, feature: null, bug: null };
    }
    const cutoffMs = refMs != null ? refMs - winDays * 86_400_000 : null;
    const buckets = { total: [], feature: [], bug: [] };
    for (const item of closedItems) {
      const createdMs = parseIsoMs(item?.created_at);
      const closedMs = parseIsoMs(item?.closed_at);
      if (createdMs == null || closedMs == null || closedMs < createdMs) continue;
      if (cutoffMs != null && closedMs < cutoffMs) continue;
      const h = (closedMs - createdMs) / 3_600_000;
      buckets.total.push(h);
      const { isFeature, isBug } = classifyIssueType(item?.labels);
      if (isFeature) buckets.feature.push(h);
      if (isBug) buckets.bug.push(h);
    }
    const make = (arr) => {
      if (!arr.length) return { samples: 0, p50_hours: null, p90_hours: null };
      const sorted = arr.slice().sort((a, b) => a - b);
      return {
        samples: sorted.length,
        p50_hours: Math.round(percentileAsc(sorted, 50) * 100) / 100,
        p90_hours: Math.round(percentileAsc(sorted, 90) * 100) / 100,
      };
    };
    if (!buckets.total.length) return { total: null, feature: null, bug: null };
    return {
      total: make(buckets.total),
      feature: make(buckets.feature),
      bug: make(buckets.bug),
    };
  }

  function resolveIssueTimeByType(iss, dhIss, snap, opts = {}) {
    const winDays = opts.window === '30d' ? 30 : 7;
    const refMs = parseIsoMs(snap?.generated_at) ?? (opts.archived ? null : Date.now());
    const hasPrecomputed = Boolean(iss?.aging_by_type && typeof iss.aging_by_type === 'object' && iss.aging_by_type.total);

    let agingTotal = null;
    let agingFeature = null;
    let agingBug = null;
    let sampled = false;

    if (hasPrecomputed) {
      agingTotal = normalizeAgingGroup(iss.aging_by_type.total);
      agingFeature = normalizeAgingGroup(iss.aging_by_type.feature);
      agingBug = normalizeAgingGroup(iss.aging_by_type.bug);
    } else if (iss) {
      const openItems = Array.isArray(iss.items) ? iss.items : [];
      const fromItemsTotal = summarizeIssueAgingItems(openItems, refMs);
      const featureItems = [];
      const bugItems = [];
      for (const item of openItems) {
        const { isFeature, isBug } = classifyIssueType(item?.labels);
        if (isFeature) featureItems.push(item);
        if (isBug) bugItems.push(item);
      }
      agingFeature = summarizeIssueAgingItems(featureItems, refMs);
      agingBug = summarizeIssueAgingItems(bugItems, refMs);

      if (Array.isArray(iss.aging) && iss.aging.length) {
        agingTotal = normalizeAgingGroup({
          count: pickFinite(iss.open_count, fromItemsTotal.count),
          median_age_days: pickFinite(iss.median_age_days, fromItemsTotal.median_age_days),
          oldest_age_days: pickFinite(iss.oldest_age_days, fromItemsTotal.oldest_age_days),
          aging: iss.aging,
        });
      } else {
        agingTotal = fromItemsTotal;
      }

      const knownOpen = Math.max(Number(iss.preview_total || 0), Number(iss.open_count || 0));
      if (knownOpen > openItems.length && openItems.length > 0) sampled = true;
    }

    const rawByType = dhIss?.by_type && typeof dhIss.by_type === 'object' ? dhIss.by_type : null;
    const hasUsableObsByType = Boolean(rawByType && rawByType.available !== false);
    const byTypeUncollected = rawByType && finite(rawByType.uncollected_count) ? Number(rawByType.uncollected_count) : 0;
    const byTypeCoveragePct = rawByType && finite(rawByType.label_coverage_pct) ? Number(rawByType.label_coverage_pct) : null;
    const hasObsTotalClose = finite(dhIss?.close_cycle?.p50_hours) || Number(dhIss?.close_cycle?.samples || 0) > 0;
    const closedFallback = (!hasUsableObsByType || !hasObsTotalClose)
      ? summarizeClosedRecentDwell(iss?.closed_recent, winDays, refMs)
      : { total: null, feature: null, bug: null };

    const defs = [
      { key: 'total', label: '总计', tone: 'neutral', aging: agingTotal, obs: dhIss || null, useFallbackClose: !hasObsTotalClose, fallbackClose: closedFallback.total },
      { key: 'feature', label: 'Feature', tone: 'info', aging: agingFeature, obs: hasUsableObsByType ? rawByType.feature : null, useFallbackClose: !hasUsableObsByType, fallbackClose: closedFallback.feature },
      { key: 'bug', label: 'Bug', tone: 'bad', aging: agingBug, obs: hasUsableObsByType ? rawByType.bug : null, useFallbackClose: !hasUsableObsByType, fallbackClose: closedFallback.bug },
    ];

    const groups = defs.map((d) => {
      const a = d.aging || { count: null, median_age_days: null, oldest_age_days: null, aging: ISSUE_AGING_BUCKETS.map((b) => ({ bucket: b.key, count: 0 })) };
      const openCount = pickFinite(a.count, d.obs?.open_backlog);
      const obsClose = d.obs?.close_cycle && (finite(d.obs.close_cycle.p50_hours) || Number(d.obs.close_cycle.samples || 0) > 0)
        ? d.obs.close_cycle
        : null;
      const closeCycle = obsClose || (d.useFallbackClose ? d.fallbackClose : null) || d.obs?.close_cycle || null;
      const ttfr = d.obs?.ttfr || null;
      return {
        key: d.key,
        label: d.label,
        tone: d.tone,
        openCount,
        medianAge: a.median_age_days,
        oldestAge: a.oldest_age_days,
        aging: a.aging,
        ttfr,
        closeCycle,
        leadTime: d.obs?.lead_time || null,
        closedCount: pickFinite(d.obs?.closed, closeCycle?.samples),
      };
    });

    return {
      groups,
      sampled,
      byTypePending: Boolean(rawByType && rawByType.available === false),
      byTypeUncollected,
      byTypeCoveragePct,
    };
  }

  function renderIssueTimeBreakdown(iss, dhIss, snap, opts = {}) {
    const topLabels = Array.isArray(iss?.labels)
      ? iss.labels.filter((l) => l && l.name && Number(l.count) > 0).slice(0, 8)
      : [];
    const topLabelsHtml = topLabels.length
      ? `<div class="mgmt-label-row"><span class="mgmt-label-row-title">高频标签</span>${topLabels.map((l) => `<span class="mgmt-label-tag"><i style="background:${safeHex(l.color)}"></i>${esc(l.name)} <b class="num">${n(l.count)}</b></span>`).join('')}</div>`
      : '';

    const hasAgingSource = Boolean(
      iss && (
        (iss.aging_by_type && iss.aging_by_type.total)
        || (Array.isArray(iss.aging) && iss.aging.length)
        || (Array.isArray(iss.items) && iss.items.length)
        || finite(iss.open_count)
      ),
    );
    const hasLifecycleSource = Boolean(
      dhIss?.available
      || finite(dhIss?.close_cycle?.p50_hours)
      || finite(dhIss?.ttfr?.p50_hours)
      || (Array.isArray(iss?.closed_recent) && iss.closed_recent.length),
    );
    if (!hasAgingSource && !hasLifecycleSource && !topLabelsHtml) return '';

    const { groups, sampled, byTypePending, byTypeUncollected, byTypeCoveragePct } = resolveIssueTimeByType(iss, dhIss, snap, opts);
    const cardsHtml = groups.map((g) => {
      const segments = ISSUE_AGING_BUCKETS.map((b) => {
        const hit = (g.aging || []).find((a) => a.bucket === b.key);
        return { label: b.label, count: Number(hit?.count || 0), color: b.color };
      });
      const bucketTotal = segments.reduce((acc, s) => acc + s.count, 0);
      const barHtml = bucketTotal > 0
        ? `<div class="mgmt-stack-bar" role="img" aria-label="${esc(`${g.label} 存量年龄分布`)}">${segments.filter((s) => s.count > 0).map((s) => {
            const share = (s.count / bucketTotal) * 100;
            return `<span style="width:${share.toFixed(1)}%;background:${s.color}" title="${esc(`${g.label} ${s.label}: ${n(s.count)} 项`)}"></span>`;
          }).join('')}</div>`
        : '';
      const legendHtml = bucketTotal > 0
        ? `<div class="mgmt-stack-legend">${segments.map((s) => `<span><i style="background:${s.color}"></i>${esc(s.label)} <b class="num">${n(s.count)}</b></span>`).join('')}</div>`
        : `<div class="mgmt-issue-type-empty">当前无开放${g.key === 'total' ? '' : ` ${esc(g.label)}`} Issue</div>`;

      const ttfrTip = g.ttfr && (finite(g.ttfr.p90_hours) || Number(g.ttfr.samples || 0) > 0)
        ? `P50 ${hours(g.ttfr.p50_hours)} · P90 ${hours(g.ttfr.p90_hours)} · 样本 ${n(g.ttfr.samples)}`
        : '';
      const closeTip = g.closeCycle && (finite(g.closeCycle.p90_hours) || Number(g.closeCycle.samples || 0) > 0)
        ? `P50 ${hours(g.closeCycle.p50_hours)} · P90 ${hours(g.closeCycle.p90_hours)} · 样本 ${n(g.closeCycle.samples)}`
        : '';

      const kpis = [
        { label: '存量中位龄', val: finite(g.medianAge) ? `${Number(g.medianAge).toFixed(1)} 天` : '—', tipText: '' },
        { label: '最久滞留', val: finite(g.oldestAge) ? `${Math.round(Number(g.oldestAge))} 天` : '—', tipText: '' },
        { label: '首次响应 P50', val: hours(g.ttfr?.p50_hours), tipText: ttfrTip },
        { label: '闭环周期 P50', val: hours(g.closeCycle?.p50_hours), tipText: closeTip },
      ];
      const openBadge = finite(g.openCount) ? `开放 ${n(g.openCount)} 项` : '开放 —';
      return `<div class="mgmt-issue-type-card is-${g.key}" data-testid="mgmt-issue-time-${g.key}">
        <div class="mgmt-issue-type-head">
          ${pill(g.label, g.tone)}
          <span class="mgmt-issue-type-count num">${esc(openBadge)}</span>
        </div>
        <div class="mgmt-issue-time-kpis">${kpis.map((k) => `<div class="mgmt-issue-time-kpi"${k.tipText ? ` title="${esc(k.tipText)}"` : ''}><span class="mgmt-issue-time-kpi-lbl">${esc(k.label)}</span><span class="mgmt-issue-time-kpi-val num">${esc(k.val)}</span></div>`).join('')}</div>
        ${barHtml}
        ${legendHtml}
      </div>`;
    }).join('');

    const noteParts = ['按标签区分：Feature（feature / enhancement）· Bug（bug / defect）'];
    if (sampled) noteParts.push('基于开放快照抽样');
    if (byTypePending) noteParts.push('生命周期标签待回填');
    else if (byTypeUncollected > 0 && finite(byTypeCoveragePct)) noteParts.push(`生命周期标签已覆盖 ${pct(byTypeCoveragePct)}`);
    const rightNote = noteParts.join(' · ');
    return `<div class="mgmt-sub-block mgmt-issue-time-block" data-testid="mgmt-issue-time-breakdown">
      <div class="mgmt-sub-head">
        <span class="mgmt-sub-title">Issue 时间统计（总计 / Feature / Bug）</span>
        <span class="mgmt-sub-note">${esc(rightNote)}</span>
      </div>
      <div class="mgmt-issue-time-grid">${cardsHtml}</div>
      ${topLabelsHtml}
    </div>`;
  }

  function renderWorkflowMeters(title, rows, rightNote = '') {
    if (!Array.isArray(rows) || !rows.length) return '';
    return `<div class="mgmt-sub-block">
      <div class="mgmt-sub-head">
        <span class="mgmt-sub-title">${esc(title)}</span>
        ${rightNote ? `<span class="mgmt-sub-note num">${esc(rightNote)}</span>` : ''}
      </div>
      <div class="mgmt-meter-list">${rows.map((r) => {
        const w = finite(r.pct) ? Math.max(0, Math.min(100, Number(r.pct))) : 0;
        const tone = r.tone || (finite(r.pct) ? (Number(r.pct) >= 90 ? 'good' : Number(r.pct) >= 75 ? 'warn' : 'bad') : 'neutral');
        const zeroBad = w === 0 && tone === 'bad';
        return `<div class="mgmt-meter-row">
          <span class="mgmt-meter-name" title="${esc(r.name)}">${esc(r.name)}</span>
          <span class="mgmt-meter-track${zeroBad ? ' is-zero-bad' : ''}"><span class="mgmt-meter-fill is-${tone}" style="width:${w.toFixed(1)}%"></span></span>
          <span class="mgmt-meter-val num">${esc(r.valText)}</span>
        </div>`;
      }).join('')}</div>
    </div>`;
  }

  // ---------------------------------------------------------------- Boolean label rule engine (AND / OR / NOT)

  function extractItemLabelSet(labels) {
    const set = new Set();
    if (!Array.isArray(labels)) return set;
    for (const raw of labels) {
      const name = typeof raw === 'string' ? raw : raw?.name;
      const clean = String(name ?? '').trim().toLowerCase();
      if (clean) set.add(clean);
    }
    return set;
  }

  function evaluateLabelRule(rule, labels) {
    if (!rule || typeof rule !== 'object') return false;
    const set = labels instanceof Set ? labels : extractItemLabelSet(labels);
    const visit = (node, depth) => {
      if (!node || typeof node !== 'object' || depth > 10) return false;
      if (node.op === 'label') {
        const target = String(node.label ?? '').trim().toLowerCase();
        return target.length > 0 && set.has(target);
      }
      if (node.op === 'and') {
        return Array.isArray(node.rules) && node.rules.length > 0 && node.rules.every((r) => visit(r, depth + 1));
      }
      if (node.op === 'or') {
        return Array.isArray(node.rules) && node.rules.some((r) => visit(r, depth + 1));
      }
      if (node.op === 'not') {
        return !visit(node.rule, depth + 1);
      }
      return false;
    };
    return visit(rule, 0);
  }

  function formatLabelRuleText(rule, parentOp = '') {
    if (!rule || typeof rule !== 'object') return '';
    if (rule.op === 'label') return String(rule.label || '').trim();
    if (rule.op === 'not') {
      const inner = formatLabelRuleText(rule.rule, '');
      if (!inner) return '';
      const needParen = rule.rule && (rule.rule.op === 'and' || rule.rule.op === 'or');
      return needParen ? `非 (${inner})` : `非 ${inner}`;
    }
    if (rule.op === 'and' || rule.op === 'or') {
      const sep = rule.op === 'and' ? ' 与 ' : ' 或 ';
      const parts = (Array.isArray(rule.rules) ? rule.rules : [])
        .map((child) => formatLabelRuleText(child, rule.op))
        .filter(Boolean);
      if (!parts.length) return '';
      const joined = parts.join(sep);
      const needParen = parts.length > 1 && parentOp && parentOp !== rule.op;
      return needParen ? `(${joined})` : joined;
    }
    return '';
  }

  function collectLabelColorMap(snap) {
    const map = new Map();
    const put = (name, color) => {
      const key = String(name || '').trim().toLowerCase();
      if (!key || map.has(key)) return;
      if (color && /^[0-9a-f]{3,6}$/i.test(String(color).trim())) {
        map.set(key, `#${String(color).trim()}`);
      }
    };
    const iss = snap?.sections?.issues?.data;
    const prs = snap?.sections?.prs?.data;
    if (iss?.label_colors && typeof iss.label_colors === 'object') {
      for (const [name, color] of Object.entries(iss.label_colors)) put(name, color);
    }
    for (const l of (iss?.label_catalog || [])) {
      if (l && typeof l === 'object') put(l.name, l.color);
    }
    for (const l of (iss?.labels || [])) put(l?.name, l?.color);
    for (const list of [iss?.items, iss?.closed_recent, prs?.items, prs?.recent_merged, prs?.recent_closed_unmerged]) {
      for (const item of (list || [])) {
        for (const l of (item?.labels || [])) {
          if (l && typeof l === 'object') put(l.name, l.color);
        }
      }
    }
    return map;
  }

  function formatLabelRuleHtml(rule, colorMap, parentOp = '') {
    if (!rule || typeof rule !== 'object') return '';
    if (rule.op === 'label') {
      const name = String(rule.label || '').trim();
      if (!name) return '';
      const color = colorMap?.get(name.toLowerCase()) || 'var(--s1)';
      return `<span class="mgmt-rule-label"><i style="background:${esc(color)}"></i>${esc(name)}</span>`;
    }
    if (rule.op === 'not') {
      const inner = formatLabelRuleHtml(rule.rule, colorMap, '');
      if (!inner) return '';
      const needParen = rule.rule && (rule.rule.op === 'and' || rule.rule.op === 'or');
      return `<span class="mgmt-rule-op is-not">非</span>${needParen ? `<span class="mgmt-rule-paren">(</span>${inner}<span class="mgmt-rule-paren">)</span>` : inner}`;
    }
    if (rule.op === 'and' || rule.op === 'or') {
      const opBadge = rule.op === 'and'
        ? '<span class="mgmt-rule-op is-and">与</span>'
        : '<span class="mgmt-rule-op is-or">或</span>';
      const parts = (Array.isArray(rule.rules) ? rule.rules : [])
        .map((child) => formatLabelRuleHtml(child, colorMap, rule.op))
        .filter(Boolean);
      if (!parts.length) return '';
      const joined = parts.join(opBadge);
      const needParen = parts.length > 1 && parentOp && parentOp !== rule.op;
      return needParen ? `<span class="mgmt-rule-paren">(</span>${joined}<span class="mgmt-rule-paren">)</span>` : joined;
    }
    return '';
  }

  function collectSnapshotItemsWithMeta(snap, kind, scope = 'open') {
    const out = [];
    const seen = new Set();
    const pushList = (list, defaultState) => {
      if (!Array.isArray(list)) return 0;
      let added = 0;
      for (const item of list) {
        if (!item || typeof item !== 'object') continue;
        const num = Number(item.number);
        if (!Number.isFinite(num) || seen.has(num)) continue;
        seen.add(num);
        added++;
        out.push({ ...item, _filterState: item.merged_at ? 'merged' : (item.closed_at ? 'closed' : (item.state || defaultState)) });
      }
      return added;
    };

    let truncated = false;
    let poolCount = 0;
    let totalCount = 0;
    let rangeHint = '';
    const notePool = (listLen, knownTotal) => {
      const capTotal = Math.max(listLen, Number.isFinite(Number(knownTotal)) ? Number(knownTotal) : 0);
      poolCount += listLen;
      totalCount += capTotal;
      if (capTotal > listLen) truncated = true;
    };

    if (kind === 'prs') {
      const prs = snap?.sections?.prs?.data;
      if (scope === 'open' || scope === 'all') {
        const openList = Array.isArray(prs?.items) ? prs.items : [];
        pushList(openList, 'open');
        notePool(openList.length, Math.max(Number(prs?.preview_total || 0), Number(prs?.open_count || 0)));
      }
      if (scope === 'recent_merged' || scope === 'all') {
        const mergedList = Array.isArray(prs?.recent_merged) ? prs.recent_merged : [];
        pushList(mergedList, 'merged');
        notePool(mergedList.length, Math.max(Number(prs?.recent_merged_total || 0), Number(prs?.merged_30d || 0)));
      }
      if (scope === 'all') {
        const closedList = Array.isArray(prs?.recent_closed_unmerged) ? prs.recent_closed_unmerged : [];
        pushList(closedList, 'closed');
        notePool(closedList.length, Math.max(Number(prs?.recent_closed_unmerged_total || 0), Number(prs?.closed_unmerged_30d || 0)));
      }
      rangeHint = scope === 'recent_merged' ? '近 30 天已合入' : scope === 'all' ? '开放及近 30 天已闭' : '开放';
    } else {
      const iss = snap?.sections?.issues?.data;
      if (scope === 'open' || scope === 'all') {
        const openList = Array.isArray(iss?.items) ? iss.items : [];
        pushList(openList, 'open');
        notePool(openList.length, Math.max(Number(iss?.preview_total || 0), Number(iss?.open_count || 0)));
      }
      if (scope === 'closed_recent' || scope === 'all') {
        const closedList = Array.isArray(iss?.closed_recent) ? iss.closed_recent : [];
        pushList(closedList, 'closed');
        notePool(closedList.length, Math.max(Number(iss?.closed_recent_total || 0), Number(iss?.counts?.closed_30d || 0)));
      }
      rangeHint = scope === 'closed_recent' ? '近 30 天已关闭' : scope === 'all' ? '开放及近 30 天已关' : '开放';
    }

    out.sort((a, b) => {
      const ta = String(a.updated_at || a.merged_at || a.closed_at || a.created_at || '');
      const tb = String(b.updated_at || b.merged_at || b.closed_at || b.created_at || '');
      return tb.localeCompare(ta);
    });
    return {
      items: out,
      truncated,
      poolCount,
      totalCount: Math.max(poolCount, totalCount),
      rangeHint,
    };
  }

  function collectSnapshotItems(snap, kind, scope = 'open') {
    return collectSnapshotItemsWithMeta(snap, kind, scope).items;
  }

  function renderMatchedItemRow(item, kind, repoUrl) {
    const base = repoUrl && safeHref(repoUrl) ? repoUrl.replace(/\/+$/, '') : '';
    const href = item.url || (base ? `${base}/${kind === 'prs' ? 'pull' : 'issues'}/${item.number}` : '');
    const titleHtml = extLink(href, `<span class="mgmt-item-num">#${esc(item.number)}</span> <span class="mgmt-item-text">${esc(item.title || '')}</span>`);
    const labelsHtml = Array.isArray(item.labels) && item.labels.length
      ? `<span class="mgmt-match-labels">${item.labels.slice(0, 6).map((l) => {
          const name = typeof l === 'string' ? l : l?.name;
          const color = typeof l === 'object' ? l?.color : '';
          if (!name) return '';
          return `<span class="mgmt-label-tag"><i style="background:${safeHex(color)}"></i>${esc(name)}</span>`;
        }).join('')}</span>`
      : '';
    const metaParts = [];
    if (kind === 'prs') {
      if (item._filterState === 'merged' || item.merged_at) metaParts.push(pill('已合入', 'good'));
      else if (item._filterState === 'closed' || item.closed_at) metaParts.push(pill('已关闭', 'neutral'));
      else if (item.draft) metaParts.push(pill('草稿', 'neutral'));
      else {
        const ciState = item.ci?.state || item.ci_state || '';
        if (ciState === 'failure') metaParts.push(pill('CI 失败', 'bad'));
        else if (ciState === 'success') metaParts.push(pill('CI 通过', 'good'));
        if (item.waiting_review) metaParts.push(pill('待评审', 'warn'));
      }
      if (finite(item.age_days)) metaParts.push(`<span class="mgmt-card-list-meta num">${Math.round(Number(item.age_days))} 天</span>`);
    } else {
      if (item._filterState === 'closed' || item.closed_at) metaParts.push(pill('已关闭', 'neutral'));
      if (Array.isArray(item.assignees) && item.assignees.length) {
        metaParts.push(`<span class="mgmt-card-list-meta">@${esc(item.assignees.slice(0, 2).join(', '))}</span>`);
      }
      if (finite(item.age_days)) metaParts.push(`<span class="mgmt-card-list-meta num">${Math.round(Number(item.age_days))} 天</span>`);
    }
    return `<li class="mgmt-match-row">
      <div class="mgmt-match-main">
        <div class="mgmt-match-title">${titleHtml}</div>
        ${labelsHtml}
      </div>
      <div class="mgmt-match-meta">${metaParts.join('')}</div>
    </li>`;
  }

  function renderFilterGroupsBlock(groups, snap, kind, repoUrl) {
    const list = Array.isArray(groups) ? groups.filter((g) => g && g.title && g.rule) : [];
    if (!list.length) return '';
    const colorMap = collectLabelColorMap(snap);
    const kindName = kind === 'prs' ? 'PR' : 'Issue';
    const cardsHtml = list.map((g, idx) => {
      const scope = g.scope || 'open';
      const { items: candidates, truncated, poolCount, totalCount, rangeHint } = collectSnapshotItemsWithMeta(snap, kind, scope);
      const matched = candidates.filter((item) => evaluateLabelRule(g.rule, item.labels));
      const limit = Number.isFinite(Number(g.max_items)) && Number(g.max_items) > 0 ? Math.min(100, Number(g.max_items)) : 20;
      const capped = matched.slice(0, limit);
      const preview = capped.slice(0, 10);
      const rest = capped.slice(10);
      const ruleHtml = formatLabelRuleHtml(g.rule, colorMap);
      const scopeLabel = FILTER_SCOPE_LABELS[scope] || FILTER_SCOPE_LABELS.open;
      const countLabel = truncated ? `≥ ${n(matched.length)} 条（快照抽样）` : `${n(matched.length)} 条`;
      const truncNoteHtml = truncated
        ? `<div class="mgmt-filter-trunc-note">快照当前保留最近 ${n(poolCount)} / ${n(totalCount)} 条${esc(rangeHint)}${kindName}，实际命中总数可能高于当前抽样列表。</div>`
        : '';
      const listHtml = preview.length
        ? `<ul class="mgmt-match-list">${preview.map((it) => renderMatchedItemRow(it, kind, repoUrl)).join('')}</ul>${
            rest.length
              ? `<details class="mgmt-match-more"><summary>展开其余 ${n(rest.length)} 条${matched.length > capped.length ? `（已按上限展示前 ${n(capped.length)} / 共 ${n(matched.length)} 条）` : ''}</summary><ul class="mgmt-match-list">${rest.map((it) => renderMatchedItemRow(it, kind, repoUrl)).join('')}</ul></details>`
              : (matched.length > capped.length ? `<div class="mgmt-sub-note">已按上限展示前 ${n(capped.length)} / 共 ${n(matched.length)} 条</div>` : '')
          }`
        : `<div class="mgmt-match-empty">当前${truncated ? '快照抽样范围内' : ''}无符合该规则的${kindName}</div>`;
      return `<div class="mgmt-filter-group" data-testid="mgmt-filter-group-${esc(kind)}-${idx}">
        <div class="mgmt-filter-group-head">
          <div class="mgmt-filter-group-title-wrap">
            <h4 class="mgmt-filter-group-title">${esc(g.title)}</h4>
            <span class="mgmt-origin-tag">${esc(scopeLabel)}</span>
            ${pill(countLabel, truncated ? 'warn' : (matched.length > 0 ? 'info' : 'neutral'))}
          </div>
        </div>
        ${ruleHtml ? `<div class="mgmt-filter-rule-strip"><span class="mgmt-filter-rule-lbl">筛选规则：</span><span class="mgmt-filter-rule-expr">${ruleHtml}</span></div>` : ''}
        ${truncNoteHtml}
        ${listHtml}
      </div>`;
    }).join('');
    return `<div class="mgmt-filter-groups" data-testid="mgmt-filter-groups-${esc(kind)}">
      <div class="mgmt-sub-head">
        <span class="mgmt-sub-title">标签组合筛选清单（${n(list.length)} 组）</span>
        <span class="mgmt-sub-note">按与 / 或 / 非标签规则实时筛选当前快照${kindName}</span>
      </div>
      <div class="mgmt-filter-group-list">${cardsHtml}</div>
    </div>`;
  }

  // ---------------------------------------------------------------- PR lifecycle stage timing breakdown

  function renderPrStageTiming(delivery, prs, opts = {}) {
    const rawDwell = delivery?.observability?.dwell || null;
    if (opts.archived && !rawDwell) {
      return `<div class="mgmt-sub-block mgmt-stage-block" data-testid="mgmt-pr-stage-timing">
        <div class="mgmt-sub-head">
          <span class="mgmt-sub-title">PR 各阶段处理时间统计</span>
          <span class="mgmt-sub-note">当周归档状态</span>
        </div>
        <div class="dv-flow-bar is-empty" data-testid="mgmt-pr-stage-bar" data-empty="true"><span>该历史周期封存时未采集到 PR 阶段耗时样本（未混入实时数据）</span></div>
      </div>`;
    }
    const dwell = rawDwell || {};
    const ttfr = dwell.ttfr || {};
    const stages = [
      {
        key: 'draft_to_ready',
        step: '①',
        label: 'Draft → Ready',
        color: 's7',
        summary: dwell.draft_to_ready || {},
        note: '草稿打磨停留',
      },
      {
        key: 'ttfr',
        step: '②',
        label: '首次有效反馈 (TTFR)',
        color: 's1',
        summary: ttfr,
        note: `≤30m ${pct(ttfr.within_30m_pct)} · ≤1h ${pct(ttfr.within_1h_pct)}`,
      },
      {
        key: 'review_to_approval',
        step: '③',
        label: '检视 → 正式批准',
        color: 's4',
        summary: dwell.review_to_approval || {},
        note: `往返 P50 ${rounds(dwell.review_rounds?.p50)} / P95 ${rounds(dwell.review_rounds?.p95)} · 退回 ${pct(dwell.changes_requested_rate_pct)}`,
      },
      {
        key: 'approval_to_merge',
        step: '④',
        label: '获批 → 合入',
        color: 's3',
        summary: dwell.approval_to_merge || {},
        note: '等待 CI、队列与解冲',
      },
    ];
    const p50Vals = stages.map((s) => (finite(s.summary?.p50_hours) ? Math.max(0, Number(s.summary.p50_hours)) : 0));
    const totalP50 = p50Vals.reduce((acc, v) => acc + v, 0);
    const flowBar = totalP50 > 0
      ? `<div class="dv-flow-bar" role="img" aria-label="PR 四段生命周期 P50 耗时比例分布" data-testid="mgmt-pr-stage-bar">${stages.map((s, idx) => {
          const val = p50Vals[idx];
          if (val <= 0) return '';
          const share = (val / totalP50) * 100;
          const labelTip = `${s.step} ${s.label}\nP50：${hours(s.summary?.p50_hours)}（占四段和 ${share.toFixed(1)}%）\nP90：${hours(s.summary?.p90_hours)} · 样本 ${n(s.summary?.samples)}`;
          return `<span class="dv-flow-seg" style="flex-grow:${Math.max(val, totalP50 * 0.03).toFixed(3)};--c: var(--${s.color})"${tipAttr(labelTip)}><span class="dv-flow-seg-lbl">${share >= 12 ? `${esc(s.step)} ${share.toFixed(0)}%` : ''}</span></span>`;
        }).join('')}</div>`
      : '<div class="dv-flow-bar is-empty" data-testid="mgmt-pr-stage-bar" data-empty="true"><span>当前统计窗口暂无四段停留 P50 样本</span></div>';

    const stageCards = stages.map((s) => {
      const sum = s.summary || {};
      const share = totalP50 > 0 && finite(sum.p50_hours)
        ? `${((Math.max(0, Number(sum.p50_hours)) / totalP50) * 100).toFixed(0)}%`
        : null;
      return `<div class="dv-stage-card" data-testid="mgmt-pr-stage-${s.key}">
        <div class="dv-stage-top">
          <span class="dv-stage-name"><i class="dv-stage-dot" style="--c: var(--${s.color})"></i>${esc(s.step)} ${esc(s.label)}</span>
          ${share ? `<span class="dv-stage-share num">${share}</span>` : ''}
        </div>
        <div class="dv-stage-val num">${hours(sum.p50_hours)}</div>
        <div class="dv-stage-sub num">P90 ${hours(sum.p90_hours)} · 样本 ${n(sum.samples)}</div>
        <div class="dv-stage-note">${esc(s.note)}</div>
      </div>`;
    }).join('');

    const footerParts = [
      `<span><b>Ready → 合入总耗时</b> P50 ${esc(hours(dwell.ready_to_merge?.p50_hours))} / P90 ${esc(hours(dwell.ready_to_merge?.p90_hours))}（样本 ${n(dwell.ready_to_merge?.samples)}）</span>`,
      `<span><b>工作时段 TTFR</b> P50 ${esc(hours(ttfr.working_hours?.p50_hours))} / P90 ${esc(hours(ttfr.working_hours?.p90_hours))}（${n(ttfr.working_hours?.samples)}）</span>`,
      `<span><b>非工作时段 TTFR</b> P50 ${esc(hours(ttfr.non_working_hours?.p50_hours))} / P90 ${esc(hours(ttfr.non_working_hours?.p90_hours))}（${n(ttfr.non_working_hours?.samples)}）</span>`,
    ];
    if (!finite(dwell.ready_to_merge?.p50_hours) && finite(prs?.median_time_to_merge_h)) {
      footerParts.push(`<span><b>近 30 天快照合入参考</b> 中位 ${esc(hours(prs.median_time_to_merge_h))}${finite(prs?.p90_time_to_merge_h) ? ` / P90 ${esc(hours(prs.p90_time_to_merge_h))}` : ''}</span>`);
    }

    return `<div class="mgmt-sub-block mgmt-stage-block" data-testid="mgmt-pr-stage-timing">
      <div class="mgmt-sub-head">
        <span class="mgmt-sub-title">PR 各阶段处理时间统计</span>
        <span class="mgmt-sub-note">按四段生命周期 P50 / P90 中位耗时拆解，悬停色段查看占比</span>
      </div>
      ${flowBar}
      <div class="dv-stage-grid">${stageCards}</div>
      <div class="dv-dwell-foot num">${footerParts.join('')}</div>
    </div>`;
  }

  // ---------------------------------------------------------------- 4 sequential full-width R&D & Test modules

  // ---------------------------------------------------------------- PR / Commit Gate aggregate summary & CI source helpers

  function isScheduledCatalogWorkflow(w) {
    if (!w || typeof w !== 'object') return false;
    if (w.schedule_status?.is_scheduled) return true;
    if (w.schedule_hint) return true;
    if (Array.isArray(w.triggers) && w.triggers.some((t) => String(t?.event || '').toLowerCase() === 'schedule')) return true;
    return false;
  }

  function formatCronExpressionHint(expr) {
    const raw = String(expr || '').trim();
    if (!raw) return '';
    const parts = raw.split(/\s+/);
    if (parts.length !== 5) return `Cron: ${raw}`;
    const [min, hr, dom, mon, dow] = parts;
    const pad2 = (v) => String(v).padStart(2, '0');
    if (/^\d+$/.test(min) && /^\d+$/.test(hr) && dom === '*' && mon === '*') {
      const utcH = Number(hr);
      const cstH = (utcH + 8) % 24;
      const dayShift = Math.floor((utcH + 8) / 24);
      const hhmm = `${pad2(cstH)}:${pad2(Number(min))}`;
      if (dow === '*') return `每天 ${hhmm}`;
      const dowNames = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'];
      if (/^[0-7]$/.test(dow)) {
        const idx = (Number(dow) % 7 + dayShift) % 7;
        return `每${dowNames[idx]} ${hhmm}`;
      }
    }
    if (/^\d+$/.test(min) && /^\*\/(\d+)$/.test(hr) && dom === '*' && mon === '*' && dow === '*') {
      return `每 ${hr.slice(2)} 小时`;
    }
    if (/^\*\/(\d+)$/.test(min) && hr === '*' && dom === '*' && mon === '*' && dow === '*') {
      return `每 ${min.slice(2)} 分钟`;
    }
    return `Cron: ${raw}`;
  }

  function resolveScheduleFrequency(wf, catalogMatch) {
    const direct = String(wf?.schedule_hint || wf?.schedule_status?.cst_summary || catalogMatch?.schedule_status?.cst_summary || '').trim();
    if (direct) return direct;
    const triggers = Array.isArray(wf?.triggers) ? wf.triggers : (Array.isArray(catalogMatch?.triggers) ? catalogMatch.triggers : []);
    const schedTrigger = triggers.find((t) => String(t?.event || '').toLowerCase() === 'schedule');
    if (schedTrigger) {
      if (typeof schedTrigger.cst_summary === 'string' && schedTrigger.cst_summary.trim()) return schedTrigger.cst_summary.trim();
      if (typeof schedTrigger.cron === 'string' && schedTrigger.cron.trim()) return formatCronExpressionHint(schedTrigger.cron);
      if (Array.isArray(schedTrigger.crons) && schedTrigger.crons.length) {
        const formatted = schedTrigger.crons.map(formatCronExpressionHint).filter(Boolean);
        if (formatted.length) return formatted.slice(0, 2).join(' / ');
      }
    }
    return '定时触发';
  }

  function renderPrGateSummaryBlock(snap, delivery, opts = {}) {
    const enabledTabs = opts.enabledTabs || new Set(['overview', 'management', 'issues', 'prs', 'ci']);
    const isArchived = Boolean(opts.archived);
    const ci = snap?.sections?.ci?.data || null;
    const gate = ci?.gate && typeof ci.gate === 'object' ? ci.gate : null;
    const dhObs = delivery?.observability || null;
    const dhCiGate = dhObs?.ci_gate || null;

    if (isArchived && !gate && !ci?.pull_request && !dhCiGate) {
      return `<div class="mgmt-sub-block mgmt-pr-gate-block" data-testid="mgmt-pr-gate-summary">
        <div class="mgmt-sub-head">
          <span class="mgmt-sub-title">PR / 提交门禁总览</span>
          <span class="mgmt-sub-note">该历史周期封存时未采集到门禁汇总快照</span>
        </div>
      </div>`;
    }

    // Strictly use gate-only metrics (pull_request / pull_request_target / merge_group / push);
    // NEVER read schedule-mixed `ci.main`, `ci.red_streak_main`, `ci.latest_main`, or `ci.failures_7d`.
    const gateAgg = gate?.all || ci?.pull_request || null;
    const gateRate = pickFinite(gateAgg?.success_rate);
    const gateTotal = pickFinite(gateAgg?.total);
    const gateSuccess = pickFinite(gateAgg?.success);
    const firstPassRate = pickFinite(dhCiGate?.first_pass_rate_pct, dhObs?.ci?.ci_first_pass_rate_pct);
    const rerunWaste = pickFinite(dhCiGate?.rerun_waste_rate_pct);
    const gateMainRate = pickFinite(gate?.main?.success_rate);
    const gateMainTotal = pickFinite(gate?.main?.total);
    const gateMainSuccess = pickFinite(gate?.main?.success);
    const durP50 = pickFinite(gateAgg?.median_duration_s);
    const durP90 = pickFinite(gateAgg?.p90_duration_s);
    const gateMainStreak = gate ? (pickFinite(gate.red_streak_main, 0) ?? 0) : null;
    const gateMainLastConcl = gate?.latest_main?.run?.conclusion || '';
    const gateMainHasData = Boolean(gate && ((gateMainTotal ?? 0) > 0 || gate.latest_main?.run));
    const gateMainBroken = Boolean(gateMainHasData && (gateMainStreak > 0 || gateMainLastConcl === 'failure'));
    const gateFailures7d = gate ? (pickFinite(gate.failures_7d, 0) ?? 0) : null;
    const gateWorkflowCount = Array.isArray(ci?.catalog)
      ? ci.catalog.filter((w) => w && w.state === 'active' && !isScheduledCatalogWorkflow(w)).length
      : null;

    const tiles = [
      {
        label: gate ? '门禁总通过率' : 'PR 门禁通过率',
        value: pct(gateRate),
        tone: finite(gateRate) ? (gateRate >= 90 ? 'good' : gateRate >= 75 ? 'warn' : 'bad') : '',
        sub: finite(gateSuccess) && finite(gateTotal) && gateTotal > 0
          ? `通过 ${n(gateSuccess)}/${n(gateTotal)} 次`
          : (gate ? '近期无门禁运行' : '仅 PR 触发采样'),
      },
      {
        label: finite(firstPassRate) ? '门禁首次通过率' : '主干门禁通过率',
        value: finite(firstPassRate) ? pct(firstPassRate) : pct(gateMainRate),
        tone: finite(firstPassRate)
          ? (firstPassRate >= 85 ? 'good' : firstPassRate >= 70 ? 'warn' : 'bad')
          : (finite(gateMainRate) ? (gateMainRate >= 90 ? 'good' : gateMainRate >= 75 ? 'warn' : 'bad') : ''),
        sub: finite(rerunWaste)
          ? `重跑占比 ${pct(rerunWaste)}`
          : (gate
            ? (gateMainTotal > 0 ? `推送/队列 ${n(gateMainSuccess)}/${n(gateMainTotal)}` : '暂无主干推送/队列采样')
            : '待新快照采集'),
      },
      {
        label: '门禁中位耗时',
        value: durSec(durP50),
        sub: finite(durP90)
          ? `P90 ${durSec(durP90)}`
          : (finite(gateWorkflowCount) && gateWorkflowCount > 0 ? `汇总 ${n(gateWorkflowCount)} 条门禁流` : '—'),
      },
      {
        label: '默认分支门禁健康',
        value: !gate ? '—' : (!gateMainHasData ? '暂无记录' : (gateMainBroken ? '主干告警' : '主干绿灯')),
        tone: !gate || !gateMainHasData ? '' : (gateMainBroken ? 'bad' : 'good'),
        sub: !gate
          ? '待新快照采集（不混入定时 CI）'
          : (!gateMainHasData
            ? `近 7 天门禁失败 ${n(gateFailures7d)} 次`
            : (gateMainStreak > 0 ? `连续失败 ${n(gateMainStreak)} 次` : `近 7 天门禁失败 ${n(gateFailures7d)} 次`)),
      },
    ];

    const ciLink = enabledTabs.has('ci') ? '<a class="mgmt-drill-link" href="#ci">明细见 CI 页 ↗</a>' : '';
    return `<div class="mgmt-sub-block mgmt-pr-gate-block" data-testid="mgmt-pr-gate-summary">
      <div class="mgmt-sub-head">
        <span class="mgmt-sub-title">PR / 提交门禁总览</span>
        <div class="mgmt-pr-gate-head-right">
          <span class="mgmt-sub-note">仅汇总 PR、合并队列与推送触发门禁（不含定时 CI）</span>
          ${ciLink}
        </div>
      </div>
      ${renderStatGrid(tiles)}
    </div>`;
  }

  function renderPrModule(snap, delivery, reportData, opts = {}) {
    const win = opts.window === '30d' ? '30d' : '7d';
    const winLabel = win === '30d' ? '近 30 天' : '近 7 天';
    const enabledTabs = opts.enabledTabs || new Set(['overview', 'management', 'issues', 'prs', 'ci']);
    const repoUrl = opts.repoUrl || snap?.repo_url || (reportData?.repository ? `https://github.com/${reportData.repository}` : '');
    const prs = snap?.sections?.prs?.data || null;
    const isArchived = Boolean(opts.archived);
    if (isArchived && !prs && !delivery) {
      return `<section class="mgmt-section" id="mgmt-sec-prs" data-board-block="mgmt-pulse-prs">
        <div class="mgmt-sec-head mgmt-sec-head-split">
          <div class="mgmt-sec-head-left">
            <h2>代码交付 · PR 状况与门禁</h2>
            <div class="mgmt-pill-row">${pill('未采集', 'neutral')}</div>
          </div>
          ${enabledTabs.has('prs') ? '<a class="mgmt-drill-link" href="#prs">查看 PR 页 ↗</a>' : ''}
        </div>
        <article class="card mgmt-pulse-card" id="mgmt-mod-prs" data-testid="mgmt-pulse-prs" data-archive-missing="true">
          <div class="mgmt-card-empty">该历史周期封存时未采集到当周 PR 看板与交付统计快照（未混入当前实时数据）。</div>
        </article>
      </section>`;
    }
    const highlights = reportData?.report?.highlights || { prs: [], issues: [] };
    const filterGroups = Array.isArray(reportData?.filter_groups?.prs) ? reportData.filter_groups.prs : [];
    const dhVel = delivery?.velocity || null;
    const dhQual = delivery?.quality || null;
    const dhObs = delivery?.observability || null;
    const dhWip = dhObs?.wip || null;
    const dhDwell = dhObs?.dwell || null;

    const ops = snap?.sections?.ops?.data || null;
    const releases = snap?.releases || [];
    const qualityRuns = snap?.quality?.runs || [];
    const runsById = new Map(qualityRuns.map((r) => [r.id, r]));
    const latestRel = releases[0] || null;
    const relValRun = latestRel && Array.isArray(latestRel.validation_run_ids)
      ? latestRel.validation_run_ids.map((id) => runsById.get(id)).find(Boolean)
      : null;
    const latestRelTag = latestRel?.tag || ops?.releases?.latest?.tag || delivery?.release?.last_release_tag || null;
    const unreleasedCommits = pickFinite(ops?.releases?.unreleased?.commits);

    const prMergedWin = win === '30d'
      ? pickFinite(dhVel?.merged_30d_count, dhVel?.merged_window_count, dhQual?.merged_30d_default, delivery?.summary?.merged_count, prs?.merged_30d)
      : pickFinite(dhVel?.merged_7d_count, dhVel?.merged_window_count, dhQual?.merged_7d_default, delivery?.summary?.merged_count, sumLastDays(prs?.trend?.merged, 7));
    const prOpenedWin = pickFinite(dhObs?.funnel?.opened, sumLastDays(prs?.trend?.opened, win === '30d' ? 30 : 7));
    const prOpen = pickFinite(prs?.open_count, dhWip?.open_total);
    const prDraft = pickFinite(prs?.draft_count, dhWip?.draft, 0);
    const prMedianH = pickFinite(dhVel?.merge_time_window_p50_hours, dhVel?.merge_time_p50_hours, dhDwell?.ready_to_merge?.p50_hours, delivery?.summary?.merge_p50_hours, prs?.median_time_to_merge_h);
    const prP90H = pickFinite(dhVel?.merge_time_window_p90_hours, dhVel?.merge_time_p90_hours, dhDwell?.ready_to_merge?.p90_hours, prs?.p90_time_to_merge_h);
    const prTtfrP50 = pickFinite(dhDwell?.ttfr?.p50_hours, dhVel?.wait_for_approval_p50_hours);
    const prWaiting = pickFinite(prs?.waiting_review_count, dhWip?.waiting_review, 0);
    const prConflictCount = pickFinite(delivery?.guardrails?.open_conflicts?.conflicted_count, dhWip?.conflicted, 0);
    const prConflictPct = pickFinite(delivery?.guardrails?.open_conflicts?.conflict_ratio_pct, dhObs?.conflicts?.open_conflict_ratio_pct);
    const prCiSuccess = Number(prs?.ci_states?.success || 0);
    const prCiPending = Number(prs?.ci_states?.pending || 0) + Number(prs?.ci_states?.in_progress || 0);
    const prCiFail = Number(prs?.ci_states?.failure || 0);
    const prCiNone = Number(prs?.ci_states?.none || 0) + Number(prs?.ci_states?.unknown || 0);
    const prCiTotal = prCiSuccess + prCiPending + prCiFail + prCiNone;
    const prCiPassPct = prCiTotal > 0 ? (prCiSuccess / prCiTotal) * 100 : null;
    const prRevertsWin = win === '30d' ? pickFinite(dhQual?.reverts_30d_count) : pickFinite(dhQual?.reverts_7d_count);
    const prReviewCov = pickFinite(dhObs?.quality_review?.review_coverage_rate_pct, delivery?.formal_approval?.formal_approved_window_rate_pct);

    const prBadges = [];
    if (isArchived && !prs) prBadges.push(pill('看板快照未采集', 'neutral'));
    if (isArchived && !delivery) prBadges.push(pill('交付耗时未采集', 'neutral'));
    if (latestRel) {
      const relOk = relValRun && relValRun.status === 'completed' && relValRun.conclusion === 'success';
      const relFail = relValRun && relValRun.status === 'completed' && relValRun.conclusion !== 'success';
      prBadges.push(pill(`${latestRel.tag} ${relOk ? '验证通过' : relFail ? '验证异常' : '已发布'}`, relOk ? 'good' : relFail ? 'bad' : 'info'));
    } else if (latestRelTag) {
      prBadges.push(pill(latestRelTag, 'info'));
    }
    if (finite(unreleasedCommits)) prBadges.push(pill(`${n(unreleasedCommits)} 提交待发布`, 'neutral'));
    if (finite(prMedianH)) prBadges.push(pill(`中位合入 ${hours(prMedianH)}`, 'neutral'));
    if (prWaiting > 0) prBadges.push(pill(`${n(prWaiting)} 待评审超期`, 'warn'));
    if (prConflictCount > 0) prBadges.push(pill(`${n(prConflictCount)} 冲突`, 'warn'));
    if (prCiFail > 0) prBadges.push(pill(`${n(prCiFail)} CI 失败`, 'bad'));
    if (!prBadges.length && (prs || delivery)) prBadges.push(pill('流水线状态健康', 'good'));

    const prStatTiles = [
      {
        label: `${winLabel}合入`,
        value: n(prMergedWin),
        tone: finite(prMergedWin) && prMergedWin > 0 ? 'good' : '',
        sub: [finite(prOpen) ? `开放 ${n(prOpen)}` : '', prDraft > 0 ? `草稿 ${n(prDraft)}` : (finite(prOpenedWin) ? `新增 ${n(prOpenedWin)}` : '')].filter(Boolean).join(' · ') || (isArchived ? '看板快照未采集' : '等待快照'),
      },
      {
        label: '合入耗时 P50',
        value: hours(prMedianH),
        sub: finite(prP90H) ? `P90 ${hours(prP90H)}` : (finite(prTtfrP50) ? `首响 ${hours(prTtfrP50)}` : (prs ? `未合关闭 ${n(prs.closed_unmerged_30d ?? 0)}` : '未采集')),
      },
      {
        label: '待评审 / 阻塞',
        value: n(prWaiting),
        tone: prWaiting > 0 ? 'warn' : (prs || dhWip ? 'good' : ''),
        sub: `SLA ${n(prs?.review_sla_days ?? 3)} 天 · 冲突 ${n(prConflictCount)}${finite(prConflictPct) ? ` (${Math.round(prConflictPct)}%)` : ''}`,
      },
      prCiTotal > 0
        ? {
            label: '开放 PR 门禁',
            value: pct(prCiPassPct),
            tone: prCiFail > 0 ? 'bad' : (prCiPassPct >= 90 ? 'good' : 'warn'),
            sub: `通过 ${n(prCiSuccess)}/${n(prCiTotal)}${prCiFail > 0 ? ` · 失败 ${n(prCiFail)}` : ' · 无失败'}`,
          }
        : {
            label: finite(prReviewCov) ? '审阅覆盖率' : '近 30 天未合关闭',
            value: finite(prReviewCov) ? pct(prReviewCov) : n(prs?.closed_unmerged_30d),
            tone: finite(prReviewCov) && prReviewCov >= 90 ? 'good' : '',
            sub: finite(prRevertsWin) ? `${winLabel}回退 ${n(prRevertsWin)} 次` : (finite(prOpen) ? `开放中 ${n(prOpen)} 个` : '未采集'),
          },
    ];

    let prWaitingHtml = '';
    const wipTracked = dhWip ? (Number(dhWip.waiting_review || 0) + Number(dhWip.waiting_author || 0) + Number(dhWip.waiting_ci || 0) + Number(dhWip.conflicted || 0) + Number(dhWip.draft || 0)) : 0;
    if (dhWip && (wipTracked > 0 || Number(dhWip.open_total || 0) > 0)) {
      const wipTotal = Number(dhWip.open_total || wipTracked);
      const wipOther = Math.max(0, wipTotal - wipTracked);
      prWaitingHtml = renderStackBreakdown('开放 PR 等待与阻塞分布', [
        { label: '待评审', count: Number(dhWip.waiting_review || 0), color: 'var(--s4)' },
        { label: '存在冲突', count: Number(dhWip.conflicted || 0), color: 'var(--s8)' },
        { label: '等待 CI', count: Number(dhWip.waiting_ci || 0), color: 'var(--s1)' },
        { label: '待作者修改', count: Number(dhWip.waiting_author || 0), color: 'var(--s2)' },
        { label: '草稿', count: Number(dhWip.draft || 0), color: 'var(--axis)' },
        { label: '可合入/其他', count: wipOther, color: 'var(--s3)' },
      ], {
        testid: 'mgmt-pr-waiting-breakdown',
        rightNote: `共 ${n(wipTotal)} 个开放 PR`,
      });
    } else if (prCiTotal > 0) {
      prWaitingHtml = renderStackBreakdown('开放 PR 门禁状态分布', [
        { label: 'CI 通过', count: prCiSuccess, color: 'var(--good)' },
        { label: '运行中', count: prCiPending, color: 'var(--s1)' },
        { label: 'CI 失败', count: prCiFail, color: 'var(--critical)' },
        { label: '未触发', count: prCiNone, color: 'var(--axis)' },
      ], {
        testid: 'mgmt-pr-waiting-breakdown',
        rightNote: `共 ${n(prCiTotal)} 个开放 PR`,
      });
    }

    let prAgingHtml = '';
    const prAging = resolveOpenPrAging(dhWip, prs, snap, { archived: isArchived });
    if (prAging && (prAging.total > 0 || Number(dhWip?.open_total || 0) > 0 || Number(prs?.open_count || 0) > 0)) {
      const agingNote = prAging.total === 0
        ? '当前无开放非草稿 PR'
        : prAging.gt_7d > 0
          ? `>7 天老化 ${n(prAging.gt_7d)} 个 · ${prAging.scopeLabel} ${n(prAging.total)} 个`
          : `无 >7 天老化 · ${prAging.scopeLabel} ${n(prAging.total)} 个`;
      prAgingHtml = renderStackBreakdown('开放 PR 滞留时间分布', [
        { label: '< 24 小时', count: prAging.lt_24h, color: 'var(--s3)' },
        { label: '1 ~ 3 天', count: prAging.d1_3, color: 'var(--s1)' },
        { label: '3 ~ 7 天', count: prAging.d3_7, color: 'var(--s4)' },
        { label: '> 7 天', count: prAging.gt_7d, color: 'var(--s8)' },
      ], {
        testid: 'mgmt-pr-aging-breakdown',
        showZero: true,
        rightNote: agingNote,
        emptyText: '当前无开放非草稿 PR',
      });
    }

    const prBreakdownBlocks = [prWaitingHtml, prAgingHtml].filter(Boolean);
    const prBreakdownHtml = prBreakdownBlocks.length
      ? `<div class="mgmt-breakdown-grid${prBreakdownBlocks.length === 1 ? ' is-single' : ''}" data-testid="mgmt-pr-breakdowns">${prBreakdownBlocks.join('')}</div>`
      : '';

    const prArchiveNoticeHtml = isArchived && !prs
      ? '<div class="mgmt-archive-partial-note">封存时未采集到 PR 看板快照，开放 PR 门禁、历史每日趋势与标签筛选清单显示为未采集（未混入当前实时数据）。</div>'
      : '';
    const prStageHtml = renderPrStageTiming(delivery, prs, { archived: isArchived });
    const prTrendHtml = `<div class="mgmt-sub-block mgmt-trend-block" data-testid="mgmt-pr-trend">
      <div class="mgmt-sub-head">
        <span class="mgmt-sub-title">历史 PR 每日趋势（新增 / 合入 / 关闭未合 / 存量）</span>
        <span class="mgmt-sub-note">按 UTC 日期汇总，可切换时间区间与曲线显隐</span>
      </div>
      <div class="trend-body" data-trend-body="mgmt-prs">${isArchived && !prs?.trend?.open?.length ? '<div class="empty">该历史周期封存时未采集到每日趋势快照（未混入当前实时数据）。</div>' : ''}</div>
    </div>`;

    const prGateHtml = renderPrGateSummaryBlock(snap, delivery, { enabledTabs, archived: isArchived });
    const prItems = prs ? pickHighlightItems(highlights.prs, prs.recent_merged, prs.items, repoUrl, 'pull') : [];
    const prListHtml = prItems.length
      ? `<div class="mgmt-highlight-wrap"><div class="mgmt-sub-head"><span class="mgmt-sub-title">${highlights.prs?.length ? '置顶重点 PR' : '近期重点 PR'}</span></div><ul class="mgmt-card-list">${prItems.map((p) => `<li><span class="mgmt-card-list-main">${extLink(p.url, `<span class="mgmt-item-num">#${esc(p.number)}</span> <span class="mgmt-item-text">${esc(p.title)}</span>`)}</span>${p.meta ? `<span class="mgmt-card-list-meta">${esc(p.meta)}</span>` : ''}</li>`).join('')}</ul></div>`
      : '';
    const prFiltersHtml = opts.hideFilterGroups || (isArchived && !prs) ? '' : renderFilterGroupsBlock(filterGroups, snap, 'prs', repoUrl);

    return `<section class="mgmt-section" id="mgmt-sec-prs" data-board-block="mgmt-pulse-prs">
      <div class="mgmt-sec-head mgmt-sec-head-split">
        <div class="mgmt-sec-head-left">
          <h2>代码交付 · PR 状况与门禁</h2>
          <div class="mgmt-pill-row">${prBadges.join('')}</div>
        </div>
        ${enabledTabs.has('prs') ? '<a class="mgmt-drill-link" href="#prs">查看 PR 页 ↗</a>' : ''}
      </div>
      <article class="card mgmt-pulse-card" id="mgmt-mod-prs" data-testid="mgmt-pulse-prs">
        ${prArchiveNoticeHtml}
        ${renderStatGrid(prStatTiles)}
        ${prGateHtml}
        ${prStageHtml}
        ${prTrendHtml}
        ${prBreakdownHtml}
        ${prListHtml}
        ${prFiltersHtml}
      </article>
    </section>`;
  }

  function renderIssueModule(snap, delivery, reportData, opts = {}) {
    const win = opts.window === '30d' ? '30d' : '7d';
    const winLabel = win === '30d' ? '近 30 天' : '近 7 天';
    const enabledTabs = opts.enabledTabs || new Set(['overview', 'management', 'issues', 'prs', 'ci']);
    const repoUrl = opts.repoUrl || snap?.repo_url || (reportData?.repository ? `https://github.com/${reportData.repository}` : '');
    const iss = snap?.sections?.issues?.data || null;
    const dhIss = delivery?.observability?.issues || null;
    const isArchived = Boolean(opts.archived);
    if (isArchived && !iss && !dhIss) {
      return `<section class="mgmt-section" id="mgmt-sec-issues" data-board-block="mgmt-pulse-issues">
        <div class="mgmt-sec-head mgmt-sec-head-split">
          <div class="mgmt-sec-head-left">
            <h2>Issue 状况</h2>
            <div class="mgmt-pill-row">${pill('未采集', 'neutral')}</div>
          </div>
          ${enabledTabs.has('issues') ? '<a class="mgmt-drill-link" href="#issues">查看 Issue 页 ↗</a>' : ''}
        </div>
        <article class="card mgmt-pulse-card" id="mgmt-mod-issues" data-testid="mgmt-pulse-issues" data-archive-missing="true">
          <div class="mgmt-card-empty">该历史周期封存时未采集到当周 Issue 统计快照（未混入当前实时数据）。</div>
        </article>
      </section>`;
    }
    const highlights = reportData?.report?.highlights || { prs: [], issues: [] };
    const filterGroups = Array.isArray(reportData?.filter_groups?.issues) ? reportData.filter_groups.issues : [];

    const issOpened = win === '30d'
      ? pickFinite(iss?.counts?.opened_30d, dhIss?.opened)
      : pickFinite(iss?.counts?.opened_7d, dhIss?.opened);
    const issClosed = win === '30d'
      ? pickFinite(iss?.counts?.closed_30d, dhIss?.closed)
      : pickFinite(iss?.counts?.closed_7d, dhIss?.closed);
    const issNet = finite(issOpened) && finite(issClosed) ? Number(issOpened) - Number(issClosed) : pickFinite(dhIss?.net_change);
    const issNetText = issNet == null ? '' : issNet < 0 ? `净降 ${n(Math.abs(issNet))}` : issNet > 0 ? `净增 ${n(issNet)}` : '持平';
    const issOpen = pickFinite(iss?.open_count, dhIss?.open_backlog);
    const issUnassigned = pickFinite(iss?.unassigned_count);
    const issNoResp = pickFinite(iss?.no_response_count, 0);
    const issStale = pickFinite(iss?.stale_count, 0);
    const staleDays = iss?.stale_days_threshold ?? 30;
    const p0Count = Array.isArray(iss?.items)
      ? iss.items.filter((it) => (it.labels || []).some((l) => /^priority[:/](p0|critical)$|^p0$/i.test(String(l.name || '')))).length
      : 0;
    const issCloseP50 = pickFinite(dhIss?.close_cycle?.p50_hours);
    const issTtfrP50 = pickFinite(dhIss?.ttfr?.p50_hours);
    const issMedianAge = pickFinite(iss?.median_age_days);
    const issOldestAge = pickFinite(iss?.oldest_age_days);

    const issBadges = [];
    if (isArchived && !iss) issBadges.push(pill('看板快照未采集', 'neutral'));
    if (p0Count > 0) issBadges.push(pill(`${n(p0Count)} 项 P0`, 'bad'));
    if (issNoResp > 0) issBadges.push(pill(`${n(issNoResp)} 未响应`, 'warn'));
    if (issStale > 0) issBadges.push(pill(`${n(issStale)} 超 ${n(staleDays)} 天`, 'neutral'));
    if (!issBadges.length && (iss || dhIss)) issBadges.push(pill('暂无积压告警', 'good'));

    const issStatTiles = [
      {
        label: `${winLabel}新增 / 关闭`,
        value: finite(issOpened) || finite(issClosed) ? `+${n(issOpened ?? 0)} / -${n(issClosed ?? 0)}` : '—',
        tone: issNet != null && issNet < 0 ? 'good' : (issNet != null && issNet > 0 ? 'warn' : ''),
        sub: [issNetText, finite(iss?.counts?.closed_total) ? `累计已关 ${n(iss.counts.closed_total)}` : ''].filter(Boolean).join(' · ') || (isArchived ? '看板快照未采集' : '等待快照'),
      },
      {
        label: '当前开放存量',
        value: n(issOpen),
        sub: finite(issUnassigned) ? `未指派 ${n(issUnassigned)}` : '开放跟踪中',
      },
      {
        label: '未响应 / 积压',
        value: iss ? n(issNoResp) : '—',
        tone: p0Count > 0 ? 'bad' : (issNoResp > 0 ? 'warn' : (iss ? 'good' : '')),
        sub: iss ? `超 ${n(staleDays)} 天 ${n(issStale)} 项${p0Count > 0 ? ` · P0 ${n(p0Count)}` : ''}` : '看板快照未采集',
      },
      finite(issCloseP50)
        ? {
            label: '闭环周期 P50',
            value: hours(issCloseP50),
            sub: finite(issTtfrP50) ? `首响 P50 ${hours(issTtfrP50)}` : (finite(issMedianAge) ? `存量中位 ${issMedianAge.toFixed(1)} 天` : '—'),
          }
        : {
            label: '存量中位龄',
            value: finite(issMedianAge) ? `${issMedianAge.toFixed(1)} 天` : '—',
            tone: finite(issMedianAge) && issMedianAge > staleDays ? 'warn' : '',
            sub: finite(issOldestAge) ? `最久 ${Math.round(issOldestAge)} 天` : (isArchived ? '看板快照未采集' : '暂无龄期样本'),
          },
    ];

    const issArchiveNoticeHtml = isArchived && !iss
      ? '<div class="mgmt-archive-partial-note">封存时未采集到 Issue 看板快照，龄期分布、历史每日趋势与标签筛选清单显示为未采集（未混入当前实时数据）。</div>'
      : '';
    const issTrendHtml = `<div class="mgmt-sub-block mgmt-trend-block" data-testid="mgmt-issue-trend">
      <div class="mgmt-sub-head">
        <span class="mgmt-sub-title">历史 Issue 存量与每日趋势</span>
        <span class="mgmt-sub-note">按 UTC 日期回推每日存量与新增/关闭节奏</span>
      </div>
      <div class="trend-body" data-trend-body="mgmt-issues">${isArchived && !iss?.trend?.open?.length ? '<div class="empty">该历史周期封存时未采集到每日趋势快照（未混入当前实时数据）。</div>' : ''}</div>
    </div>`;

    const issBreakdownHtml = renderIssueTimeBreakdown(iss, dhIss, snap, { window: win, archived: isArchived });

    const sortedIssues = Array.isArray(iss?.items)
      ? iss.items.slice().sort((a, b) => String(b.updated_at || '').localeCompare(String(a.updated_at || '')))
      : [];
    const issItems = iss ? pickHighlightItems(highlights.issues, sortedIssues, [], repoUrl, 'issues') : [];
    const issListHtml = issItems.length
      ? `<div class="mgmt-highlight-wrap"><div class="mgmt-sub-head"><span class="mgmt-sub-title">${highlights.issues?.length ? '置顶重点 Issue' : '近期重点 Issue'}</span></div><ul class="mgmt-card-list">${issItems.map((it) => `<li><span class="mgmt-card-list-main">${extLink(it.url, `<span class="mgmt-item-num">#${esc(it.number)}</span> <span class="mgmt-item-text">${esc(it.title)}</span>`)}</span>${it.meta ? `<span class="mgmt-card-list-meta">${esc(it.meta)}</span>` : ''}</li>`).join('')}</ul></div>`
      : '';
    const issFiltersHtml = opts.hideFilterGroups || (isArchived && !iss) ? '' : renderFilterGroupsBlock(filterGroups, snap, 'issues', repoUrl);

    return `<section class="mgmt-section" id="mgmt-sec-issues" data-board-block="mgmt-pulse-issues">
      <div class="mgmt-sec-head mgmt-sec-head-split">
        <div class="mgmt-sec-head-left">
          <h2>Issue 状况</h2>
          <div class="mgmt-pill-row">${issBadges.join('')}</div>
        </div>
        ${enabledTabs.has('issues') ? '<a class="mgmt-drill-link" href="#issues">查看 Issue 页 ↗</a>' : ''}
      </div>
      <article class="card mgmt-pulse-card" id="mgmt-mod-issues" data-testid="mgmt-pulse-issues">
        ${issArchiveNoticeHtml}
        ${renderStatGrid(issStatTiles)}
        ${issTrendHtml}
        ${issBreakdownHtml}
        ${issListHtml}
        ${issFiltersHtml}
      </article>
    </section>`;
  }

  function renderCiModule(snap, delivery, reportData, opts = {}) {
    const enabledTabs = opts.enabledTabs || new Set(['overview', 'management', 'issues', 'prs', 'ci']);
    const S = snap?.sections || {};
    const ci = S.ci?.data || null;
    const isArchived = Boolean(opts.archived);
    if (isArchived && !ci && !delivery) {
      return `<section class="mgmt-section" id="mgmt-sec-ci" data-board-block="mgmt-pulse-ci">
        <div class="mgmt-sec-head mgmt-sec-head-split">
          <div class="mgmt-sec-head-left">
            <h2>CI 与版本状况</h2>
            <div class="mgmt-pill-row">${pill('未采集', 'neutral')}</div>
          </div>
          ${enabledTabs.has('ci') ? '<a class="mgmt-drill-link" href="#ci">查看 CI 页 ↗</a>' : ''}
        </div>
        <article class="card mgmt-pulse-card" id="mgmt-mod-ci" data-testid="mgmt-pulse-ci" data-archive-missing="true">
          <div class="mgmt-card-empty">该历史周期封存时未采集到当周 CI 与版本统计快照（未混入当前实时数据）。</div>
        </article>
      </section>`;
    }
    const ops = S.ops?.data || null;
    const releases = snap?.releases || [];
    const qualityRuns = snap?.quality?.runs || [];
    const runsById = new Map(qualityRuns.map((r) => [r.id, r]));
    const dhObs = delivery?.observability || null;
    const dhCiGate = dhObs?.ci_gate || null;
    const ciFirstPass = pickFinite(dhCiGate?.first_pass_rate_pct, dhObs?.ci?.ci_first_pass_rate_pct);
    const ciMainRate = pickFinite(ci?.main?.success_rate);
    const ciPrRate = pickFinite(ci?.pull_request?.success_rate);
    const ciHeadlineRate = pickFinite(ciFirstPass, ciMainRate, ci?.overall?.success_rate);
    const ciHeadlineLabel = finite(ciFirstPass) ? '门禁首次通过率' : '主干成功率';
    const mainBroken = delivery?.guardrails?.main_ci?.status === 'broken' || (ci?.red_streak_main ?? 0) > 0 || ci?.latest_main?.run?.conclusion === 'failure';
    const mainHealthText = !ci && !delivery ? '待采集' : mainBroken ? '主干告警' : '主干绿灯';
    const ciTone = !finite(ciHeadlineRate) ? '' : (ciHeadlineRate >= 90 && !mainBroken ? 'good' : ciHeadlineRate >= 75 ? 'warn' : 'bad');
    const ciDurP50 = pickFinite(ci?.main?.median_duration_s, ci?.overall?.median_duration_s);
    const ciDurP90 = pickFinite(ci?.main?.p90_duration_s, ci?.overall?.p90_duration_s);
    const ciActiveWf = pickFinite(ci?.summary?.active_workflows, ci?.overview?.active_workflows, Array.isArray(ci?.workflows) ? ci.workflows.length : null);
    const ciProblemCount = pickFinite(ci?.summary?.problem_count, Array.isArray(ci?.problems) ? ci.problems.filter((p) => p.severity !== 'info').length : null, 0);
    const ciFailures7d = pickFinite(ci?.failures_7d, 0);

    const latestRel = releases[0] || null;
    const relValRun = latestRel && Array.isArray(latestRel.validation_run_ids)
      ? latestRel.validation_run_ids.map((id) => runsById.get(id)).find(Boolean)
      : null;
    const latestRelTag = latestRel?.tag || ops?.releases?.latest?.tag || delivery?.release?.last_release_tag || null;
    const unreleasedCommits = pickFinite(ops?.releases?.unreleased?.commits);
    const ciBadges = [];
    if (isArchived && !ci) ciBadges.push(pill('CI 快照未采集', 'neutral'));
    if (latestRel) {
      const relOk = relValRun && relValRun.status === 'completed' && relValRun.conclusion === 'success';
      const relFail = relValRun && relValRun.status === 'completed' && relValRun.conclusion !== 'success';
      ciBadges.push(pill(`${latestRel.tag} ${relOk ? '验证通过' : relFail ? '验证异常' : '已发布'}`, relOk ? 'good' : relFail ? 'bad' : 'info'));
    } else if (latestRelTag) {
      ciBadges.push(pill(latestRelTag, 'info'));
    }
    if (finite(unreleasedCommits)) ciBadges.push(pill(`${n(unreleasedCommits)} 提交待发布`, 'neutral'));
    if (!ciBadges.length && ci) ciBadges.push(pill(mainBroken ? '主干存在失败' : '主干流水线正常', mainBroken ? 'bad' : 'good'));

    const ciStatTiles = [
      {
        label: ciHeadlineLabel,
        value: pct(ciHeadlineRate),
        tone: ciTone,
        sub: `${mainHealthText}${ci?.main?.total ? ` · ${n(ci.main.success)}/${n(ci.main.total)}` : ''}`,
      },
      {
        label: finite(ciPrRate) ? 'PR 触发成功率' : (finite(dhCiGate?.rerun_waste_rate_pct) ? 'CI 重跑浪费率' : '总体成功率'),
        value: finite(ciPrRate) ? pct(ciPrRate) : (finite(dhCiGate?.rerun_waste_rate_pct) ? pct(dhCiGate.rerun_waste_rate_pct) : pct(ci?.overall?.success_rate)),
        tone: finite(ciPrRate) ? (ciPrRate >= 90 ? 'good' : ciPrRate >= 75 ? 'warn' : 'bad') : '',
        sub: ci?.pull_request?.total ? `PR 采样 ${n(ci.pull_request.total)} 次` : (finite(ci?.runs_sampled) ? `累计采样 ${n(ci.runs_sampled)} 次` : (isArchived ? 'CI 快照未采集' : '暂无采样')),
      },
      {
        label: finite(ciDurP50) ? '主干中位耗时' : '近 7 天失败',
        value: finite(ciDurP50) ? durSec(ciDurP50) : (ci ? `${n(ciFailures7d)} 次` : '—'),
        tone: ci ? (ciFailures7d > 0 ? 'warn' : 'good') : '',
        sub: finite(ciDurP50) ? `P90 ${durSec(ciDurP90)} · 7d 失败 ${n(ciFailures7d)}` : (ci ? (ci.red_streak_main > 0 ? `连续失败 ${n(ci.red_streak_main)} 次` : '主干无连续失败') : 'CI 快照未采集'),
      },
      latestRelTag
        ? {
            label: '最新版本',
            value: latestRelTag,
            tone: 'info',
            sub: [finite(unreleasedCommits) ? `${n(unreleasedCommits)} 提交待发` : '已发布', finite(ciActiveWf) ? `${n(ciActiveWf)} 工作流` : ''].filter(Boolean).join(' · '),
          }
        : {
            label: '活跃工作流',
            value: finite(ciActiveWf) ? `${n(ciActiveWf)} 条` : '—',
            tone: ci ? (ciProblemCount > 0 ? 'warn' : 'good') : '',
            sub: ci ? `告警 ${n(ciProblemCount)} 项 · 暂无版本` : 'CI 快照未采集',
          },
    ];

    const wfRows = Array.isArray(ci?.workflows)
      ? ci.workflows
          .filter((w) => w && w.name && (Number(w.all?.total || 0) > 0 || Number(w.main?.total || 0) > 0))
          .slice()
          .sort((a, b) => {
            const aFail = Number(a.all?.failure || 0) > 0 ? 1 : 0;
            const bFail = Number(b.all?.failure || 0) > 0 ? 1 : 0;
            if (bFail !== aFail) return bFail - aFail;
            return Number(b.all?.total || 0) - Number(a.all?.total || 0);
          })
          .slice(0, 6)
          .map((w) => {
            const rate = pickFinite(w.all?.success_rate, w.main?.success_rate);
            const total = pickFinite(w.all?.total, w.main?.total, 0);
            const failCnt = pickFinite(w.all?.failure, w.main?.failure, 0);
            return {
              name: w.name,
              pct: rate,
              valText: `${pct(rate)} (${n(total)}${failCnt > 0 ? ` · 败 ${n(failCnt)}` : ''})`,
            };
          })
      : [];
    const ciBreakdownHtml = renderWorkflowMeters(
      '核心工作流运行健康度',
      wfRows,
      finite(ci?.runs_sampled) ? `近采样 ${n(ci.runs_sampled)} 次` : '',
    );

    const ciNotes = [];
    const defaultBranch = snap?.repository?.default_branch || delivery?.default_branch || 'main';
    if (ci?.main) {
      ciNotes.push({
        prefix: defaultBranch,
        text: ci.red_streak_main > 0
          ? `默认分支连续失败 ${n(ci.red_streak_main)} 次`
          : `默认分支近采样 ${n(ci.main.success)}/${n(ci.main.total ?? (ci.main.success + ci.main.failure))} 次通过`,
        meta: ci.main.cancelled > 0 ? `取消 ${n(ci.main.cancelled)}` : '',
      });
    }
    const problems = Array.isArray(ci?.problems) ? ci.problems.filter((p) => p.severity !== 'info') : [];
    for (const p of problems.slice(0, 3)) {
      ciNotes.push({ prefix: p.workflow_name || '告警', text: p.text || '需要关注', meta: p.severity === 'critical' ? '高危' : '告警' });
    }
    if (!problems.length && ciFailures7d > 0) {
      ciNotes.push({ prefix: 'CI', text: `近 7 天失败 ${n(ciFailures7d)} 次`, meta: '' });
    }
    const ciArchiveNoticeHtml = isArchived && !ci
      ? '<div class="mgmt-archive-partial-note">封存时未采集到完整 CI 看板快照，工作流明细与版本验证状态未收录（未混入当前实时数据）。</div>'
      : '';
    const ciListHtml = ciNotes.length
      ? `<ul class="mgmt-card-list">${ciNotes.slice(0, 4).map((item) => `<li><span class="mgmt-card-list-main"><span class="mgmt-item-tag">${esc(item.prefix)}</span> <span class="mgmt-item-text">${esc(item.text)}</span></span>${item.meta ? `<span class="mgmt-card-list-meta">${esc(item.meta)}</span>` : ''}</li>`).join('')}</ul>`
      : (isArchived && !ci ? '' : '<div class="mgmt-card-empty">暂无 CI 告警或版本记录</div>');

    return `<section class="mgmt-section" id="mgmt-sec-ci" data-board-block="mgmt-pulse-ci">
      <div class="mgmt-sec-head mgmt-sec-head-split">
        <div class="mgmt-sec-head-left">
          <h2>CI 与版本状况</h2>
          <div class="mgmt-pill-row">${ciBadges.join('')}</div>
        </div>
        ${enabledTabs.has('ci') ? '<a class="mgmt-drill-link" href="#ci">查看 CI 页 ↗</a>' : ''}
      </div>
      <article class="card mgmt-pulse-card" id="mgmt-mod-ci" data-testid="mgmt-pulse-ci">
        ${ciArchiveNoticeHtml}
        ${renderStatGrid(ciStatTiles)}
        ${ciBreakdownHtml}
        ${ciListHtml}
      </article>
    </section>`;
  }

  function resolveEmbeddedWidgetDisplay(widget, reportData, opts = {}) {
    const isArchived = Boolean(opts.archived);
    const independentOrigin = opts.independentOrigin === true;
    const slug = String(widget?.slug || '').trim().toLowerCase();
    const safeFn = window.GSBStaticTab?.safeReportWidgetUrl;
    const availMap = new Map((Array.isArray(reportData?.available_widgets) ? reportData.available_widgets : []).map((a) => [a.slug, a]));
    const avail = availMap.get(slug) || null;
    const title = widget?.title || widget?.tab_title || avail?.title || slug;
    const height = finite(widget?.height) && Number(widget.height) >= 240 && Number(widget.height) <= 2400
      ? Math.round(Number(widget.height))
      : 480;
    const openHref = `#${encodeURIComponent(slug)}`;

    if (isArchived) {
      if (widget?.status === 'archived' && widget?.archive_base_path && independentOrigin) {
        const src = safeFn ? safeFn(widget.entry || '', slug, { archiveBasePath: widget.archive_base_path }) : null;
        if (src) {
          return { mode: 'iframe', archived: true, slug, title, src, height, openHref };
        }
      }
      return {
        mode: 'fallback',
        archived: true,
        slug,
        title,
        height,
        openHref,
        reason: !independentOrigin
          ? '独立看板域名未启用，历史归档页面暂不嵌入展示'
          : (widget?.status === 'skipped_too_large'
            ? '当周归档时组件体积超出上限，仅展示文字摘要'
            : '当周未收录该组件的静态归档快照'),
      };
    }

    if (!independentOrigin) {
      return { mode: 'fallback', archived: false, slug, title, height, openHref, reason: '当前域名不支持嵌入独立组件页面' };
    }
    if (avail && avail.published === false) {
      return { mode: 'fallback', archived: false, slug, title, height, openHref, reason: '该页面尚未完成发布构建' };
    }
    const src = safeFn ? safeFn(widget?.entry || '', slug) : null;
    if (!src) {
      return { mode: 'fallback', archived: false, slug, title, height, openHref, reason: '组件入口路径无效' };
    }
    return { mode: 'iframe', archived: false, slug, title, src, height, openHref };
  }

  function renderEmbeddedWidgetFrameHtml(resolved, opts = {}) {
    const testId = opts.testId || `mgmt-embedded-widget-frame-${resolved.slug}`;
    return `<div class="mgmt-widget-frame-wrap" data-testid="${esc(testId)}" data-widget-archived="${resolved.archived ? 'true' : 'false'}">
      <div class="mgmt-widget-loading" data-mgmt-widget-loading="${esc(resolved.slug)}"><span class="spinner"></span>正在载入数据视图…</div>
      <iframe class="mgmt-widget-frame" data-mgmt-widget-frame="${esc(resolved.slug)}" src="${esc(resolved.src)}" title="${esc(resolved.title)}" referrerpolicy="same-origin" loading="lazy" style="height:${resolved.height}px"></iframe>
    </div>`;
  }

  function renderExtensionSummaryCard(s) {
    const href = s.href || `#${s.slug}`;
    const toneCls = s.status === 'good' ? 'is-good' : s.status === 'bad' ? 'is-bad' : s.status === 'warn' ? 'is-warn' : '';
    const cardBadges = Array.isArray(s.badges) && s.badges.length
      ? `<div class="mgmt-pill-row">${s.badges.slice(0, 4).map((b) => pill(b.text, b.tone)).join('')}</div>`
      : '';
    const metricsHtml = Array.isArray(s.metrics) && s.metrics.length
      ? `<div class="mgmt-ext-metrics" data-testid="mgmt-ext-metrics-${esc(s.slug)}">${s.metrics.slice(0, 6).map((m) => {
          const deltaHtml = m.delta
            ? `<span class="mgmt-ext-delta is-${['good', 'info', 'warn', 'bad', 'neutral'].includes(m.delta_tone) ? m.delta_tone : 'neutral'}">${esc(m.delta)}</span>`
            : '';
          return `<div class="mgmt-ext-metric">
            <span class="mgmt-ext-metric-lbl">${esc(m.label)}</span>
            <div class="mgmt-ext-metric-val-row"><span class="mgmt-ext-metric-val num">${esc(m.value)}</span>${deltaHtml}</div>
            ${m.sub ? `<span class="mgmt-ext-metric-sub">${esc(m.sub)}</span>` : ''}
          </div>`;
        }).join('')}</div>`
      : '';
    const calendarHtml = Array.isArray(s.calendar) && s.calendar.length
      ? `<div class="mgmt-ext-calendar-wrap" data-testid="mgmt-ext-calendar-${esc(s.slug)}">
          <div class="mgmt-ext-calendar-head"><span>近 ${n(s.calendar.length)} 天运行状态</span><span class="num">${esc(s.calendar[0].date)} – ${esc(s.calendar[s.calendar.length - 1].date)}</span></div>
          <div class="mgmt-ext-calendar" role="img" aria-label="${esc(`${s.tab_title || s.title} 近 ${s.calendar.length} 天健康墙`)}">${s.calendar.map((day) => {
            const cTone = ['good', 'info', 'warn', 'bad', 'neutral'].includes(day.status) ? day.status : 'neutral';
            const tip = [day.date, day.label, day.detail].filter(Boolean).join(' · ');
            return `<span class="mgmt-ext-cal-cell is-${cTone}" title="${esc(tip)}"></span>`;
          }).join('')}</div>
        </div>`
      : '';
    const notes = Array.isArray(s.notes) && s.notes.length
      ? `<ul class="mgmt-ext-test-notes">${s.notes.slice(0, 4).map((line) => `<li>${esc(line)}</li>`).join('')}</ul>`
      : '';
    const stamp = shortStamp(s.updated_at);
    return `<div class="mgmt-ext-test-card" data-testid="mgmt-ext-card-${esc(s.slug)}">
      <div class="mgmt-ext-test-head">
        <a class="mgmt-ext-test-title" href="${esc(href)}">${esc(s.tab_title || s.title)}</a>
        <a class="mgmt-drill-link" href="${esc(href)}">详情 ↗</a>
      </div>
      ${s.headline ? `<div class="mgmt-ext-test-kpi"><span class="mgmt-ext-test-val num ${toneCls}">${esc(s.headline.value)}</span><span class="mgmt-ext-test-lbl">${esc(s.headline.label || s.title)}</span></div>` : ''}
      ${cardBadges}
      ${metricsHtml}
      ${calendarHtml}
      ${notes}
      ${stamp ? `<div class="mgmt-ext-test-foot"><span>最近汇总</span><span class="num">${esc(stamp)}</span></div>` : ''}
    </div>`;
  }

  function renderEmbeddedWidgetSection(widget, idx, reportData, opts = {}) {
    const resolved = resolveEmbeddedWidgetDisplay(widget, reportData, opts);
    const extSummaries = Array.isArray(reportData?.extension_summaries) ? reportData.extension_summaries : [];
    const matchingSummary = extSummaries.find((s) => s.slug === resolved.slug);
    const anchorId = `mgmt-sec-widget-${idx}`;
    const badges = [];
    if (resolved.archived && resolved.mode === 'iframe') badges.push(pill('历史归档快照', 'neutral'));
    let bodyHtml;
    if (resolved.mode === 'iframe') {
      bodyHtml = renderEmbeddedWidgetFrameHtml(resolved, { testId: `mgmt-embedded-widget-frame-${resolved.slug}` });
    } else if (matchingSummary) {
      bodyHtml = `<div class="mgmt-archive-partial-note">${esc(resolved.reason)}</div><div class="mgmt-ext-test-grid is-single" style="margin-top:10px">${renderExtensionSummaryCard(matchingSummary)}</div>`;
    } else {
      bodyHtml = `<div class="mgmt-card-empty">${esc(resolved.reason)}</div>`;
    }
    return `<section class="mgmt-section" id="${esc(anchorId)}" data-board-block="mgmt-widget-${esc(resolved.slug)}" data-testid="mgmt-embedded-widget-${esc(resolved.slug)}">
      <div class="mgmt-sec-head mgmt-sec-head-split">
        <div class="mgmt-sec-head-left">
          <h2>${esc(resolved.title)}</h2>
          ${badges.length ? `<div class="mgmt-pill-row">${badges.join('')}</div>` : ''}
        </div>
        <a class="mgmt-drill-link" href="${esc(resolved.openHref)}">打开完整页 ↗</a>
      </div>
      <article class="card mgmt-widget-card">${bodyHtml}</article>
    </section>`;
  }

  function renderScheduledTestsModule(snap, delivery, reportData, opts = {}) {
    const enabledTabs = opts.enabledTabs || new Set(['overview', 'management', 'issues', 'prs', 'ci']);
    const isArchived = Boolean(opts.archived);
    const S = snap?.sections || {};
    const extSummaries = Array.isArray(reportData?.extension_summaries) ? reportData.extension_summaries : [];
    const nightlyWfs = Array.isArray(delivery?.nightly?.workflows) ? delivery.nightly.workflows : [];
    const rawSchedWfs = Array.isArray(S.scheduled?.data?.workflows) ? S.scheduled.data.workflows : [];
    const catalogAll = Array.isArray(S.ci?.data?.catalog) ? S.ci.data.catalog : [];
    const catalogByKey = new Map();
    for (const cw of catalogAll) {
      if (!cw || typeof cw !== 'object') continue;
      for (const k of [cw.name, cw.filename, cw.path]) {
        if (typeof k === 'string' && k.trim()) catalogByKey.set(k.trim().toLowerCase(), cw);
      }
    }

    const isScheduledEvent = (run) => {
      if (!run || typeof run !== 'object') return false;
      const ev = String(run.event || '').trim().toLowerCase();
      return ev === 'schedule' || ev === 'workflow_dispatch';
    };
    const isFailureConclusion = (c) => {
      const low = String(c || '').trim().toLowerCase();
      return low === 'failure' || low === 'timed_out' || low === 'startup_failure' || low === 'action_required' || low === 'error';
    };

    // Check if an embedded widget is configured to replace the default Scheduled CI block.
    const activeWidgets = isArchived
      ? (Array.isArray(reportData?.report?.archive_snapshot?.archived_widgets) ? reportData.report.archive_snapshot.archived_widgets : [])
      : (Array.isArray(reportData?.defaults?.embedded_widgets) ? reportData.defaults.embedded_widgets : []);
    const replacementWidget = activeWidgets.find((w) => w && w.placement === 'replace_scheduled_ci') || null;
    const replacementResolved = replacementWidget ? resolveEmbeddedWidgetDisplay(replacementWidget, reportData, opts) : null;

    const headBadges = [];
    const blocks = [];

    if (replacementResolved && replacementResolved.mode === 'iframe') {
      if (replacementResolved.archived) headBadges.push(pill('历史归档快照', 'neutral'));
      blocks.push(renderEmbeddedWidgetFrameHtml(replacementResolved, { testId: `mgmt-scheduled-widget-frame-${replacementResolved.slug}` }));
    } else {
      if (replacementResolved && replacementResolved.mode === 'fallback') {
        blocks.push(`<div class="mgmt-archive-partial-note">${esc(`${replacementResolved.title}：${replacementResolved.reason}，以下展示定时 CI 统计汇总。`)}</div>`);
      }

      // Build unified, UNTRUNCATED list of ALL active scheduled workflows with explicit frequency badges.
      const unifiedRows = [];
      const seenNames = new Set();
      const pushRow = (row) => {
        const key = String(row.name || '').trim().toLowerCase();
        if (!key || seenNames.has(key)) return;
        seenNames.add(key);
        unifiedRows.push(row);
      };

      for (const nw of nightlyWfs) {
        const name = nw.workflow_name || nw.workflow_path || 'Nightly';
        const cMatch = catalogByKey.get(String(nw.workflow_name || '').trim().toLowerCase())
          || catalogByKey.get(String(nw.workflow_path || '').trim().toLowerCase())
          || null;
        const calRuns = Array.isArray(cMatch?.calendar_30d) ? cMatch.calendar_30d.flat().filter(isScheduledEvent).slice(-10) : [];
        pushRow({
          name,
          frequency: resolveScheduleFrequency(nw, cMatch),
          overdue: Boolean(cMatch?.schedule_status?.overdue),
          passRate: finite(nw.pass_rate_7d) ? Number(nw.pass_rate_7d) : null,
          passed: finite(nw.runs_7d_passed) ? Number(nw.runs_7d_passed) : 0,
          total: finite(nw.runs_7d_total) ? Number(nw.runs_7d_total) : 0,
          failed: Math.max(0, (Number(nw.runs_7d_total) || 0) - (Number(nw.runs_7d_passed) || 0)),
          breached: Boolean(nw.breached),
          streak: Number(nw.consecutive_failures || 0),
          medianDur: pickFinite(cMatch?.stats_7d?.median_duration_s, cMatch?.stats_30d?.median_duration_s),
          lastConclusion: nw.last_run_conclusion || cMatch?.last_run?.conclusion || '',
          lastAt: nw.last_run_at || cMatch?.last_run?.created_at || '',
          runs: calRuns,
          windowHint: '7d',
        });
      }

      for (const sw of rawSchedWfs) {
        const name = sw.name || sw.filename || '定时任务';
        const cMatch = catalogByKey.get(String(name).trim().toLowerCase()) || null;
        const runs = Array.isArray(sw.runs) ? sw.runs.slice(-10) : [];
        let wp = 0;
        let wf = 0;
        for (const r of runs) {
          if (r.conclusion === 'success') wp++;
          else if (isFailureConclusion(r.conclusion)) wf++;
        }
        const decided = wp + wf;
        const last = runs.length ? runs[runs.length - 1] : (sw.last_run || cMatch?.last_run || null);
        pushRow({
          name,
          frequency: resolveScheduleFrequency(sw, cMatch),
          overdue: Boolean(sw.schedule_status?.overdue || cMatch?.schedule_status?.overdue),
          passRate: decided > 0 ? (wp / decided) * 100 : pickFinite(sw.stats_7d?.success_rate, cMatch?.stats_7d?.success_rate, cMatch?.stats_30d?.success_rate),
          passed: decided > 0 ? wp : (pickFinite(sw.stats_7d?.success, cMatch?.stats_7d?.success) ?? 0),
          total: decided > 0 ? decided : (pickFinite(sw.stats_7d?.total, cMatch?.stats_7d?.total) ?? 0),
          failed: decided > 0 ? wf : (pickFinite(sw.stats_7d?.failure, cMatch?.stats_7d?.failure) ?? 0),
          breached: Number(sw.failure_streak || 0) >= 2,
          streak: Number(sw.failure_streak || cMatch?.default_branch_streak?.failure_streak || 0),
          medianDur: pickFinite(sw.stats_7d?.median_duration_s, cMatch?.stats_7d?.median_duration_s, cMatch?.stats_30d?.median_duration_s),
          lastConclusion: last?.conclusion || last?.status || '',
          lastAt: last?.created_at || last?.updated_at || '',
          runs,
          windowHint: decided > 0 ? '近10次' : '7d',
        });
      }

      for (const cw of catalogAll) {
        if (!cw || cw.state !== 'active' || !isScheduledCatalogWorkflow(cw)) continue;
        const name = cw.name || cw.filename || '定时测试';
        const calRuns = Array.isArray(cw.calendar_30d) ? cw.calendar_30d.flat().filter(isScheduledEvent).slice(-10) : [];
        const runs = calRuns.length ? calRuns : (isScheduledEvent(cw.last_run) ? [cw.last_run] : []);
        const st7 = cw.stats_7d && Number(cw.stats_7d.total || 0) > 0 ? cw.stats_7d : null;
        const st30 = cw.stats_30d && Number(cw.stats_30d.total || 0) > 0 ? cw.stats_30d : null;
        let wp = 0;
        let wf = 0;
        for (const r of runs) {
          if (r.conclusion === 'success') wp++;
          else if (isFailureConclusion(r.conclusion)) wf++;
        }
        const decided = wp + wf;
        const hasCalData = Array.isArray(cw.calendar_30d);
        const rate = decided > 0
          ? (wp / decided) * 100
          : (hasCalData ? null : pickFinite(st7?.success_rate, st30?.success_rate));
        const passed = decided > 0 ? wp : (hasCalData ? 0 : (st7 ? Number(st7.success || 0) : Number(st30?.success || 0)));
        const total = decided > 0 ? decided : (hasCalData ? 0 : (st7 ? Number(st7.total || 0) : Number(st30?.total || 0)));
        const failed = decided > 0 ? wf : (hasCalData ? 0 : (st7 ? Number(st7.failure || 0) : Number(st30?.failure || 0)));
        const last = runs.length ? runs[runs.length - 1] : (isScheduledEvent(cw.last_run) ? cw.last_run : null);
        pushRow({
          name,
          frequency: resolveScheduleFrequency(cw, null),
          overdue: Boolean(cw.schedule_status?.overdue),
          passRate: rate,
          passed,
          total,
          failed,
          breached: Number(cw.default_branch_streak?.failure_streak || 0) >= 2,
          streak: Number(cw.default_branch_streak?.failure_streak || 0),
          medianDur: pickFinite(st7?.median_duration_s, st30?.median_duration_s),
          lastConclusion: last?.conclusion || last?.status || '',
          lastAt: last?.created_at || last?.updated_at || '',
          runs,
          windowHint: decided > 0 ? '近10次' : (st7 ? '7d' : '30d'),
        });
      }

      if (unifiedRows.length) {
        const totalPassed = unifiedRows.reduce((a, r) => a + (Number(r.passed) || 0), 0);
        const totalRuns = unifiedRows.reduce((a, r) => a + (Number(r.total) || 0), 0);
        const totalFailed = unifiedRows.reduce((a, r) => a + (Number(r.failed) || 0), 0);
        const overallRate = totalRuns > 0 ? (totalPassed / totalRuns) * 100 : null;
        const problemRows = unifiedRows.filter((r) => r.breached || r.overdue || (finite(r.passRate) && r.passRate < 75)).length;
        const unrunRows = unifiedRows.filter((r) => !(Number(r.total) > 0) && !r.breached && !r.overdue).length;
        const healthyRows = unifiedRows.length - problemRows - unrunRows;
        const maxStreak = Math.max(0, ...unifiedRows.map((r) => Number(r.streak || 0)));

        if (problemRows > 0) {
          headBadges.push(pill(`${n(problemRows)}/${n(unifiedRows.length)} 条定时 CI 需关注`, 'warn'));
        } else if (healthyRows === 0) {
          headBadges.push(pill(`${n(unrunRows)} 条定时 CI 待运行`, 'neutral'));
        } else if (unrunRows > 0) {
          headBadges.push(pill(`${n(healthyRows)} 条正常 · ${n(unrunRows)} 条待运行`, 'good'));
        } else {
          headBadges.push(pill(`${n(healthyRows)} 条定时 CI 正常运行`, 'good'));
        }
        blocks.push(renderStatGrid([
          {
            label: '定时 CI 综合通过率',
            value: pct(overallRate),
            tone: problemRows > 0 ? 'warn' : (overallRate != null && overallRate >= 90 ? 'good' : ''),
            sub: totalRuns > 0 ? `近期已采样 ${n(totalPassed)}/${n(totalRuns)} 次` : '近期无已结束定时运行',
          },
          {
            label: '活跃定时流程',
            value: `${n(unifiedRows.length)} 条`,
            tone: problemRows > 0 ? 'warn' : (healthyRows > 0 ? 'good' : ''),
            sub: problemRows > 0
              ? `告警 ${n(problemRows)} 条 · 全部展示不截断`
              : (unrunRows > 0 ? `待运行 ${n(unrunRows)} 条 · 全部展示不截断` : '全部展示不截断'),
          },
          {
            label: '近期失败 / 连败',
            value: `${n(totalFailed)} 次`,
            tone: totalFailed > 0 ? (maxStreak >= 2 ? 'bad' : 'warn') : (totalRuns > 0 ? 'good' : ''),
            sub: maxStreak > 0 ? `最长连续失败 ${n(maxStreak)} 次` : (totalRuns > 0 ? '无连续失败' : '暂无采样'),
          },
          {
            label: '专项测试汇总',
            value: extSummaries.length ? `${n(extSummaries.length)} 项` : '暂无',
            sub: extSummaries.length ? '见下方报告摘要' : '支持 summary.json 汇总',
          },
        ]));

        // Full untruncated scheduled CI table with explicit frequency column (flex lives on inner cells to preserve table borders)
        const schedRowsHtml = unifiedRows.map((r, idx) => {
          const w = finite(r.passRate) ? Math.max(0, Math.min(100, Number(r.passRate))) : 0;
          const tone = !finite(r.passRate) ? 'neutral' : (r.passRate >= 90 ? 'good' : r.passRate >= 75 ? 'warn' : 'bad');
          const zeroBad = w === 0 && tone === 'bad';
          const dots = Array.isArray(r.runs) && r.runs.length
            ? r.runs.map((run) => {
                const rt = run.conclusion === 'success' ? 'good' : isFailureConclusion(run.conclusion) ? 'bad' : (run.conclusion === 'cancelled' || run.conclusion === 'skipped') ? 'neutral' : 'warn';
                const ts = shortStamp(run.created_at || run.updated_at);
                return `<span class="mgmt-run-dot is-${rt}" title="${esc(`${r.name}: ${run.conclusion || run.status || '运行中'}${ts ? ` (${ts})` : ''}`)}"></span>`;
              }).join('')
            : '<span class="muted small">无近期记录</span>';
          const lastTone = r.lastConclusion === 'success' ? 'good' : isFailureConclusion(r.lastConclusion) ? 'bad' : 'neutral';
          const lastLabel = r.lastConclusion === 'success' ? '通过' : isFailureConclusion(r.lastConclusion) ? '失败' : (r.lastConclusion || '暂无');
          const lastStamp = shortStamp(r.lastAt);
          const rateDetail = r.total > 0
            ? `${pct(r.passRate)} (${n(r.passed)}/${n(r.total)}${r.windowHint ? ` · ${r.windowHint}` : ''})`
            : '—';
          return `<tr data-testid="mgmt-sched-wf-row-${idx}">
            <td class="mgmt-sched-wf-name">
              <div class="mgmt-sched-name-cell">
                <span class="mgmt-sched-wf-title" title="${esc(r.name)}">${esc(r.name)}</span>
                ${r.overdue ? pill('逾期未触发', 'warn') : ''}
                ${r.streak >= 2 ? pill(`连败 ${n(r.streak)}`, 'bad') : ''}
              </div>
            </td>
            <td class="mgmt-sched-wf-freq"><span class="mgmt-freq-pill" data-testid="mgmt-sched-freq">${esc(r.frequency)}</span></td>
            <td class="mgmt-sched-wf-rate">
              <div class="mgmt-sched-rate-cell">
                <span class="mgmt-meter-track${zeroBad ? ' is-zero-bad' : ''}"><span class="mgmt-meter-fill is-${tone}" style="width:${w.toFixed(1)}%"></span></span>
                <span class="num">${esc(rateDetail)}</span>
              </div>
            </td>
            <td class="mgmt-sched-wf-dots"><span class="mgmt-run-dots">${dots}</span></td>
            <td class="mgmt-sched-wf-dur num">${durSec(r.medianDur)}</td>
            <td class="mgmt-sched-wf-last">
              <div class="mgmt-sched-last-cell">
                ${pill(lastLabel, lastTone)}${lastStamp ? `<span class="mgmt-sched-last-ts num">${esc(lastStamp)}</span>` : ''}
              </div>
            </td>
          </tr>`;
        }).join('');

        blocks.push(`<div class="mgmt-sub-block" data-testid="mgmt-scheduled-ci-list">
          <div class="mgmt-sub-head">
            <span class="mgmt-sub-title">定时 CI 工作流明细（全部 ${n(unifiedRows.length)} 条）</span>
            <span class="mgmt-sub-note">仅展示定时触发（schedule）工作流及执行频率</span>
          </div>
          <div class="table-wrap">
            <table class="mgmt-sched-table">
              <thead>
                <tr>
                  <th>定时工作流</th>
                  <th>定时频率</th>
                  <th>通过率</th>
                  <th>近期轨迹</th>
                  <th>中位耗时</th>
                  <th>最近一次</th>
                </tr>
              </thead>
              <tbody>${schedRowsHtml}</tbody>
            </table>
          </div>
        </div>`);
      }
    }

    // 2. Special test summary cards (board/apps/<slug>/summary.json) — exclude one already rendered as iframe replacement unless fallback
    const shownSummaries = replacementResolved && replacementResolved.mode === 'iframe'
      ? extSummaries.filter((s) => s.slug !== replacementResolved.slug)
      : extSummaries;
    if (shownSummaries.length) {
      const badExt = shownSummaries.filter((s) => s.status === 'bad').length;
      const warnExt = shownSummaries.filter((s) => s.status === 'warn').length;
      headBadges.push(pill(`${n(shownSummaries.length)} 项专项测试`, badExt > 0 ? 'bad' : warnExt > 0 ? 'warn' : 'good'));
      const extCardsHtml = shownSummaries.map(renderExtensionSummaryCard).join('');
      const extSubHead = blocks.length
        ? `<div class="mgmt-sub-head" style="margin-top:4px"><span class="mgmt-sub-title">专项测试报告摘要</span><span class="mgmt-sub-note">共 ${n(shownSummaries.length)} 项，点击卡片查看完整测试报告</span></div>`
        : '';
      blocks.push(`${extSubHead}<div class="mgmt-ext-test-grid${shownSummaries.length === 1 ? ' is-single' : ''}">${extCardsHtml}</div>`);
    }

    if (!blocks.length) {
      if (isArchived && !snap && !delivery) {
        headBadges.push(pill('未采集', 'neutral'));
        blocks.push('<div class="mgmt-card-empty">该历史周期封存时未采集到当周定时 CI 与专项测试快照（未混入当前实时数据）。</div>');
      } else {
        headBadges.push(pill('暂无定时 CI 记录', 'neutral'));
        blocks.push(renderStatGrid([
          { label: '定时 CI 通过率', value: '—', sub: isArchived ? '当周无定时记录' : '待采集定时任务' },
          { label: '活跃定时流程', value: '0 条', sub: '暂无定时工作流' },
          { label: '专项测试汇总', value: '0 项', sub: '支持 summary.json 汇总' },
          { label: '异常告警', value: '0 项', sub: '—' },
        ]));
        blocks.push('<div class="mgmt-card-empty">当前仓库暂未配置定时触发（schedule）工作流或专项测试摘要</div>');
      }
    } else if (isArchived && !snap && !nightlyWfs.length && !(replacementResolved && replacementResolved.mode === 'iframe')) {
      blocks.unshift('<div class="mgmt-archive-partial-note">封存时未采集到看板定时 CI 快照，仅还原已采集的专项测试摘要（未混入当前实时数据）。</div>');
    }

    const primaryExt = replacementResolved && replacementResolved.mode === 'iframe'
      ? { href: replacementResolved.openHref, title: replacementResolved.title }
      : (shownSummaries.find((s) => s.headline) || shownSummaries[0] || null);
    const drillLink = primaryExt
      ? `<a class="mgmt-drill-link" href="${esc(primaryExt.href || `#${primaryExt.slug}`)}">${esc(primaryExt.tab_title || primaryExt.title)} ↗</a>`
      : (enabledTabs.has('ci') ? '<a class="mgmt-drill-link" href="#ci">查看 CI 页 ↗</a>' : '');

    return `<section class="mgmt-section" id="mgmt-sec-tests" data-board-block="mgmt-pulse-tests">
      <div class="mgmt-sec-head mgmt-sec-head-split">
        <div class="mgmt-sec-head-left">
          <h2>定时 CI 与专项测试执行情况</h2>
          <div class="mgmt-pill-row">${headBadges.join('')}</div>
        </div>
        ${drillLink}
      </div>
      <article class="card mgmt-pulse-card" id="mgmt-mod-tests" data-testid="mgmt-pulse-tests">
        ${blocks.join('')}
      </article>
    </section>`;
  }

  function renderPulseCards(snap, delivery, reportData, opts = {}) {
    return [
      renderPrModule(snap, delivery, reportData, opts),
      renderIssueModule(snap, delivery, reportData, opts),
      renderScheduledTestsModule(snap, delivery, reportData, opts),
    ].join('');
  }

  // ---------------------------------------------------------------- Editable planning sections

  function renderTaskListSection({ id, testid, title, subtitle, items, repoUrl, alwaysShowSkeleton = false }) {
    const list = Array.isArray(items) ? items : [];
    if (!list.length) {
      if (!alwaysShowSkeleton) return '';
      return `<section class="mgmt-section is-empty-skeleton" id="${esc(id)}" data-board-block="${esc(id)}" data-testid="${esc(testid)}" data-empty="true">
        <div class="mgmt-sec-head mgmt-sec-head-split">
          <div class="mgmt-sec-head-left">
            <h2>${esc(title)}</h2>
          </div>
        </div>
      </section>`;
    }
    const doneCount = list.filter((i) => i.status === 'done').length;
    const inProgCount = list.filter((i) => i.status === 'in_progress').length;
    const riskCount = list.filter((i) => i.status === 'at_risk').length;
    const blockedCount = list.filter((i) => i.status === 'blocked').length;
    const closedCount = list.filter((i) => i.status === 'closed').length;
    const headPills = [pill(`已完成 ${doneCount}/${list.length}`, 'good')];
    if (inProgCount > 0) headPills.push(pill(`进行中 ${inProgCount}`, 'info'));
    if (riskCount > 0) headPills.push(pill(`有风险 ${riskCount}`, 'warn'));
    if (blockedCount > 0) headPills.push(pill(`已阻塞 ${blockedCount}`, 'bad'));
    if (closedCount > 0) headPills.push(pill(`已关闭 ${closedCount}`, 'neutral'));

    const rows = list.map((item) => {
      const meta = TASK_STATUS_META[item.status] || TASK_STATUS_META.in_progress;
      const prog = Math.max(0, Math.min(100, Math.round(Number(item.progress) || 0)));
      const refsHtml = (item.refs || []).map((r) => renderRefChip(r, repoUrl)).join('');
      const ownerHtml = item.owner ? `<span class="mgmt-origin-tag">负责：${esc(item.owner)}</span>` : '';
      const itemCls = item.status === 'closed' ? 'mgmt-weekly-item is-closed' : 'mgmt-weekly-item';
      return `<li class="${itemCls}">
        <div class="mgmt-weekly-top">
          <div class="mgmt-weekly-title-wrap">
            ${pill(meta.label, meta.tone)}
            <strong class="mgmt-weekly-title">${esc(item.title)}</strong>
            ${ownerHtml}
            ${refsHtml ? `<span class="mgmt-refs">${refsHtml}</span>` : ''}
          </div>
          <div class="mgmt-task-prog">
            <div class="mgmt-prog-track"><span class="mgmt-prog-fill is-${meta.tone}" style="width:${prog}%"></span></div>
            <span class="mgmt-weekly-pct num">${prog}%</span>
          </div>
        </div>
        ${item.note ? `<p class="mgmt-weekly-note">${linkifyRepoRefs(esc(item.note), repoUrl)}</p>` : ''}
      </li>`;
    }).join('');

    return `<section class="mgmt-section" id="${esc(id)}" data-board-block="${esc(id)}" data-testid="${esc(testid)}">
      <div class="mgmt-sec-head mgmt-sec-head-split">
        <div class="mgmt-sec-head-left">
          <h2>${esc(title)}</h2>
          ${subtitle ? `<span class="sub">${esc(subtitle)}</span>` : ''}
        </div>
        <div class="mgmt-head-pills">${headPills.join('')}</div>
      </div>
      <article class="card mgmt-plan-card">
        <ul class="mgmt-weekly-list">${rows}</ul>
      </article>
    </section>`;
  }

  function renderRoadmapSection(items, repoUrl) {
    if (!Array.isArray(items) || !items.length) return '';
    const rows = items.map((m) => {
      const meta = ROADMAP_STATUS_META[m.status] || ROADMAP_STATUS_META.on_track;
      const prog = Math.max(0, Math.min(100, Math.round(Number(m.progress) || 0)));
      const barCls = `is-${meta.tone}`;
      return `<tr>
        <td class="mgmt-rm-title">${esc(m.title)}</td>
        <td class="mgmt-rm-date num">${esc(m.target_date || '—')}</td>
        <td class="mgmt-rm-status">${pill(meta.label, meta.tone, true)}</td>
        <td class="mgmt-rm-prog">
          <div class="mgmt-prog-wrap">
            <div class="mgmt-prog-track"><span class="mgmt-prog-fill ${barCls}" style="width:${prog}%"></span></div>
            <span class="mgmt-prog-pct num">${prog}%</span>
          </div>
        </td>
        <td class="mgmt-rm-summary">${linkifyRepoRefs(esc(m.summary || '—'), repoUrl)}</td>
      </tr>`;
    }).join('');
    return `<section class="mgmt-section" id="mgmt-sec-roadmap" data-board-block="mgmt-roadmap">
      <div class="mgmt-sec-head">
        <h2>Roadmap 里程碑</h2>
      </div>
      <div class="card mgmt-table-card">
        <div class="table-wrap">
          <table class="mgmt-roadmap-table">
            <thead>
              <tr>
                <th>里程碑 / 阶段目标</th>
                <th>目标时间</th>
                <th>状态</th>
                <th>当前进度</th>
                <th>关键进展与说明</th>
              </tr>
            </thead>
            <tbody>${rows}</tbody>
          </table>
        </div>
      </div>
    </section>`;
  }

  function isCarriedWeeklyItem(item) {
    return item?.locked_plan === true || Boolean(item?.origin_period_key);
  }

  function renderWeeklyItemCard(item, repoUrl, opts = {}) {
    const meta = WEEKLY_STATUS_META[item.status] || WEEKLY_STATUS_META.in_progress;
    const prog = Math.max(0, Math.min(100, Math.round(Number(item.progress) || 0)));
    const refsHtml = (item.refs || []).map((r) => renderRefChip(r, repoUrl)).join('');
    const carried = isCarriedWeeklyItem(item);
    const originHtml = opts.hideOriginBadge
      ? ''
      : (carried
          ? `<span class="mgmt-origin-tag" data-origin="carried">${item.origin_period_key ? `承接自 ${esc(item.origin_period_key)}` : '原定计划'}</span>`
          : (opts.showAddedBadge !== false
              ? '<span class="mgmt-origin-tag is-added" data-origin="added">临时新增</span>'
              : ''));
    const milestoneHtml = opts.milestoneTitle
      ? `<span class="mgmt-origin-tag is-milestone" title="${esc(opts.milestoneTitle)}">${esc(opts.milestoneTitle)}</span>`
      : '';
    const updates = Array.isArray(item.progress_updates) ? item.progress_updates : [];
    const updatesHtml = updates.length
      ? `<ul class="mgmt-progress-log">${updates.map((u) => {
          const ts = shortStamp(u.at);
          return `<li>${ts ? `<time class="mgmt-log-time num">${esc(ts)}</time>` : ''}<span class="mgmt-log-text">${linkifyRepoRefs(esc(u.text || ''), repoUrl)}</span></li>`;
        }).join('')}</ul>`
      : '';
    const changes = Array.isArray(item.change_log) ? item.change_log : [];
    const changesHtml = changes.length
      ? `<ul class="mgmt-change-log">${changes.map((c) => {
          const cm = CHANGE_ACTION_META[c.action] || CHANGE_ACTION_META.adjust;
          const ts = shortStamp(c.at);
          const adjTitle = c.adjusted_title ? `<span class="mgmt-change-adj">调整后：${esc(c.adjusted_title)}</span>` : '';
          return `<li><div class="mgmt-change-head">${pill(cm.label, cm.tone)}${ts ? `<time class="mgmt-log-time num">${esc(ts)}</time>` : ''}${adjTitle}</div><div class="mgmt-change-reason">${linkifyRepoRefs(esc(c.reason || ''), repoUrl)}</div></li>`;
        }).join('')}</ul>`
      : '';
    const itemCls = item.status === 'closed' ? 'mgmt-weekly-item is-closed' : 'mgmt-weekly-item';
    const fallbackNote = !item.note && item.locked_plan && (item.original_target || item.original_owner)
      ? [item.original_target ? `目标：${item.original_target}` : '', item.original_owner ? `负责：${item.original_owner}` : ''].filter(Boolean).join(' · ')
      : '';
    const displayNote = item.note || fallbackNote;
    return `<li class="${itemCls}">
      <div class="mgmt-weekly-top">
        <div class="mgmt-weekly-title-wrap">
          ${pill(meta.label, meta.tone)}
          <strong class="mgmt-weekly-title">${esc(item.title)}</strong>
          ${milestoneHtml}
          ${originHtml}
          ${refsHtml ? `<span class="mgmt-refs">${refsHtml}</span>` : ''}
        </div>
        <span class="mgmt-weekly-pct num">${prog}%</span>
      </div>
      ${displayNote ? `<p class="mgmt-weekly-note">${linkifyRepoRefs(esc(displayNote), repoUrl)}</p>` : ''}
      ${updatesHtml}
      ${changesHtml}
    </li>`;
  }

  function summarizeColumnPills(items, { includeAdded = false } = {}) {
    const list = Array.isArray(items) ? items : [];
    if (!list.length) return [];
    const done = list.filter((i) => i.status === 'done').length;
    const added = includeAdded ? list.filter((i) => !isCarriedWeeklyItem(i)).length : 0;
    const deferred = list.filter((i) => i.status === 'adjusted').length;
    const inProg = list.filter((i) => i.status === 'in_progress').length;
    const out = [];
    if (done > 0) out.push(pill(`已完成 ${done}/${list.length}`, 'good'));
    else if (inProg > 0) out.push(pill(`进行中 ${inProg}`, 'info'));
    if (deferred > 0) out.push(pill(`已调整 ${deferred}`, 'warn'));
    if (added > 0) out.push(pill(`临时新增 ${added}`, 'teal'));
    return out;
  }

  function renderSideBySideColumns({
    prevItems,
    currItems,
    prevCycle,
    report,
    repoUrl,
    milestoneTitleById = null,
    isArchived = false,
    prevHasCommitted = false,
    currHasCommitted = false,
  }) {
    const hasPrev = Boolean(prevCycle);
    const prevList = Array.isArray(prevItems) ? prevItems : [];
    const currList = Array.isArray(currItems) ? currItems : [];
    const prevIsSealed = prevCycle?.cycle_state === 'archived' || prevCycle?.period_locked === true;
    const prevHeadTag = prevCycle
      ? pill(prevCycle.period_key ? `${prevCycle.period_key} · ${prevIsSealed ? '已封存只读' : '进行中'}` : (prevIsSealed ? '已封存只读' : '进行中'), 'neutral')
      : '';
    const currHeadTag = isArchived
      ? pill('已封存只读', 'neutral')
      : pill(report?.cycle_state === 'draft' ? '筹备中' : '计划已定稿 · 周中跟踪进度', 'info');

    const prevBody = prevList.length
      ? `<ul class="mgmt-weekly-list">${prevList.map((it) => renderWeeklyItemCard(it, repoUrl, {
          milestoneTitle: milestoneTitleById ? (milestoneTitleById.get(it.roadmap_id) || '') : '',
          showAddedBadge: prevHasCommitted,
        })).join('')}</ul>`
      : `<div class="mgmt-col-empty">${hasPrev ? '上周无拆解项' : '暂无上一周期记录'}</div>`;

    const currBody = currList.length
      ? `<ul class="mgmt-weekly-list">${currList.map((it) => renderWeeklyItemCard(it, repoUrl, {
          milestoneTitle: milestoneTitleById ? (milestoneTitleById.get(it.roadmap_id) || '') : '',
          showAddedBadge: currHasCommitted,
        })).join('')}</ul>`
      : '<div class="mgmt-col-empty">本周暂无排期项</div>';

    if (!hasPrev && !prevList.length) {
      return `<div class="mgmt-rm-cols is-single">
        <div class="mgmt-rm-col is-curr" data-testid="mgmt-col-current">
          <div class="mgmt-rm-col-head">
            <div class="mgmt-rm-col-title-wrap"><span class="mgmt-rm-col-title">本周计划</span>${summarizeColumnPills(currList, { includeAdded: currHasCommitted }).join('')}</div>
            ${currHeadTag}
          </div>
          ${currBody}
        </div>
      </div>`;
    }

    return `<div class="mgmt-rm-cols">
      <div class="mgmt-rm-col is-prev" data-testid="mgmt-col-previous">
        <div class="mgmt-rm-col-head">
          <div class="mgmt-rm-col-title-wrap"><span class="mgmt-rm-col-title">上周进展</span>${summarizeColumnPills(prevList, { includeAdded: prevHasCommitted }).join('')}</div>
          ${prevHeadTag}
        </div>
        ${prevBody}
      </div>
      <div class="mgmt-rm-col is-curr" data-testid="mgmt-col-current">
        <div class="mgmt-rm-col-head">
          <div class="mgmt-rm-col-title-wrap"><span class="mgmt-rm-col-title">本周计划</span>${summarizeColumnPills(currList, { includeAdded: currHasCommitted }).join('')}</div>
          ${currHeadTag}
        </div>
        ${currBody}
      </div>
    </div>`;
  }

  function renderRoadmapAndWeeklySection({ roadmapItems, report, previousCycle, repoUrl, planView = 'milestone', isArchived = false }) {
    const milestones = Array.isArray(roadmapItems) ? roadmapItems : [];
    const currItems = Array.isArray(report?.weekly_plan) ? report.weekly_plan : [];
    const prevItems = Array.isArray(previousCycle?.weekly_plan) ? previousCycle.weekly_plan : [];
    if (!milestones.length && !currItems.length && !prevItems.length) return '';

    const prevHasCommitted = prevItems.some(isCarriedWeeklyItem);
    const currHasCommitted = report?.cycle_state !== 'draft'
      && (currItems.some(isCarriedWeeklyItem) || Boolean(report?.started_at));

    const mode = planView === 'weekly' ? 'weekly' : 'milestone';
    const milestoneIds = new Set(milestones.map((m) => m.id));
    const milestoneTitleById = new Map(milestones.map((m) => [m.id, m.title]));

    const prevByRm = new Map();
    const currByRm = new Map();
    const unassignedPrev = [];
    const unassignedCurr = [];

    for (const it of prevItems) {
      if (it.roadmap_id && milestoneIds.has(it.roadmap_id)) {
        if (!prevByRm.has(it.roadmap_id)) prevByRm.set(it.roadmap_id, []);
        prevByRm.get(it.roadmap_id).push(it);
      } else {
        unassignedPrev.push(it);
      }
    }
    for (const it of currItems) {
      if (it.roadmap_id && milestoneIds.has(it.roadmap_id)) {
        if (!currByRm.has(it.roadmap_id)) currByRm.set(it.roadmap_id, []);
        currByRm.get(it.roadmap_id).push(it);
      } else {
        unassignedCurr.push(it);
      }
    }

    const activeMilestones = [];
    const collapsedDoneMilestones = [];
    milestones.forEach((m, origIdx) => {
      const pCount = (prevByRm.get(m.id) || []).length;
      const cCount = (currByRm.get(m.id) || []).length;
      if (m.status === 'done' && pCount === 0 && cCount === 0) {
        collapsedDoneMilestones.push(m);
      } else {
        activeMilestones.push({ m, origIdx });
      }
    });

    // 1. Top compact milestone overview strip (clickable jump to card)
    const stripHtml = milestones.length
      ? `<div class="mgmt-rm-strip" data-testid="mgmt-roadmap-strip">${milestones.map((m, idx) => {
          const meta = ROADMAP_STATUS_META[m.status] || ROADMAP_STATUS_META.on_track;
          const prog = Math.max(0, Math.min(100, Math.round(Number(m.progress) || 0)));
          const pCnt = (prevByRm.get(m.id) || []).length;
          const cCnt = (currByRm.get(m.id) || []).length;
          const isCollapsed = m.status === 'done' && pCnt === 0 && cCnt === 0;
          const countLabel = isCollapsed
            ? '已完成（已折叠）'
            : (previousCycle
                ? (pCnt || cCnt ? `上周 ${pCnt} 项 · 本周 ${cCnt} 项` : '本周无排期')
                : (cCnt ? `本周 ${cCnt} 项` : '本周无排期'));
          const jumpTarget = isCollapsed ? 'mgmt-rm-done-collapse' : `mgmt-rm-card-${idx}`;
          return `<button type="button" class="mgmt-rm-chip is-${meta.tone}${isCollapsed ? ' is-done-collapsed' : ''}" data-mgmt-rm-jump="${esc(jumpTarget)}" data-testid="mgmt-rm-chip-${idx}">
            <div class="mgmt-rm-chip-top">
              <span class="mgmt-rm-chip-title"><i class="mgmt-rm-dot is-${meta.tone}"></i>${esc(m.title)}</span>
              <span class="mgmt-rm-chip-pct num">${prog}%</span>
            </div>
            <div class="mgmt-prog-track"><span class="mgmt-prog-fill is-${meta.tone}" style="width:${prog}%"></span></div>
            <div class="mgmt-rm-chip-meta">
              <span class="num">${m.target_date ? `目标 ${esc(m.target_date)}` : '目标待定'}</span>
              <span>${esc(countLabel)}</span>
            </div>
          </button>`;
        }).join('')}</div>`
      : '';

    // 2. Body: Milestone decomposition (default) vs Flat Weekly Checklist
    let bodyHtml = '';
    if (mode === 'weekly' || !milestones.length) {
      const colsHtml = renderSideBySideColumns({
        prevItems,
        currItems,
        prevCycle: previousCycle,
        report,
        repoUrl,
        milestoneTitleById: milestones.length ? milestoneTitleById : null,
        isArchived,
        prevHasCommitted,
        currHasCommitted,
      });
      bodyHtml = `<article class="card mgmt-rm-card" data-testid="mgmt-weekly-flat-card">${colsHtml}</article>`;
    } else {
      const cards = activeMilestones.map(({ m, origIdx }, idx) => {
        const meta = ROADMAP_STATUS_META[m.status] || ROADMAP_STATUS_META.on_track;
        const prog = Math.max(0, Math.min(100, Math.round(Number(m.progress) || 0)));
        const pList = prevByRm.get(m.id) || [];
        const cList = currByRm.get(m.id) || [];
        const colsHtml = renderSideBySideColumns({
          prevItems: pList,
          currItems: cList,
          prevCycle: previousCycle,
          report,
          repoUrl,
          isArchived,
          prevHasCommitted,
          currHasCommitted,
        });
        return `<article class="card mgmt-rm-card" id="mgmt-rm-card-${origIdx}" data-testid="mgmt-rm-card-${idx}">
          <div class="mgmt-rm-card-head">
            <div class="mgmt-rm-card-head-left">
              <h3 class="mgmt-rm-card-title">${esc(m.title)}</h3>
              ${pill(meta.label, meta.tone, true)}
              ${m.target_date ? `<span class="mgmt-origin-tag num">目标 ${esc(m.target_date)}</span>` : ''}
            </div>
            <div class="mgmt-rm-card-prog">
              <div class="mgmt-prog-track"><span class="mgmt-prog-fill is-${meta.tone}" style="width:${prog}%"></span></div>
              <span class="mgmt-prog-pct num">${prog}%</span>
            </div>
          </div>
          ${m.summary ? `<p class="mgmt-rm-card-scope">目标范围：${linkifyRepoRefs(esc(m.summary), repoUrl)}</p>` : ''}
          ${colsHtml}
        </article>`;
      });

      if (unassignedPrev.length || unassignedCurr.length) {
        const colsHtml = renderSideBySideColumns({
          prevItems: unassignedPrev,
          currItems: unassignedCurr,
          prevCycle: previousCycle,
          report,
          repoUrl,
          isArchived,
          prevHasCommitted,
          currHasCommitted,
        });
        cards.push(`<article class="card mgmt-rm-card is-unassigned" id="mgmt-rm-unassigned" data-testid="mgmt-rm-unassigned">
          <div class="mgmt-rm-card-head">
            <div class="mgmt-rm-card-head-left">
              <h3 class="mgmt-rm-card-title">其他日常推进（未归属里程碑）</h3>
              <span class="sub">日常缺陷修复、运维加固与零散专项</span>
            </div>
          </div>
          ${colsHtml}
        </article>`);
      }

      if (collapsedDoneMilestones.length) {
        const namesPreview = collapsedDoneMilestones.slice(0, 3).map((m) => `${m.title}${m.target_date ? `（目标 ${m.target_date} · 100%）` : '（100%）'}`).join(' · ');
        const doneDetails = collapsedDoneMilestones.map((m) => `<div class="mgmt-rm-done-row">
          <div class="mgmt-rm-done-row-head">
            ${pill('已完成', 'good', true)}
            <strong>${esc(m.title)}</strong>
            ${m.target_date ? `<span class="mgmt-origin-tag num">目标 ${esc(m.target_date)}</span>` : ''}
            <span class="num muted small">100%</span>
          </div>
          ${m.summary ? `<p class="mgmt-rm-card-scope">${linkifyRepoRefs(esc(m.summary), repoUrl)}</p>` : ''}
        </div>`).join('');
        cards.push(`<details class="card mgmt-rm-done-collapse" id="mgmt-rm-done-collapse" data-testid="mgmt-rm-done-collapse">
          <summary class="mgmt-rm-done-summary">
            <span class="mgmt-rm-done-summary-left"><span class="mgmt-rm-done-check">✓</span>已完成里程碑（${n(collapsedDoneMilestones.length)} 项）· <span class="muted">${esc(namesPreview)}</span></span>
            <span class="mgmt-rm-done-toggle">展开历史拆解 ▾</span>
          </summary>
          <div class="mgmt-rm-done-list">${doneDetails}</div>
        </details>`);
      }

      bodyHtml = `<div class="mgmt-rm-stack">${cards.join('')}</div>`;
    }

    const viewToggleHtml = milestones.length
      ? `<div class="seg mgmt-plan-view-switch" role="group" aria-label="周度推进视图切换">
          <button type="button" class="${mode === 'milestone' ? 'on' : ''}" data-mgmt-plan-view="milestone" aria-pressed="${mode === 'milestone'}">按里程碑分解</button>
          <button type="button" class="${mode === 'weekly' ? 'on' : ''}" data-mgmt-plan-view="weekly" aria-pressed="${mode === 'weekly'}">按周汇总清单</button>
        </div>`
      : '';

    return `<section class="mgmt-section" id="mgmt-sec-roadmap-weekly" data-board-block="mgmt-roadmap-weekly" data-testid="mgmt-sec-roadmap-weekly">
      <div class="mgmt-sec-head mgmt-sec-head-split">
        <div class="mgmt-sec-head-left">
          <h2>${milestones.length ? 'Roadmap 与周度推进' : '本周计划与推进'}</h2>
          <span class="sub">${milestones.length ? '按里程碑拆解上周进展与本周计划' : '对照上周进展跟踪本周承诺计划与实时推进'}</span>
        </div>
        ${viewToggleHtml}
      </div>
      ${stripHtml}
      ${bodyHtml}
    </section>`;
  }

  function renderWeeklyPlanSection(report, repoUrl) {
    const weekly = Array.isArray(report?.weekly_plan) ? report.weekly_plan : [];
    if (!weekly.length) return '';

    const doneCount = weekly.filter((i) => i.status === 'done').length;
    const addedCount = weekly.filter((i) => !isCarriedWeeklyItem(i)).length;
    const inProgCount = weekly.filter((i) => i.status === 'in_progress').length;
    const riskCount = weekly.filter((i) => i.status === 'at_risk').length;
    const blockedCount = weekly.filter((i) => i.status === 'blocked').length;
    const adjustedCount = weekly.filter((i) => i.status === 'adjusted').length;
    const closedCount = weekly.filter((i) => i.status === 'closed').length;
    const weeklyPills = [pill(`已完成 ${doneCount}/${weekly.length}`, 'good')];
    if (addedCount > 0) weeklyPills.push(pill(`本周新增 ${addedCount}`, 'teal'));
    if (inProgCount > 0) weeklyPills.push(pill(`进行中 ${inProgCount}`, 'info'));
    if (riskCount > 0) weeklyPills.push(pill(`有风险 ${riskCount}`, 'warn'));
    if (blockedCount > 0) weeklyPills.push(pill(`已阻塞 ${blockedCount}`, 'bad'));
    if (adjustedCount > 0) weeklyPills.push(pill(`已调整 ${adjustedCount}`, 'warn'));
    if (closedCount > 0) weeklyPills.push(pill(`已关闭 ${closedCount}`, 'neutral'));

    const weeklyRows = `<ul class="mgmt-weekly-list">${weekly.map((item) => {
      const meta = WEEKLY_STATUS_META[item.status] || WEEKLY_STATUS_META.in_progress;
      const prog = Math.max(0, Math.min(100, Math.round(Number(item.progress) || 0)));
      const refsHtml = (item.refs || []).map((r) => renderRefChip(r, repoUrl)).join('');
      const carried = isCarriedWeeklyItem(item);
      const originHtml = carried
        ? `<span class="mgmt-origin-tag" data-origin="carried">${item.origin_period_key ? `承接自 ${esc(item.origin_period_key)}` : '原定计划'}</span>`
        : '<span class="mgmt-origin-tag is-added" data-origin="added">本周新增</span>';
      const updates = Array.isArray(item.progress_updates) ? item.progress_updates : [];
      const updatesHtml = updates.length
        ? `<ul class="mgmt-progress-log">${updates.map((u) => {
            const ts = shortStamp(u.at);
            return `<li>${ts ? `<time class="mgmt-log-time num">${esc(ts)}</time>` : ''}<span class="mgmt-log-text">${linkifyRepoRefs(esc(u.text || ''), repoUrl)}</span></li>`;
          }).join('')}</ul>`
        : '';
      const changes = Array.isArray(item.change_log) ? item.change_log : [];
      const changesHtml = changes.length
        ? `<ul class="mgmt-change-log">${changes.map((c) => {
            const cm = CHANGE_ACTION_META[c.action] || CHANGE_ACTION_META.adjust;
            const ts = shortStamp(c.at);
            const adjTitle = c.adjusted_title ? `<span class="mgmt-change-adj">调整后：${esc(c.adjusted_title)}</span>` : '';
            return `<li><div class="mgmt-change-head">${pill(cm.label, cm.tone)}${ts ? `<time class="mgmt-log-time num">${esc(ts)}</time>` : ''}${adjTitle}</div><div class="mgmt-change-reason">${linkifyRepoRefs(esc(c.reason || ''), repoUrl)}</div></li>`;
          }).join('')}</ul>`
        : '';
      const itemCls = item.status === 'closed' ? 'mgmt-weekly-item is-closed' : 'mgmt-weekly-item';
      const fallbackNote = !item.note && item.locked_plan && (item.original_target || item.original_owner)
        ? [item.original_target ? `目标：${item.original_target}` : '', item.original_owner ? `负责：${item.original_owner}` : ''].filter(Boolean).join(' · ')
        : '';
      const displayNote = item.note || fallbackNote;
      return `<li class="${itemCls}">
        <div class="mgmt-weekly-top">
          <div class="mgmt-weekly-title-wrap">
            ${pill(meta.label, meta.tone)}
            <strong class="mgmt-weekly-title">${esc(item.title)}</strong>
            ${originHtml}
            ${refsHtml ? `<span class="mgmt-refs">${refsHtml}</span>` : ''}
          </div>
          <span class="mgmt-weekly-pct num">${prog}%</span>
        </div>
        ${displayNote ? `<p class="mgmt-weekly-note">${linkifyRepoRefs(esc(displayNote), repoUrl)}</p>` : ''}
        ${updatesHtml}
        ${changesHtml}
      </li>`;
    }).join('')}</ul>`;

    return `<section class="mgmt-section" id="mgmt-sec-weekly" data-board-block="mgmt-weekly" data-testid="mgmt-sec-weekly">
      <div class="mgmt-sec-head mgmt-sec-head-split">
        <div class="mgmt-sec-head-left">
          <h2>本周计划与完成情况</h2>
        </div>
        <div class="mgmt-head-pills">${weeklyPills.join('')}</div>
      </div>
      <article class="card mgmt-plan-card">${weeklyRows}</article>
    </section>`;
  }

  function renderNextWeekPlanSection(report, repoUrl) {
    const nextWeek = Array.isArray(report?.next_week_plan) ? report.next_week_plan : [];
    if (!nextWeek.length) return '';

    const nextPills = [pill(`${nextWeek.length} 项重点`, 'neutral')];
    if (report?.next_week_plan_locked) nextPills.push(pill('计划已定稿', 'neutral'));

    const nextRows = `<ol class="mgmt-next-list">${nextWeek.map((item, idx) => {
      const metaParts = [];
      if (item.target) metaParts.push(`目标：${linkifyRepoRefs(esc(item.target), repoUrl)}`);
      if (item.owner) metaParts.push(`负责：${esc(item.owner)}`);
      return `<li class="mgmt-next-item">
        <span class="mgmt-next-idx num">${idx + 1}</span>
        <div class="mgmt-next-body">
          <strong class="mgmt-next-title">${esc(item.title)}</strong>
          ${metaParts.length ? `<div class="mgmt-next-meta">${metaParts.join(' · ')}</div>` : ''}
        </div>
      </li>`;
    }).join('')}</ol>`;

    return `<section class="mgmt-section" id="mgmt-sec-next-week" data-board-block="mgmt-next-week" data-testid="mgmt-sec-next-week">
      <div class="mgmt-sec-head mgmt-sec-head-split">
        <div class="mgmt-sec-head-left">
          <h2>下周计划</h2>
        </div>
        <div class="mgmt-head-pills">${nextPills.join('')}</div>
      </div>
      <article class="card mgmt-plan-card">${nextRows}</article>
    </section>`;
  }

  function renderEcosystemSection(eco, repoUrl) {
    const data = eco && typeof eco === 'object' ? eco : { layout: 'items', badges: [], items: [], markdown: '' };
    const isMd = data.layout === 'markdown';
    const items = Array.isArray(data.items) ? data.items : [];
    const mdText = String(data.markdown || '').trim();
    const hasContent = isMd ? mdText.length > 0 : items.length > 0;
    if (!hasContent) {
      return `<section class="mgmt-section is-empty-skeleton" id="mgmt-sec-ecosystem" data-board-block="mgmt-sec-ecosystem" data-testid="mgmt-sec-ecosystem" data-empty="true">
        <div class="mgmt-sec-head mgmt-sec-head-split">
          <div class="mgmt-sec-head-left">
            <h2>生态与客户进展</h2>
          </div>
        </div>
      </section>`;
    }
    const badgesHtml = Array.isArray(data.badges) && data.badges.length
      ? `<div class="mgmt-head-pills">${data.badges.map((b) => pill(b.text, b.tone)).join('')}</div>`
      : '';
    const bodyHtml = isMd
      ? renderSafeMarkdown(mdText, repoUrl)
      : `<ul class="mgmt-ext-items">${items.map((it) => {
          const titleHtml = it.url ? extLink(it.url, esc(it.title)) : esc(it.title);
          const statusHtml = it.status_label ? pill(it.status_label, it.tone) : '';
          const ownerHtml = it.owner ? `<span class="mgmt-ext-owner">负责：${esc(it.owner)}</span>` : '';
          return `<li class="mgmt-ext-item">
            <div class="mgmt-ext-item-main">
              <strong class="mgmt-ext-item-title">${titleHtml}</strong>
              <span class="mgmt-ext-item-status">${statusHtml}</span>
            </div>
            <div class="mgmt-ext-item-detail">${linkifyRepoRefs(esc(it.detail || ''), repoUrl)}</div>
            ${ownerHtml ? `<div class="mgmt-ext-item-side">${ownerHtml}</div>` : ''}
          </li>`;
        }).join('')}</ul>`;
    return `<section class="mgmt-section" id="mgmt-sec-ecosystem" data-board-block="mgmt-sec-ecosystem" data-testid="mgmt-sec-ecosystem">
      <div class="mgmt-sec-head mgmt-sec-head-split">
        <div class="mgmt-sec-head-left">
          <h2>生态与客户进展</h2>
        </div>
        ${badgesHtml}
      </div>
      <div class="card mgmt-full-card">${bodyHtml}</div>
    </section>`;
  }

  function renderExtensionSection(sec, idx, repoUrl) {
    const anchorId = `mgmt-sec-block-${idx}`;
    const badgesHtml = Array.isArray(sec.badges) && sec.badges.length
      ? `<div class="mgmt-head-pills">${sec.badges.map((b) => pill(b.text, b.tone)).join('')}</div>`
      : '';
    let bodyHtml;
    if (sec.layout === 'markdown') {
      bodyHtml = renderSafeMarkdown(sec.markdown, repoUrl);
    } else {
      const items = Array.isArray(sec.items) ? sec.items : [];
      if (!items.length) {
        bodyHtml = '<div class="empty">暂无条目</div>';
      } else {
        bodyHtml = `<ul class="mgmt-ext-items">${items.map((it) => {
          const titleHtml = it.url ? extLink(it.url, esc(it.title)) : esc(it.title);
          const statusHtml = it.status_label ? pill(it.status_label, it.tone) : '';
          const ownerHtml = it.owner ? `<span class="mgmt-ext-owner">负责：${esc(it.owner)}</span>` : '';
          return `<li class="mgmt-ext-item">
            <div class="mgmt-ext-item-main">
              <strong class="mgmt-ext-item-title">${titleHtml}</strong>
              <span class="mgmt-ext-item-status">${statusHtml}</span>
            </div>
            <div class="mgmt-ext-item-detail">${linkifyRepoRefs(esc(it.detail || ''), repoUrl)}</div>
            ${ownerHtml ? `<div class="mgmt-ext-item-side">${ownerHtml}</div>` : ''}
          </li>`;
        }).join('')}</ul>`;
      }
    }
    return `<section class="mgmt-section" id="${anchorId}" data-board-block="mgmt-section-${esc(sec.id || String(idx))}">
      <div class="mgmt-sec-head mgmt-sec-head-split">
        <div class="mgmt-sec-head-left">
          <h2>${esc(sec.title)}</h2>
          ${sec.subtitle ? `<span class="sub">${esc(sec.subtitle)}</span>` : ''}
        </div>
        ${badgesHtml}
      </div>
      <div class="card mgmt-full-card">${bodyHtml}</div>
    </section>`;
  }

  function formatInTimezone(iso, timezone) {
    if (!iso) return '';
    const d = new Date(iso);
    if (!Number.isFinite(d.getTime())) return '';
    const tz = timezone || 'Asia/Shanghai';
    try {
      return new Intl.DateTimeFormat('zh-CN', {
        timeZone: tz,
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
        hour: '2-digit',
        minute: '2-digit',
        hour12: false,
      }).format(d);
    } catch {
      return d.toLocaleString('zh-CN', { hour12: false });
    }
  }

  function renderBriefingStrip(reportData, opts) {
    const periods = Array.isArray(reportData?.periods) ? reportData.periods : [];
    const report = reportData?.report || null;
    const schedule = reportData?.schedule || null;
    const tz = schedule?.timezone || 'Asia/Shanghai';
    const tzLabel = tz === 'Asia/Shanghai' ? '北京时间' : tz;
    const selectedKey = report?.period_key || reportData?.selected_period_key || '';
    const healthKey = report?.health_status || 'on_track';
    const health = HEALTH_META[healthKey] || HEALTH_META.on_track;
    const win = opts.window === '30d' ? '30d' : '7d';
    const repoUrl = opts.repoUrl || '';
    const anchors = opts.anchors || [];
    const isArchived = Boolean(report?.period_locked);
    const archiveSnap = report?.archive_snapshot || null;
    const hasRoadmap = Array.isArray(report?.roadmap_snapshot);
    const hasSnapshotSlice = Boolean(archiveSnap?.snapshot_slice);
    const hasDelivery = Boolean(archiveSnap && (archiveSnap.delivery_7d || archiveSnap.delivery_30d));
    const archiveState = !isArchived
      ? 'active'
      : (hasRoadmap && hasSnapshotSlice && hasDelivery
        ? 'complete'
        : (!hasSnapshotSlice && !hasDelivery ? 'none' : 'partial'));

    const periodControl = periods.length
      ? `<label class="mgmt-period-picker"><span class="sr-only">选择汇报周期</span><select data-mgmt-period aria-label="汇报周期">${periods.map((p, idx) => {
          const stateTag = p.period_locked ? '已封存' : (idx === 0 ? '当前' : '');
          const parts = [p.period_label, stateTag].filter(Boolean);
          const suffix = parts.length ? `（${parts.join(' · ')}）` : '';
          return `<option value="${esc(p.period_key)}"${p.period_key === selectedKey ? ' selected' : ''}>${esc(p.period_key)}${esc(suffix)}</option>`;
        }).join('')}</select></label>`
      : '<span class="mgmt-period-empty">暂无周报归档</span>';

    const statusBadge = report ? pill(health.label, health.tone, true) : '';
    const weekdayShort = { 1: '周一', 2: '周二', 3: '周三', 4: '周四', 5: '周五', 6: '周六', 7: '周日' };
    const cutoffWeekdayLabel = weekdayShort[schedule?.weekday] || '周二';
    const cutoffTimeLabel = schedule?.time || '00:00';
    const weeklyList = Array.isArray(report?.weekly_plan) ? report.weekly_plan : [];
    const committedItems = weeklyList.filter((i) => isCarriedWeeklyItem(i));
    const addedItemsCount = weeklyList.length - committedItems.length;
    const committedDoneCount = committedItems.filter((i) => i.status === 'done').length;
    const committedAdjCount = committedItems.filter((i) => i.status === 'adjusted').length;
    const commitmentText = weeklyList.length
      ? [
          committedItems.length
            ? `原定 ${committedItems.length} 项${committedDoneCount || committedAdjCount ? `（${[committedDoneCount ? `完成 ${committedDoneCount}` : '', committedAdjCount ? `调整/顺延 ${committedAdjCount}` : ''].filter(Boolean).join(' · ')}）` : ''}`
            : '',
          addedItemsCount ? `临时新增 ${addedItemsCount} 项` : '',
        ].filter(Boolean).join(' · ')
      : '';

    const cycleBadge = isArchived
      ? pill('已封存 · 历史归档', 'neutral')
      : (report
          ? pill(
              report.cycle_state === 'draft'
                ? '筹备中（未公开）'
                : `本周计划已定稿（${cutoffWeekdayLabel} ${cutoffTimeLabel} 兜底封存 · 执行跟踪中）`,
              report.cycle_state === 'draft' ? 'warn' : 'info',
            )
          : '');
    const commitmentBadge = commitmentText ? `<span class="mgmt-origin-tag" data-testid="mgmt-commitment-summary">${esc(commitmentText)}</span>` : '';

    let cycleStepperHtml = '';
    if (report && !isArchived) {
      const prevKey = reportData?.previous_cycle?.period_key || '';
      const isDraft = report.cycle_state === 'draft';
      cycleStepperHtml = `<div class="mgmt-cycle-stepper" data-testid="mgmt-cycle-stepper">
        <span class="mgmt-step is-done">✓ ${prevKey ? `${esc(prevKey)} 已承接` : '上期已汇总'}</span>
        <span class="mgmt-step ${isDraft ? 'is-current' : 'is-done'}">${isDraft ? '● 当前：例会筹备与计划制定' : `✓ 例会定稿（${cutoffWeekdayLabel} ${cutoffTimeLabel} 锁定）`}</span>
        <span class="mgmt-step ${isDraft ? 'is-upcoming' : 'is-current'}">${isDraft ? '○ 启动后锁定基线并公开' : '● 当前：本周执行跟踪'}</span>
        <span class="mgmt-step is-upcoming">○ 次周${esc(cutoffWeekdayLabel)} ${esc(cutoffTimeLabel)} 兜底封存并自动切换</span>
      </div>`;
    }

    let archiveBannerHtml = '';
    if (isArchived) {
      const sealedStamp = formatInTimezone(report.sealed_at || report.locks_at || report.updated_at, tz);
      let detail;
      if (archiveState === 'complete') {
        detail = `该历史周期已于 ${tzLabel} ${sealedStamp || '周切换时点'} 封存归档（只读不可修改）：以下里程碑、周报记录及研发与测试统计均还原自当周封存快照。`;
      } else if (archiveState === 'partial') {
        const missingParts = [];
        if (!hasRoadmap) missingParts.push('Roadmap 里程碑');
        if (!hasSnapshotSlice) missingParts.push('PR / Issue / CI 看板快照与每日趋势');
        if (!hasDelivery) missingParts.push('PR 阶段耗时与交付度量');
        detail = `该历史周期已于 ${tzLabel} ${sealedStamp || '周切换时点'} 封存归档（只读不可修改）：已还原当周封存的部分快照；封存时未采集到 ${missingParts.join('、')}，对应区域显示为「未采集」，不混入当前实时数据。`;
      } else {
        detail = `该历史周期已封存归档（只读不可修改，历史周报内容永久保留）；该周期封存时未采集当周统计快照，下方研发与测试统计显示为「未采集」，不混入当前实时数据。`;
      }
      const hasAttr = archiveState === 'complete' ? 'true' : (archiveState === 'partial' ? 'partial' : 'false');
      archiveBannerHtml = `<div class="mgmt-archive-banner" data-testid="mgmt-archive-banner" data-has-snapshot="${hasAttr}" data-archive-state="${archiveState}"><svg class="mgmt-archive-icon" width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3.2" y="7" width="9.6" height="6.8" rx="1.6"/><path d="M5.2 7V5a2.8 2.8 0 0 1 5.6 0v2"/></svg><span>${esc(detail)}</span></div>`;
    }
    const isRichSummary = (text) => {
      const s = String(text || '').trim();
      return s.includes('\n') || /!\[|\*\*|`|^\s*(?:#{1,6}\s|[-*•]\s|\d+\.\s|>\s|\|)/m.test(s);
    };
    const summaryRaw = String(report?.executive_summary || '').trim();
    const summaryHtml = summaryRaw
      ? (isRichSummary(summaryRaw)
          ? `<div class="mgmt-exec-summary is-rich" data-testid="mgmt-exec-summary-rich"><div class="mgmt-exec-summary-label">本期总评</div>${renderSafeMarkdown(summaryRaw, repoUrl)}</div>`
          : `<div class="mgmt-exec-summary"><strong>本期总评：</strong>${renderInlineMarkdown(summaryRaw, repoUrl)}</div>`)
      : '';
    const tocHtml = anchors.length > 1
      ? `<nav class="mgmt-toc" aria-label="本页目录"><span class="mgmt-toc-label">本页目录：</span><div class="mgmt-toc-chips">${anchors.map((a) => `<button type="button" class="mgmt-toc-chip" data-mgmt-jump="${esc(a.id)}">${esc(a.label)}</button>`).join('')}</div></nav>`
      : '';

    return `<section class="card mgmt-briefing ${report ? health.cls : 'is-neutral'}" data-board-block="mgmt-briefing" data-testid="mgmt-briefing">
      <div class="mgmt-briefing-top">
        <div class="mgmt-briefing-left">
          <h2 class="mgmt-briefing-title">项目周报与进度汇报</h2>
          ${periodControl}
          ${statusBadge}
          ${cycleBadge}
          ${commitmentBadge}
          ${opts.reportLoading ? '<span class="muted small">读取中…</span>' : ''}
        </div>
        <div class="mgmt-briefing-right">
          <span class="mgmt-win-label">统计窗口</span>
          <div class="seg mgmt-win-switch" role="group" aria-label="统计时间窗口">
            <button type="button" class="${win === '7d' ? 'on' : ''}" data-mgmt-window="7d" aria-pressed="${win === '7d'}">近 7 天</button>
            <button type="button" class="${win === '30d' ? 'on' : ''}" data-mgmt-window="30d" aria-pressed="${win === '30d'}">近 30 天</button>
          </div>
        </div>
      </div>
      ${cycleStepperHtml}
      ${archiveBannerHtml}
      ${summaryHtml}
      ${tocHtml}
    </section>`;
  }

  function render(snap, delivery, reportData, opts = {}) {
    const win = opts.window === '30d' ? '30d' : '7d';
    const report = reportData?.report || null;
    const isArchived = Boolean(report?.period_locked);
    const archive = report?.archive_snapshot || null;
    // Strict archive isolation: archived historical periods NEVER mix in live snap/delivery/roadmap.
    const effectiveSnap = isArchived ? (archive?.snapshot_slice || null) : snap;
    const effectiveDelivery = isArchived
      ? ((win === '30d' ? archive?.delivery_30d : archive?.delivery_7d) || null)
      : delivery;
    const repoName = effectiveSnap?.repo || snap?.repo || reportData?.repository || '';
    const repoUrl = effectiveSnap?.repo_url || snap?.repo_url || (repoName ? `https://github.com/${repoName}` : '');
    const legacyIssues = Array.isArray(report?.legacy_issues) ? report.legacy_issues : [];
    const showRoadmap = reportData?.defaults?.show_roadmap !== false;
    const roadmapItems = showRoadmap
      ? (Array.isArray(report?.roadmap_snapshot)
        ? report.roadmap_snapshot
        : (isArchived ? [] : (Array.isArray(reportData?.roadmap) ? reportData.roadmap : [])))
      : [];
    const effectiveReportData = isArchived
      ? {
          ...reportData,
          filter_groups: archive?.filter_groups || { prs: [], issues: [] },
          extension_summaries: Array.isArray(archive?.extension_summaries) ? archive.extension_summaries : [],
        }
      : reportData;
    const previousCycle = reportData?.previous_cycle || null;
    const prevWeeklyItems = Array.isArray(previousCycle?.weekly_plan) ? previousCycle.weekly_plan : [];
    const weeklyItems = Array.isArray(report?.weekly_plan) ? report.weekly_plan : [];
    const nextWeekItems = Array.isArray(report?.next_week_plan) ? report.next_week_plan : [];
    const qualityTasks = Array.isArray(report?.quality_tasks) ? report.quality_tasks : [];
    const ecosystemSection = report?.ecosystem_section || null;
    const hasEcosystem = Boolean(
      ecosystemSection && (
        ecosystemSection.layout === 'markdown'
          ? String(ecosystemSection.markdown || '').trim().length > 0
          : Array.isArray(ecosystemSection.items) && ecosystemSection.items.length > 0
      ),
    );
    const visibleSections = Array.isArray(report?.custom_sections)
      ? report.custom_sections.filter((s) => s && s.enabled !== false && s.title)
      : [];
    const activeWidgets = isArchived
      ? (Array.isArray(archive?.archived_widgets) ? archive.archived_widgets : [])
      : (Array.isArray(reportData?.defaults?.embedded_widgets) ? reportData.defaults.embedded_widgets : []);
    const sectionWidgets = activeWidgets.filter((w) => w && w.placement !== 'replace_scheduled_ci');

    const hasRoadmapOrWeekly = roadmapItems.length > 0 || weeklyItems.length > 0 || prevWeeklyItems.length > 0;
    const anchors = [];
    if (legacyIssues.length) anchors.push({ id: 'mgmt-sec-legacy', label: '遗留问题' });
    if (hasRoadmapOrWeekly) anchors.push({ id: 'mgmt-sec-roadmap-weekly', label: roadmapItems.length ? 'Roadmap 与周度推进' : '本周计划' });
    if (nextWeekItems.length) anchors.push({ id: 'mgmt-sec-next-week', label: '下周计划' });
    anchors.push(
      { id: 'mgmt-sec-quality', label: '质量加固任务' },
      { id: 'mgmt-sec-ecosystem', label: '生态与客户进展' },
      { id: 'mgmt-sec-prs', label: 'PR 状况与门禁' },
      { id: 'mgmt-sec-issues', label: 'Issue 状况' },
      { id: 'mgmt-sec-tests', label: '定时 CI 与测试' },
    );
    sectionWidgets.forEach((w, idx) => {
      anchors.push({ id: `mgmt-sec-widget-${idx}`, label: w.title || w.tab_title || w.slug });
    });
    visibleSections.forEach((sec, idx) => {
      anchors.push({ id: `mgmt-sec-block-${idx}`, label: sec.title });
    });

    const parts = [];
    if (opts.reportError) {
      parts.push(`<div class="banner warn"><span class="icon">▲</span><div><div class="title">汇报数据读取失败</div><div class="hint">${esc(opts.reportError)}（研发与测试汇总仍可正常浏览）</div></div></div>`);
    }
    parts.push(renderBriefingStrip(reportData, { ...opts, window: win, repoUrl, anchors }));

    // Ordered vertical sections:
    // 1. 遗留问题 → 2. Roadmap 与周度推进（上周进展 | 本周计划一体化视图）→ [兼容旧下周计划] → 3. 质量加固任务（常驻）→ 4. 生态与客户进展（常驻）
    if (legacyIssues.length) {
      parts.push(renderTaskListSection({
        id: 'mgmt-sec-legacy',
        testid: 'mgmt-sec-legacy',
        title: '遗留问题',
        subtitle: '跨周期持续跟进的历史遗留与待解决阻塞事项',
        items: legacyIssues,
        repoUrl,
      }));
    }
    if (hasRoadmapOrWeekly) {
      parts.push(renderRoadmapAndWeeklySection({
        roadmapItems,
        report,
        previousCycle,
        repoUrl,
        planView: opts.planView || 'milestone',
        isArchived,
      }));
    }
    if (nextWeekItems.length) {
      parts.push(renderNextWeekPlanSection(report, repoUrl));
    }
    parts.push(renderTaskListSection({
      id: 'mgmt-sec-quality',
      testid: 'mgmt-sec-quality',
      title: '质量加固任务',
      subtitle: '稳定性、测试覆盖、性能与安全等质量专项事项',
      items: qualityTasks,
      repoUrl,
      alwaysShowSkeleton: true,
    }));
    parts.push(renderEcosystemSection(ecosystemSection, repoUrl));

    const hasAnyEditable = legacyIssues.length || roadmapItems.length || weeklyItems.length || prevWeeklyItems.length || nextWeekItems.length || qualityTasks.length || hasEcosystem || visibleSections.length;
    if (!hasAnyEditable && !opts.reportLoading && !opts.reportError) {
      parts.push(`<div class="card mgmt-empty-card" data-testid="mgmt-empty-state">
        <p class="mgmt-empty-title">当前暂未发布项目里程碑与周期汇报</p>
        <p class="muted small">下方已汇总本仓库最新的代码交付、Issue 与定时 CI 状态；项目维护者补充遗留问题、里程碑、周计划与专项事项后将在此即时展示。</p>
      </div>`);
    }

    // 7. PR 状况与门禁 → 8. Issue 状况 → 9. 定时 CI 与专项测试（全宽单列纵向排列）
    const pulseOpts = { ...opts, window: win, archived: isArchived, repoUrl };
    parts.push(renderPrModule(effectiveSnap, effectiveDelivery, effectiveReportData, pulseOpts));
    parts.push(renderIssueModule(effectiveSnap, effectiveDelivery, effectiveReportData, pulseOpts));
    parts.push(renderScheduledTestsModule(effectiveSnap, effectiveDelivery, effectiveReportData, pulseOpts));

    // 10. Embedded full-width static widget sections (live or immutable archived playback)
    sectionWidgets.forEach((w, idx) => {
      parts.push(renderEmbeddedWidgetSection(w, idx, effectiveReportData, pulseOpts));
    });

    // 11. 0..N full-width report modules (zero admin labels exposed)
    visibleSections.forEach((sec, idx) => {
      parts.push(renderExtensionSection(sec, idx, repoUrl));
    });

    const footParts = [];
    const tz = reportData?.schedule?.timezone || 'Asia/Shanghai';
    const tzLabel = tz === 'Asia/Shanghai' ? '北京时间' : tz;
    if (repoName) footParts.push(`数据来源：${repoUrl ? extLink(repoUrl, esc(repoName)) : esc(repoName)}`);
    if (report?.period_key) footParts.push(`汇报周期 ${esc(report.period_key)}`);
    if (report?.period_locked && (report.sealed_at || report.locks_at)) {
      footParts.push(`封存于 ${esc(tzLabel)} ${esc(formatInTimezone(report.sealed_at || report.locks_at, tz))}`);
    } else if (report?.locks_at) {
      footParts.push(`封存截止 ${esc(tzLabel)} ${esc(formatInTimezone(report.locks_at, tz))}`);
    }
    if (report?.updated_at) footParts.push(`汇报更新于 ${esc(tzLabel)} ${esc(formatInTimezone(report.updated_at, tz))}`);
    if (footParts.length) {
      parts.push(`<footer class="mgmt-footer muted small">${footParts.join(' · ')}</footer>`);
    }

    return `<div class="mgmt-page" data-testid="public-board-management-tab">${parts.join('')}</div>`;
  }

  window.GSBManagementView = {
    render,
    renderRoadmapAndWeeklySection,
    renderPulseCards,
    renderPrModule,
    renderPrGateSummaryBlock,
    renderIssueModule,
    classifyIssueType,
    resolveOpenPrAging,
    resolveIssueTimeByType,
    resolveScheduleFrequency,
    renderCiModule,
    renderScheduledTestsModule,
    renderEmbeddedWidgetSection,
    renderEcosystemSection,
    renderPrStageTiming,
    renderFilterGroupsBlock,
    renderSafeMarkdown,
    renderInlineMarkdown,
    safeReportImageUrl,
    evaluateLabelRule,
    formatLabelRuleText,
    formatLabelRuleHtml,
    collectSnapshotItems,
    collectSnapshotItemsWithMeta,
    collectLabelColorMap,
    HEALTH_META,
    ROADMAP_STATUS_META,
    WEEKLY_STATUS_META,
    TASK_STATUS_META,
    CHANGE_ACTION_META,
    FILTER_SCOPE_LABELS,
  };
})();
