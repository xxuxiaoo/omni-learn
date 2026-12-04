/**
 * Hierarchical SVG mindmap with outline branches, mastery badges, and navigation indexes.
 */

import { escapeHtml } from './sanitize.mjs';
import { todayIso } from './store.mjs';

const BRANCH_PALETTE = [
  'var(--ol-accent, #2563eb)',
  '#7c3aed',
  '#0891b2',
  '#059669',
  '#d97706',
  '#db2777',
];

const WORD_SEGMENTER = new Intl.Segmenter('zh', { granularity: 'word' });
const GRAPHEME_SEGMENTER = new Intl.Segmenter('zh', { granularity: 'grapheme' });

function glyphUnits(glyph) {
  if (glyph.codePointAt(0) >= 0x2e80 || /[MWmw@%&]/.test(glyph)) return 2;
  return /[A-Z]/.test(glyph) ? 1.6 : 1;
}

function measureUnits(str) {
  let units = 0;
  for (const { segment } of GRAPHEME_SEGMENTER.segment(str)) units += glyphUnits(segment);
  return units;
}

function fittingEnd(label, maxUnits) {
  let units = 0;
  for (const { index, segment } of GRAPHEME_SEGMENTER.segment(label)) {
    units += glyphUnits(segment);
    if (units > maxUnits) return index;
  }
  return label.length;
}

function wrapLabel(text, maxUnits) {
  const label = String(text ?? '').replace(/\s+/g, ' ').trim();
  const units = measureUnits(label);
  if (units <= Math.min(22, maxUnits)) return [label];

  const fullEnd = fittingEnd(label, maxUnits);
  const fitsTwoLines = measureUnits(label.slice(fullEnd).trimStart()) <= maxUnits;
  const preferredEnd = fitsTwoLines ? fittingEnd(label, Math.min(maxUnits, Math.ceil(units / 2) + 2)) : fullEnd;
  let split = 0;
  for (const { index } of WORD_SEGMENTER.segment(label)) {
    if (index > fullEnd) break;
    if (index < preferredEnd / 2) continue;
    const firstLine = label.slice(0, index).trimEnd();
    const secondLine = label.slice(index).trimStart();
    if (/[（(《〈【「『]$/.test(firstLine) || /^[）)》〉】」』、，。！？；：,.!?;:]/.test(secondLine)) continue;
    if (fitsTwoLines && measureUnits(secondLine) > maxUnits) continue;
    if (!fitsTwoLines && measureUnits(label.slice(index, fullEnd).trim()) > 2) continue;
    if (!split || Math.abs(index - preferredEnd) < Math.abs(split - preferredEnd)) split = index;
    if (index >= preferredEnd) break;
  }
  if (!split) {
    split = preferredEnd;
    if (measureUnits(label.slice(split).trimStart()) > maxUnits) split = fullEnd;
  }

  const remainder = label.slice(split).trimStart();
  const second = measureUnits(remainder) <= maxUnits
    ? remainder
    : `${remainder.slice(0, fittingEnd(remainder, maxUnits - glyphUnits('…'))).trimEnd()}…`;
  return [label.slice(0, split).trimEnd(), second];
}

function masteryLevel(value) {
  const level = Number(value);
  return Number.isFinite(level) ? Math.max(0, Math.min(5, level)) : 0;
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
    for (const [index, seg] of segs.entries()) {
      // Avoid duplicating if the last path segment already equals topic name
      if (seg === t.topic && index === segs.length - 1 && acc.length > 0) break;
      acc.push(seg);
      cur = ensureBranch(cur, seg, acc.join('/'));
    }
    const level = masteryLevel(t.level);
    const topicNode = {
      id: `tp_${acc.join('/')}/${t.topic}`,
      kind: 'topic',
      label: t.topic,
      depth: cur.depth + 1,
      children: [],
      childMap: new Map(),
      topic: t,
      totalTopics: 1,
      masteredCount: level >= 3 ? 1 : 0,
      levelSum: level,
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
    ? (state.topics.reduce((sum, topic) => sum + masteryLevel(topic.level), 0) / totalTopics).toFixed(1)
    : '0.0';

  const branchIds = new Map();
  const ancestorsByTopic = new Map();
  const searchableTopics = [];

  function indexTree(node, path, ancestors) {
    if (node.kind === 'topic') {
      const { topic } = node.topic;
      ancestorsByTopic.set(topic, ancestors);
      searchableTopics.push({ topic, path, level: node.levelSum });
      return;
    }
    if (node.kind === 'branch') {
      if (!branchIds.has(node.depth)) branchIds.set(node.depth, []);
      branchIds.get(node.depth).push(node.id);
      path = [...path, node.label];
      ancestors = [...ancestors, node.id];
    }
    for (const child of node.children) indexTree(child, path, ancestors);
  }
  indexTree(root, [], []);

  const depthMaxWidth = new Map();
  const visibleChildren = (node) => (collapsed.has(node.id) ? [] : node.children);
  const rowGap = (node) => node.kind === 'root' ? 29 : 11;

  const nodeSizes = {
    root: { minW: 148, maxW: 260, h: 46, wrappedH: 52, labelX: 14, fontSize: 14 },
    branch: { minW: 124, maxW: 250, h: 36, wrappedH: 50, labelX: 13, fontSize: 12.5 },
    topic: { minW: 140, maxW: 320, h: 32, wrappedH: 46, labelX: 60, fontSize: 12 },
  };

  function measurePass(node, color) {
    node.branchColor = color;
    const metrics = nodeSizes[node.kind];
    const isTopic = node.kind === 'topic';
    const isBranch = node.kind === 'branch';
    node.badgeText = isTopic
      ? `${node.levelSum}/5`
      : isBranch
        ? node.totalTopics > 0 ? `${node.masteredCount}/${node.totalTopics}` : '待开启'
        : `${avg}/5`;
    node.badgeInset = isBranch && node.children.length ? 22 : 12;
    const rightSpace = isTopic ? 12 : node.badgeInset + 10 + Math.ceil(measureUnits(node.badgeText) * 6.25);
    const labelUnitPx = metrics.fontSize / 2 + 0.5;
    const maxUnits = Math.floor((metrics.maxW - metrics.labelX - rightSpace) / labelUnitPx);
    node.lines = wrapLabel(node.label, maxUnits);
    const labelPx = Math.ceil(Math.max(...node.lines.map(measureUnits)) * labelUnitPx);
    node.w = Math.max(metrics.minW, metrics.labelX + labelPx + rightSpace);
    node.h = node.lines.length === 2 ? metrics.wrappedH : metrics.h;
    depthMaxWidth.set(node.depth, Math.max(depthMaxWidth.get(node.depth) || 0, node.w));

    const children = visibleChildren(node);
    node.childrenHeight = Math.max(0, children.length - 1) * rowGap(node);
    for (const [index, child] of children.entries()) {
      measurePass(child, node.kind === 'root' ? BRANCH_PALETTE[index % BRANCH_PALETTE.length] : color);
      node.childrenHeight += child.subtreeHeight;
    }
    node.subtreeHeight = Math.max(node.h, node.childrenHeight);
  }
  measurePass(root, BRANCH_PALETTE[0]);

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
  const totalW = curX - gapX + startX;

  const paddingY = 24;
  function layoutY(node, top) {
    node.x = depthX.get(node.depth);
    node.cy = top + node.subtreeHeight / 2;
    node.y = node.cy - node.h / 2;
    let childTop = node.cy - node.childrenHeight / 2;
    for (const child of visibleChildren(node)) {
      layoutY(child, childTop);
      childTop += child.subtreeHeight + rowGap(node);
    }
  }
  layoutY(root, paddingY);

  const totalH = root.subtreeHeight + 2 * paddingY;
  const parts = [];
  parts.push(
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${totalW} ${totalH}" width="${totalW}" height="${totalH}" role="img" aria-label="${escapeHtml(root.label)}多级思维导图">`
  );
  parts.push(`<desc>${escapeHtml(date)} · 共 ${shownTopics} / ${totalTopics} 个知识点 · 平均熟练度 ${avg}/5</desc>`);
  parts.push(`<rect x="0" y="0" width="${totalW}" height="${totalH}" rx="14" fill="var(--ol-bg, #ffffff)"/>`);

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
      const stroke = isSkeleton ? 'var(--ol-border, #cbd5e1)' : c.kind === 'topic' ? levelColorVar(c.levelSum) : c.branchColor;
      const dash = isSkeleton ? ' stroke-dasharray="5 4"' : '';
      const sw = node.depth === 0 ? 2.2 : 1.7;
      parts.push(
        `<path d="M ${x1} ${y1} C ${midX} ${y1}, ${midX} ${y2}, ${x2} ${y2}" fill="none" stroke="${stroke}" stroke-width="${sw}" stroke-opacity="${isSkeleton ? '0.65' : '0.72'}"${dash}/>`
      );
      drawEdges(c);
    }
  }
  drawEdges(root);

  function drawNodes(node) {
    const isCollapsed = collapsed.has(node.id);
    const hasKids = node.children.length > 0;
    const isSkeleton = node.kind === 'branch' && node.totalTopics === 0;
    const dataAttrs =
      node.kind === 'topic' && node.topic
        ? `class="mm-node mm-topic" data-mm-topic="${escapeHtml(node.topic.topic)}" style="cursor:pointer"`
        : node.kind === 'branch'
          ? `class="mm-node mm-branch" data-mm-depth="${node.depth}" data-mm-id="${escapeHtml(node.id)}"${hasKids ? ` data-mm-toggle="${escapeHtml(node.id)}" style="cursor:pointer"` : ''}`
          : `class="mm-node"`;

    parts.push(`<g ${dataAttrs}>`);
    parts.push(`<title>${escapeHtml(node.label)}</title>`);

    if (node.kind === 'root') {
      parts.push(
        `<rect x="${node.x}" y="${node.y}" width="${node.w}" height="${node.h}" rx="12" fill="var(--ol-surface, #f8fafc)" stroke="var(--ol-accent, #2563eb)" stroke-width="2.2"/>`
      );
      parts.push(
        `<text x="${node.x + node.w - node.badgeInset}" y="${node.cy + 4}" text-anchor="end" font-size="11.5" font-weight="700" fill="var(--ol-text, #111827)">${escapeHtml(node.badgeText)}</text>`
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
        `<text x="${node.x + node.w - node.badgeInset}" y="${node.cy + 4}" text-anchor="end" font-size="11" font-weight="600" fill="${isSkeleton ? 'var(--ol-muted, #6b7280)' : 'var(--ol-text, #111827)'}">${escapeHtml(node.badgeText)}</text>`
      );
      if (hasKids) {
        parts.push(
          `<circle cx="${node.x + node.w - 10}" cy="${node.cy}" r="7" fill="var(--ol-surface, #f1f5f9)" stroke="${stroke}" stroke-width="1.2"/>`
        );
        parts.push(
          `<text x="${node.x + node.w - 10}" y="${node.cy + 3.5}" text-anchor="middle" font-size="11" font-weight="700" fill="var(--ol-text, #111827)">${isCollapsed ? '+' : '−'}</text>`
        );
      }
    } else if (node.topic) {
      const col = levelColorVar(node.levelSum);
      parts.push(
        `<rect x="${node.x}" y="${node.y}" width="${node.w}" height="${node.h}" rx="8" fill="var(--ol-surface, #f8fafc)" stroke="${col}" stroke-width="1.4"/>`
      );
      parts.push(`<circle cx="${node.x + 12}" cy="${node.cy}" r="4.5" fill="${col}"/>`);
      parts.push(
        `<rect x="${node.x + 21}" y="${node.cy - 9}" width="30" height="18" rx="5" fill="var(--ol-bg, #ffffff)" stroke="var(--ol-border, #cbd5e1)"/>`
      );
      parts.push(
        `<text x="${node.x + 36}" y="${node.cy + 4}" text-anchor="middle" font-size="11" font-weight="700" fill="var(--ol-text, #111827)">${escapeHtml(node.badgeText)}</text>`
      );
    }

    const { labelX, fontSize } = nodeSizes[node.kind];
    const labelFill = isSkeleton ? 'var(--ol-muted, #6b7280)' : 'var(--ol-text, #111827)';
    const weight = node.kind === 'root' ? 800 : node.kind === 'branch' ? 700 : 600;
    const labelY = node.cy + fontSize / 3 - (node.lines.length - 1) * 8;
    for (const [index, line] of node.lines.entries()) {
      parts.push(`<text x="${node.x + labelX}" y="${labelY + index * 16}" font-size="${fontSize}" font-weight="${weight}" fill="${labelFill}">${escapeHtml(line)}</text>`);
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
    branchIdsByDepth: Object.fromEntries(branchIds),
    topicAncestors: Object.fromEntries(ancestorsByTopic),
    searchableTopics,
  };
}
