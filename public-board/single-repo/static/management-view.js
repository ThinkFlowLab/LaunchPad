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
  const CHANGE_ACTION_META = {
    adjust: { label: '调整计划', tone: 'warn' },
    defer: { label: '顺延处理', tone: 'warn' },
    close: { label: '关闭记录', tone: 'neutral' },
  };

  const pill = (text, tone = 'neutral', withDot = false) => {
    const t = ['good', 'info', 'warn', 'bad', 'neutral'].includes(tone) ? tone : 'neutral';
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

  /** Renders inline Markdown subset (escaped first -> zero XSS): code, bold, safe links, #123 refs. */
  function renderInlineMarkdown(rawText, repoUrl) {
    const src = String(rawText ?? '');
    const codeTokens = [];
    // Extract inline code first so markdown syntax inside backticks is untouched.
    const withPlaceholders = src.replace(/`([^`\n]+)`/g, (_, code) => {
      const idx = codeTokens.length;
      codeTokens.push(`<code>${esc(code)}</code>`);
      return `\u0000CODE${idx}\u0000`;
    });

    const linkTokens = [];
    const withLinks = withPlaceholders.replace(/\[([^\]]+)\]\(([^()\s]*(?:\([^()\s]*\)[^()\s]*)*)\)/g, (_, label, url) => {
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
      const line = lines[i];
      if (!line.trim()) {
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
    return `<div class="mgmt-sub-block">
      <div class="mgmt-sub-head">
        <span class="mgmt-sub-title">${esc(title)}</span>
        ${opts.rightNote ? `<span class="mgmt-sub-note num">${esc(opts.rightNote)}</span>` : ''}
      </div>
      ${barHtml}
      ${legendHtml}
      ${extraHtml}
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

  function renderPulseCards(snap, delivery, reportData, opts) {
    const win = opts.window === '30d' ? '30d' : '7d';
    const winLabel = win === '30d' ? '近 30 天' : '近 7 天';
    const enabledTabs = opts.enabledTabs || new Set(['overview', 'management', 'issues', 'prs', 'ci']);
    const repoUrl = snap?.repo_url || (reportData?.repository ? `https://github.com/${reportData.repository}` : '');
    const S = snap?.sections || {};
    const prs = S.prs?.data || null;
    const iss = S.issues?.data || null;
    const ci = S.ci?.data || null;
    const ops = S.ops?.data || null;
    const releases = snap?.releases || [];
    const qualityRuns = snap?.quality?.runs || [];
    const runsById = new Map(qualityRuns.map((r) => [r.id, r]));
    const highlights = reportData?.report?.highlights || { prs: [], issues: [] };
    const dhVel = delivery?.velocity || null;
    const dhQual = delivery?.quality || null;
    const dhObs = delivery?.observability || null;
    const dhWip = dhObs?.wip || null;
    const dhDwell = dhObs?.dwell || null;

    // ---------------------------------------------------------------- Module 1: Code Delivery / PRs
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
        sub: [finite(prOpen) ? `开放 ${n(prOpen)}` : '', prDraft > 0 ? `草稿 ${n(prDraft)}` : (finite(prOpenedWin) ? `新增 ${n(prOpenedWin)}` : '')].filter(Boolean).join(' · ') || '等待快照',
      },
      {
        label: '合入耗时 P50',
        value: hours(prMedianH),
        sub: finite(prP90H) ? `P90 ${hours(prP90H)}` : (finite(prTtfrP50) ? `首响 ${hours(prTtfrP50)}` : `未合关闭 ${n(prs?.closed_unmerged_30d ?? 0)}`),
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
            sub: finite(prRevertsWin) ? `${winLabel}回退 ${n(prRevertsWin)} 次` : `开放中 ${n(prOpen)} 个`,
          },
    ];

    let prBreakdownHtml = '';
    const wipTracked = dhWip ? (Number(dhWip.waiting_review || 0) + Number(dhWip.waiting_author || 0) + Number(dhWip.waiting_ci || 0) + Number(dhWip.conflicted || 0) + Number(dhWip.draft || 0)) : 0;
    if (dhWip && wipTracked > 0) {
      const wipTotal = Number(dhWip.open_total || wipTracked);
      const wipOther = Math.max(0, wipTotal - wipTracked);
      const staleGt7 = dhWip.aging_buckets?.gt_7d;
      prBreakdownHtml = renderStackBreakdown('开放 PR 等待与阻塞分布', [
        { label: '待评审', count: Number(dhWip.waiting_review || 0), color: 'var(--s4)' },
        { label: '存在冲突', count: Number(dhWip.conflicted || 0), color: 'var(--s8)' },
        { label: '等待 CI', count: Number(dhWip.waiting_ci || 0), color: 'var(--s1)' },
        { label: '待作者修改', count: Number(dhWip.waiting_author || 0), color: 'var(--s2)' },
        { label: '草稿', count: Number(dhWip.draft || 0), color: 'var(--axis)' },
        { label: '可合入/其他', count: wipOther, color: 'var(--s3)' },
      ], {
        rightNote: finite(staleGt7) ? `>7 天老化 ${n(staleGt7)} 个` : `共 ${n(wipTotal)} 个开放 PR`,
      });
    } else if (prCiTotal > 0) {
      prBreakdownHtml = renderStackBreakdown('开放 PR 门禁状态分布', [
        { label: 'CI 通过', count: prCiSuccess, color: 'var(--good)' },
        { label: '运行中', count: prCiPending, color: 'var(--s1)' },
        { label: 'CI 失败', count: prCiFail, color: 'var(--critical)' },
        { label: '未触发', count: prCiNone, color: 'var(--axis)' },
      ], {
        rightNote: `共 ${n(prCiTotal)} 个开放 PR`,
      });
    }

    const prItems = pickHighlightItems(highlights.prs, prs?.recent_merged, prs?.items, repoUrl, 'pull');
    const prListHtml = prItems.length
      ? `<ul class="mgmt-card-list">${prItems.map((p) => `<li><span class="mgmt-card-list-main">${extLink(p.url, `<span class="mgmt-item-num">#${esc(p.number)}</span> <span class="mgmt-item-text">${esc(p.title)}</span>`)}</span>${p.meta ? `<span class="mgmt-card-list-meta">${esc(p.meta)}</span>` : ''}</li>`).join('')}</ul>`
      : '<div class="mgmt-card-empty">暂无近期重点 PR</div>';
    const prCard = `<article class="card mgmt-pulse-card" id="mgmt-mod-prs" data-board-block="mgmt-pulse-prs" data-testid="mgmt-pulse-prs">
      <div class="mgmt-card-head">
        <div class="mgmt-card-head-left">
          <h3>代码交付 · PR 状况</h3>
          <div class="mgmt-pill-row">${prBadges.join('')}</div>
        </div>
        ${enabledTabs.has('prs') ? '<a class="mgmt-drill-link" href="#prs">查看 PR 页 ↗</a>' : ''}
      </div>
      ${renderStatGrid(prStatTiles)}
      ${prBreakdownHtml}
      ${prListHtml}
    </article>`;

    // ---------------------------------------------------------------- Module 2: Issues
    const dhIss = dhObs?.issues || null;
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
    if (p0Count > 0) issBadges.push(pill(`${n(p0Count)} 项 P0`, 'bad'));
    if (issNoResp > 0) issBadges.push(pill(`${n(issNoResp)} 未响应`, 'warn'));
    if (issStale > 0) issBadges.push(pill(`${n(issStale)} 超 ${n(staleDays)} 天`, 'neutral'));
    if (!issBadges.length && (iss || dhIss)) issBadges.push(pill('暂无积压告警', 'good'));

    const issStatTiles = [
      {
        label: `${winLabel}新增 / 关闭`,
        value: finite(issOpened) || finite(issClosed) ? `+${n(issOpened ?? 0)} / -${n(issClosed ?? 0)}` : '—',
        tone: issNet != null && issNet < 0 ? 'good' : (issNet != null && issNet > 0 ? 'warn' : ''),
        sub: [issNetText, finite(iss?.counts?.closed_total) ? `累计已关 ${n(iss.counts.closed_total)}` : ''].filter(Boolean).join(' · ') || '等待快照',
      },
      {
        label: '当前开放存量',
        value: n(issOpen),
        sub: finite(issUnassigned) ? `未指派 ${n(issUnassigned)}` : '开放跟踪中',
      },
      {
        label: '未响应 / 积压',
        value: n(issNoResp),
        tone: p0Count > 0 ? 'bad' : (issNoResp > 0 ? 'warn' : (iss ? 'good' : '')),
        sub: `超 ${n(staleDays)} 天 ${n(issStale)} 项${p0Count > 0 ? ` · P0 ${n(p0Count)}` : ''}`,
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
            sub: finite(issOldestAge) ? `最久 ${Math.round(issOldestAge)} 天` : '暂无龄期样本',
          },
    ];

    const agingList = Array.isArray(iss?.aging) ? iss.aging : [];
    const agingPalette = { '<7d': 'var(--s3)', '7-30d': 'var(--s1)', '30-90d': 'var(--s4)', '>90d': 'var(--s8)' };
    const agingLabels = { '<7d': '<7 天', '7-30d': '7-30 天', '30-90d': '30-90 天', '>90d': '>90 天' };
    const topLabels = Array.isArray(iss?.labels)
      ? iss.labels.filter((l) => l && l.name && Number(l.count) > 0).slice(0, 5)
      : [];
    const topLabelsHtml = topLabels.length
      ? `<div class="mgmt-label-row">${topLabels.map((l) => `<span class="mgmt-label-tag"><i style="background:${safeHex(l.color)}"></i>${esc(l.name)} <b class="num">${n(l.count)}</b></span>`).join('')}</div>`
      : '';
    const issBreakdownHtml = agingList.length || topLabelsHtml
      ? renderStackBreakdown('存量年龄分布与高频标签', agingList.map((a) => ({
          label: agingLabels[a.bucket] || String(a.bucket || ''),
          count: Number(a.count || 0),
          color: agingPalette[a.bucket] || 'var(--s1)',
        })), {
          showZero: agingList.length > 0,
          rightNote: finite(issOpen) ? `开放 ${n(issOpen)} 项` : '',
          extraHtml: topLabelsHtml,
        })
      : '';

    const sortedIssues = Array.isArray(iss?.items)
      ? iss.items.slice().sort((a, b) => String(b.updated_at || '').localeCompare(String(a.updated_at || '')))
      : [];
    const issItems = pickHighlightItems(highlights.issues, sortedIssues, [], repoUrl, 'issues');
    const issListHtml = issItems.length
      ? `<ul class="mgmt-card-list">${issItems.map((it) => `<li><span class="mgmt-card-list-main">${extLink(it.url, `<span class="mgmt-item-num">#${esc(it.number)}</span> <span class="mgmt-item-text">${esc(it.title)}</span>`)}</span>${it.meta ? `<span class="mgmt-card-list-meta">${esc(it.meta)}</span>` : ''}</li>`).join('')}</ul>`
      : '<div class="mgmt-card-empty">暂无开放重点 Issue</div>';
    const issCard = `<article class="card mgmt-pulse-card" id="mgmt-mod-issues" data-board-block="mgmt-pulse-issues" data-testid="mgmt-pulse-issues">
      <div class="mgmt-card-head">
        <div class="mgmt-card-head-left">
          <h3>Issue 状况</h3>
          <div class="mgmt-pill-row">${issBadges.join('')}</div>
        </div>
        ${enabledTabs.has('issues') ? '<a class="mgmt-drill-link" href="#issues">查看 Issue 页 ↗</a>' : ''}
      </div>
      ${renderStatGrid(issStatTiles)}
      ${issBreakdownHtml}
      ${issListHtml}
    </article>`;

    // ---------------------------------------------------------------- Module 3: CI & Releases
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
    if (latestRel) {
      const relOk = relValRun && relValRun.status === 'completed' && relValRun.conclusion === 'success';
      const relFail = relValRun && relValRun.status === 'completed' && relValRun.conclusion !== 'success';
      ciBadges.push(pill(`${latestRel.tag} ${relOk ? '验证通过' : relFail ? '验证异常' : '已发布'}`, relOk ? 'good' : relFail ? 'bad' : 'info'));
    } else if (latestRelTag) {
      ciBadges.push(pill(latestRelTag, 'info'));
    }
    if (finite(unreleasedCommits)) {
      ciBadges.push(pill(`${n(unreleasedCommits)} 提交待发布`, 'neutral'));
    }
    if (!ciBadges.length && ci) {
      ciBadges.push(pill(mainBroken ? '主干存在失败' : '主干流水线正常', mainBroken ? 'bad' : 'good'));
    }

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
        sub: ci?.pull_request?.total ? `PR 采样 ${n(ci.pull_request.total)} 次` : (finite(ci?.runs_sampled) ? `累计采样 ${n(ci.runs_sampled)} 次` : '暂无采样'),
      },
      {
        label: finite(ciDurP50) ? '主干中位耗时' : '近 7 天失败',
        value: finite(ciDurP50) ? durSec(ciDurP50) : `${n(ciFailures7d)} 次`,
        tone: ciFailures7d > 0 ? 'warn' : (ci ? 'good' : ''),
        sub: finite(ciDurP50) ? `P90 ${durSec(ciDurP90)} · 7d 失败 ${n(ciFailures7d)}` : (ci?.red_streak_main > 0 ? `连续失败 ${n(ci.red_streak_main)} 次` : '主干无连续失败'),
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
            tone: ciProblemCount > 0 ? 'warn' : (ci ? 'good' : ''),
            sub: `告警 ${n(ciProblemCount)} 项 · 暂无版本`,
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
          .slice(0, 4)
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
    for (const p of problems.slice(0, 2)) {
      ciNotes.push({ prefix: p.workflow_name || '告警', text: p.text || '需要关注', meta: p.severity === 'critical' ? '高危' : '告警' });
    }
    if (!problems.length && ciFailures7d > 0) {
      ciNotes.push({ prefix: 'CI', text: `近 7 天失败 ${n(ciFailures7d)} 次`, meta: '' });
    }
    const ciListHtml = ciNotes.length
      ? `<ul class="mgmt-card-list">${ciNotes.slice(0, 3).map((item) => `<li><span class="mgmt-card-list-main"><span class="mgmt-item-tag">${esc(item.prefix)}</span> <span class="mgmt-item-text">${esc(item.text)}</span></span>${item.meta ? `<span class="mgmt-card-list-meta">${esc(item.meta)}</span>` : ''}</li>`).join('')}</ul>`
      : '<div class="mgmt-card-empty">暂无 CI 告警或版本记录</div>';
    const ciCard = `<article class="card mgmt-pulse-card" id="mgmt-mod-ci" data-board-block="mgmt-pulse-ci" data-testid="mgmt-pulse-ci">
      <div class="mgmt-card-head">
        <div class="mgmt-card-head-left">
          <h3>CI 与版本状况</h3>
          <div class="mgmt-pill-row">${ciBadges.join('')}</div>
        </div>
        ${enabledTabs.has('ci') ? '<a class="mgmt-drill-link" href="#ci">查看 CI 页 ↗</a>' : ''}
      </div>
      ${renderStatGrid(ciStatTiles)}
      ${ciBreakdownHtml}
      ${ciListHtml}
    </article>`;

    // ---------------------------------------------------------------- Module 4: Special Testing
    const extSummaries = Array.isArray(reportData?.extension_summaries) ? reportData.extension_summaries : [];
    const nightlyWfs = Array.isArray(delivery?.nightly?.workflows) ? delivery.nightly.workflows : [];
    const schedWfs = Array.isArray(S.scheduled?.data?.workflows) ? S.scheduled.data.workflows : [];
    let testCard;

    if (extSummaries.length) {
      const primary = extSummaries.find((s) => s.headline) || extSummaries[0];
      const topNavTitles = extSummaries.slice(0, 2).map((s) => s.tab_title || s.title).join(' / ');
      const topNavHref = primary.href || `#${primary.slug}`;
      const badExt = extSummaries.filter((s) => s.status === 'bad').length;
      const warnExt = extSummaries.filter((s) => s.status === 'warn').length;
      const headBadges = [
        pill(`${n(extSummaries.length)} 项专项测试`, badExt > 0 ? 'bad' : warnExt > 0 ? 'warn' : 'good'),
      ];
      if (badExt > 0) headBadges.push(pill(`${n(badExt)} 项异常`, 'bad'));
      else if (warnExt > 0) headBadges.push(pill(`${n(warnExt)} 项待查`, 'warn'));

      const extCardsHtml = extSummaries.map((s) => {
        const href = s.href || `#${s.slug}`;
        const toneCls = s.status === 'good' ? 'is-good' : s.status === 'bad' ? 'is-bad' : s.status === 'warn' ? 'is-warn' : '';
        const cardBadges = Array.isArray(s.badges) && s.badges.length
          ? `<div class="mgmt-pill-row">${s.badges.slice(0, 3).map((b) => pill(b.text, b.tone)).join('')}</div>`
          : '';
        const notes = Array.isArray(s.notes) && s.notes.length
          ? `<ul class="mgmt-ext-test-notes">${s.notes.slice(0, 3).map((line) => `<li>${esc(line)}</li>`).join('')}</ul>`
          : '';
        const stamp = shortStamp(s.updated_at);
        return `<div class="mgmt-ext-test-card">
          <div class="mgmt-ext-test-head">
            <a class="mgmt-ext-test-title" href="${esc(href)}">${esc(s.tab_title || s.title)}</a>
            <a class="mgmt-drill-link" href="${esc(href)}">详情 ↗</a>
          </div>
          ${s.headline ? `<div class="mgmt-ext-test-kpi"><span class="mgmt-ext-test-val num ${toneCls}">${esc(s.headline.value)}</span><span class="mgmt-ext-test-lbl">${esc(s.headline.label || s.title)}</span></div>` : ''}
          ${cardBadges}
          ${notes}
          ${stamp ? `<div class="mgmt-ext-test-foot"><span>最近汇总</span><span class="num">${esc(stamp)}</span></div>` : ''}
        </div>`;
      }).join('');

      let baselineStrip = '';
      if (nightlyWfs.length) {
        const totalPassed = nightlyWfs.reduce((a, w) => a + (Number(w.runs_7d_passed) || 0), 0);
        const totalRuns = nightlyWfs.reduce((a, w) => a + (Number(w.runs_7d_total) || 0), 0);
        const rate = totalRuns > 0 ? (totalPassed / totalRuns) * 100 : null;
        const breached = nightlyWfs.filter((w) => w.breached).length;
        const primaryWf = nightlyWfs[0];
        baselineStrip = `<div class="mgmt-baseline-strip">
          <span><strong>定时回归基线：</strong>${esc(primaryWf.workflow_name || 'Nightly')} 近 7 天通过率 <b class="num">${pct(rate)}</b>（${n(totalPassed)}/${n(totalRuns)}）${nightlyWfs.length > 1 ? ` · 共 ${n(nightlyWfs.length)} 条定时流程` : ''}</span>
          ${breached > 0 ? pill(`${n(breached)} 条异常`, 'warn') : pill('定时基线健康', 'good')}
        </div>`;
      }

      testCard = `<article class="card mgmt-pulse-card" id="mgmt-mod-tests" data-board-block="mgmt-pulse-tests" data-testid="mgmt-pulse-tests">
        <div class="mgmt-card-head">
          <div class="mgmt-card-head-left">
            <h3>专项测试状况</h3>
            <div class="mgmt-pill-row">${headBadges.join('')}</div>
          </div>
          <a class="mgmt-drill-link" href="${esc(topNavHref)}">${esc(topNavTitles)} ↗</a>
        </div>
        <div class="mgmt-ext-test-grid${extSummaries.length === 1 ? ' is-single' : ''}">${extCardsHtml}</div>
        ${baselineStrip}
      </article>`;
    } else {
      // Smooth fallback: scheduled workflows from delivery.nightly or snapshot.sections.scheduled
      const testBadges = [];
      let testStatTiles = [];
      let testMeterHtml = '';
      const testNotes = [];

      if (nightlyWfs.length) {
        const totalPassed = nightlyWfs.reduce((a, w) => a + (Number(w.runs_7d_passed) || 0), 0);
        const totalRuns = nightlyWfs.reduce((a, w) => a + (Number(w.runs_7d_total) || 0), 0);
        const rate = totalRuns > 0 ? (totalPassed / totalRuns) * 100 : null;
        const breached = nightlyWfs.filter((w) => w.breached).length;
        const maxStreak = Math.max(0, ...nightlyWfs.map((w) => Number(w.consecutive_failures || 0)));
        const regCandidates = nightlyWfs.reduce((a, w) => a + (Number(w.regression_candidates_count) || 0), 0);
        const newestHours = nightlyWfs.map((w) => w.hours_since_last_run).filter(finite).sort((a, b) => Number(a) - Number(b))[0];
        if (breached > 0) testBadges.push(pill(`${n(breached)} 条异常待查`, 'warn'));
        else testBadges.push(pill(`${n(nightlyWfs.length)} 条定时回归健康`, 'good'));

        testStatTiles = [
          {
            label: '近 7 天通过率',
            value: pct(rate),
            tone: breached > 0 ? 'warn' : (rate != null && rate >= 90 ? 'good' : ''),
            sub: `通过 ${n(totalPassed)}/${n(totalRuns)}`,
          },
          {
            label: '定时回归流水线',
            value: `${n(nightlyWfs.length)} 条`,
            tone: breached > 0 ? 'warn' : 'good',
            sub: breached > 0 ? `异常 ${n(breached)} 条` : '全部达标',
          },
          {
            label: '连续失败 / 候选',
            value: `${n(maxStreak)} 次`,
            tone: maxStreak > 0 ? 'bad' : 'good',
            sub: `回归候选 ${n(regCandidates)} 项`,
          },
          {
            label: '最近运行间隔',
            value: finite(newestHours) ? hours(newestHours) : '—',
            sub: nightlyWfs[0]?.last_run_conclusion === 'success' ? '最近一次通过' : (nightlyWfs[0]?.last_run_conclusion || '监控中'),
          },
        ];
        testMeterHtml = renderWorkflowMeters('定时回归明细', nightlyWfs.slice(0, 4).map((w) => ({
          name: w.workflow_name || w.workflow_path || 'Nightly',
          pct: w.pass_rate_7d,
          valText: `${pct(w.pass_rate_7d)} (${n(w.runs_7d_passed)}/${n(w.runs_7d_total)})`,
        })));
      } else if (schedWfs.length) {
        let passed = 0;
        let total = 0;
        const rows = [];
        for (const w of schedWfs) {
          const runs = Array.isArray(w.runs) ? w.runs.slice(-10) : [];
          let wp = 0;
          let wt = 0;
          for (const r of runs) {
            if (r.conclusion === 'success') { passed++; wp++; }
            if (r.conclusion) { total++; wt++; }
          }
          const wRate = wt > 0 ? (wp / wt) * 100 : null;
          rows.push({ name: w.name || '定时任务', pct: wRate, valText: `${pct(wRate)} (${n(wp)}/${n(wt)})` });
          const last = runs.length ? runs[runs.length - 1] : null;
          testNotes.push({ prefix: w.name || '定时任务', text: last ? `最近结果：${last.conclusion || last.status || '未知'}` : '尚无运行记录' });
        }
        const rate = total > 0 ? (passed / total) * 100 : null;
        testBadges.push(pill(`${n(schedWfs.length)} 条定时任务`, 'info'));
        testStatTiles = [
          {
            label: '定时任务通过率',
            value: pct(rate),
            tone: rate != null && rate >= 90 ? 'good' : (rate != null && rate < 75 ? 'warn' : ''),
            sub: `近期 ${n(passed)}/${n(total)}`,
          },
          { label: '已追踪流程', value: `${n(schedWfs.length)} 条`, sub: '定时执行' },
          { label: '失败次数', value: n(Math.max(0, total - passed)), tone: total - passed > 0 ? 'warn' : 'good', sub: '近 10 次采样内' },
          { label: '专项测试页', value: '未接入', sub: '平滑展示定时结果' },
        ];
        testMeterHtml = renderWorkflowMeters('定时测试流程通过率', rows.slice(0, 4));
      } else {
        testBadges.push(pill('未接入专项测试页', 'neutral'));
        testStatTiles = [
          { label: '专项测试通过率', value: '—', sub: '待接入测试页' },
          { label: '已接入测试页', value: '0 项', sub: '支持 summary.json 汇总' },
          { label: '定时回归流水线', value: '0 条', sub: '暂无定时记录' },
          { label: '异常告警', value: '0 项', sub: '—' },
        ];
      }

      testCard = `<article class="card mgmt-pulse-card" id="mgmt-mod-tests" data-board-block="mgmt-pulse-tests" data-testid="mgmt-pulse-tests">
        <div class="mgmt-card-head">
          <div class="mgmt-card-head-left">
            <h3>专项测试状况</h3>
            <div class="mgmt-pill-row">${testBadges.join('')}</div>
          </div>
          ${enabledTabs.has('ci') ? '<a class="mgmt-drill-link" href="#ci">查看 CI 页 ↗</a>' : ''}
        </div>
        ${renderStatGrid(testStatTiles)}
        ${testMeterHtml}
        ${testNotes.length
          ? `<ul class="mgmt-card-list">${testNotes.slice(0, 2).map((it) => `<li><span class="mgmt-card-list-main"><span class="mgmt-item-tag">${esc(it.prefix)}</span> <span class="mgmt-item-text">${esc(it.text)}</span></span></li>`).join('')}</ul>`
          : (!testMeterHtml ? '<div class="mgmt-card-empty">暂无专项测试或定时回归摘要</div>' : '')}
      </article>`;
    }

    return `<section class="mgmt-section" id="mgmt-sec-pulse" data-board-block="mgmt-pulse">
      <div class="mgmt-sec-head">
        <h2>研发与测试态势</h2>
        <span class="sub">分模块汇总${winLabel}代码交付、Issue、CI 与专项测试核心统计数据</span>
      </div>
      <div class="mgmt-pulse-grid">${prCard}${issCard}${ciCard}${testCard}</div>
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

  function renderPlansSection(report, repoUrl) {
    const weekly = Array.isArray(report?.weekly_plan) ? report.weekly_plan : [];
    const nextWeek = Array.isArray(report?.next_week_plan) ? report.next_week_plan : [];
    if (!weekly.length && !nextWeek.length) return '';

    const doneCount = weekly.filter((i) => i.status === 'done').length;
    const inProgCount = weekly.filter((i) => i.status === 'in_progress').length;
    const riskCount = weekly.filter((i) => i.status === 'at_risk').length;
    const blockedCount = weekly.filter((i) => i.status === 'blocked').length;
    const adjustedCount = weekly.filter((i) => i.status === 'adjusted').length;
    const closedCount = weekly.filter((i) => i.status === 'closed').length;
    const weeklyPills = [];
    if (weekly.length) weeklyPills.push(pill(`已完成 ${doneCount}/${weekly.length}`, 'good'));
    if (inProgCount > 0) weeklyPills.push(pill(`进行中 ${inProgCount}`, 'info'));
    if (riskCount > 0) weeklyPills.push(pill(`有风险 ${riskCount}`, 'warn'));
    if (blockedCount > 0) weeklyPills.push(pill(`已阻塞 ${blockedCount}`, 'bad'));
    if (adjustedCount > 0) weeklyPills.push(pill(`已调整 ${adjustedCount}`, 'warn'));
    if (closedCount > 0) weeklyPills.push(pill(`已关闭 ${closedCount}`, 'neutral'));

    const weeklyRows = weekly.length
      ? `<ul class="mgmt-weekly-list">${weekly.map((item) => {
          const meta = WEEKLY_STATUS_META[item.status] || WEEKLY_STATUS_META.in_progress;
          const prog = Math.max(0, Math.min(100, Math.round(Number(item.progress) || 0)));
          const refsHtml = (item.refs || []).map((r) => renderRefChip(r, repoUrl)).join('');
          const originHtml = item.origin_period_key
            ? `<span class="mgmt-origin-tag">承接自 ${esc(item.origin_period_key)}</span>`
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
            ${item.note ? `<p class="mgmt-weekly-note">${linkifyRepoRefs(esc(item.note), repoUrl)}</p>` : ''}
            ${updatesHtml}
            ${changesHtml}
          </li>`;
        }).join('')}</ul>`
      : '<div class="empty">本期尚未填写本周计划条目</div>';

    const nextPills = [];
    if (nextWeek.length) nextPills.push(pill(`${nextWeek.length} 项重点`, 'neutral'));
    if (report?.next_week_plan_locked) nextPills.push(pill('计划已定稿', 'neutral'));

    const nextRows = nextWeek.length
      ? `<ol class="mgmt-next-list">${nextWeek.map((item, idx) => {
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
        }).join('')}</ol>`
      : '<div class="empty">尚未填写下周计划</div>';

    return `<section class="mgmt-section" id="mgmt-sec-plans" data-board-block="mgmt-plans">
      <div class="mgmt-sec-head">
        <h2>本周计划进展 &amp; 下周计划</h2>
      </div>
      <div class="mgmt-plans-grid">
        <article class="card mgmt-plan-card">
          <div class="mgmt-card-head">
            <h3>本周计划与完成情况</h3>
            <div class="mgmt-head-pills">${weeklyPills.join('')}</div>
          </div>
          ${weeklyRows}
        </article>
        <article class="card mgmt-plan-card">
          <div class="mgmt-card-head">
            <h3>下周计划</h3>
            <div class="mgmt-head-pills">${nextPills.join('')}</div>
          </div>
          ${nextRows}
        </article>
      </div>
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

  function renderBriefingStrip(reportData, opts) {
    const periods = Array.isArray(reportData?.periods) ? reportData.periods : [];
    const report = reportData?.report || null;
    const selectedKey = report?.period_key || reportData?.selected_period_key || '';
    const healthKey = report?.health_status || 'on_track';
    const health = HEALTH_META[healthKey] || HEALTH_META.on_track;
    const win = opts.window === '30d' ? '30d' : '7d';
    const repoUrl = opts.repoUrl || '';
    const anchors = opts.anchors || [];

    const periodControl = periods.length
      ? `<label class="mgmt-period-picker"><span class="sr-only">选择汇报周期</span><select data-mgmt-period aria-label="汇报周期">${periods.map((p, idx) => {
          const suffix = p.period_label ? `（${p.period_label}${idx === 0 ? ' · 最新' : ''}）` : (idx === 0 ? '（最新）' : '');
          return `<option value="${esc(p.period_key)}"${p.period_key === selectedKey ? ' selected' : ''}>${esc(p.period_key)}${esc(suffix)}</option>`;
        }).join('')}</select></label>`
      : '<span class="mgmt-period-empty">暂无周报归档</span>';

    const statusBadge = report ? pill(health.label, health.tone, true) : '';
    const summaryHtml = report?.executive_summary
      ? `<div class="mgmt-exec-summary"><strong>本期总评：</strong>${linkifyRepoRefs(esc(report.executive_summary), repoUrl)}</div>`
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
      ${summaryHtml}
      ${tocHtml}
    </section>`;
  }

  function render(snap, delivery, reportData, opts = {}) {
    const win = opts.window === '30d' ? '30d' : '7d';
    const repoName = snap?.repo || reportData?.repository || '';
    const repoUrl = snap?.repo_url || (repoName ? `https://github.com/${repoName}` : '');
    const report = reportData?.report || null;
    const showRoadmap = reportData?.defaults?.show_roadmap !== false;
    const roadmapItems = showRoadmap
      ? (Array.isArray(report?.roadmap_snapshot) && report.roadmap_snapshot.length
        ? report.roadmap_snapshot
        : (Array.isArray(reportData?.roadmap) ? reportData.roadmap : []))
      : [];
    const hasPlans = Boolean(report && ((report.weekly_plan || []).length || (report.next_week_plan || []).length));
    const visibleSections = Array.isArray(report?.custom_sections)
      ? report.custom_sections.filter((s) => s && s.enabled !== false && s.title)
      : [];

    const anchors = [{ id: 'mgmt-sec-pulse', label: '研发与测试态势' }];
    if (roadmapItems.length) anchors.push({ id: 'mgmt-sec-roadmap', label: 'Roadmap' });
    if (hasPlans) anchors.push({ id: 'mgmt-sec-plans', label: '本周 / 下周计划' });
    visibleSections.forEach((sec, idx) => {
      anchors.push({ id: `mgmt-sec-block-${idx}`, label: sec.title });
    });

    const parts = [];
    if (opts.reportError) {
      parts.push(`<div class="banner warn"><span class="icon">▲</span><div><div class="title">汇报数据读取失败</div><div class="hint">${esc(opts.reportError)}（研发与测试自动汇总仍可正常浏览）</div></div></div>`);
    }
    parts.push(renderBriefingStrip(reportData, { ...opts, window: win, repoUrl, anchors }));
    parts.push(renderPulseCards(snap, delivery, reportData, { ...opts, window: win }));

    if (roadmapItems.length) {
      parts.push(renderRoadmapSection(roadmapItems, repoUrl));
    }
    if (hasPlans) {
      parts.push(renderPlansSection(report, repoUrl));
    }
    visibleSections.forEach((sec, idx) => {
      parts.push(renderExtensionSection(sec, idx, repoUrl));
    });

    if (!roadmapItems.length && !hasPlans && !visibleSections.length && !opts.reportLoading && !opts.reportError) {
      parts.push(`<div class="card mgmt-empty-card" data-testid="mgmt-empty-state">
        <p class="mgmt-empty-title">当前暂未发布项目里程碑与周期汇报</p>
        <p class="muted small">上方已自动汇总本仓库最新的代码交付、Issue、CI 与专项测试状态；项目维护者补充里程碑与周期汇报后将在此即时展示。</p>
      </div>`);
    }

    const footParts = [];
    if (repoName) footParts.push(`数据来源：${repoUrl ? extLink(repoUrl, esc(repoName)) : esc(repoName)}`);
    if (report?.period_key) footParts.push(`汇报周期 ${esc(report.period_key)}`);
    if (report?.updated_at) footParts.push(`汇报更新于 ${esc(new Date(report.updated_at).toLocaleString('zh-CN', { hour12: false }))}`);
    if (footParts.length) {
      parts.push(`<footer class="mgmt-footer muted small">${footParts.join(' · ')}</footer>`);
    }

    return `<div class="mgmt-page" data-testid="public-board-management-tab">${parts.join('')}</div>`;
  }

  window.GSBManagementView = {
    render,
    renderPulseCards,
    renderSafeMarkdown,
    renderInlineMarkdown,
    HEALTH_META,
    ROADMAP_STATUS_META,
    WEEKLY_STATUS_META,
    CHANGE_ACTION_META,
  };
})();
