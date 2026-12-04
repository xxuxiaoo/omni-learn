/**
 * Dual-layout printable study guide & mistake-book exporter (good-learning inspired).
 * Produces self-contained, print-ready HTML ("compact" 2-col cheat-sheet vs
 * "spacious" deep-read handbook with full SVG whiteboards & detail note cards)
 * that prints cleanly to PDF via browser Ctrl+P without requiring a 4GB LaTeX install.
 */

import path from 'node:path';
import { assertInside, escapeHtml, prefixSvgIds, sanitizeSvg } from './sanitize.mjs';
import {
  LEVEL_LABELS,
  KIND_LABELS,
  getPage,
  listDetailNotes,
  listModels,
  listPages,
  loadState,
  subjectDir,
  todayIso,
  writeFileAtomic,
} from './store.mjs';
import { buildSummaryMapSvg } from './summary-map.mjs';

function renderNoteHtml(md) {
  const lines = String(md || '').split(/\r?\n/);
  const out = [];
  for (const raw of lines) {
    const line = raw.trim();
    if (!line) continue;
    if (line.startsWith('## ')) {
      out.push(`<h4>${escapeHtml(line.slice(3))}</h4>`);
    } else if (line.startsWith('# ')) {
      // skip top heading (rendered in card header)
    } else if (line.startsWith('- ')) {
      out.push(`<p class="meta-line">${escapeHtml(line.slice(2))}</p>`);
    } else {
      out.push(`<p>${escapeHtml(line)}</p>`);
    }
  }
  return out.join('\n');
}

/**
 * Generates and saves a compact or spacious printable HTML handbook.
 *
 * @param {string} home
 * @param {string} slug
 * @param {{ layout?: 'compact'|'spacious', today?: string }} [opts]
 */
export function exportStudyGuide(home, slug, { layout = 'spacious', today } = {}) {
  const state = loadState(home, slug);
  if (!state) throw new Error(`Subject not found: ${slug}`);
  const mode = layout === 'compact' ? 'compact' : 'spacious';
  const d = todayIso(today);
  const summaryMap = buildSummaryMapSvg(state, { scope: 'all', today: d });
  const detailNotes = listDetailNotes(home, slug);
  const models = listModels(home, slug);
  const pageRefs = listPages(home, slug);
  const pages = pageRefs.map((r) => getPage(home, slug, r.id)).filter(Boolean);
  const realMistakes = (state.mistakes || []).filter((m) => !m.isDemo);
  const openMistakes = realMistakes.filter((m) => m.status === 'open');

  const avg = state.topics.length
    ? (state.topics.reduce((a, b) => a + b.level, 0) / state.topics.length).toFixed(2)
    : '0.00';

  const topicRows = state.topics
    .map(
      (t) => `<tr>
        <td><strong>${escapeHtml(t.topic)}</strong><div class="sub">${escapeHtml(t.module)}</div></td>
        <td><span class="badge lvl-${t.level}">${t.level}/5 ${escapeHtml(LEVEL_LABELS[t.level] || '')}</span></td>
        <td>${escapeHtml(t.notes || '-')}</td>
        <td>${escapeHtml(t.nextReviewAt || '-')}</td>
      </tr>`
    )
    .join('\n');

  const mistakeCards = openMistakes.length
    ? openMistakes
        .map(
          (m) => `<article class="card mistake-card">
            <div class="card-head">
              <span class="badge lvl-0">${escapeHtml(m.id)} · ${escapeHtml(KIND_LABELS[m.kind] || m.kind)}</span>
              <span class="sub">${escapeHtml(m.source || '')}</span>
            </div>
            <h3>${escapeHtml(m.topic)}</h3>
            <p><strong>卡点/错因：</strong>${escapeHtml(m.gap)}</p>
            <p><strong>白盒纠偏 / 30 秒防露馅话术：</strong>${escapeHtml(m.fix)}</p>
          </article>`
        )
        .join('\n')
    : '<p class="empty">当前无未攻克错题。</p>';

  const noteCards = detailNotes.length
    ? detailNotes
        .map(
          (n) => `<article class="card note-card">
            <h3>${escapeHtml(n.topic)}</h3>
            ${renderNoteHtml(n.content)}
          </article>`
        )
        .join('\n')
    : '<p class="empty">暂未沉淀细节卡片。</p>';

  const seenVisualKeys = new Set();
  const dedupedVisuals = [];
  for (const item of [...models, ...pages.filter((p) => p.svg || p.retell?.correctedSvg)]) {
    const key = item.sourcePageId || item.id || item.title;
    if (seenVisualKeys.has(key)) continue;
    seenVisualKeys.add(key);
    dedupedVisuals.push(item);
  }
  const visualCards =
    mode === 'spacious'
      ? dedupedVisuals
          .slice(0, 8)
          .map((item, idx) => {
            const rawSvg = item.svg || item.retell?.correctedSvg || '';
            const safeSvg = prefixSvgIds(sanitizeSvg(rawSvg), `exp_${idx}`);
            if (!safeSvg) return '';
            return `<article class="card visual-card">
              <h3>${escapeHtml(item.title || item.topic || '课程图解')}</h3>
              ${item.summary ? `<p class="sub">${escapeHtml(item.summary)}</p>` : ''}
              <div class="svg-box">${safeSvg}</div>
            </article>`;
          })
          .filter(Boolean)
          .join('\n')
      : '';

  const bodyInnerHtml = `
    <header>
      <div>
        <h1>${escapeHtml(state.title)} · ${mode === 'compact' ? '精简速查讲义（双栏版）' : '完整图解与复习手册'}</h1>
        <div class="sub">${escapeHtml(state.goal || '')}</div>
      </div>
      <div class="sub">导出日期：${escapeHtml(d)} · 知识点 ${state.topics.length} · 平均熟练度 ${avg}/5 · 未攻克错题 ${openMistakes.length}</div>
    </header>

    <section>
      <h2>一、复盘全景导图</h2>
      <div class="svg-box">${prefixSvgIds(summaryMap.svg, 'sum')}</div>
    </section>

    <section>
      <h2>二、未攻克错题清单（${openMistakes.length} 项）</h2>
      <div class="grid">${mistakeCards}</div>
    </section>

    <section>
      <h2>三、知识掌握度清单</h2>
      <table>
        <thead><tr><th>知识点</th><th>熟练度</th><th>核心要点</th><th>下次复习</th></tr></thead>
        <tbody>${topicRows || '<tr><td colspan="4" class="empty">暂无记录</td></tr>'}</tbody>
      </table>
    </section>

    <section>
      <h2>四、要点笔记（${detailNotes.length} 张）</h2>
      <div class="grid">${noteCards}</div>
    </section>

    ${visualCards ? `<section><h2>五、课程图解合集</h2><div class="grid">${visualCards}</div></section>` : ''}
  `;

  const html = `<!DOCTYPE html>
<html lang="zh-CN">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>${escapeHtml(state.title)} · ${mode === 'compact' ? '精简速查讲义' : '完整图解手册'}</title>
  <style>
    :root {
      --ol-bg: #ffffff;
      --ol-surface: #f8fafc;
      --ol-surface-2: #f1f5f9;
      --ol-text: #111827;
      --ol-muted: #4b5563;
      --ol-border: #cbd5e1;
      --ol-border-subtle: #e2e8f0;
      --ol-accent: #2563eb;
      --ol-accent-bg: #eff6ff;
      --ol-danger: #dc2626;
      --ol-danger-bg: #fef2f2;
      --ol-warning: #d97706;
      --ol-warning-bg: #fffbeb;
      --ol-info: #2563eb;
      --ol-success: #16a34a;
      --ol-success-bg: #f0fdf4;
    }
    * { box-sizing: border-box; }
    body {
      margin: 0;
      padding: ${mode === 'compact' ? '18px' : '28px'};
      background: var(--ol-bg);
      color: var(--ol-text);
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif;
      font-size: ${mode === 'compact' ? '12.5px' : '14.5px'};
      line-height: ${mode === 'compact' ? '1.48' : '1.72'};
    }
    .wrap { max-width: ${mode === 'compact' ? '1080px' : '860px'}; margin: 0 auto; }
    header {
      border-bottom: 2px solid var(--ol-accent);
      padding-bottom: 12px;
      margin-bottom: 18px;
      display: flex;
      justify-content: space-between;
      align-items: flex-end;
      gap: 12px;
      flex-wrap: wrap;
    }
    h1 { margin: 0; font-size: ${mode === 'compact' ? '20px' : '24px'}; }
    h2 {
      margin: 22px 0 10px;
      font-size: ${mode === 'compact' ? '15px' : '18px'};
      border-left: 4px solid var(--ol-accent);
      padding-left: 10px;
      page-break-after: avoid;
    }
    h3 { margin: 0 0 6px; font-size: ${mode === 'compact' ? '13.5px' : '15.5px'}; }
    h4 { margin: 8px 0 3px; font-size: 12.5px; color: var(--ol-accent); }
    p { margin: 4px 0; }
    .sub { color: var(--ol-muted); font-size: 12px; }
    .meta-line { font-size: 12px; color: var(--ol-muted); }
    .grid {
      display: grid;
      grid-template-columns: ${mode === 'compact' ? 'repeat(2, minmax(0, 1fr))' : '1fr'};
      gap: ${mode === 'compact' ? '10px' : '16px'};
    }
    .card {
      border: 1px solid var(--ol-border);
      background: var(--ol-surface);
      border-radius: 10px;
      padding: ${mode === 'compact' ? '10px 12px' : '14px 18px'};
      break-inside: avoid;
    }
    .mistake-card { border-left: 4px solid var(--ol-danger); }
    .card-head { display: flex; justify-content: space-between; gap: 8px; align-items: center; margin-bottom: 6px; }
    .badge {
      display: inline-block;
      padding: 2px 8px;
      border-radius: 999px;
      font-size: 11px;
      font-weight: 700;
      background: #e2e8f0;
      color: #1f2937;
    }
    .lvl-0 { background: #fee2e2; color: #b91c1c; }
    .lvl-1, .lvl-2 { background: #fef3c7; color: #b45309; }
    .lvl-3 { background: #dbeafe; color: #1d4ed8; }
    .lvl-4, .lvl-5 { background: #dcfce7; color: #15803d; }
    table { width: 100%; border-collapse: collapse; margin-top: 8px; }
    th, td {
      border: 1px solid var(--ol-border);
      padding: ${mode === 'compact' ? '6px 8px' : '9px 11px'};
      text-align: left;
      vertical-align: top;
    }
    th { background: var(--ol-surface); font-weight: 700; }
    .svg-box { margin-top: 8px; border: 1px solid var(--ol-border); border-radius: 8px; padding: 8px; background: #fff; overflow-x: auto; }
    .svg-box svg { width: 100%; height: auto; display: block; }
    .empty { color: var(--ol-muted); font-style: italic; }
    .print-bar {
      position: sticky; top: 8px; z-index: 5;
      display: flex; justify-content: flex-end; gap: 8px; margin-bottom: 10px;
    }
    .print-btn {
      padding: 6px 14px; border: 1px solid var(--ol-accent); background: var(--ol-accent);
      color: #fff; border-radius: 8px; font-weight: 600; cursor: pointer;
    }
    @media print {
      body { padding: 0; }
      .print-bar { display: none; }
      .card { break-inside: avoid; }
    }
  </style>
</head>
<body>
  <div class="wrap">
    <div class="print-bar" id="standalone-print-bar">
      <button class="print-btn" onclick="window.print()">打印 / 另存为 PDF</button>
    </div>
    ${bodyInnerHtml}
  </div>
</body>
</html>
`;

  const dir = subjectDir(home, slug);
  const filename = `${slug}-${d}-${mode}.html`;
  const outPath = assertInside(dir, path.join(dir, 'exports', filename));
  writeFileAtomic(outPath, html);

  return {
    layout: mode,
    date: d,
    filePath: outPath,
    relativePath: `exports/${filename}`,
    bytes: Buffer.byteLength(html, 'utf8'),
    html,
    previewFragment: bodyInnerHtml,
  };
}
