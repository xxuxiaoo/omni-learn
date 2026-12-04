/**
 * Multi-level XMind-style hierarchical mindmap & knowledge tree builder (v1.3).
 * Supports arbitrary depth (Level 1 -> 2 -> 3 -> 4/5/6/7...), optional unstarted
 * skeleton branches (state.outline), zero text walls, and crisp single-line pills
 * with mastery color dots and branch rollups.
 */

import { escapeHtml } from './sanitize.mjs';
import { LEVEL_LABELS, todayIso } from './store.mjs';

const BRANCH_PALETTE = [
  'var(--ol-accent, #2563eb)',
  '#7c3aed',
  '#0891b2',
  '#059669',
  '#d97706',
  '#db2777',
];

function charUnits(ch) {
  return /[\u2e80-\uffff]/.test(ch) ? 2 : 1;
}

function measureUnits(str) {
  let u = 0;
  for (const ch of String(str || '')) u += charUnits(ch);
  return u;
}

function truncate(text, maxUnits) {
  const s = String(text ?? '').replace(/\s+/g, ' ').trim();
  let units = 0;
  let out = '';
  for (const ch of s) {
    const w = charUnits(ch);
    if (units + w > maxUnits - 1) return `${out.trimEnd()}…`;
    out += ch;
    units += w;
  }
  return out;
}

function levelColorVar(level) {
  if (level <= 0) return 'var(--ol-danger, #dc2626)';
  if (level <= 2) return 'var(--ol-warning, #d97706)';
  if (level === 3) return 'var(--ol-info, #2563eb)';
  return 'var(--ol-success, #16a34a)';
}

function cleanPathArray(topic) {
  if (Array.isArray(topic.path) && topic.path.length) {
    return topic.path.map((s) => String(s || '').trim()).filter(Boolean);
  }
  const mod = String(topic.module || '核心模块').trim();
  return [mod || '核心模块'];
}

/**
 * Builds a clean arbitrary-depth hierarchy tree combining optional skeleton outline
 * branches with all matching subject topics.
 */
export function buildHierarchyTree(state, { scope = 'all', today } = {}) {
  const d = todayIso(today);
  const allTopics = Array.isArray(state?.topics) ? state.topics : [];
  const allRealMistakes = (Array.isArray(state?.mistakes) ? state.mistakes : []).filter((m) => !m.isDemo);

  let topics = allTopics;
  let effectiveScope = scope;
  if (scope === 'today') {
    const todays = allTopics.filter(
      (t) =>
        t.lastReviewedAt === d ||
        (t.nextReviewAt && t.nextReviewAt <= d) ||
        t.level === 0 ||
        allRealMistakes.some((m) => m.topic === t.topic && m.status === 'open')
    );
    if (todays.length) topics = todays;
    else effectiveScope = 'all';
  }

  const root = {
    id: 'root',
    kind: 'root',
    label: String(state?.title || state?.slug || '知识图谱'),
    depth: 0,
    children: [],
    childMap: new Map(),
    topic: null,
    totalTopics: 0,
    masteredCount: 0,
    levelSum: 0,
  };

  function ensureBranch(parent, seg, pathKey) {
    if (!parent.childMap.has(seg)) {
      const node = {
        id: `br_${pathKey}`,
        kind: 'branch',
        label: seg,
        depth: parent.depth + 1,
        children: [],
        childMap: new Map(),
        topic: null,
        totalTopics: 0,
        masteredCount: 0,
        levelSum: 0,
      };
      parent.childMap.set(seg, node);
      parent.children.push(node);
    }
    return parent.childMap.get(seg);
  }

  // 1. Seed skeleton outline branches (only in full-subject panorama)
  if (effectiveScope === 'all' && Array.isArray(state?.outline)) {
    for (const segs of state.outline) {
      if (!Array.isArray(segs) || !segs.length) continue;
      let cur = root;
      const acc = [];
      for (const seg of segs) {
        const clean = String(seg || '').trim();
        if (!clean) continue;
        acc.push(clean);
        cur = ensureBranch(cur, clean, acc.join('/'));
      }
    }
  }

  // 2. Insert each topic at its arbitrary-depth path (supports 1..7+ levels)
  for (const t of topics) {
    const segs = cleanPathArray(t);
    let cur = root;
    const acc = [];
    for (const seg of segs) {
      // Avoid duplicating if the last path segment already equals topic name
      if (seg === t.topic && acc.length > 0) break;
      acc.push(seg);
      cur = ensureBranch(cur, seg, acc.join('/'));
    }
    const topicNode = {
      id: `tp_${acc.join('/')}/${t.topic}`,
      kind: 'topic',
      label: t.topic,
      depth: cur.depth + 1,
      children: [],
      childMap: new Map(),
      topic: t,
      totalTopics: 1,
      masteredCount: t.level >= 3 ? 1 : 0,
      levelSum: t.level,
    };
    cur.children.push(topicNode);
  }

  // 3. Roll up topic stats from leaves to root
  function rollup(node) {
    if (node.kind === 'topic') return;
    let total = 0;
    let mastered = 0;
    let lSum = 0;
    for (const c of node.children) {
      rollup(c);
      total += c.totalTopics;
      mastered += c.masteredCount;
      lSum += c.levelSum;
    }
    node.totalTopics = total;
    node.masteredCount = mastered;
    node.levelSum = lSum;
  }
  rollup(root);

  return { root, effectiveScope, date: d, totalTopics: allTopics.length, shownTopics: topics.length };
}

/**
 * Generates a crisp left-to-right XMind-style hierarchical SVG mindmap.
 *
 * @param {object} state
 * @param {{ scope?: 'today'|'all', today?: string, collapsedIds?: string[] }} [opts]
 */
export function buildSummaryMapSvg(state, { scope = 'all', today, collapsedIds = [] } = {}) {
  const collapsed = new Set(Array.isArray(collapsedIds) ? collapsedIds : []);
  const { root, effectiveScope, date, totalTopics, shownTopics } = buildHierarchyTree(state, { scope, today });

  const openMistakes = (state?.mistakes || []).filter((m) => !m.isDemo && m.status === 'open');
  const avg = totalTopics
    ? ((state.topics || []).reduce((a, b) => a + Number(b.level || 0), 0) / totalTopics).toFixed(1)
    : '0.0';

  // Compute node display text & box sizes per depth
  const depthMaxWidth = new Map();
  const visibleChildren = (node) => (collapsed.has(node.id) ? [] : node.children);

  function measurePass(node, branchIdx) {
    node.branchColor =
      node.depth === 0
        ? 'var(--ol-accent, #2563eb)'
        : node.depth === 1
          ? BRANCH_PALETTE[branchIdx % BRANCH_PALETTE.length]
          : node.parentColor || BRANCH_PALETTE[0];

    const maxUnits = node.kind === 'root' ? 24 : node.kind === 'branch' ? 22 : 28;
    node.shortLabel = truncate(node.label, maxUnits);

    let badgeText = '';
    if (node.kind === 'root') {
      badgeText = `${avg}/5`;
    } else if (node.kind === 'branch') {
      badgeText = node.totalTopics > 0 ? `${node.masteredCount}/${node.totalTopics}` : '待开启';
    } else if (node.topic) {
      badgeText = `${node.topic.level}/5`;
    }
    node.badgeText = badgeText;

    const labelPx = Math.ceil(measureUnits(node.shortLabel) * 6.8);
    const badgePx = Math.ceil(measureUnits(badgeText) * 6.0) + 18;
    const padX = node.kind === 'root' ? 36 : node.kind === 'branch' ? 36 : 34;
    const minW = node.kind === 'root' ? 148 : node.kind === 'branch' ? 124 : 140;
    const maxW = node.kind === 'root' ? 236 : node.kind === 'branch' ? 220 : 280;
    node.w = Math.max(minW, Math.min(maxW, labelPx + badgePx + padX));
    node.h = node.kind === 'root' ? 46 : node.kind === 'branch' ? 36 : 32;

    const prevMax = depthMaxWidth.get(node.depth) || 0;
    if (node.w > prevMax) depthMaxWidth.set(node.depth, node.w);

    const kids = visibleChildren(node);
    kids.forEach((c, idx) => {
      c.parentColor = node.depth === 0 ? BRANCH_PALETTE[idx % BRANCH_PALETTE.length] : node.branchColor;
      measurePass(c, node.depth === 0 ? idx : branchIdx);
    });
  }
  measurePass(root, 0);

  // Compute column X offsets
  const gapX = 48;
  const startX = 28;
  const depthX = new Map();
  let curX = startX;
  const maxDepth = Math.max(0, ...depthMaxWidth.keys());
  for (let dep = 0; dep <= maxDepth; dep++) {
    depthX.set(dep, curX);
    curX += (depthMaxWidth.get(dep) || 140) + gapX;
  }
  const totalW = Math.max(820, curX - gapX + 36);

  // Recursive tidy vertical layout
  const gapY = 11;
  const branchGapY = 18;
  const topHeaderH = 74;
  let cursorY = topHeaderH;

  function layoutY(node) {
    node.x = depthX.get(node.depth) || startX;
    const kids = visibleChildren(node);
    if (!kids.length) {
      node.y = cursorY;
      node.cy = node.y + node.h / 2;
      cursorY += node.h + gapY;
      return;
    }
    kids.forEach((c, i) => {
      layoutY(c);
      if (node.depth === 0 && i < kids.length - 1) cursorY += branchGapY;
    });
    const firstCy = kids[0].cy;
    const lastCy = kids[kids.length - 1].cy;
    node.cy = (firstCy + lastCy) / 2;
    node.y = node.cy - node.h / 2;
  }
  layoutY(root);

  const totalH = Math.max(360, Math.ceil(cursorY + 34));
  const parts = [];
  parts.push(
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${totalW} ${totalH}" width="${totalW}" height="${totalH}" role="img" aria-label="${escapeHtml(root.label)}多级思维导图">`
  );
  parts.push(`<rect x="0" y="0" width="${totalW}" height="${totalH}" rx="14" fill="var(--ol-bg, #ffffff)"/>`);

  // Clean header + legend
  parts.push(
    `<text x="28" y="32" font-size="16" font-weight="750" fill="var(--ol-text, #111827)">${escapeHtml(truncate(root.label, 38))} · ${effectiveScope === 'today' ? '今日学习分支' : '学科多级知识导图'}</text>`
  );
  parts.push(
    `<text x="28" y="52" font-size="12" fill="var(--ol-muted, #6b7280)">${escapeHtml(date)} · 共 ${shownTopics} / ${totalTopics} 个知识点 · 平均熟练度 ${avg}/5</text>`
  );

  const legend = [
    { label: '待开启', color: 'var(--ol-border, #cbd5e1)' },
    { label: '还没学 0', color: 'var(--ol-danger, #dc2626)' },
    { label: '刚接触 1-2', color: 'var(--ol-warning, #d97706)' },
    { label: '讲得清 3', color: 'var(--ol-info, #2563eb)' },
    { label: '已扎实 4-5', color: 'var(--ol-success, #16a34a)' },
  ];
  let lx = Math.max(410, totalW - 390);
  for (const lg of legend) {
    parts.push(`<circle cx="${lx}" cy="28" r="4.5" fill="${lg.color}"/>`);
    parts.push(`<text x="${lx + 9}" y="32" font-size="11" fill="var(--ol-muted, #6b7280)">${lg.label}</text>`);
    lx += measureUnits(lg.label) * 6.3 + 22;
  }

  // Draw edges first so nodes sit crisply above lines
  function drawEdges(node) {
    const kids = visibleChildren(node);
    const x1 = node.x + node.w;
    const y1 = node.cy;
    for (const c of kids) {
      const x2 = c.x;
      const y2 = c.cy;
      const midX = x1 + (x2 - x1) * 0.5;
      const isSkeleton = c.kind === 'branch' && c.totalTopics === 0;
      const stroke = isSkeleton ? 'var(--ol-border, #cbd5e1)' : c.kind === 'topic' && c.topic ? levelColorVar(c.topic.level) : c.branchColor;
      const dash = isSkeleton ? ' stroke-dasharray="5 4"' : '';
      const sw = node.depth === 0 ? 2.2 : 1.7;
      parts.push(
        `<path d="M ${x1} ${y1} C ${midX} ${y1}, ${midX} ${y2}, ${x2} ${y2}" fill="none" stroke="${stroke}" stroke-width="${sw}" stroke-opacity="${isSkeleton ? '0.65' : '0.72'}"${dash}/>`
      );
      drawEdges(c);
    }
  }
  drawEdges(root);

  // Draw clean single-line pill nodes
  function drawNodes(node) {
    const isCollapsed = collapsed.has(node.id);
    const hasKids = node.children.length > 0;
    const isSkeleton = node.kind === 'branch' && node.totalTopics === 0;
    const dataAttrs =
      node.kind === 'topic' && node.topic
        ? `class="mm-node mm-topic" data-mm-topic="${escapeHtml(node.topic.topic)}" style="cursor:pointer"`
        : node.kind === 'branch' && hasKids
          ? `class="mm-node mm-branch" data-mm-toggle="${escapeHtml(node.id)}" style="cursor:pointer"`
          : `class="mm-node"`;

    parts.push(`<g ${dataAttrs}>`);

    if (node.kind === 'root') {
      parts.push(
        `<rect x="${node.x}" y="${node.y}" width="${node.w}" height="${node.h}" rx="12" fill="var(--ol-accent-bg, #eff6ff)" stroke="var(--ol-accent, #2563eb)" stroke-width="2.2"/>`
      );
      parts.push(
        `<text x="${node.x + 14}" y="${node.cy + 5}" font-size="14" font-weight="800" fill="var(--ol-text, #111827)">${escapeHtml(node.shortLabel)}</text>`
      );
      parts.push(
        `<text x="${node.x + node.w - 12}" y="${node.cy + 4}" text-anchor="end" font-size="11.5" font-weight="700" fill="var(--ol-accent, #2563eb)">${escapeHtml(node.badgeText)}</text>`
      );
    } else if (node.kind === 'branch') {
      const stroke = isSkeleton ? 'var(--ol-border, #cbd5e1)' : node.branchColor;
      const fill = isSkeleton ? 'var(--ol-surface, #f8fafc)' : 'var(--ol-bg, #ffffff)';
      const dash = isSkeleton ? ' stroke-dasharray="4 3"' : '';
      parts.push(
        `<rect x="${node.x}" y="${node.y}" width="${node.w}" height="${node.h}" rx="10" fill="${fill}" stroke="${stroke}" stroke-width="1.6"${dash}/>`
      );
      if (!isSkeleton) {
        parts.push(`<rect x="${node.x}" y="${node.y}" width="5" height="${node.h}" rx="2.5" fill="${stroke}"/>`);
      }
      parts.push(
        `<text x="${node.x + 13}" y="${node.cy + 4.5}" font-size="12.5" font-weight="700" fill="${isSkeleton ? 'var(--ol-muted, #6b7280)' : 'var(--ol-text, #111827)'}">${escapeHtml(node.shortLabel)}</text>`
      );
      parts.push(
        `<text x="${node.x + node.w - (hasKids ? 22 : 10)}" y="${node.cy + 4}" text-anchor="end" font-size="11" font-weight="600" fill="${isSkeleton ? 'var(--ol-muted, #9ca3af)' : stroke}">${escapeHtml(node.badgeText)}</text>`
      );
      if (hasKids) {
        parts.push(
          `<circle cx="${node.x + node.w - 10}" cy="${node.cy}" r="7" fill="var(--ol-surface, #f1f5f9)" stroke="${stroke}" stroke-width="1.2"/>`
        );
        parts.push(
          `<text x="${node.x + node.w - 10}" y="${node.cy + 3.5}" text-anchor="middle" font-size="11" font-weight="700" fill="${stroke}">${isCollapsed ? '+' : '−'}</text>`
        );
      }
    } else if (node.topic) {
      const col = levelColorVar(node.topic.level);
      parts.push(
        `<rect x="${node.x}" y="${node.y}" width="${node.w}" height="${node.h}" rx="8" fill="var(--ol-surface, #f8fafc)" stroke="${col}" stroke-width="1.4"/>`
      );
      parts.push(`<circle cx="${node.x + 12}" cy="${node.cy}" r="4.5" fill="${col}"/>`);
      parts.push(
        `<text x="${node.x + 23}" y="${node.cy + 4}" font-size="12" font-weight="600" fill="var(--ol-text, #111827)">${escapeHtml(node.shortLabel)}</text>`
      );
      parts.push(
        `<text x="${node.x + node.w - 10}" y="${node.cy + 4}" text-anchor="end" font-size="11" font-weight="700" fill="${col}">${escapeHtml(node.badgeText)}</text>`
      );
    }

    parts.push('</g>');
    for (const c of visibleChildren(node)) drawNodes(c);
  }
  drawNodes(root);

  parts.push('</svg>');

  return {
    svg: parts.join('\n'),
    scope: effectiveScope,
    date,
    branchCount: shownTopics,
    totalTopics,
    mistakeCount: openMistakes.length,
    width: totalW,
    height: totalH,
  };
}
