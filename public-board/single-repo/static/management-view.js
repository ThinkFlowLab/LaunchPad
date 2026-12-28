/* GitHub 状态看板 —「项目管理」独立汇报页签渲染模块（零外部依赖、纯原生 JS）。
 * - 汇总研发与测试态势（PR / Issue / CI 与版本 / 专项测试 summary.json 聚合与定时测试平滑回退）；
 * - 展示 Roadmap 里程碑、本周计划进展 & 下周计划，以及 0..N 个全宽通栏纵向堆叠的汇报板块；
 * - 前台严禁输出「自定义」「可编辑」「自动采集」等后台管理标签；
 * - 受控 Markdown 渲染器先转义全部 HTML 字符再解析白名单语法（表格/列表/加粗/代码/安全 http(s) 链接），彻底防 XSS。 */
(() => {
  'use strict';

  const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const finite = (v) => v != null && v !== '' && Number.isFinite(Number(v));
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
    not_started: { label: '未开始', tone: 'neutral' },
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
    let trimmed = line.trim();
    if (trimmed.startsWith('|')) trimmed = trimmed.slice(1);
    if (trimmed.endsWith('|')) trimmed = trimmed.slice(0, -1);
    return trimmed.split('|').map((cell) => cell.trim());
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
    for (const item of [...(primaryList || []), ...(secondaryList || [])]) {
      if (item && Number.isFinite(Number(item.number)) && !byNum.has(Number(item.number))) {
        byNum.set(Number(item.number), item);
      }
    }
    const base = repoUrl && safeHref(repoUrl) ? repoUrl.replace(/\/+$/, '') : '';
    const out = [];
    if (Array.isArray(pinnedNums) && pinnedNums.length) {
      for (const num of pinnedNums.slice(0, 3)) {
        const hit = byNum.get(Number(num));
        if (hit) {
          out.push({ number: hit.number, title: hit.title, url: hit.url || (base ? `${base}/${kind}/${hit.number}` : '') });
        } else if (base) {
          out.push({ number: num, title: kind === 'pull' ? `PR #${num}` : `Issue #${num}`, url: `${base}/${kind}/${num}` });
        }
      }
      if (out.length) return out;
    }
    for (const item of (primaryList || []).slice(0, 2)) {
      if (item && item.number != null) {
        out.push({ number: item.number, title: item.title || '', url: item.url || (base ? `${base}/${kind}/${item.number}` : '') });
      }
    }
    if (!out.length && Array.isArray(secondaryList)) {
      for (const item of secondaryList.slice(0, 2)) {
        if (item && item.number != null) {
          out.push({ number: item.number, title: item.title || '', url: item.url || (base ? `${base}/${kind}/${item.number}` : '') });
        }
      }
    }
    return out;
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

    // 1. PR status card
    const prMergedWin = finite(delivery?.summary?.merged_count)
      ? Number(delivery.summary.merged_count)
      : (win === '30d' ? prs?.merged_30d : sumLastDays(prs?.trend?.merged, 7));
    const prOpen = prs?.open_count;
    const prMedianH = finite(delivery?.summary?.merge_p50_hours)
      ? Number(delivery.summary.merge_p50_hours)
      : prs?.median_time_to_merge_h;
    const prWaiting = prs?.waiting_review_count ?? 0;
    const prCiFail = prs?.ci_states?.failure ?? 0;
    const prBadges = [];
    if (finite(prMedianH)) prBadges.push(pill(`中位合入 ${hours(prMedianH)}`, 'neutral'));
    if (prWaiting > 0) prBadges.push(pill(`${n(prWaiting)} 待评审超期`, 'warn'));
    if (prCiFail > 0) prBadges.push(pill(`${n(prCiFail)} CI 失败`, 'bad'));
    if (!prBadges.length && prs) prBadges.push(pill('流水线状态健康', 'good'));
    const prItems = pickHighlightItems(highlights.prs, prs?.recent_merged, prs?.items, repoUrl, 'pull');
    const prListHtml = prItems.length
      ? `<ul class="mgmt-card-list">${prItems.map((p) => `<li>${extLink(p.url, `<span class="mgmt-item-num">#${esc(p.number)}</span> <span class="mgmt-item-text">${esc(p.title)}</span>`)}</li>`).join('')}</ul>`
      : '<div class="mgmt-card-empty">暂无近期重点 PR</div>';
    const prCard = `<article class="card mgmt-pulse-card" data-board-block="mgmt-pulse-prs">
      <div class="mgmt-card-head">
        <h3>PR 状况</h3>
        ${enabledTabs.has('prs') ? '<a class="mgmt-drill-link" href="#prs">查看 PR 页 ↗</a>' : ''}
      </div>
      <div class="mgmt-kpi-row">
        <span class="mgmt-kpi-val num">${n(prMergedWin)}</span>
        <span class="mgmt-kpi-sub">${win === '30d' ? '近 30 天合入' : '本周合入'}${finite(prOpen) ? ` · ${n(prOpen)} 个开放中` : ''}</span>
      </div>
      <div class="mgmt-pill-row">${prBadges.join('')}</div>
      ${prListHtml}
    </article>`;

    // 2. Issue status card
    const issOpened = win === '30d' ? iss?.counts?.opened_30d : iss?.counts?.opened_7d;
    const issClosed = win === '30d' ? iss?.counts?.closed_30d : iss?.counts?.closed_7d;
    const issNet = finite(issOpened) && finite(issClosed) ? Number(issOpened) - Number(issClosed) : null;
    const issNetText = issNet == null ? '' : issNet < 0 ? `净降 ${n(Math.abs(issNet))}` : issNet > 0 ? `净增 ${n(issNet)}` : '持平';
    const p0Count = Array.isArray(iss?.items)
      ? iss.items.filter((it) => (it.labels || []).some((l) => /^priority:p0$|^p0$/i.test(String(l.name || '')))).length
      : 0;
    const issBadges = [];
    if (p0Count > 0) issBadges.push(pill(`${n(p0Count)} 项 P0`, 'bad'));
    if ((iss?.no_response_count ?? 0) > 0) issBadges.push(pill(`${n(iss.no_response_count)} 未响应`, 'warn'));
    if ((iss?.stale_count ?? 0) > 0) issBadges.push(pill(`${n(iss.stale_count)} 超 ${n(iss.stale_days_threshold ?? 30)} 天`, 'neutral'));
    if (!issBadges.length && iss) issBadges.push(pill('暂无积压告警', 'good'));
    const sortedIssues = Array.isArray(iss?.items)
      ? iss.items.slice().sort((a, b) => String(b.updated_at || '').localeCompare(String(a.updated_at || '')))
      : [];
    const issItems = pickHighlightItems(highlights.issues, sortedIssues, [], repoUrl, 'issues');
    const issListHtml = issItems.length
      ? `<ul class="mgmt-card-list">${issItems.map((it) => `<li>${extLink(it.url, `<span class="mgmt-item-num">#${esc(it.number)}</span> <span class="mgmt-item-text">${esc(it.title)}</span>`)}</li>`).join('')}</ul>`
      : '<div class="mgmt-card-empty">暂无开放重点 Issue</div>';
    const issCard = `<article class="card mgmt-pulse-card" data-board-block="mgmt-pulse-issues">
      <div class="mgmt-card-head">
        <h3>Issue 状况</h3>
        ${enabledTabs.has('issues') ? '<a class="mgmt-drill-link" href="#issues">查看 Issue 页 ↗</a>' : ''}
      </div>
      <div class="mgmt-kpi-row">
        <span class="mgmt-kpi-val num">${finite(issOpened) || finite(issClosed) ? `+${n(issOpened ?? 0)} / -${n(issClosed ?? 0)}` : '—'}</span>
        <span class="mgmt-kpi-sub">${[issNetText, finite(iss?.open_count) ? `存量 ${n(iss.open_count)}` : ''].filter(Boolean).join(' · ') || '等待快照数据'}</span>
      </div>
      <div class="mgmt-pill-row">${issBadges.join('')}</div>
      ${issListHtml}
    </article>`;

    // 3. CI & Release status card
    const ciFirstPass = finite(delivery?.observability?.ci?.ci_first_pass_rate_pct)
      ? Number(delivery.observability.ci.ci_first_pass_rate_pct)
      : ci?.main?.success_rate;
    const ciPassLabel = finite(delivery?.observability?.ci?.ci_first_pass_rate_pct) ? '首次通过率' : '主干成功率';
    const mainBroken = delivery?.guardrails?.main_ci?.status === 'broken' || (ci?.red_streak_main ?? 0) > 0 || ci?.latest_main?.run?.conclusion === 'failure';
    const mainHealthText = !ci && !delivery ? '状态待采集' : mainBroken ? '主干告警' : '主干绿灯';
    const ciToneCls = !finite(ciFirstPass) ? '' : ciFirstPass >= 90 && !mainBroken ? 'is-good' : ciFirstPass >= 75 ? 'is-warn' : 'is-bad';

    const latestRel = releases[0] || null;
    const relValRun = latestRel && Array.isArray(latestRel.validation_run_ids)
      ? latestRel.validation_run_ids.map((id) => runsById.get(id)).find(Boolean)
      : null;
    const unreleasedCommits = ops?.releases?.unreleased?.commits;
    const ciBadges = [];
    if (latestRel) {
      const relOk = relValRun && relValRun.status === 'completed' && relValRun.conclusion === 'success';
      const relFail = relValRun && relValRun.status === 'completed' && relValRun.conclusion !== 'success';
      ciBadges.push(pill(`${latestRel.tag} ${relOk ? '验证通过' : relFail ? '验证异常' : '已发布'}`, relOk ? 'good' : relFail ? 'bad' : 'info'));
    } else if (ops?.releases?.latest?.tag) {
      ciBadges.push(pill(ops.releases.latest.tag, 'info'));
    }
    if (finite(unreleasedCommits)) {
      ciBadges.push(pill(`${n(unreleasedCommits)} 提交待发布`, 'neutral'));
    }
    if (!ciBadges.length && ci) {
      ciBadges.push(pill(mainBroken ? '主干存在失败' : '主干流水线正常', mainBroken ? 'bad' : 'good'));
    }

    const ciNotes = [];
    const defaultBranch = snap?.repository?.default_branch || delivery?.default_branch || 'main';
    if (ci?.main) {
      ciNotes.push({
        prefix: defaultBranch,
        text: ci.red_streak_main > 0
          ? `默认分支连续失败 ${n(ci.red_streak_main)} 次`
          : `默认分支近采样 ${n(ci.main.success)}/${n(ci.main.total ?? (ci.main.success + ci.main.failure))} 次通过`,
      });
    }
    const topProblem = Array.isArray(ci?.problems) ? ci.problems.find((p) => p.severity !== 'info') : null;
    if (topProblem) {
      ciNotes.push({ prefix: topProblem.workflow_name || '告警', text: topProblem.text || '需要关注' });
    } else if (ci?.failures_7d > 0) {
      ciNotes.push({ prefix: 'CI', text: `近 7 天失败 ${n(ci.failures_7d)} 次` });
    }
    const ciListHtml = ciNotes.length
      ? `<ul class="mgmt-card-list">${ciNotes.slice(0, 2).map((item) => `<li><span class="mgmt-item-tag">${esc(item.prefix)}</span> <span class="mgmt-item-text">${esc(item.text)}</span></li>`).join('')}</ul>`
      : '<div class="mgmt-card-empty">暂无 CI 告警或版本记录</div>';
    const ciCard = `<article class="card mgmt-pulse-card" data-board-block="mgmt-pulse-ci">
      <div class="mgmt-card-head">
        <h3>CI 与版本状况</h3>
        ${enabledTabs.has('ci') ? '<a class="mgmt-drill-link" href="#ci">查看 CI 页 ↗</a>' : ''}
      </div>
      <div class="mgmt-kpi-row">
        <span class="mgmt-kpi-val num ${ciToneCls}">${pct(ciFirstPass)}</span>
        <span class="mgmt-kpi-sub">${ciPassLabel} · ${mainHealthText}</span>
      </div>
      <div class="mgmt-pill-row">${ciBadges.join('')}</div>
      ${ciListHtml}
    </article>`;

    // 4. Special Testing status card (extension summary.json aggregation -> fallback scheduled workflows)
    const extSummaries = Array.isArray(reportData?.extension_summaries) ? reportData.extension_summaries : [];
    let testCard;
    if (extSummaries.length) {
      const primary = extSummaries.find((s) => s.headline) || extSummaries[0];
      const topNavTitles = extSummaries.slice(0, 2).map((s) => s.tab_title || s.title).join(' / ');
      const topNavHref = primary.href || `#${primary.slug}`;
      const aggBadges = [];
      for (const s of extSummaries) {
        for (const b of (s.badges || [])) {
          if (aggBadges.length < 3) aggBadges.push(pill(b.text, b.tone));
        }
      }
      if (!aggBadges.length) {
        aggBadges.push(pill(`${n(extSummaries.length)} 项专项测试已接入`, primary.status === 'bad' ? 'bad' : primary.status === 'warn' ? 'warn' : 'good'));
      }
      const noteRows = extSummaries.slice(0, 3).map((s) => {
        const line = (s.notes && s.notes[0]) || (s.headline ? `${s.headline.value} ${s.headline.label}` : s.title);
        return `<li><a class="mgmt-test-row" href="${esc(s.href || `#${s.slug}`)}"><span class="mgmt-item-tag">${esc(s.tab_title || s.title)}</span> <span class="mgmt-item-text">${esc(line)}</span></a></li>`;
      }).join('');
      const headTone = primary.status === 'good' ? 'is-good' : primary.status === 'bad' ? 'is-bad' : primary.status === 'warn' ? 'is-warn' : '';
      testCard = `<article class="card mgmt-pulse-card" data-board-block="mgmt-pulse-tests" data-testid="mgmt-pulse-tests">
        <div class="mgmt-card-head">
          <h3>专项测试状况</h3>
          <a class="mgmt-drill-link" href="${esc(topNavHref)}">${esc(topNavTitles)} ↗</a>
        </div>
        <div class="mgmt-kpi-row">
          <span class="mgmt-kpi-val num ${headTone}">${esc(primary.headline?.value || `${extSummaries.length} 项`)}</span>
          <span class="mgmt-kpi-sub">${esc(primary.headline?.label || primary.title)}</span>
        </div>
        <div class="mgmt-pill-row">${aggBadges.join('')}</div>
        <ul class="mgmt-card-list">${noteRows}</ul>
      </article>`;
    } else {
      // Smooth fallback: scheduled workflows from delivery.nightly or snapshot.sections.scheduled
      const nightlyWfs = Array.isArray(delivery?.nightly?.workflows) ? delivery.nightly.workflows : [];
      const schedWfs = Array.isArray(S.scheduled?.data?.workflows) ? S.scheduled.data.workflows : [];
      let mainVal = '—';
      let mainSub = '暂无定时专项测试';
      let toneCls = '';
      const testBadges = [];
      const testNotes = [];

      if (nightlyWfs.length) {
        const totalPassed = nightlyWfs.reduce((a, w) => a + (Number(w.runs_7d_passed) || 0), 0);
        const totalRuns = nightlyWfs.reduce((a, w) => a + (Number(w.runs_7d_total) || 0), 0);
        const rate = totalRuns > 0 ? (totalPassed / totalRuns) * 100 : null;
        mainVal = rate != null ? pct(rate) : `${n(nightlyWfs.length)} 条`;
        mainSub = rate != null ? `定时回归通过（${n(totalPassed)}/${n(totalRuns)}）` : '定时回归监控中';
        const breached = nightlyWfs.filter((w) => w.breached).length;
        toneCls = breached > 0 ? 'is-warn' : rate != null && rate >= 90 ? 'is-good' : '';
        if (breached > 0) testBadges.push(pill(`${n(breached)} 条异常待查`, 'warn'));
        else testBadges.push(pill(`${n(nightlyWfs.length)} 条定时回归健康`, 'good'));
        for (const w of nightlyWfs.slice(0, 2)) {
          testNotes.push({ prefix: w.workflow_name || 'Nightly', text: `近 7 天通过率 ${pct(w.pass_rate_7d)}（${n(w.runs_7d_passed)}/${n(w.runs_7d_total)}）` });
        }
      } else if (schedWfs.length) {
        let passed = 0;
        let total = 0;
        for (const w of schedWfs) {
          const runs = Array.isArray(w.runs) ? w.runs.slice(-10) : [];
          for (const r of runs) {
            if (r.conclusion === 'success') passed++;
            if (r.conclusion) total++;
          }
        }
        const rate = total > 0 ? (passed / total) * 100 : null;
        mainVal = rate != null ? pct(rate) : `${n(schedWfs.length)} 条`;
        mainSub = rate != null ? `定时任务通过（${n(passed)}/${n(total)}）` : '已追踪定时流程';
        toneCls = rate != null && rate >= 90 ? 'is-good' : rate != null && rate < 75 ? 'is-warn' : '';
        testBadges.push(pill(`${n(schedWfs.length)} 条定时任务`, 'info'));
        for (const w of schedWfs.slice(0, 2)) {
          const last = Array.isArray(w.runs) && w.runs.length ? w.runs[w.runs.length - 1] : null;
          testNotes.push({ prefix: w.name || '定时任务', text: last ? `最近结果：${last.conclusion || last.status || '未知'}` : '尚无运行记录' });
        }
      } else {
        testBadges.push(pill('未接入专项测试页', 'neutral'));
      }

      testCard = `<article class="card mgmt-pulse-card" data-board-block="mgmt-pulse-tests" data-testid="mgmt-pulse-tests">
        <div class="mgmt-card-head">
          <h3>专项测试状况</h3>
          ${enabledTabs.has('ci') ? '<a class="mgmt-drill-link" href="#ci">查看 CI 页 ↗</a>' : ''}
        </div>
        <div class="mgmt-kpi-row">
          <span class="mgmt-kpi-val num ${toneCls}">${esc(mainVal)}</span>
          <span class="mgmt-kpi-sub">${esc(mainSub)}</span>
        </div>
        <div class="mgmt-pill-row">${testBadges.join('')}</div>
        ${testNotes.length
          ? `<ul class="mgmt-card-list">${testNotes.map((it) => `<li><span class="mgmt-item-tag">${esc(it.prefix)}</span> <span class="mgmt-item-text">${esc(it.text)}</span></li>`).join('')}</ul>`
          : '<div class="mgmt-card-empty">暂无专项测试或定时回归摘要</div>'}
      </article>`;
    }

    return `<section class="mgmt-section" id="mgmt-sec-pulse" data-board-block="mgmt-pulse">
      <div class="mgmt-sec-head">
        <h2>研发与测试态势</h2>
        <span class="sub">汇总${winLabel}代码交付、Issue、CI 与专项测试核心状态</span>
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
    const weeklyPills = [];
    if (weekly.length) weeklyPills.push(pill(`已完成 ${doneCount}/${weekly.length}`, 'good'));
    if (inProgCount > 0) weeklyPills.push(pill(`进行中 ${inProgCount}`, 'info'));
    if (riskCount > 0) weeklyPills.push(pill(`有风险 ${riskCount}`, 'warn'));
    if (blockedCount > 0) weeklyPills.push(pill(`已阻塞 ${blockedCount}`, 'bad'));

    const weeklyRows = weekly.length
      ? `<ul class="mgmt-weekly-list">${weekly.map((item) => {
          const meta = WEEKLY_STATUS_META[item.status] || WEEKLY_STATUS_META.in_progress;
          const prog = Math.max(0, Math.min(100, Math.round(Number(item.progress) || 0)));
          const refsHtml = (item.refs || []).map((r) => renderRefChip(r, repoUrl)).join('');
          return `<li class="mgmt-weekly-item">
            <div class="mgmt-weekly-top">
              <div class="mgmt-weekly-title-wrap">
                ${pill(meta.label, meta.tone)}
                <strong class="mgmt-weekly-title">${esc(item.title)}</strong>
                ${refsHtml ? `<span class="mgmt-refs">${refsHtml}</span>` : ''}
              </div>
              <span class="mgmt-weekly-pct num">${prog}%</span>
            </div>
            ${item.note ? `<p class="mgmt-weekly-note">${linkifyRepoRefs(esc(item.note), repoUrl)}</p>` : ''}
          </li>`;
        }).join('')}</ul>`
      : '<div class="empty">本期尚未填写本周计划条目</div>';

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
            <div class="mgmt-head-pills">${nextWeek.length ? pill(`${nextWeek.length} 项重点`, 'neutral') : ''}</div>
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
    renderSafeMarkdown,
    renderInlineMarkdown,
  };
})();
