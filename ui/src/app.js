import {
  App,
  applyDocumentTheme,
  applyHostStyleVariables,
} from '@modelcontextprotocol/ext-apps';
import { z } from 'zod';
import { createMindmapCanvas } from './mindmap-canvas.js';

const LEVEL_LABELS = {
  0: '还没学',
  1: '刚接触',
  2: '有印象',
  3: '讲得清',
  4: '问不倒',
  5: '会迁移',
};

const KIND_ICONS = {
  whiteboard: '📖',
  reading: '📄',
  retell_diff: '🔁',
  quiz: '🎯',
  defense: '🛡️',
  roadmap: '🪜',
};

const state = {
  view: 'learn',
  mapSub: 'graph', // 'graph' | 'summary'
  summaryScope: 'all',
  reviewSub: 'review_cards', // 'review_cards' | 'mistake_cards'
  flashFilter: 'due', // 'due' | 'all'
  retestCardId: '', // explicit single-card retest from browse bank
  expandedBankIds: new Set(),
  treeOpen: false,
  treeSearch: '',
  notesOpen: false,
  activeNoteIdx: 0,
  retellOpen: false,
  diagramFirst: false, // default: clear manual prose first, diagram right after to lock memory
  step: 1,
  showAllSteps: false,
  selectedTopic: '',
  collapsedOutlineIds: new Set(),
  collapsedMindmapIds: new Set(),
  mindmapZoomPercent: 100,
  mindmapTransform: null,
  mindmapFullscreen: false,
  mindmapLeafTopic: '',
  mindmapSearch: '',
  pendingFocusTopic: '',
  warmupDismissed: false,
  warmupIdx: 0,
  warmupFlipped: false,
  flashIdx: 0,
  flashFlipped: false,
  quotes: [], // Array<{ id, text, blockId, occurrence }>
  quoteQuestion: '',
  summarySvg: '',
  summaryMeta: null,
  exportResult: null,
  canMessage: false,
  canUpdateContext: false,
  workspace: null,
  popover: null,
  modal: null,
  drafts: {
    quiz: {}, // pageId -> { [idx]: text }
    defense: {}, // pageId -> text
    retell: {}, // pageId -> text
    micro: {}, // pageId -> text
  },
  pendingToolTarget: null,
  receivedToolResult: false,
  lastRevision: '',
  lastSeenPageId: '',
  lastSeenNoteId: '',
  awaitingAiUntil: 0,
};

let fetchSeq = 0;
let mcpApp = null;
let testBridge = null;
let mindmapCanvasHandle = null;
let syncTimer = null;
let syncInFlight = false;

// ---------- Utilities ----------

function esc(v) {
  return String(v ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function normalizeNewlines(v) {
  const s = String(v ?? '');
  if (!s.includes('\\n') && !s.includes('\r')) return s;
  const parts = s.split(/(```[\s\S]*?```|`[^`\n]*`)/g);
  return parts
    .map((seg, idx) => {
      if (idx % 2 === 1) return seg;
      return seg.replace(/\r\n/g, '\n').replace(/\\r\\n/g, '\n').replace(/\\n/g, '\n');
    })
    .join('');
}

function formatInlineMd(escapedText) {
  return String(escapedText ?? '')
    .replace(/`([^`\n]{1,120})`/g, '<code class="ol-code">$1</code>')
    .replace(/\*\*([^*\n]{1,160})\*\*/g, '<strong>$1</strong>');
}

function fmtRich(v) {
  return formatInlineMd(esc(normalizeNewlines(v)));
}

/**
 * Clean block-level Markdown renderer for detail notes (eliminates raw `**` / `###` leakage).
 */
function renderMarkdown(md) {
  const lines = normalizeNewlines(md).split('\n');
  const html = [];
  let listType = null;
  const closeList = () => {
    if (listType) {
      html.push(listType === 'ol' ? '</ol>' : '</ul>');
      listType = null;
    }
  };
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) {
      closeList();
      continue;
    }
    const hMatch = line.match(/^(#{1,3})\s+(.+)$/);
    if (hMatch) {
      closeList();
      const lvl = hMatch[1].length;
      html.push(`<h${lvl}>${formatInlineMd(esc(hMatch[2]))}</h${lvl}>`);
      continue;
    }
    if (line.startsWith('> ')) {
      closeList();
      html.push(`<blockquote>${formatInlineMd(esc(line.slice(2)))}</blockquote>`);
      continue;
    }
    const ulMatch = line.match(/^[-*•]\s+(.+)$/);
    if (ulMatch) {
      if (listType !== 'ul') {
        closeList();
        html.push('<ul>');
        listType = 'ul';
      }
      html.push(`<li>${formatInlineMd(esc(ulMatch[1]))}</li>`);
      continue;
    }
    const olMatch = line.match(/^(\d+)[.)、]\s+(.+)$/);
    if (olMatch) {
      if (listType !== 'ol') {
        closeList();
        html.push('<ol>');
        listType = 'ol';
      }
      html.push(`<li>${formatInlineMd(esc(olMatch[2]))}</li>`);
      continue;
    }
    closeList();
    html.push(`<p>${formatInlineMd(esc(line))}</p>`);
  }
  closeList();
  return `<div class="ol-md">${html.join('')}</div>`;
}

/**
 * Renders whitebox derivation into airy step cards with breathing room (eliminates dense text wall fatigue)
 * while preserving continuous selectable text for cross-paragraph selection and anchor highlights.
 */
function renderStepProse(rawText) {
  const norm = normalizeNewlines(rawText).trim();
  if (!norm) return '';
  const blocks = norm.split(/\n{2,}/).map((b) => b.trim()).filter(Boolean);
  const splitBlocks =
    blocks.length > 1
      ? blocks
      : norm.split(/\n(?=(?:\d+[.)、]|[①②③④⑤⑥⑦⑧⑨⑩]))/).map((b) => b.trim()).filter(Boolean);

  const hasNumberedSteps = splitBlocks.length >= 2 && splitBlocks.some((b) => /^(?:\d+[.)、]|[①②③④⑤⑥⑦⑧⑨⑩])/.test(b));
  if (hasNumberedSteps) {
    return `<div class="step-prose-list">${splitBlocks
      .map((blk, i) => {
        const m = blk.match(/^(?:(\d+)[.)、]|([①②③④⑤⑥⑦⑧⑨⑩]))\s*([\s\S]*)$/);
        const numLabel = m ? (m[1] || m[2]) : `${i + 1}`;
        const bodyText = m ? m[3] : blk;
        const paras = bodyText
          .split(/\n+/)
          .map((p) => p.trim())
          .filter(Boolean)
          .map((p) => `<p>${formatInlineMd(esc(p))}</p>`)
          .join('');
        return `<div class="step-prose-card"><span class="step-prose-badge">${esc(numLabel)}</span><div class="step-prose-body">${paras}</div></div>`;
      })
      .join('')}</div>`;
  }

  return splitBlocks
    .map((blk) => `<p class="manual-para">${formatInlineMd(esc(blk)).replace(/\n/g, '<br>')}</p>`)
    .join('');
}

function resetSubjectViewState() {
  state.collapsedOutlineIds.clear();
  state.collapsedMindmapIds.clear();
  state.expandedBankIds.clear();
  state.selectedTopic = '';
  state.summarySvg = '';
  state.summaryMeta = null;
  state.exportResult = null;
  state.mindmapTransform = null;
  state.mindmapFullscreen = false;
  state.mindmapLeafTopic = '';
  state.mindmapSearch = '';
  state.pendingFocusTopic = '';
  state.treeSearch = '';
  state.flashIdx = 0;
  state.flashFlipped = false;
  state.retestCardId = '';
  state.warmupDismissed = false;
  state.warmupIdx = 0;
  state.warmupFlipped = false;
  state.quotes = [];
  state.quoteQuestion = '';
  state.popover = null;
}

function daysBetween(fromIso, toIso) {
  if (!fromIso || !toIso) return 0;
  const a = Date.parse(`${String(fromIso).slice(0, 10)}T00:00:00Z`);
  const b = Date.parse(`${String(toIso).slice(0, 10)}T00:00:00Z`);
  if (!Number.isFinite(a) || !Number.isFinite(b)) return 0;
  return Math.max(0, Math.round((b - a) / 86400000));
}

function sortByMemoryUrgency(cards, todayStr) {
  return [...cards].sort((a, b) => {
    const sA = Math.max(0.5, Number(a.stabilityDays ?? 1));
    const sB = Math.max(0.5, Number(b.stabilityDays ?? 1));
    const eA = daysBetween(a.lastReviewedAt || a.createdAt, todayStr);
    const eB = daysBetween(b.lastReviewedAt || b.createdAt, todayStr);
    const rA = Math.exp(-eA / sA);
    const rB = Math.exp(-eB / sB);
    return rA - rB; // lowest retrievability (most urgent to forget) first!
  });
}

function buildOutlineTree(subj) {
  const root = { id: 'root', children: [], childMap: new Map(), totalTopics: 0, masteredCount: 0 };
  const ensureBranch = (parent, seg, key, depth) => {
    if (!parent.childMap.has(seg)) {
      const node = {
        id: `ol_${key}`,
        kind: 'branch',
        label: seg,
        depth,
        children: [],
        childMap: new Map(),
        totalTopics: 0,
        masteredCount: 0,
      };
      parent.childMap.set(seg, node);
      parent.children.push(node);
    }
    return parent.childMap.get(seg);
  };

  for (const segs of subj?.outline || []) {
    if (!Array.isArray(segs)) continue;
    let cur = root;
    const acc = [];
    for (const seg of segs) {
      const clean = String(seg || '').trim();
      if (!clean) continue;
      acc.push(clean);
      cur = ensureBranch(cur, clean, acc.join('/'), acc.length);
    }
  }

  for (const t of subj?.topics || []) {
    const segs = Array.isArray(t.path) && t.path.length ? t.path : [t.module || '核心模块'];
    let cur = root;
    const acc = [];
    for (const seg of segs) {
      const clean = String(seg || '').trim();
      if (!clean || (clean === t.topic && acc.length > 0)) continue;
      acc.push(clean);
      cur = ensureBranch(cur, clean, acc.join('/'), acc.length);
    }
    cur.children.push({
      id: `ol_tp_${acc.join('/')}/${t.topic}`,
      kind: 'topic',
      label: t.topic,
      depth: acc.length + 1,
      topic: t,
      children: [],
      totalTopics: 1,
      masteredCount: t.level >= 3 ? 1 : 0,
    });
  }

  const rollup = (node) => {
    if (node.kind === 'topic') return;
    let tot = 0;
    let mas = 0;
    for (const c of node.children) {
      rollup(c);
      tot += c.totalTopics;
      mas += c.masteredCount;
    }
    node.totalTopics = tot;
    node.masteredCount = mas;
  };
  rollup(root);
  return root;
}

function showToast(msg, { ms = 2800, isError = false } = {}) {
  const el = document.getElementById('toast');
  if (!el) return;
  el.textContent = msg;
  el.classList.toggle('error', Boolean(isError));
  el.classList.remove('hidden');
  clearTimeout(showToast._t);
  showToast._t = setTimeout(() => el.classList.add('hidden'), ms);
}

function toFileUri(winOrPosixPath) {
  const norm = String(winOrPosixPath || '').replace(/\\/g, '/');
  if (/^[a-zA-Z]:\//.test(norm)) return `file:///${encodeURI(norm)}`;
  if (norm.startsWith('/')) return `file://${encodeURI(norm)}`;
  return `file:///${encodeURI(norm)}`;
}

function rgbFromCss(ctx, colorVal, backdrop) {
  ctx.clearRect(0, 0, 2, 2);
  ctx.fillStyle = backdrop;
  ctx.fillRect(0, 0, 2, 2);
  ctx.fillStyle = colorVal;
  ctx.fillRect(0, 0, 2, 2);
  const [r, g, b] = ctx.getImageData(0, 0, 1, 1).data;
  return [r, g, b];
}

function relativeLuminance([r, g, b]) {
  const lin = [r, g, b].map((c) => {
    const s = c / 255;
    return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
  });
  return 0.2126 * lin[0] + 0.7152 * lin[1] + 0.0722 * lin[2];
}

function contrastRatio(rgbA, rgbB) {
  const l1 = relativeLuminance(rgbA);
  const l2 = relativeLuminance(rgbB);
  return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
}

function synthesizeOpaqueHostVars(vars = {}, theme = 'light') {
  const fallbackBg = theme === 'dark' ? '#121418' : '#ffffff';
  const fallbackSurface = theme === 'dark' ? '#1b1f26' : '#f8fafc';
  const fallbackSurface2 = theme === 'dark' ? '#252b35' : '#f1f5f9';
  const fallbackText = theme === 'dark' ? '#f1f5f9' : '#111827';
  const fallbackMuted = theme === 'dark' ? '#94a3b8' : '#64748b';
  const fallbackBorder = theme === 'dark' ? '#2e3643' : '#e2e8f0';

  const root = document.documentElement;
  for (const k of ['--ol-bg', '--ol-surface', '--ol-surface-2', '--ol-text', '--ol-muted', '--ol-border']) {
    root.style.removeProperty(k);
  }

  const canvas = document.createElement('canvas');
  canvas.width = 2;
  canvas.height = 2;
  const ctx = canvas.getContext('2d');
  if (!ctx) return;

  const toRgbStr = ([r, g, b]) => `rgb(${r}, ${g}, ${b})`;

  const bg1Rgb = rgbFromCss(ctx, vars['--color-background-primary'] || fallbackBg, fallbackBg);
  const bg1 = toRgbStr(bg1Rgb);
  const bg2Rgb = rgbFromCss(ctx, vars['--color-background-secondary'] || fallbackSurface, bg1);
  const bg3Rgb = rgbFromCss(ctx, vars['--color-background-tertiary'] || fallbackSurface2, bg1);

  let textRgb = rgbFromCss(ctx, vars['--color-text-primary'] || fallbackText, bg1);
  if (contrastRatio(bg1Rgb, textRgb) < 4.5) {
    textRgb = rgbFromCss(ctx, fallbackText, bg1);
  }
  let mutedRgb = rgbFromCss(ctx, vars['--color-text-secondary'] || fallbackMuted, bg1);
  if (contrastRatio(bg1Rgb, mutedRgb) < 3.0) {
    mutedRgb = rgbFromCss(ctx, fallbackMuted, bg1);
  }
  const borderRgb = rgbFromCss(ctx, vars['--color-border-primary'] || fallbackBorder, bg1);

  root.style.setProperty('--ol-bg', bg1);
  root.style.setProperty('--ol-surface', toRgbStr(bg2Rgb));
  root.style.setProperty('--ol-surface-2', toRgbStr(bg3Rgb));
  root.style.setProperty('--ol-text', toRgbStr(textRgb));
  root.style.setProperty('--ol-muted', toRgbStr(mutedRgb));
  root.style.setProperty('--ol-border', toRgbStr(borderRgb));
}

function applyHostContext(ctx) {
  if (!ctx) return;
  const theme = ctx.theme === 'dark' ? 'dark' : 'light';
  document.documentElement.setAttribute('data-theme', theme);
  try {
    if (ctx.theme) applyDocumentTheme(ctx.theme);
    if (ctx.styles?.variables) applyHostStyleVariables(ctx.styles.variables);
    synthesizeOpaqueHostVars(ctx.styles?.variables || {}, theme);
  } catch {
    synthesizeOpaqueHostVars({}, theme);
  }
}

function extractNoteEssence(md) {
  const s = String(md || '');
  const m = s.match(/##\s*一句话本质\s*\r?\n+([^\n#]+)/);
  if (m && m[1].trim()) return m[1].trim().slice(0, 120);
  const cleaned = s
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith('#') && !l.startsWith('- **'))
    .join(' ');
  return (cleaned || s).slice(0, 120);
}

/**
 * Strict server tool wrapper: NEVER swallows `isError: true`!
 */
async function callServer(name, args = {}) {
  let res;
  if (testBridge?.callServerTool) {
    res = await testBridge.callServerTool(name, args);
  } else {
    if (!mcpApp) throw new Error('MCP App not connected');
    res = await mcpApp.callServerTool({ name, arguments: args });
  }
  if (res && typeof res === 'object' && res.isError) {
    const errText =
      (Array.isArray(res.content) && res.content.map((c) => c?.text).filter(Boolean).join(' ')) ||
      res.error ||
      `工具 ${name} 执行失败`;
    throw new Error(errText);
  }
  if (res && typeof res === 'object' && 'structuredContent' in res) {
    return res.structuredContent;
  }
  return res;
}

/**
 * Strict conversation messaging: checks `res?.isError` and preserves user drafts on failure!
 */
async function sendToConversation(promptText, fallbackCopyNotice = '当前为全屏总库或宿主拒绝发送，已复制精准指令，贴回聊天框即可！') {
  if (state.canMessage) {
    try {
      let res = null;
      if (testBridge?.sendMessage) {
        res = await testBridge.sendMessage(promptText);
      } else if (mcpApp) {
        res = await mcpApp.sendMessage({
          role: 'user',
          content: [{ type: 'text', text: promptText }],
        });
      }
      if (res && typeof res === 'object' && res.isError) {
        throw new Error('宿主拒绝发送消息（当前无活动对话）');
      }
      markAwaitingAi();
      showToast('已发给当前对话 AI，完成后右侧会自动刷新…', { ms: 3200 });
      return true;
    } catch (err) {
      showToast(`发送失败：${err?.message || err}（已为你打开复制兜底）`, { isError: true, ms: 4200 });
    }
  }
  try {
    await navigator.clipboard.writeText(promptText);
    showToast(fallbackCopyNotice, { ms: 3600 });
  } catch {
    openModal(
      '复制以下指令到聊天框即可直接开讲',
      `<textarea class="textarea-box" style="min-height:120px">${esc(promptText)}</textarea>`
    );
  }
  return false;
}

function openModal(title, bodyHtml) {
  state.modal = { title, bodyHtml };
  render();
}

function closeModal() {
  state.modal = null;
  render();
}

function applyWorkspacePayload(payload, { preserveView = false, focusNoteId = '' } = {}) {
  if (!payload || typeof payload !== 'object') return;
  const prevPageId = state.workspace?.activePage?.id || '';
  state.workspace = payload;
  if (payload.revision) state.lastRevision = payload.revision;
  if (payload.subject?.activePageId) state.lastSeenPageId = payload.subject.activePageId;
  const notesArr = Array.isArray(payload.activePage?.marginNotes) ? payload.activePage.marginNotes : [];
  if (notesArr.length) state.lastSeenNoteId = notesArr[notesArr.length - 1].id || state.lastSeenNoteId;

  if (!preserveView && payload.view && ['learn', 'map', 'review'].includes(payload.view)) {
    state.view = payload.view;
  }
  const newPage = payload.activePage;
  if (newPage && newPage.id !== prevPageId) {
    state.step = 1;
    state.showAllSteps = false;
    state.retellOpen = false;
    // NEVER auto-expand margin notes when switching/returning to a page!
    state.notesOpen = false;
    state.activeNoteIdx = 0;
  }
  if (focusNoteId && newPage && Array.isArray(newPage.marginNotes)) {
    const idx = newPage.marginNotes.findIndex((n) => n.id === focusNoteId);
    if (idx >= 0) {
      state.activeNoteIdx = idx;
      state.notesOpen = true;
    }
  }

  if (!state.selectedTopic && payload.subject?.topics?.length) {
    const firstDue = payload.subject.topics.find((t) => t.level <= 1) || payload.subject.topics[0];
    if (firstDue?.topic) state.selectedTopic = firstDue.topic;
  }
  render();
}

function markAwaitingAi(durationMs = 180000) {
  state.awaitingAiUntil = Math.max(state.awaitingAiUntil, Date.now() + durationMs);
  scheduleRevisionSync(900);
}

function scheduleRevisionSync(overrideDelayMs) {
  if (syncTimer) clearTimeout(syncTimer);
  const fast = Date.now() < state.awaitingAiUntil;
  const delay = overrideDelayMs !== undefined ? overrideDelayMs : fast ? 1200 : 3500;
  syncTimer = setTimeout(() => {
    void checkForExternalUpdates();
  }, delay);
}

/**
 * Zero-token local revision sync: ensures already-open Aux Pane automatically picks up
 * newly published deep-dive pages, lessons, or margin notes without clicking the chat pop-out icon!
 */
async function checkForExternalUpdates({ force = false } = {}) {
  if (syncInFlight) return false;
  if (!force && document.hidden) {
    scheduleRevisionSync(4000);
    return false;
  }
  if (!mcpApp && !testBridge?.callServerTool) return false;

  syncInFlight = true;
  try {
    const slug = state.workspace?.activeSlug || '';
    const rev = await callServer('app_check_revision', slug ? { slug } : {});
    if (!rev || !rev.revision) return false;

    if (!state.lastRevision) {
      state.lastRevision = rev.revision;
      state.lastSeenPageId = rev.activePageId || '';
      state.lastSeenNoteId = rev.latestNoteId || '';
      return false;
    }

    if (rev.revision === state.lastRevision) return false;

    const prevLatestPageId = state.lastSeenPageId;
    const prevLatestNoteId = state.lastSeenNoteId;
    const prevViewingPageId = state.workspace?.activePage?.id || '';
    const isAwaiting = Date.now() < state.awaitingAiUntil;

    state.lastRevision = rev.revision;
    if (rev.activePageId) state.lastSeenPageId = rev.activePageId;
    if (rev.latestNoteId) state.lastSeenNoteId = rev.latestNoteId;

    const newPageCreated = Boolean(rev.activePageId && rev.activePageId !== prevLatestPageId);
    const newNoteCreated = Boolean(rev.latestNoteId && rev.latestNoteId !== prevLatestNoteId);

    if (newPageCreated) {
      const shouldJump = isAwaiting || state.view === 'learn';
      state.awaitingAiUntil = 0;
      await refreshWorkspace({
        slug: rev.activeSlug || slug,
        view: shouldJump ? 'learn' : state.view,
        pageId: shouldJump ? rev.activePageId : prevViewingPageId || rev.activePageId,
        preserveView: !shouldJump,
      });
      if (shouldJump) {
        showToast(`已自动同步新页面：${rev.activePageTitle || '最新课程'}`);
      }
      return true;
    }

    if (newNoteCreated) {
      state.awaitingAiUntil = 0;
      const onSamePage = rev.latestNotePageId && rev.latestNotePageId === prevViewingPageId;
      await refreshWorkspace({
        slug: rev.activeSlug || slug,
        view: isAwaiting ? 'learn' : state.view,
        pageId: isAwaiting ? rev.latestNotePageId || rev.activePageId : prevViewingPageId || rev.activePageId,
        focusNoteId: isAwaiting || onSamePage ? rev.latestNoteId : '',
        preserveView: !isAwaiting,
      });
      showToast('已同步本页新旁白小卡片');
      return true;
    }

    // General state update (e.g. mastery / microCheck / flashcards)
    await refreshWorkspace({
      slug: rev.activeSlug || slug,
      view: state.view,
      pageId: prevViewingPageId || rev.activePageId,
      preserveView: true,
    });
    return true;
  } catch {
    return false;
  } finally {
    syncInFlight = false;
    scheduleRevisionSync();
  }
}

/**
 * Race-safe workspace fetch: discards stale out-of-order responses using fetchSeq!
 */
async function refreshWorkspace({ slug, view, pageId, focusNoteId = '', preserveView = false } = {}) {
  const seq = ++fetchSeq;
  try {
    const snap = await callServer('app_get_workspace', {
      ...(slug ? { slug } : {}),
      ...(view ? { view } : {}),
      ...(pageId ? { pageId } : {}),
    });
    if (seq !== fetchSeq) return; // stale response dropped
    applyWorkspacePayload(snap, { preserveView, focusNoteId });
    if (state.view === 'map' && state.mapSub === 'summary') loadSummaryMapIfNeeded({ preserveViewport: false });
  } catch (err) {
    if (seq !== fetchSeq) return;
    showToast(`加载工作台失败：${err?.message || err}`, { isError: true, ms: 4000 });
  }
}

// ---------- SVG Step Engine & Prefix Isolation ----------

function getStepCount(page) {
  if (!page) return 0;
  if (Array.isArray(page.steps) && page.steps.length > 0) return page.steps.length;
  const svg = String(page.svg || '');
  let maxStep = 0;
  svg.replace(/data-(?:step|say)="(\d+)(?:-(\d+))?"/g, (_, a, b) => {
    maxStep = Math.max(maxStep, Number(a), b ? Number(b) : 0);
    return _;
  });
  return maxStep;
}

function syncSvgStepsInDom() {
  const page = state.workspace?.activePage;
  if (!page || !page.svg) return;
  const stage = document.getElementById('wb-svg-stage');
  if (!stage) return;
  const total = getStepCount(page);
  if (total <= 1) return;

  const cur = state.showAllSteps ? total : state.step;
  stage.querySelectorAll('[data-step]').forEach((el) => {
    const raw = String(el.getAttribute('data-step') || '').trim();
    const [a, b] = raw.includes('-') ? raw.split('-').map(Number) : [Number(raw), Infinity];
    const visible = state.showAllSteps ? a <= total && b >= total : cur >= a && cur <= b;
    el.style.opacity = visible ? '1' : '0';
    el.style.pointerEvents = visible ? 'auto' : 'none';
    el.style.transition = 'opacity 220ms ease';
  });

  stage.querySelectorAll('[data-say]').forEach((el) => {
    const s = Number(el.getAttribute('data-say'));
    if (state.showAllSteps) el.style.opacity = '0.92';
    else if (cur < s) el.style.opacity = '0';
    else if (cur === s) el.style.opacity = '1';
    else el.style.opacity = '0.32';
    el.style.transition = 'opacity 240ms ease';
  });
}

function prefixLocalSvg(svg, prefix) {
  if (!svg) return '';
  const ids = new Set();
  svg.replace(/\bid\s*=\s*(?:"([a-zA-Z0-9_-]+)"|'([a-zA-Z0-9_-]+)')/g, (_, d1, d2) => {
    ids.add(d1 || d2);
    return _;
  });
  let out = svg;
  for (const id of ids) {
    const next = `${prefix}_${id}`;
    const escId = id.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    out = out.replace(new RegExp(`\\bid\\s*=\\s*(?:"${escId}"|'${escId}')`, 'g'), `id="${next}"`);
    out = out.replace(new RegExp(`url\\(\\s*['"]?#${escId}['"]?\\s*\\)`, 'g'), `url(#${next})`);
    out = out.replace(new RegExp(`((?:xlink:)?href\\s*=\\s*)(?:"#${escId}"|'#${escId}')`, 'g'), `$1"#${next}"`);
  }
  return out;
}

/**
 * DOM-level anchor highlighter: accurately highlights the N-th occurrence inside
 * a specific block AND spans seamlessly across <strong> / <code> markup boundaries!
 */
function wrapRangeInTextNodes(container, startChar, endChar, noteId) {
  const walker = document.createTreeWalker(container, NodeFilter.SHOW_TEXT);
  const segments = [];
  let offset = 0;
  let node;
  while ((node = walker.nextNode())) {
    const len = node.nodeValue.length;
    const nStart = offset;
    const nEnd = offset + len;
    if (nEnd > startChar && nStart < endChar) {
      segments.push({
        node,
        localStart: Math.max(0, startChar - nStart),
        localEnd: Math.min(len, endChar - nStart),
      });
    }
    offset = nEnd;
  }
  // Apply from back to front so earlier text nodes stay intact
  for (let i = segments.length - 1; i >= 0; i--) {
    const { node: tn, localStart, localEnd } = segments[i];
    if (localEnd <= localStart) continue;
    const mid = tn.splitText(localStart);
    mid.splitText(localEnd - localStart);
    const mark = document.createElement('mark');
    mark.className = 'anchor-mark';
    mark.setAttribute('data-focus-note', noteId);
    mark.title = '点击查看侧栏白盒备注';
    mid.parentNode.insertBefore(mark, mid);
    mark.appendChild(mid);
  }
}

function applyDomAnchorMarks(page) {
  const notes = Array.isArray(page?.marginNotes) ? page.marginNotes : [];
  if (!notes.length) return;
  for (const n of notes) {
    const anchor = String(n.anchorText || '').trim();
    if (anchor.length < 2) continue;
    const occ = Number.isInteger(n.anchorOccurrence) && n.anchorOccurrence >= 0 ? n.anchorOccurrence : 0;

    let targets = [];
    if (n.anchorBlockId) {
      const exact = document.querySelector(`[data-block-id="${CSS.escape(n.anchorBlockId)}"]`);
      if (exact) targets = [exact];
    }
    if (!targets.length) {
      targets = [...document.querySelectorAll('[data-anchor-scope="true"]')];
    }

    for (const box of targets) {
      const fullText = box.textContent || '';
      let idx = -1;
      let searchFrom = 0;
      for (let k = 0; k <= occ; k++) {
        idx = fullText.indexOf(anchor, searchFrom);
        if (idx < 0) break;
        searchFrom = idx + Math.max(1, anchor.length);
      }
      if (idx >= 0) {
        wrapRangeInTextNodes(box, idx, idx + anchor.length, n.id);
        break;
      }
    }
  }
}

// ---------- Renderers ----------

function renderTopbar() {
  const ws = state.workspace;
  const subjects = ws?.subjects || [];
  const activeSlug = ws?.activeSlug || '';
  const subj = ws?.subject;
  const dueCount = subj
    ? subj.topics.filter((t) => t.level === 0 || (t.nextReviewAt && t.nextReviewAt <= ws.today)).length
    : 0;
  const avg = subj?.topics?.length
    ? (subj.topics.reduce((a, b) => a + b.level, 0) / subj.topics.length).toFixed(1)
    : '0.0';

  const options = subjects
    .map((s) => `<option value="${esc(s.slug)}" ${s.slug === activeSlug ? 'selected' : ''}>${esc(s.title)}</option>`)
    .join('');

  return `
    <header class="topbar">
      <div class="topbar-left">
        ${
          state.view === 'learn'
            ? `<button id="btn-toggle-tree" class="icon-btn ${state.treeOpen ? 'active' : ''}" title="展开或收起学习记录">☰<span class="btn-label-hide-narrow"> 学习记录</span></button>`
            : ''
        }
        <select id="subject-select" class="subject-select" aria-label="切换学习科目">
          ${options || '<option value="">尚无科目</option>'}
        </select>
      </div>

      <nav class="nav-pills" role="tablist" aria-label="核心视图">
        <button class="nav-pill ${state.view === 'learn' ? 'active' : ''}" data-view="learn" role="tab">📖 学习</button>
        <button class="nav-pill ${state.view === 'map' ? 'active' : ''}" data-view="map" role="tab">🗺️ 图谱</button>
        <button class="nav-pill ${state.view === 'review' ? 'active' : ''}" data-view="review" role="tab">🗂️ 复习</button>
      </nav>

      <div class="topbar-right">
        <span class="stat-chip" title="当前科目平均熟练度与待学项">熟练度 ${avg}/5 · 待学 ${dueCount}</span>
        ${!state.canMessage ? `<span class="stat-chip" title="全屏复盘模式：看导图、刷闪卡、查大纲（不耗 AI 额度）">全屏复盘</span>` : ''}
      </div>
    </header>
  `;
}

function renderTreeDrawer() {
  const ws = state.workspace;
  const pages = ws?.pages || [];
  const activeId = ws?.activePage?.id || '';
  const open = state.treeOpen && state.view === 'learn';

  const byParent = new Map();
  const idSet = new Set(pages.map((p) => p.id));
  for (const p of pages) {
    const pid = p.parentPageId && idSet.has(p.parentPageId) ? p.parentPageId : '__root__';
    if (!byParent.has(pid)) byParent.set(pid, []);
    byParent.get(pid).push(p);
  }

  const ordered = [];
  function walk(pid, depth) {
    for (const item of byParent.get(pid) || []) {
      ordered.push({ ...item, depth });
      walk(item.id, depth + 1);
    }
  }
  walk('__root__', 0);

  const q = state.treeSearch.trim().toLowerCase();
  const visibleItems = q
    ? ordered.filter((p) => `${p.title} ${p.topic || ''}`.toLowerCase().includes(q))
    : ordered;

  const itemsHtml = visibleItems.length
    ? visibleItems
        .map(
          (p) => `
        <button class="tree-item ${p.id === activeId ? 'active' : ''}" data-open-page="${esc(p.id)}" style="padding-left:${8 + (q ? 0 : Math.min(p.depth, 4) * 14)}px">
          <span>${KIND_ICONS[p.kind] || '📄'}</span>
          <span class="title-txt">${esc(p.title)}</span>
          ${p.marginNoteCount > 0 ? `<span class="mini-badge">${p.marginNoteCount}旁白</span>` : ''}
        </button>`
        )
        .join('')
    : `<div style="padding:14px;color:var(--ol-muted);font-size:12px">${pages.length ? '没有匹配的课程记录' : '还没有学习记录，开始第一课后会自动记录在这里。'}</div>`;

  return `
    <div id="tree-backdrop" class="tree-backdrop ${open ? '' : 'hidden'}"></div>
    <aside class="tree-drawer ${open ? '' : 'collapsed'}" aria-label="学习记录目录">
      <div class="drawer-head">
        <span>学习记录（${pages.length}）</span>
        <button id="btn-close-tree" class="icon-btn" style="height:22px;padding:0 6px">✕</button>
      </div>
      <div class="tree-search-wrap">
        <input id="tree-search-input" class="pop-input" style="width:100%;padding:6px 9px" placeholder="🔍 搜历史课程…" value="${esc(state.treeSearch)}" />
      </div>
      <div class="tree-list">${itemsHtml}</div>
      <div class="tree-drawer-foot">
        <button id="btn-open-reading-modal" class="secondary-btn" style="width:100%;font-size:12px">＋ 导入原文 / 本地文件精读</button>
      </div>
    </aside>
  `;
}

function renderBreadcrumb(page) {
  const stack = Array.isArray(page?.stack) ? page.stack : [];
  const goal = state.workspace?.subject?.goal || '';

  if (stack.length === 0) {
    if (!goal && !page?.parentPageId) return '';
    return `
      <div class="breadcrumb-bar">
        <div class="crumb-trail"><span style="color:var(--ol-muted)">🎯 学习目标：${esc(goal || page?.title || '')}</span></div>
        ${
          page?.parentPageId
            ? `<button id="btn-pop-stack" class="pop-stack-btn" data-target-page="${esc(page.parentPageId)}" data-target-topic="上一层">← 回到上一层</button>`
            : ''
        }
      </div>
    `;
  }

  const trail = stack
    .map((item, idx) => {
      const isLast = idx === stack.length - 1;
      const label = item.level ? `[${item.level}] ${item.topic}` : item.topic;
      const fallbackPid = idx === stack.length - 2 ? item.pageId || page.parentPageId || '' : item.pageId || '';
      return `${idx > 0 ? '<span class="crumb-sep">›</span>' : ''}<button class="crumb-btn ${isLast ? 'current' : ''}" data-crumb-idx="${idx}" data-crumb-page="${esc(fallbackPid)}">${esc(label)}</button>`;
    })
    .join('');

  const parentItem = stack.length >= 2 ? stack[stack.length - 2] : null;
  const popTargetId = parentItem?.pageId || page.parentPageId || '';
  const popBtn =
    stack.length >= 2 || page.parentPageId
      ? `<button id="btn-pop-stack" class="pop-stack-btn" data-target-page="${esc(popTargetId)}" data-target-topic="${esc(parentItem?.topic || '上一层')}">← 懂了，回到：${esc(parentItem?.topic || '上一层')}</button>`
      : '';

  return `<div class="breadcrumb-bar"><div class="crumb-trail">${trail}</div>${popBtn}</div>`;
}

function renderPrereqStrip(page) {
  const list = Array.isArray(page?.prereqTerms) ? page.prereqTerms : [];
  if (!list.length) return '';
  return `
    <section class="prereq-strip" data-selectable="true" data-block-id="prereq_strip" data-anchor-scope="true">
      <div class="prereq-strip-title">先认清本节会用到的词汇（不空降生词）</div>
      <div class="prereq-list">
        ${list
          .map(
            (pt) => `<div class="prereq-item"><strong>${esc(pt.term)}</strong>：${fmtRich(pt.brief)}</div>`
          )
          .join('')}
      </div>
    </section>
  `;
}

function renderContrastTable(page) {
  const ct = page?.contrastTable;
  if (!ct || !Array.isArray(ct.columns) || !Array.isArray(ct.rows) || !ct.rows.length) return '';
  return `
    <section class="contrast-card" data-selectable="true" data-block-id="contrast_table" data-anchor-scope="true">
      <div style="font-size:13.5px;font-weight:750;color:var(--ol-text)">⚖️ ${esc(ct.title || '易混概念对照')}</div>
      <div class="contrast-table-wrap">
        <table class="contrast-table">
          <thead>
            <tr>${ct.columns.map((c) => `<th>${fmtRich(c)}</th>`).join('')}</tr>
          </thead>
          <tbody>
            ${ct.rows.map((r) => `<tr>${r.map((cell) => `<td>${fmtRich(cell)}</td>`).join('')}</tr>`).join('')}
          </tbody>
        </table>
      </div>
    </section>
  `;
}

function renderWhiteboxSection(page) {
  const wb = page?.whitebox;
  if (!wb || (!wb.derivation && !(wb.premises && wb.premises.length) && !wb.counterExample)) return '';
  return `
    <article class="manual-article" data-selectable="true">
      <div class="manual-header">
        <span style="font-size:13.5px;font-weight:750">📖 完整说明与一步步推导</span>
        <span style="font-size:11.5px;color:var(--ol-muted)">任意字句或整段划词即可速解 / 深挖 / 批量引用</span>
      </div>
      ${
        wb.premises?.length
          ? `<div class="manual-section" data-block-id="wb_premises" data-anchor-scope="true">
              <div class="manual-sec-title">一、前提与出发点</div>
              <ul class="premise-list">${wb.premises.map((p) => `<li>${fmtRich(p)}</li>`).join('')}</ul>
            </div>`
          : ''
      }
      ${
        wb.derivation
          ? `<div class="manual-section" data-block-id="wb_derivation" data-anchor-scope="true">
              <div class="manual-sec-title">二、逐步因果推导</div>
              ${renderStepProse(wb.derivation)}
            </div>`
          : ''
      }
      ${
        wb.counterExample
          ? `<div class="manual-section" data-block-id="wb_counter" data-anchor-scope="true">
              <div class="manual-sec-title">三、常见误解与反驳辨析</div>
              ${renderStepProse(wb.counterExample)}
            </div>`
          : ''
      }
      ${wb.source ? `<div class="manual-source">📚 出处：${esc(wb.source)}</div>` : ''}
    </article>
  `;
}

function renderWarmupBanner() {
  const pack = state.workspace?.warmupPack;
  if (state.warmupDismissed || !pack || !Array.isArray(pack.cards) || !pack.cards.length || pack.dailyCompleted) {
    return '';
  }
  const idx = ((state.warmupIdx % pack.cards.length) + pack.cards.length) % pack.cards.length;
  const card = pack.cards[idx];
  return `
    <section class="warmup-banner" id="warmup-banner">
      <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap">
        <div style="font-size:12.5px;font-weight:750;color:var(--ol-text)">⚡ 开课前 60 秒轻热身（第 ${idx + 1} / ${pack.cards.length} 张 · ${card.kind === 'mistake' ? '错题回顾' : card.relatedToCurrent ? '前置关联' : '遗忘点加固'}）</div>
        <button id="btn-skip-warmup" class="flash-subtle-link">本次先跳过</button>
      </div>
      <div id="warmup-card-face" class="warmup-card-face">
        <div style="display:flex;justify-content:space-between;align-items:center;gap:6px">
          <span class="tier-badge ${card.kind === 'mistake' ? 'devil' : ''}">${esc(card.topic)}</span>
          <span style="font-size:11px;color:var(--ol-muted)">${state.warmupFlipped ? '点击翻回问题' : '先想 5 秒，点此看答案'}</span>
        </div>
        ${
          state.warmupFlipped
            ? `${card.gap ? `<div style="font-size:12px;color:var(--ol-danger)">上次错因：${fmtRich(card.gap)}</div>` : ''}<div style="font-size:13.5px;line-height:1.65;white-space:pre-wrap">${fmtRich(card.back)}</div>`
            : `<div style="font-size:14px;font-weight:650;line-height:1.65;white-space:pre-wrap">${fmtRich(card.front)}</div>`
        }
      </div>
      <div style="display:flex;justify-content:flex-end;gap:8px;flex-wrap:wrap">
        <button class="secondary-btn" data-warmup-outcome="again" data-warmup-kind="${esc(card.kind)}" data-warmup-id="${esc(card.id)}">🔴 没记住</button>
        <button class="primary-btn" data-warmup-outcome="good" data-warmup-kind="${esc(card.kind)}" data-warmup-id="${esc(card.id)}">🟢 记住了</button>
      </div>
    </section>
  `;
}

function renderMicroCheckSection(page) {
  const mc = page?.microCheck;
  if (!mc || !mc.prompt) return '';
  const modeMeta = {
    explain: { tag: '30 秒微输出 · 一句话拆解', placeholder: '用 1–2 句你自己的大白话回答即可（不用写长文）…' },
    spot_error: { tag: '30 秒微输出 · 抓虫挑错', placeholder: '指出上面哪句话有逻辑或立场错误，并用 1 句话说明为什么…' },
    variant: { tag: '30 秒微输出 · 条件变式快判', placeholder: '条件改了之后结果会怎么变？用 1–2 句话说清因果…' },
  };
  const info = modeMeta[mc.mode] || modeMeta.explain;

  if (mc.status === 'passed') {
    return `
      <section class="micro-check-card passed">
        <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap">
          <strong style="font-size:13px;color:var(--ol-success)">✅ 本节 30 秒微输出已通关</strong>
          <button id="btn-retry-micro-check" class="flash-subtle-link">再练一次</button>
        </div>
        ${mc.learnerAnswer ? `<div style="font-size:12.5px;color:var(--ol-text);white-space:pre-wrap">你的作答：${fmtRich(mc.learnerAnswer)}</div>` : ''}
        ${mc.feedback ? `<div style="font-size:12.5px;color:var(--ol-muted);white-space:pre-wrap">点评：${fmtRich(mc.feedback)}</div>` : ''}
      </section>
    `;
  }

  const savedDraft = state.drafts.micro[page.id] ?? mc.learnerAnswer ?? '';
  return `
    <section class="micro-check-card ${mc.status === 'deferred' ? 'deferred' : ''}" id="micro-check-card">
      <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap">
        <span class="tier-badge">${info.tag}</span>
        ${
          mc.status === 'deferred'
            ? '<span style="font-size:11.5px;color:var(--ol-warning);font-weight:650">已记待验证欠账（补答后才会升熟练度）</span>'
            : '<span style="font-size:11.5px;color:var(--ol-muted)">防“看懂即忘” · 20 秒验证真懂</span>'
        }
      </div>
      ${mc.contextText ? `<div class="micro-context-box" data-selectable="true">${fmtRich(mc.contextText)}</div>` : ''}
      <div style="font-size:14px;font-weight:650;line-height:1.6;white-space:pre-wrap" data-selectable="true">${fmtRich(mc.prompt)}</div>
      ${mc.hint ? `<details style="font-size:12px;color:var(--ol-muted)"><summary style="cursor:pointer">💡 看 1 句思路提示</summary><div style="margin-top:4px;white-space:pre-wrap">${fmtRich(mc.hint)}</div></details>` : ''}
      <textarea id="micro-check-input" class="textarea-box" style="min-height:66px" placeholder="${info.placeholder}">${esc(savedDraft)}</textarea>
      <div class="micro-foot">
        <button id="btn-submit-micro-check" class="primary-btn">✓ 提交通关，解锁下一课</button>
        <button id="btn-defer-micro-check" class="flash-subtle-link" title="允许先继续看，但不会升熟练度并记入待验证">先记欠账，稍后再补</button>
      </div>
    </section>
  `;
}

function renderGateBar(page) {
  const ws = state.workspace;
  const pages = ws?.pages || [];
  const latestPageId = ws?.subject?.activePageId || (pages.length ? pages[pages.length - 1].id : '');
  const isHistoricalPage = Boolean(latestPageId && page?.id && page.id !== latestPageId);

  const isDeepChild = Boolean(page?.parentPageId) || (Array.isArray(page?.stack) && page.stack.length >= 2);
  const explicitRec = page?.nextRecommendation || null;

  const microPending = Boolean(page?.microCheck && page.microCheck.prompt && page.microCheck.status === 'pending');

  let leftHtml = '';
  if (isHistoricalPage) {
    leftHtml = `
      <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap">
        <span style="font-size:12px;color:var(--ol-muted)">正在回看历史页</span>
        <button id="btn-jump-latest-page" class="primary-btn" data-latest-page="${esc(latestPageId)}">↩ 回到最新一课</button>
      </div>
    `;
  } else if (microPending) {
    leftHtml = `
      <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap">
        <span style="font-size:12px;color:var(--ol-muted)">完成上方「30 秒微输出」即自动解锁下一课（防看懂即忘）</span>
      </div>
    `;
  } else {
    let primaryHtml = '';
    let reasonHtml = '';
    if (explicitRec) {
      primaryHtml = `<button id="btn-primary-gate" class="primary-btn" data-gate-kind="${esc(explicitRec.kind)}" data-gate-prompt="${esc(explicitRec.prompt || '')}">${esc(explicitRec.label)}</button>`;
      if (explicitRec.reason) {
        reasonHtml = `<span style="font-size:11.5px;color:var(--ol-muted)">${esc(explicitRec.reason)}</span>`;
      }
    } else if (isDeepChild) {
      const parentItem = Array.isArray(page.stack) && page.stack.length >= 2 ? page.stack[page.stack.length - 2] : null;
      const popPid = parentItem?.pageId || page.parentPageId || '';
      primaryHtml = `<button id="btn-pop-stack-gate" class="primary-btn" data-target-page="${esc(popPid)}" data-target-topic="${esc(parentItem?.topic || '主线')}">← 懂了，回到上一层</button>`;
    } else {
      primaryHtml = `<button id="btn-primary-gate" class="primary-btn" data-gate-kind="retell" data-gate-prompt="">🎤 自己讲一遍查漏</button>`;
    }
    leftHtml = `
      <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap">
        <span style="font-size:12px;color:var(--ol-muted)">下一步：</span>
        ${primaryHtml}
        ${reasonHtml}
      </div>
    `;
  }

  return `
    <div class="gate-strip">
      ${leftHtml}
      <details class="gate-more">
        <summary>🧪 考考我 ▾</summary>
        <div class="gate-more-menu">
          <button id="btn-open-retell" class="secondary-btn" style="text-align:left">🎤 自己讲一遍查漏</button>
          <button id="btn-ask-devil" class="secondary-btn" style="text-align:left">🥊 杠精追问</button>
          <button id="btn-ask-variant" class="secondary-btn" style="text-align:left">🔀 换场景出题</button>
        </div>
      </details>
    </div>
  `;
}

function renderLearnBody(page) {
  const ws = state.workspace;
  if (!page) {
    const subj = ws?.subject;
    const due = subj?.topics?.filter((t) => t.level === 0) || [];
    return `
      <div class="empty-hero">
        <h3>${subj ? `准备好了：${esc(subj.title)}` : '欢迎来到 Omni-Learn 学习工作台'}</h3>
        <p>${
          due.length
            ? `你有 ${due.length} 个还没学的前置知识点（如「${esc(due[0].topic)}」），点下面马上开始第一课，或直接在聊天框问任何问题。`
            : '直接在左侧聊天框说“教教我 XX”或发本地论文/源码路径，右侧图解和推导会自动亮起。'
        }</p>
        ${
          due.length
            ? `<button id="btn-start-first-due" class="primary-btn" data-topic="${esc(due[0].topic)}">🚀 开讲第 1 课：${esc(due[0].topic)}</button>`
            : ''
        }
      </div>
    `;
  }

  const notes = page.marginNotes || [];
  let mainCanvas = '';

  if (page.kind === 'roadmap' && page.roadmap) {
    const rm = page.roadmap;
    const steps = Array.isArray(rm.steps) ? rm.steps : [];
    mainCanvas = `
      ${rm.intro ? `<div class="card-box" style="font-size:13.5px;line-height:1.7;white-space:pre-wrap" data-selectable="true">${fmtRich(rm.intro)}</div>` : ''}
      <section class="roadmap-shell">
        ${steps
          .map((st, i) => {
            const num = st.index || i + 1;
            const lv = Number(st.level ?? 0);
            const mastered = Boolean(st.mastered);
            const pendingVerify = Boolean(st.pendingVerification);
            const statusText = mastered
              ? `已掌握 ${lv}/5`
              : pendingVerify
                ? '待补微输出'
                : lv > 0
                  ? `学过 ${lv}/5`
                  : '尚未学习';
            return `
              <div class="roadmap-step-card ${mastered ? 'mastered' : pendingVerify ? 'pending-verify' : ''}">
                <div style="display:flex;align-items:flex-start;gap:10px;flex:1;min-width:220px">
                  <span class="roadmap-step-num">${num}</span>
                  <div style="display:flex;flex-direction:column;gap:4px;min-width:0">
                    <div style="display:flex;align-items:center;gap:7px;flex-wrap:wrap">
                      <strong style="font-size:14.5px">${esc(st.topic)}</strong>
                      <span class="kb-tag">${statusText}</span>
                    </div>
                    ${st.summary ? `<div style="font-size:13px;color:var(--ol-text);line-height:1.6">${fmtRich(st.summary)}</div>` : ''}
                    ${st.whyNeeded ? `<div style="font-size:12px;color:var(--ol-muted)">为什么先学它：${fmtRich(st.whyNeeded)}</div>` : ''}
                  </div>
                </div>
                <button class="${mastered ? 'secondary-btn' : 'primary-btn'}" data-roadmap-start-step="${num}" data-roadmap-start-topic="${esc(st.topic)}">${mastered ? '复习这层 →' : '从这层开始学 →'}</button>
              </div>
            `;
          })
          .join('')}
      </section>
    `;
  } else if (page.kind === 'whiteboard') {
    const stepCount = getStepCount(page);
    const curStep = Math.min(Math.max(1, state.step), Math.max(1, stepCount));
    const stepInfo = Array.isArray(page.steps) && page.steps[curStep - 1] ? page.steps[curStep - 1] : null;
    const dotsHtml =
      stepCount > 1
        ? `<div class="step-dots">${Array.from({ length: stepCount }, (_, i) => `<button class="step-dot ${!state.showAllSteps && i + 1 === curStep ? 'active' : ''}" data-goto-step="${i + 1}" aria-label="第 ${i + 1} 步"></button>`).join('')}</div>`
        : '';

    const hasProse = Boolean(
      page.whitebox &&
        (page.whitebox.derivation || page.whitebox.premises?.length || page.whitebox.counterExample)
    );
    const diagramShell = page.svg
      ? `
        <section class="whiteboard-shell">
          <div class="wb-controls">
            <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap">
              <span style="font-size:12.5px;font-weight:750;color:var(--ol-text)">🖼️ 机制结构图（辅助记忆与复盘）</span>
              ${
                stepCount > 1
                  ? `<div class="wb-step-btns">
                      <button id="btn-prev-step" class="secondary-btn" ${curStep <= 1 && !state.showAllSteps ? 'disabled' : ''}>← 上一步</button>
                      <span style="font-size:12px;color:var(--ol-muted);min-width:44px;text-align:center">${state.showAllSteps ? '全图' : `${curStep} / ${stepCount}`}</span>
                      <button id="btn-next-step" class="primary-btn" ${curStep >= stepCount && !state.showAllSteps ? 'disabled' : ''}>下一步 →</button>
                    </div>`
                  : ''
              }
            </div>
            <div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap">
              ${
                stepCount > 1
                  ? `<button id="btn-toggle-all-steps" class="icon-btn ${state.showAllSteps ? 'active' : ''}">${state.showAllSteps ? '回到分步' : '看完整终图'}</button>`
                  : ''
              }
              ${
                hasProse
                  ? `<button id="btn-toggle-diagram-order" class="icon-btn" title="切换图与正文的上下位置">${state.diagramFirst ? '↓ 放到正文后' : '↑ 置顶对照'}</button>`
                  : ''
              }
            </div>
          </div>
          <div id="wb-svg-stage" class="svg-stage" data-selectable="true" data-block-id="wb_svg">${prefixLocalSvg(page.svg, 'wb')}</div>
          ${
            stepInfo && !state.showAllSteps
              ? `<div class="step-caption-bar" data-selectable="true" data-block-id="wb_step_${curStep}" data-anchor-scope="true"><span class="step-tag">第 ${curStep} 步</span><div style="white-space:pre-wrap">${fmtRich(stepInfo.say)}</div></div>`
              : ''
          }
          ${dotsHtml}
        </section>`
      : '';

    const proseHtml = renderWhiteboxSection(page);
    const contrastHtml = renderContrastTable(page);
    // Natural cognitive order: Pre-training terms -> Plain manual prose -> Contrast table -> Visual diagram (or diagram-first if toggled)
    mainCanvas = `
      ${renderPrereqStrip(page)}
      ${state.diagramFirst ? `${diagramShell}${proseHtml}${contrastHtml}` : `${proseHtml}${contrastHtml}${diagramShell}`}
      ${renderMicroCheckSection(page)}
    `;
  } else if (page.kind === 'reading') {
    const blocks = Array.isArray(page.readingBlocks) ? page.readingBlocks : [];
    const readingDiagram = page.svg
      ? `<details class="whitebox-box" open><summary><span>🖼️ 配套结构图</span><span style="font-size:11.5px;color:var(--ol-muted);font-weight:400">可随时从学习记录或知识图谱回看</span></summary><div id="wb-svg-stage" class="svg-stage" style="margin-top:10px" data-selectable="true">${prefixLocalSvg(page.svg, 'wb')}</div></details>`
      : '';
    mainCanvas = `
      ${renderPrereqStrip(page)}
      <article class="reading-article" data-selectable="true">
        ${
          page.readingMeta
            ? `<div style="font-size:12px;color:var(--ol-muted);border-bottom:1px solid var(--ol-border-subtle);padding-bottom:8px;display:flex;justify-content:space-between;flex-wrap:wrap;gap:6px">
                <span>📚 <strong>${esc(page.readingMeta.sourceTitle)}</strong>${page.readingMeta.citation ? ` · ${esc(page.readingMeta.citation)}` : ''}</span>
                <span>划选任意字句或整段即可旁白速解 / 追根深挖</span>
              </div>`
            : ''
        }
        ${blocks
          .map((b, bi) => {
            const bid = b.id || `rb_${bi + 1}`;
            return `
            <div class="reading-block" data-block-id="${esc(bid)}" data-anchor-scope="true">
              ${b.heading ? `<h3>${esc(b.heading)}</h3>` : ''}
              ${b.text ? `<p>${fmtRich(b.text)}</p>` : ''}
              ${b.citation ? `<div style="font-size:11px;color:var(--ol-muted);margin-top:3px">出处：${esc(b.citation)}</div>` : ''}
            </div>`;
          })
          .join('')}
      </article>
      ${renderContrastTable(page)}
      ${readingDiagram}
      ${renderWhiteboxSection(page)}
      ${renderMicroCheckSection(page)}
    `;
  } else if (page.kind === 'retell_diff' && page.retell) {
    const r = page.retell;
    mainCanvas = `
      <div class="card-box" style="background:var(--ol-accent-bg);border-color:var(--ol-accent)">
        <div style="font-size:12px;font-weight:700;color:var(--ol-accent);margin-bottom:4px">复述查漏结论</div>
        <div style="font-size:13.5px;white-space:pre-wrap">${fmtRich(r.verdict)}</div>
        ${r.gaps?.length ? `<div style="margin-top:6px;font-size:12px;color:var(--ol-danger)">暴露缺口：${r.gaps.map((g) => `• ${esc(g)}`).join(' ')}</div>` : ''}
      </div>
      <div class="retell-grid">
        <div class="retell-col learner">
          <h4>🔴 你刚才的理解（红=想错 · 虚线=漏掉）</h4>
          <div class="svg-stage">${prefixLocalSvg(r.learnerSvg, 'rl')}</div>
          ${r.learnerText ? `<div style="font-size:12px;color:var(--ol-muted);border-top:1px solid var(--ol-border-subtle);padding-top:6px;white-space:pre-wrap">你的复述：${esc(normalizeNewlines(r.learnerText))}</div>` : ''}
        </div>
        <div class="retell-col corrected">
          <div style="display:flex;justify-content:space-between;align-items:center;gap:8px">
            <h4 style="min-width:0">🟢 修正图解：${esc(r.modelName || page.title)}</h4>
            <span style="font-size:11px;color:var(--ol-success);flex-shrink:0">✓ 已自动归档</span>
          </div>
          <div class="svg-stage">${prefixLocalSvg(r.correctedSvg, 'rc')}</div>
        </div>
      </div>
    `;
  } else if (page.kind === 'quiz' && page.quiz) {
    const items = page.quiz.items || [];
    const tierLabels = { example: '基础题', variant: '条件变式', transfer: '换场景迁移', devil: '杠精追问' };
    const savedQuizDraft = state.drafts.quiz[page.id] || {};
    mainCanvas = `
      <div class="card-box">
        <div style="font-size:13px;color:var(--ol-muted);white-space:pre-wrap">${fmtRich(page.quiz.intro || '用你自己的话写出思路，提交后 AI 会逐题讲清对错。')}</div>
      </div>
      ${items
        .map(
          (it, idx) => `
        <div class="quiz-item" data-block-id="q_${idx}" data-anchor-scope="true">
          <div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap">
            <span class="tier-badge ${it.tier === 'devil' ? 'devil' : ''}">Q${idx + 1} · ${tierLabels[it.tier] || it.tier}</span>
            ${it.isDemo ? '<span class="tier-badge demo">演示题（不计入错题本）</span>' : ''}
          </div>
          <div style="font-size:14px;font-weight:600;white-space:pre-wrap" data-selectable="true">${fmtRich(it.prompt)}</div>
          ${it.hint ? `<details style="font-size:12px;color:var(--ol-muted)"><summary style="cursor:pointer">💡 看 1 句思路提示</summary><div style="margin-top:4px;white-space:pre-wrap">${fmtRich(it.hint)}</div></details>` : ''}
          <textarea class="textarea-box quiz-answer-input" data-quiz-idx="${idx}" placeholder="用你自己的话写出思路（草稿自动保留）…">${esc(savedQuizDraft[idx] || '')}</textarea>
        </div>`
        )
        .join('')}
      <div style="display:flex;justify-content:flex-end">
        <button id="btn-submit-quiz" class="primary-btn">📨 提交作答，让 AI 批改</button>
      </div>
    `;
  } else if (page.kind === 'defense' && page.defense) {
    const df = page.defense;
    const savedDefenseDraft = state.drafts.defense[page.id] || '';
    const defenseDiagram = page.svg
      ? `<details class="whitebox-box" open><summary><span>🖼️ 配套图解</span></summary><div id="wb-svg-stage" class="svg-stage" style="margin-top:10px" data-selectable="true">${prefixLocalSvg(page.svg, 'wb')}</div></details>`
      : '';
    mainCanvas = `
      <div class="quiz-item" style="border-left:4px solid var(--ol-danger)" data-block-id="def_main" data-anchor-scope="true">
        <span class="tier-badge devil">🛡️ 模拟答辩 · 第 ${df.round || 1} 轮</span>
        <div style="font-size:15px;font-weight:700;white-space:pre-wrap" data-selectable="true">${fmtRich(df.committeeQuestion)}</div>
        ${df.whyAsked ? `<div style="font-size:12.5px;color:var(--ol-muted);white-space:pre-wrap">🎯 考察点：${fmtRich(df.whyAsked)}</div>` : ''}
        <textarea id="defense-answer-input" class="textarea-box" placeholder="先按你的理解写 30 秒口语回答（草稿自动保留）…">${esc(savedDefenseDraft)}</textarea>
        <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap">
          <button id="btn-submit-defense" class="primary-btn">🎤 提交回答接受评委追问</button>
        </div>
        ${
          df.standard30sScript
            ? `<details style="margin-top:6px"><summary style="cursor:pointer;font-size:12.5px;font-weight:600;color:var(--ol-accent)">查看 30 秒高分参考话术</summary>
                <div style="margin-top:6px;padding:10px;border-radius:8px;background:var(--ol-surface);font-size:13px;white-space:pre-wrap">${fmtRich(df.standard30sScript)}</div>
                ${df.scorePoints?.length ? `<div style="margin-top:6px;font-size:12px;color:var(--ol-muted)">采分点：${df.scorePoints.map(esc).join(' · ')}</div>` : ''}
              </details>`
            : ''
        }
      </div>
      ${defenseDiagram}
      ${renderWhiteboxSection(page)}
    `;
  }

  const savedRetellDraft = state.drafts.retell[page.id] || '';
  const retellDrawer = state.retellOpen
    ? `
      <div class="card-box" style="border-color:var(--ol-accent)">
        <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:6px">
          <strong>🎤 用你自己的话复述一遍（AI 会画出对比图帮你查漏）</strong>
          <button id="btn-close-retell" class="icon-btn" style="height:24px">收起</button>
        </div>
        <textarea id="retell-input" class="textarea-box" placeholder="别背书！随便用几句话讲清“有哪几样东西、怎么连、为什么会这样”…">${esc(savedRetellDraft)}</textarea>
        <div style="display:flex;justify-content:flex-end;margin-top:8px">
          <button id="btn-send-retell" class="primary-btn">🔁 生成对比图查漏</button>
        </div>
      </div>`
    : '';

  return `
    ${renderWarmupBanner()}
    ${renderBreadcrumb(page)}
    <div class="page-head">
      <div style="min-width:0;flex:1">
        <h2 class="page-title">${KIND_ICONS[page.kind] || ''} ${esc(page.title)}</h2>
        ${page.summary ? `<p class="page-summary" data-selectable="true" data-block-id="page_summary" data-anchor-scope="true" style="white-space:pre-wrap">${fmtRich(page.summary)}</p>` : ''}
      </div>
      ${
        notes.length > 0
          ? `<div class="page-actions">
              <button id="btn-toggle-notes" class="notes-badge-btn ${state.notesOpen ? 'active' : ''}" title="点击查看本页旁白小卡片">💬 本页旁白 <span class="badge-num">${notes.length}</span></button>
            </div>`
          : ''
      }
    </div>
    ${mainCanvas}
    ${retellDrawer}
    ${renderGateBar(page)}
  `;
}

function isAiRhetoricalPrompt(text) {
  const s = String(text || '').trim();
  if (!s) return true;
  // Filter historical AI-fabricated rhetorical follow-up lines mistakenly saved into `question`
  return /^(现在顺了吗|看懂区别了吗|明白了吗|想一想|你觉得呢|是不是一模一样)/.test(s);
}

function renderNotesFloatCard(page) {
  const notes = page?.marginNotes || [];
  const show = state.view === 'learn' && state.notesOpen && Boolean(page) && notes.length > 0;
  if (!show) return '<aside id="notes-float-card" class="notes-float-card hidden"></aside>';

  const idx = Math.max(0, Math.min(notes.length - 1, state.activeNoteIdx || 0));
  const cur = notes[idx];
  const tabsHtml =
    notes.length > 1
      ? `<div class="notes-tab-row">${notes
          .map((n, i) => {
            const fullLabel = n.term || n.anchorText || `旁白${i + 1}`;
            return `<button class="note-tab-pill ${i === idx ? 'active' : ''}" data-note-tab="${i}" title="${esc(fullLabel)}">${esc(fullLabel)}</button>`;
          })
          .join('')}</div>`
      : '';

  const realUserQuestion = !isAiRhetoricalPrompt(cur.question) ? normalizeNewlines(cur.question).trim() : '';

  return `
    <aside id="notes-float-card" class="notes-float-card" aria-label="旁白速解小卡片">
      <div class="notes-float-head">
        <span class="margin-anchor">💬 ${esc(cur.term || cur.anchorText)}</span>
        <button id="btn-close-notes" class="icon-btn" style="height:24px;padding:0 7px">✕</button>
      </div>
      ${tabsHtml}
      <div class="notes-float-body" data-note-id="${esc(cur.id)}">
        ${realUserQuestion ? `<div style="font-size:12px;color:var(--ol-muted);background:var(--ol-surface);padding:6px 9px;border-radius:7px;white-space:pre-wrap">你的追问：${esc(realUserQuestion)}</div>` : ''}
        <div class="margin-body" data-selectable="true">${fmtRich(cur.explanation)}</div>
        ${cur.miniSvg ? `<div class="margin-svg">${prefixLocalSvg(cur.miniSvg, `mn_${cur.id}`)}</div>` : ''}
      </div>
      <div class="notes-float-foot">
        <span style="font-size:11.5px;color:var(--ol-muted)">还没彻底顺？</span>
        <button class="secondary-btn" style="padding:4px 10px;font-size:12px" data-deepdive-note="${esc(cur.id)}" data-deepdive-term="${esc(cur.term || cur.anchorText)}">🔎 追根深挖这颗概念</button>
      </div>
    </aside>
  `;
}

function renderQuoteDock() {
  if (state.view !== 'learn' || !state.quotes.length) {
    return '<div id="quote-dock" class="quote-dock hidden"></div>';
  }
  return `
    <div id="quote-dock" class="quote-dock" aria-label="划词引用追问条">
      <div style="display:flex;align-items:center;justify-content:space-between;gap:8px">
        <span style="font-size:12px;font-weight:700;color:var(--ol-accent)">📎 已引用 ${state.quotes.length} 处（可继续划选添加）</span>
        <button id="btn-clear-quotes" class="flash-subtle-link">清空</button>
      </div>
      <div class="quote-chips">
        ${state.quotes
          .map(
            (q, i) => `
          <span class="quote-chip" title="${esc(q.text)}">
            <span class="quote-chip-txt">“${esc(q.text.length > 22 ? `${q.text.slice(0, 20)}…` : q.text)}”</span>
            <button class="quote-chip-del" data-remove-quote="${i}" aria-label="移除引用">✕</button>
          </span>`
          )
          .join('')}
      </div>
      <div class="quote-input-row">
        <input id="quote-question-input" type="text" placeholder="可选：补充一句你想问什么（留空则逐条贴旁白速解）" value="${esc(state.quoteQuestion)}" />
        <button id="btn-send-quotes" class="primary-btn">💬 发送追问</button>
      </div>
    </div>
  `;
}

function renderMindmapLeafCard() {
  const ws = state.workspace;
  const subj = ws?.subject;
  if (!state.mindmapLeafTopic || !subj) return '<div id="mm-leaf-card" class="mm-leaf-card hidden"></div>';
  const topic = (subj.topics || []).find((t) => t.topic === state.mindmapLeafTopic);
  if (!topic) return '<div id="mm-leaf-card" class="mm-leaf-card hidden"></div>';
  const pathTrail = (Array.isArray(topic.path) && topic.path.length ? topic.path : [topic.module]).join(' › ');
  const linkedId = [...(topic.pageIds || []), ...(topic.evidence || []).map((e) => e.pageId)].filter(Boolean).pop() || '';
  const noteCard = (ws.detailNotes || []).find((n) => n.file === topic.noteFile || n.topic === topic.topic);
  return `
    <div id="mm-leaf-card" class="mm-leaf-card">
      <div style="display:flex;justify-content:space-between;align-items:flex-start;gap:8px">
        <div style="min-width:0">
          <div style="font-size:11px;color:var(--ol-muted)">${esc(pathTrail)}</div>
          <div style="font-size:14px;font-weight:750;margin-top:2px">${esc(topic.topic)}</div>
        </div>
        <button id="btn-close-mm-leaf" class="icon-btn" style="height:22px;padding:0 6px">✕</button>
      </div>
      <div style="font-size:12px;color:var(--ol-muted)">熟练度：${topic.level}/5（${LEVEL_LABELS[topic.level] || ''}）${topic.pendingVerification ? ' · 待补微输出' : ''}</div>
      ${topic.notes ? `<div style="font-size:12.5px;line-height:1.55;max-height:80px;overflow-y:auto">${esc(topic.notes)}</div>` : ''}
      <div style="display:flex;gap:6px;flex-wrap:wrap">
        <button class="primary-btn" style="font-size:12px;padding:5px 10px" data-mm-learn-topic="${esc(topic.topic)}">🚀 马上学</button>
        ${linkedId ? `<button class="secondary-btn" style="font-size:12px;padding:5px 10px" data-jump-page="${esc(linkedId)}">📖 回看课程</button>` : ''}
        ${noteCard ? `<button class="secondary-btn" style="font-size:12px;padding:5px 10px" data-open-note-slug="${esc(noteCard.slug)}">📄 看要点</button>` : ''}
        <button class="secondary-btn" style="font-size:12px;padding:5px 10px" data-mm-goto-outline="${esc(topic.topic)}">🧭 在大纲看</button>
      </div>
    </div>
  `;
}

function positionMindmapLeafCard() {
  const card = document.getElementById('mm-leaf-card');
  if (!card || card.classList.contains('hidden') || !state.mindmapLeafTopic || !mindmapCanvasHandle) return;
  const host = card.parentElement;
  if (!host) return;
  const nodeRect = mindmapCanvasHandle.getTopicRect?.(state.mindmapLeafTopic);
  const hostW = host.clientWidth || 640;
  const hostH = host.clientHeight || 420;
  const cardW = card.offsetWidth || 300;
  const cardH = card.offsetHeight || 168;
  const margin = 12;

  if (!nodeRect) {
    card.style.left = `${Math.max(margin, hostW - cardW - margin)}px`;
    card.style.top = `${Math.max(margin, hostH - cardH - margin)}px`;
    return;
  }

  // Prefer right of clicked node -> else left -> else centered below/above, clamped strictly inside stage
  let left = nodeRect.right + 12;
  if (left + cardW + margin > hostW) {
    left = nodeRect.left - cardW - 12;
  }
  if (left < margin) {
    left = Math.max(margin, Math.min(hostW - cardW - margin, nodeRect.cx - cardW / 2));
  }
  let top = nodeRect.top - 8;
  if (top + cardH + margin > hostH) {
    top = hostH - cardH - margin;
  }
  top = Math.max(margin, top);

  card.style.left = `${Math.round(left)}px`;
  card.style.top = `${Math.round(top)}px`;
}

function renderMindmapFullscreenOverlay() {
  if (!state.mindmapFullscreen || state.view !== 'map' || state.mapSub !== 'summary') return '';
  return `
    <div id="mm-fullscreen-overlay" class="mm-fullscreen-overlay">
      <div class="mm-fs-toolbar">
        <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap">
          <strong style="font-size:14px">🌳 ${esc(state.workspace?.subject?.title || '思维导图')}</strong>
          <input id="mm-search-input-fs" class="mm-search-input" placeholder="🔍 搜节点并定位…" value="${esc(state.mindmapSearch)}" />
          <button class="icon-btn ${state.summaryScope === 'all' ? 'active' : ''}" data-summary-scope="all">全部内容</button>
          <button class="icon-btn ${state.summaryScope === 'today' ? 'active' : ''}" data-summary-scope="today">今天学的</button>
        </div>
        <div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap">
          <button class="icon-btn" data-mm-act="zoom-out" title="缩小">−</button>
          <span class="icon-btn" id="mm-zoom-label-fs" style="cursor:default">${state.mindmapZoomPercent}%</span>
          <button class="icon-btn" data-mm-act="zoom-in" title="放大">+</button>
          <button class="icon-btn" data-mm-act="fit" title="居中适配全图">居中适配</button>
          <button class="icon-btn" data-mm-act="depth-2">展开到2级</button>
          <button class="icon-btn" data-mm-act="expand-all">全部展开</button>
          <button class="primary-btn" id="btn-exit-mm-fullscreen">✕ 退出全屏</button>
        </div>
      </div>
      <div id="mm-fs-stage" class="mm-fs-stage">
        <div id="mm-canvas-mount-fs" style="width:100%;height:100%"></div>
        ${renderMindmapLeafCard()}
      </div>
    </div>
  `;
}

function renderMapView() {
  const ws = state.workspace;
  const subj = ws?.subject;
  if (!subj) {
    return `<div class="empty-hero"><h3>尚无科目图谱</h3><p>开始第一课后，多级知识大纲与思维导图会自动在这里生成。</p></div>`;
  }

  const subBar = `
    <div style="display:flex;align-items:center;justify-content:space-between;flex-wrap:wrap;gap:8px">
      <div class="sub-switch">
        <button class="sub-tab ${state.mapSub === 'graph' ? 'active' : ''}" data-map-sub="graph">🧭 知识大纲</button>
        <button class="sub-tab ${state.mapSub === 'summary' ? 'active' : ''}" data-map-sub="summary">🌳 思维导图</button>
      </div>
      ${
        state.mapSub === 'summary'
          ? `<div style="display:flex;gap:5px;flex-wrap:wrap;align-items:center">
              <input id="mm-search-input-inline" class="mm-search-input" placeholder="🔍 搜节点并定位…" value="${esc(state.mindmapSearch)}" />
              <button class="icon-btn ${state.summaryScope === 'all' ? 'active' : ''}" data-summary-scope="all">全部内容</button>
              <button class="icon-btn ${state.summaryScope === 'today' ? 'active' : ''}" data-summary-scope="today">今天学的</button>
              <button class="icon-btn" data-mm-act="zoom-out" title="缩小">−</button>
              <span class="icon-btn" id="mm-zoom-label-inline" style="cursor:default">${state.mindmapZoomPercent}%</span>
              <button class="icon-btn" data-mm-act="zoom-in" title="放大">+</button>
              <button class="icon-btn" data-mm-act="fit" title="居中适配全图">居中适配</button>
              <button class="icon-btn" data-mm-act="depth-2">展开到2级</button>
              <button class="icon-btn" data-mm-act="expand-all">全部展开</button>
              <button id="btn-zoom-summary" class="icon-btn">⛶ 全屏看</button>
            </div>`
          : `<button id="btn-expand-all-outline" class="icon-btn">展开/收起全部</button>`
      }
    </div>
  `;

  if (state.mapSub === 'summary') {
    return `
      ${subBar}
      <div class="card-box" style="padding:10px">
        ${
          state.summarySvg
            ? `<div id="mindmap-stage" class="mindmap-stage">
                 <div id="mm-canvas-mount-inline" style="width:100%;height:100%"></div>
                 ${state.mindmapFullscreen ? '' : renderMindmapLeafCard()}
               </div>
               <div style="margin-top:6px;font-size:11.5px;color:var(--ol-muted)">原生矢量画布（放大不模糊）· 左键拖拽 · 滚轮围绕鼠标缩放 · 双击空白居中 · 点分支折叠/展开 · 点节点在身旁看详情</div>`
            : '<div style="padding:28px;text-align:center;color:var(--ol-muted)">正在生成多级思维导图…</div>'
        }
      </div>
    `;
  }

  const topics = subj.topics || [];
  const selected = topics.find((t) => t.topic === state.selectedTopic) || topics[0] || null;
  const treeRoot = buildOutlineTree(subj);

  const rows = [];
  const walkTree = (nodes) => {
    for (const node of nodes) {
      const indent = 8 + Math.max(0, node.depth - 1) * 18;
      if (node.kind === 'branch') {
        const isSkeleton = node.totalTopics === 0;
        const isCollapsed = state.collapsedOutlineIds.has(node.id);
        const chev = node.children.length ? (isCollapsed ? '▸' : '▾') : '·';
        rows.push(`
          <button class="outline-row branch-row ${isSkeleton ? 'skeleton-row' : ''}" data-toggle-outline="${esc(node.id)}" style="padding-left:${indent}px">
            <span class="outline-left">
              <span style="width:12px;text-align:center;color:var(--ol-muted)">${chev}</span>
              <span class="outline-title">${esc(node.label)}</span>
            </span>
            <span class="outline-meta">${isSkeleton ? '待开启' : `${node.masteredCount}/${node.totalTopics} 讲得清`}</span>
          </button>
        `);
        if (!isCollapsed && node.children.length) walkTree(node.children);
      } else if (node.topic) {
        const t = node.topic;
        rows.push(`
          <button class="outline-row leaf-row ${selected?.topic === t.topic ? 'selected' : ''}" data-select-topic="${esc(t.topic)}" style="padding-left:${indent}px">
            <span class="outline-left">
              <span class="lvl-dot lvl-${t.level}"></span>
              <span class="outline-title">${esc(t.topic)}</span>
            </span>
            <span class="outline-meta">${t.level}/5 ${LEVEL_LABELS[t.level] || ''}</span>
          </button>
        `);
      }
    }
  };
  walkTree(treeRoot.children);

  let drawerHtml = '<div class="audit-drawer"><div style="color:var(--ol-muted)">点左侧任意知识点，查看核心要点或开始学习。</div></div>';
  if (selected) {
    const noteCard = (ws.detailNotes || []).find((n) => n.file === selected.noteFile || n.topic === selected.topic);
    const pathTrail = (Array.isArray(selected.path) && selected.path.length ? selected.path : [selected.module]).join(' › ');
    // Deduplicate linked lesson page IDs cleanly (at most 2 buttons, zero noisy log wall!)
    const linkedPageIds = [];
    for (const pid of [...(selected.pageIds || []), ...(selected.evidence || []).map((e) => e.pageId)]) {
      if (pid && !linkedPageIds.includes(pid)) linkedPageIds.push(pid);
    }
    const linkedPages = linkedPageIds
      .slice(-2)
      .map((pid) => {
        const meta = (ws.pages || []).find((p) => p.id === pid);
        return { id: pid, title: meta?.title || '相关课程' };
      });

    drawerHtml = `
      <aside class="audit-drawer">
        <div>
          <div style="font-size:11.5px;color:var(--ol-muted)">${esc(pathTrail)}</div>
          <h3 style="margin:4px 0 6px;font-size:15.5px">${esc(selected.topic)}</h3>
          <div style="font-size:12.5px;color:var(--ol-muted);line-height:1.55">${esc(selected.notes || '暂未开始学习')}</div>
        </div>

        <div>
          <div style="font-size:11.5px;font-weight:700;margin-bottom:5px">熟练度（${selected.level}/5 · ${LEVEL_LABELS[selected.level]}）</div>
          <div class="lvl-picker">
            ${[0, 1, 2, 3, 4, 5]
              .map(
                (lv) => `<button class="lvl-btn ${selected.level === lv ? 'active' : ''}" data-audit-level="${lv}" data-audit-topic="${esc(selected.topic)}" title="${LEVEL_LABELS[lv]}">${lv}</button>`
              )
              .join('')}
          </div>
        </div>

        <button id="btn-drill-from-node" class="primary-btn" data-topic="${esc(selected.topic)}">🚀 马上开始学这一节</button>

        ${
          linkedPages.length
            ? `<div style="display:flex;flex-direction:column;gap:5px">
                <div style="font-size:11.5px;font-weight:700;color:var(--ol-muted)">回看课程</div>
                ${linkedPages
                  .map(
                    (lp) =>
                      `<button class="secondary-btn" style="text-align:left;font-size:12px;padding:5px 9px" data-jump-page="${esc(lp.id)}">📖 ${esc(lp.title)} ↗</button>`
                  )
                  .join('')}
              </div>`
            : ''
        }

        ${noteCard ? `<button id="btn-view-detail-note" class="secondary-btn" data-note-slug="${esc(noteCard.slug)}">📄 查看要点笔记</button>` : ''}
      </aside>
    `;
  }

  return `
    ${subBar}
    <div class="graph-layout">
      <div class="outline-tree">${rows.join('') || '<div class="empty-hero">暂无知识点</div>'}</div>
      ${drawerHtml}
    </div>
  `;
}

function renderCardBankList(cards, { kind, today }) {
  if (!cards.length) {
    return `
      <div class="empty-hero">
        <h3>${kind === 'mistake' ? '当前没有收录任何错题' : '暂无复习闪卡'}</h3>
        <p>${kind === 'mistake' ? '只有在微输出通关、复述或追问中真实答错时才会收录到这里。' : '每学完一个新知识点，系统会自动沉淀 1–2 张问答复习卡在这里。'}</p>
      </div>
    `;
  }
  return `
    <div style="font-size:12px;color:var(--ol-muted)">清单浏览模式：仅用于查看全部题库与复习状态，不会重复打分；想重练某题可点卡片上的「重新自测」。</div>
    <div class="card-bank-list">
      ${cards
        .map((c) => {
          const isDue = !c.nextReviewAt || c.nextReviewAt <= today;
          const reviewedToday = c.lastReviewedAt === today;
          let pillClass = 'scheduled';
          let pillText = c.nextReviewAt ? `下次复习 ${c.nextReviewAt}` : '已排期';
          if (reviewedToday && !isDue) {
            pillClass = 'done';
            pillText = `✓ 今日已刷 · 下次 ${c.nextReviewAt}`;
          } else if (isDue) {
            pillClass = 'due';
            pillText = '待复习';
          }
          const expanded = state.expandedBankIds.has(c.id);
          const frontTxt = kind === 'mistake' ? c.question || c.gap : c.front;
          const backTxt = kind === 'mistake' ? c.fix : c.back;
          return `
            <div class="card-bank-item">
              <div class="card-bank-head">
                <span class="tier-badge ${kind === 'mistake' ? 'devil' : ''}">${esc(c.topic)}</span>
                <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap">
                  <span class="card-status-pill ${pillClass}">${esc(pillText)}</span>
                  <button class="flash-subtle-link" data-retest-card-id="${esc(c.id)}">重新自测</button>
                </div>
              </div>
              <div style="font-size:14px;font-weight:650;line-height:1.65;cursor:pointer" data-toggle-bank-id="${esc(c.id)}">${fmtRich(frontTxt)}</div>
              ${
                expanded
                  ? `<div class="card-bank-answer">${kind === 'mistake' && c.question ? `<div style="font-size:12px;color:var(--ol-danger);margin-bottom:6px">上次错因：${fmtRich(c.gap)}</div>` : ''}${fmtRich(backTxt)}${c.source ? `<div style="margin-top:6px;font-size:11.5px;color:var(--ol-muted)">出处：${esc(c.source)}</div>` : ''}</div>`
                  : `<div style="font-size:11.5px;color:var(--ol-muted);cursor:pointer" data-toggle-bank-id="${esc(c.id)}">点击展开参考答案 ▾</div>`
              }
            </div>
          `;
        })
        .join('')}
    </div>
  `;
}

function renderReviewView() {
  const ws = state.workspace;
  const subj = ws?.subject;
  if (!subj) {
    return `<div class="empty-hero"><h3>尚无复习资料</h3><p>学完第一课后，复习闪卡和错题闪卡会自动汇总在这里（本地离线使用，不耗额度）。</p></div>`;
  }

  // Keep Review strictly focused on 2 pure active-recall tabs (+ discreet export button)
  if (state.reviewSub !== 'review_cards' && state.reviewSub !== 'mistake_cards') {
    state.reviewSub = 'review_cards';
  }

  const subBar = `
    <div class="review-head-bar">
      <div class="sub-switch">
        <button class="sub-tab ${state.reviewSub === 'review_cards' ? 'active' : ''}" data-review-sub="review_cards">🔁 复习闪卡</button>
        <button class="sub-tab ${state.reviewSub === 'mistake_cards' ? 'active' : ''}" data-review-sub="mistake_cards">❌ 错题闪卡</button>
      </div>
      <button id="btn-open-export-modal" class="export-mini-btn" title="导出可打印的离线复习讲义">↓ 导出讲义</button>
    </div>
  `;

  const warmupPack = ws?.warmupPack || { dailyGoal: 3, reviewedToday: 0, dailyCompleted: false };
  const dailyBarHtml = `<div class="daily-progress-bar ${warmupPack.dailyCompleted ? 'done' : ''}">
    <span>${
      warmupPack.dailyCompleted
        ? `🎉 今日轻刷已达标（已刷 ${warmupPack.reviewedToday} 张）— 可以体面收工，也可以点清单查看全部题库`
        : `⚡ 今日轻刷小目标：已完成 ${warmupPack.reviewedToday} / ${warmupPack.dailyGoal} 张（约 1 分钟，不堆焦虑）`
    }</span>
  </div>`;

  if (state.reviewSub === 'review_cards') {
    const allCards = sortByMemoryUrgency(subj.flashcards || [], ws.today);
    const dueCards = allCards.filter((c) => !c.nextReviewAt || c.nextReviewAt <= ws.today);
    const retestCard = state.retestCardId ? allCards.find((c) => c.id === state.retestCardId) : null;

    const filterRow = `
      <div style="display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:8px">
        <div class="sub-switch">
          <button class="sub-tab ${state.flashFilter === 'due' && !retestCard ? 'active' : ''}" data-flash-filter="due">今日待刷 (${dueCards.length})</button>
          <button class="sub-tab ${state.flashFilter === 'all' && !retestCard ? 'active' : ''}" data-flash-filter="all">全部题库 (${allCards.length})</button>
        </div>
        ${
          retestCard
            ? `<button id="btn-exit-retest" class="icon-btn">← 返回题库清单</button>`
            : state.flashFilter === 'due' && dueCards.length > 1
              ? `<div style="display:flex;gap:6px"><button id="btn-flash-prev" class="icon-btn">← 上一张</button><button id="btn-flash-next" class="icon-btn">下一张 →</button></div>`
              : ''
        }
      </div>
    `;

    if (state.flashFilter === 'all' && !retestCard) {
      return `${subBar}${dailyBarHtml}${filterRow}${renderCardBankList(allCards, { kind: 'flashcard', today: ws.today })}`;
    }

    const practiceList = retestCard ? [retestCard] : dueCards;
    if (!practiceList.length) {
      return `
        ${subBar}
        ${dailyBarHtml}
        ${filterRow}
        <div class="empty-hero">
          <h3>${allCards.length ? '🎉 今天该复习的闪卡已全部刷完！' : '暂无复习闪卡'}</h3>
          <p>${allCards.length ? `其余 ${allCards.length} 张已按遗忘曲线排在之后日期，可切「全部题库」浏览状态或指定重测。` : '每学完一个新知识点，系统会自动沉淀 1–2 张问答复习卡在这里。'}</p>
        </div>
      `;
    }

    const idx = ((state.flashIdx % practiceList.length) + practiceList.length) % practiceList.length;
    const card = practiceList[idx];
    return `
      ${subBar}
      ${dailyBarHtml}
      ${filterRow}
      <div style="font-size:12.5px;color:var(--ol-muted)">${retestCard ? '单卡自测模式 · 完成后自动返回题库清单' : '按遗忘曲线优先抽出最濒临遗忘的卡片（老熟卡忘了也只会温和回退，绝不重头惩罚）'}</div>
      <div id="flashcard-box" class="flashcard ${state.flashFlipped ? 'flipped' : ''}">
        <div>
          <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:10px;gap:8px;flex-wrap:wrap">
            <span class="tier-badge">${esc(card.topic)}</span>
            <span style="font-size:11.5px;color:var(--ol-muted)">${state.flashFlipped ? '背面 · 答案' : '正面 · 提问'}</span>
          </div>
          <div style="font-size:15px;line-height:1.75;white-space:pre-wrap;font-weight:${state.flashFlipped ? '400' : '650'}">${fmtRich(state.flashFlipped ? card.back : card.front)}</div>
          ${state.flashFlipped && card.source ? `<div style="margin-top:10px;font-size:11.5px;color:var(--ol-muted)">出处：${esc(card.source)}</div>` : ''}
        </div>
        <div style="font-size:12px;color:var(--ol-muted);text-align:right">
          ${state.flashFlipped ? '点击可翻回正面' : '先自己想想答案，再点卡片翻面 →'}
        </div>
      </div>
      <div style="display:flex;justify-content:center;gap:12px;flex-wrap:wrap">
        <button class="secondary-btn" style="min-width:128px" data-review-card-outcome="again" data-card-id="${esc(card.id)}">🔴 没记住</button>
        <button class="primary-btn" style="min-width:128px" data-review-card-outcome="good" data-card-id="${esc(card.id)}">🟢 记住了</button>
      </div>
    `;
  }

  // Mistake cards tab (strictly separates due active recall vs browse bank)
  const allOpen = sortByMemoryUrgency(
    (subj.mistakes || []).filter((m) => !m.isDemo && m.status === 'open'),
    ws.today
  );
  const dueOpen = allOpen.filter((m) => !m.nextReviewAt || m.nextReviewAt <= ws.today);
  const retestMistake = state.retestCardId ? allOpen.find((m) => m.id === state.retestCardId) : null;

  const filterRow = `
    <div style="display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:8px">
      <div class="sub-switch">
        <button class="sub-tab ${state.flashFilter === 'due' && !retestMistake ? 'active' : ''}" data-flash-filter="due">今日待攻克 (${dueOpen.length})</button>
        <button class="sub-tab ${state.flashFilter === 'all' && !retestMistake ? 'active' : ''}" data-flash-filter="all">全部错题 (${allOpen.length})</button>
      </div>
      ${
        retestMistake
          ? `<button id="btn-exit-retest" class="icon-btn">← 返回错题清单</button>`
          : state.flashFilter === 'due' && dueOpen.length > 1
            ? `<div style="display:flex;gap:6px"><button id="btn-flash-prev" class="icon-btn">← 上一张</button><button id="btn-flash-next" class="icon-btn">下一张 →</button></div>`
            : ''
      }
    </div>
  `;

  if (state.flashFilter === 'all' && !retestMistake) {
    return `${subBar}${dailyBarHtml}${filterRow}${renderCardBankList(allOpen, { kind: 'mistake', today: ws.today })}`;
  }

  const practiceList = retestMistake ? [retestMistake] : dueOpen;
  if (!practiceList.length) {
    return `
      ${subBar}
      ${dailyBarHtml}
      ${filterRow}
      <div class="empty-hero">
        <h3>${allOpen.length ? '🎉 今天该复习的错题已全部刷完！' : '🎉 当前没有待攻克的错题！'}</h3>
        <p>${allOpen.length ? `其余 ${allOpen.length} 道错题排在后续日期，可切「全部错题」查看清单或重新自测。` : '只有在微输出通关、做题、复述或追问里真正答错时才会收录到这里。'}</p>
      </div>
    `;
  }

  const idx = ((state.flashIdx % practiceList.length) + practiceList.length) % practiceList.length;
  const card = practiceList[idx];
  const frontText = card.question || card.gap;
  const backHtml = card.question
    ? `<div style="font-size:12.5px;color:var(--ol-danger);margin-bottom:8px;white-space:pre-wrap">上次踩坑：${fmtRich(card.gap)}</div><div style="font-size:14.5px;line-height:1.75;white-space:pre-wrap">${fmtRich(card.fix)}</div>`
    : `<div style="font-size:14.5px;line-height:1.75;white-space:pre-wrap">${fmtRich(card.fix)}</div>`;

  return `
    ${subBar}
    ${dailyBarHtml}
    ${filterRow}
    <div style="font-size:12.5px;color:var(--ol-muted)">第 ${idx + 1} / ${practiceList.length} 题 · 点击卡片翻面看正确答法</div>
    <div id="flashcard-box" class="flashcard ${state.flashFlipped ? 'flipped' : ''}">
      <div>
        <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:10px;gap:8px;flex-wrap:wrap">
          <span class="tier-badge ${state.flashFlipped ? '' : 'devil'}">${esc(card.topic)}</span>
          <button class="flash-subtle-link" data-flash-outcome="resolved" data-mistake-id="${esc(card.id)}" title="不再出现在错题本中">移出错题本</button>
        </div>
        ${
          state.flashFlipped
            ? backHtml
            : `<div style="font-size:15px;line-height:1.75;font-weight:650;white-space:pre-wrap">${fmtRich(frontText)}</div>`
        }
      </div>
      <div style="font-size:12px;color:var(--ol-muted);text-align:right">
        ${state.flashFlipped ? '点击可翻回题目' : '先自己作答，再点卡片翻面 →'}
      </div>
    </div>
    <div style="display:flex;justify-content:center;gap:12px;flex-wrap:wrap">
      <button class="secondary-btn" style="min-width:128px" data-flash-outcome="again" data-mistake-id="${esc(card.id)}">🔴 还是不会</button>
      <button class="primary-btn" style="min-width:128px" data-flash-outcome="good" data-mistake-id="${esc(card.id)}">🟢 搞定了</button>
    </div>
  `;
}

function renderPopoverHtml() {
  const p = state.popover;
  if (!p) return '';
  return `
    <div class="pop-actions">
      <button id="btn-pop-margin" class="pop-btn pop-btn-primary" title="不离开当前页，立刻原地贴旁白小卡片">💬 旁白速解</button>
      <button id="btn-pop-expand" class="pop-btn pop-btn-secondary" title="围绕这一颗概念单开一节完整深挖课">🔎 追根深挖</button>
      <button id="btn-pop-quote" class="pop-btn pop-btn-secondary" title="加入底部引用栏，可连续引用多个词再补充你的问题一起发">📎 引用</button>
    </div>
  `;
}

function clearSelectedPillMarks() {
  document.querySelectorAll('.term-pill.pill-selected').forEach((el) => el.classList.remove('pill-selected'));
}

function closePopover({ clearSelection = false } = {}) {
  if (!state.popover) return;
  state.popover = null;
  clearSelectedPillMarks();
  if (clearSelection) {
    try {
      window.getSelection()?.removeAllRanges();
    } catch {}
  }
  syncPopoverDom();
}

/**
 * Updates ONLY the floating bubble inside .stage-inner without touching root.innerHTML!
 * Guarantees: zero scroll jump, preserved native text selection highlight, natural scroll anchoring.
 */
function syncPopoverDom() {
  const popEl = document.getElementById('float-popover');
  if (!popEl) return;
  const p = state.popover;
  if (!p || state.view !== 'learn') {
    popEl.classList.add('hidden');
    popEl.innerHTML = '';
    return;
  }

  popEl.innerHTML = renderPopoverHtml();
  popEl.classList.remove('hidden');

  const stageInner = popEl.parentElement;
  const mainStage = document.querySelector('.main-stage');
  if (stageInner && mainStage) {
    const popW = popEl.offsetWidth || 240;
    const popH = popEl.offsetHeight || 38;
    const stageW = stageInner.clientWidth || 600;
    const left = Math.max(4, Math.min(stageW - popW - 4, p.relCenterX - popW / 2));

    // Prefer right ABOVE the selected text; flip BELOW only when too close to visible top edge
    const stageRect = stageInner.getBoundingClientRect();
    const mainRect = mainStage.getBoundingClientRect();
    const selViewportTop = stageRect.top + p.relTop;
    const fitsAbove = selViewportTop - popH - 10 >= mainRect.top + 6;
    const top = fitsAbove ? Math.max(0, p.relTop - popH - 10) : p.relBottom + 10;

    popEl.style.left = `${Math.round(left)}px`;
    popEl.style.top = `${Math.round(top)}px`;
  }

  // Bind bubble events directly (preventDefault on mousedown keeps native selection intact!)
  const page = state.workspace?.activePage || null;
  const sendFromPopover = async (expand) => {
    if (!state.popover) return;
    const prompt = buildMarginAskPrompt({
      page,
      text: state.popover.text,
      blockId: state.popover.blockId,
      occurrence: state.popover.occurrence,
      question: '',
      expand,
    });
    closePopover({ clearSelection: true });
    await sendToConversation(prompt);
  };

  const btnMargin = document.getElementById('btn-pop-margin');
  const btnExpand = document.getElementById('btn-pop-expand');
  const btnQuote = document.getElementById('btn-pop-quote');

  [btnMargin, btnExpand, btnQuote].forEach((b) => {
    b?.addEventListener('mousedown', (ev) => ev.preventDefault());
  });
  btnMargin?.addEventListener('click', () => sendFromPopover(false));
  btnExpand?.addEventListener('click', () => sendFromPopover(true));
  btnQuote?.addEventListener('click', () => {
    if (!state.popover) return;
    const { text, blockId, occurrence } = state.popover;
    if (!state.quotes.some((q) => q.text === text)) {
      if (state.quotes.length >= 8) {
        showToast('单次最多同时引用 8 处，请先发送后再继续～');
      } else {
        state.quotes.push({ id: `q_${Date.now()}_${state.quotes.length}`, text, blockId, occurrence });
      }
    }
    closePopover({ clearSelection: true });
    render();
    document.getElementById('quote-question-input')?.focus();
  });
}

function renderModal() {
  if (!state.modal) return '<div id="modal-backdrop" class="modal-backdrop hidden"></div>';
  return `
    <div id="modal-backdrop" class="modal-backdrop">
      <div class="modal-card">
        <div style="display:flex;justify-content:space-between;align-items:center">
          <h3 style="margin:0;font-size:16px">${esc(state.modal.title)}</h3>
          <button id="btn-close-modal" class="icon-btn">✕ 关闭</button>
        </div>
        <div>${state.modal.bodyHtml}</div>
      </div>
    </div>
  `;
}

let lastRenderKey = '';

function render() {
  const root = document.getElementById('app');
  if (!root) return;
  const page = state.workspace?.activePage || null;
  const renderKey = `${state.view}:${page?.id || ''}`;
  const prevScroll = renderKey === lastRenderKey ? document.querySelector('.main-stage')?.scrollTop || 0 : 0;
  lastRenderKey = renderKey;

  let mainContent = '';
  if (state.view === 'learn') mainContent = renderLearnBody(page);
  else if (state.view === 'map') mainContent = renderMapView();
  else mainContent = renderReviewView();

  if (mindmapCanvasHandle) {
    mindmapCanvasHandle.destroy();
    mindmapCanvasHandle = null;
  }

  root.innerHTML = `
    ${renderTopbar()}
    <div class="workspace">
      ${renderTreeDrawer()}
      <main class="main-stage">
        <div class="stage-inner">
          ${mainContent}
          ${renderQuoteDock()}
          <div id="float-popover" class="float-popover hidden"></div>
        </div>
      </main>
    </div>
    ${renderNotesFloatCard(page)}
    ${renderMindmapFullscreenOverlay()}
    ${renderModal()}
    <div id="toast" class="toast hidden"></div>
  `;

  if (prevScroll > 0) {
    const ms = document.querySelector('.main-stage');
    if (ms) ms.scrollTop = prevScroll;
  }

  syncSvgStepsInDom();
  if (state.view === 'learn' && page) {
    applyDomAnchorMarks(page);
  }
  if (state.view === 'map' && state.mapSub === 'summary' && state.summarySvg) {
    mountMindmapCanvas();
  }
  bindEvents();
  syncPopoverDom();
}

function mountMindmapCanvas() {
  const mountId = state.mindmapFullscreen ? 'mm-canvas-mount-fs' : 'mm-canvas-mount-inline';
  const host = document.getElementById(mountId);
  if (!host || !state.summarySvg) return;
  const svgMarkup = prefixLocalSvg(state.summarySvg, state.mindmapFullscreen ? 'sum_fs' : 'sum');
  mindmapCanvasHandle = createMindmapCanvas(host, {
    svgMarkup,
    width: state.summaryMeta?.width,
    height: state.summaryMeta?.height,
    initialTransform: state.mindmapTransform,
    onZoomChange(pct) {
      state.mindmapZoomPercent = pct;
      const lbl = document.getElementById(state.mindmapFullscreen ? 'mm-zoom-label-fs' : 'mm-zoom-label-inline');
      if (lbl) lbl.textContent = `${pct}%`;
    },
    onViewportChange() {
      positionMindmapLeafCard();
    },
    onToggleBranch(branchId) {
      if (mindmapCanvasHandle) state.mindmapTransform = mindmapCanvasHandle.getTransform();
      if (state.collapsedMindmapIds.has(branchId)) state.collapsedMindmapIds.delete(branchId);
      else state.collapsedMindmapIds.add(branchId);
      void loadSummaryMapIfNeeded({ preserveViewport: true });
    },
    onSelectTopic(topic) {
      if (mindmapCanvasHandle) state.mindmapTransform = mindmapCanvasHandle.getTransform();
      state.mindmapLeafTopic = topic;
      render();
    },
    onBackgroundClick() {
      if (state.mindmapLeafTopic) {
        if (mindmapCanvasHandle) state.mindmapTransform = mindmapCanvasHandle.getTransform();
        state.mindmapLeafTopic = '';
        render();
      }
    },
  });
  state.mindmapZoomPercent = mindmapCanvasHandle.getZoomPercent();
  if (state.pendingFocusTopic) {
    const target = state.pendingFocusTopic;
    state.pendingFocusTopic = '';
    mindmapCanvasHandle.focusTopic?.(target, { targetScale: 1.15 });
  }
  positionMindmapLeafCard();
}

// ---------- Event Handlers ----------

async function loadSummaryMapIfNeeded({ preserveViewport = false } = {}) {
  const slug = state.workspace?.activeSlug;
  if (!slug) return;
  if (!preserveViewport) {
    state.mindmapTransform = null;
  } else if (mindmapCanvasHandle) {
    state.mindmapTransform = mindmapCanvasHandle.getTransform();
  }
  try {
    const res = await callServer('app_get_summary_map', {
      slug,
      scope: state.summaryScope,
      collapsedIds: [...state.collapsedMindmapIds],
    });
    state.summarySvg = res?.svg || '';
    state.summaryMeta = res;
    render();
  } catch (err) {
    showToast(`生成思维导图失败：${err?.message || err}`, { isError: true });
  }
}

function openReadingInputModal() {
  const html = `
    <div style="display:flex;flex-direction:column;gap:10px">
      <div style="font-size:12.5px;color:var(--ol-muted)">粘贴一段经典原著/文章段落，或直接填本地文件路径（支持 .pdf / .docx / .pptx / .md / 源码目录），发送到对话后会推送到右侧精读区供你随时划词拆解。</div>
      <input id="read-source-title" class="pop-input" style="padding:8px 10px" placeholder="可选：资料名称（如论文标题 / 教材章节 / 代码模块）" />
      <input id="read-source-path" class="pop-input" style="padding:8px 10px" placeholder="方式 A：填本地文件或目录绝对路径（可留空改用下方粘贴）" />
      <textarea id="read-source-text" class="textarea-box" style="min-height:110px" placeholder="方式 B：直接粘贴要精读的原文段落…"></textarea>
      <div style="display:flex;justify-content:flex-end;gap:8px">
        <button id="btn-submit-reading-input" class="primary-btn">📄 推送到右侧精读区</button>
      </div>
    </div>
  `;
  openModal('📄 导入资料进入划词精读', html);
}

function openExportModal() {
  const exp = state.exportResult;
  const html = `
    <div class="export-grid">
      <div class="card-box" style="display:flex;flex-direction:column;gap:8px">
        <h4 style="margin:0;font-size:14px">📑 精简速查版（双栏）</h4>
        <p style="margin:0;font-size:12px;color:var(--ol-muted)">导图 + 错题 + 知识清单 + 笔记要点，适合考前速扫。</p>
        <button class="primary-btn" data-run-export="compact">⚡ 生成精简速查版</button>
      </div>
      <div class="card-box" style="display:flex;flex-direction:column;gap:8px">
        <h4 style="margin:0;font-size:14px">📘 完整图解版（带全图）</h4>
        <p style="margin:0;font-size:12px;color:var(--ol-muted)">单栏舒展排版，附完整课程图解与要点笔记，可 Ctrl+P 存 PDF。</p>
        <button class="primary-btn" data-run-export="spacious">⚡ 生成完整图解版</button>
      </div>
    </div>
    ${
      exp
        ? `<div class="card-box export-result-card" style="display:flex;flex-direction:column;gap:10px;margin-top:10px">
            <div class="export-toolbar" style="display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:8px">
              <div style="font-size:12px">✅ 已保存：<code>${esc(exp.relativePath)}</code>（${Math.round(exp.bytes / 1024)} KB）</div>
              <div style="display:flex;gap:6px;flex-wrap:wrap">
                <button id="btn-open-export-file" class="primary-btn">📂 打开文件去打印 PDF</button>
                <button id="btn-copy-export-path" class="secondary-btn">📋 复制路径</button>
              </div>
            </div>
            <div id="export-preview-box" class="export-preview-box layout-${esc(exp.layout)}">${exp.previewFragment || ''}</div>
          </div>`
        : ''
    }
  `;
  openModal('🖨️ 导出离线讲义', html);
}

function buildMarginAskPrompt({ page, text, blockId, occurrence, question, expand }) {
  const slug = state.workspace?.activeSlug || '';
  const safeTerm = text.length > 26 ? `${text.slice(0, 24)}…` : text;
  const qPart = question
    ? `；学习者亲自输入的追问是：「${question}」（请原样填入 marginNote.question）`
    : '；学习者未输入额外追问，marginNote.question 必须留空 ""，严禁自行编造反问';
  const locPart = blockId ? ` anchorBlockId="${blockId}" anchorOccurrence=${occurrence ?? 0}` : '';
  if (expand) {
    return `[OMNI-EXPAND slug="${slug}" parentPageId="${page?.id || ''}" term="${safeTerm}"] 请暂停当前主线，围绕选段「${text}」专门开一节完整的平实说明书深挖课（严禁比喻与电报缩写，先正文无跳步讲透再配清晰结构图，附 30 秒微输出通关关），调用 open_studio 挂在 parentPageId="${page?.id || ''}" 下并保留顶部面包屑。${qPart}`;
  }
  return `[OMNI-MARGIN slug="${slug}" targetPageId="${page?.id || ''}" anchor="${text}"${locPart}] 请不要打断当前主线，针对选段「${text}」写一张 100–180 字的平实旁白速解小卡片（3–5 句大白话讲透真实机制，遵守零比喻规范，term 控制在 16 字内），调用 open_studio 的 marginNote 挂到 targetPageId="${page?.id || ''}"（原样传回 anchorBlockId 与 anchorOccurrence）。${qPart}`;
}

async function openPageById(slug, pageId, switchToLearn = false) {
  if (!slug || !pageId) return false;
  try {
    const res = await callServer('app_get_page', { slug, pageId });
    if (res?.page) {
      if (switchToLearn) state.view = 'learn';
      state.workspace.activePage = res.page;
      state.step = 1;
      state.showAllSteps = false;
      // NEVER auto-open margin notes when navigating/returning to a page!
      state.notesOpen = false;
      state.activeNoteIdx = 0;
      state.treeOpen = false;
      state.popover = null;
      render();
      return true;
    }
  } catch (err) {
    showToast(`打开页面失败：${err?.message || err}`, { isError: true });
  }
  return false;
}

function bindEvents() {
  const ws = state.workspace;
  const slug = ws?.activeSlug || '';
  const page = ws?.activePage || null;

  // Top 3 views
  document.querySelectorAll('[data-view]').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.view = btn.getAttribute('data-view');
      state.popover = null;
      state.notesOpen = false;
      state.treeOpen = false;
      render();
      if (state.view === 'map' && state.mapSub === 'summary') loadSummaryMapIfNeeded({ preserveViewport: false });
    });
  });

  // Subject switcher (full view-state reset so no stale filters/selection leak across subjects!)
  document.getElementById('subject-select')?.addEventListener('change', async (e) => {
    const nextSlug = e.target.value;
    if (!nextSlug) return;
    resetSubjectViewState();
    await refreshWorkspace({ slug: nextSlug, view: state.view, preserveView: true });
  });

  // Multi-quote dock interactions (supports 1 or multiple quoted selections + optional user question)
  document.querySelectorAll('[data-remove-quote]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const idx = Number(btn.getAttribute('data-remove-quote'));
      if (Number.isInteger(idx)) {
        state.quotes.splice(idx, 1);
        render();
      }
    });
  });
  document.getElementById('btn-clear-quotes')?.addEventListener('click', () => {
    state.quotes = [];
    state.quoteQuestion = '';
    render();
  });
  const quoteInputEl = document.getElementById('quote-question-input');
  const sendBatchQuotes = async () => {
    if (!state.quotes.length) return;
    const question = quoteInputEl?.value?.trim() || state.quoteQuestion.trim();
    const quotesCopy = [...state.quotes];
    let prompt = '';
    if (quotesCopy.length === 1) {
      prompt = buildMarginAskPrompt({
        page,
        text: quotesCopy[0].text,
        blockId: quotesCopy[0].blockId,
        occurrence: quotesCopy[0].occurrence,
        question,
        expand: false,
      });
    } else {
      const itemsText = quotesCopy
        .map(
          (q, i) =>
            `${i + 1}) 「${q.text}」${q.blockId ? ` (anchorBlockId="${q.blockId}" anchorOccurrence=${q.occurrence ?? 0})` : ''}`
        )
        .join('\n');
      const qLine = question
        ? `学习者亲自输入的综合追问：「${question}」（请针对该问题逐条解答并理清这些概念之间的联系，可把用户追问填入对应 marginNote.question）。`
        : '学习者未输入额外追问，请为每一处引用分别挂一张 100–180 字的平实零比喻旁白速解小卡片（marginNote.question 必须留空 ""）。';
      prompt = `[OMNI-MARGIN-BATCH slug="${slug}" targetPageId="${page?.id || ''}"] 请不要打断当前主线，也不要强行合开大杂烩深挖课。针对本页我引用的以下 ${quotesCopy.length} 处内容，在 targetPageId="${page?.id || ''}" 上分别贴出清晰独立的平实旁白速解小卡片：\n${itemsText}\n\n${qLine}`;
    }
    state.quotes = [];
    state.quoteQuestion = '';
    render();
    await sendToConversation(prompt);
  };
  quoteInputEl?.addEventListener('input', (e) => {
    state.quoteQuestion = e.target.value;
  });
  quoteInputEl?.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      void sendBatchQuotes();
    }
  });
  document.getElementById('btn-send-quotes')?.addEventListener('click', () => void sendBatchQuotes());

  // Tree & floating margin card & reading-modal toggles
  document.getElementById('btn-open-reading-modal')?.addEventListener('click', () => {
    state.treeOpen = false;
    openReadingInputModal();
  });
  document.getElementById('btn-submit-reading-input')?.addEventListener('click', async () => {
    const title = document.getElementById('read-source-title')?.value?.trim() || '';
    const srcPath = document.getElementById('read-source-path')?.value?.trim() || '';
    const srcText = document.getElementById('read-source-text')?.value?.trim() || '';
    if (!srcPath && !srcText) {
      showToast('请先填写本地文件路径，或粘贴一段要精读的原文～');
      return;
    }
    closeModal();
    if (srcPath) {
      await sendToConversation(
        `[OMNI-READ-INPUT slug="${slug}"] 请调用 load_source_doc 读取本地资料「${srcPath}」${title ? `（标题：${title}）` : ''}，再调用 open_studio(page={ kind: "reading", ... }) 把核心章节推到右侧精读区，供我划词拆解。`
      );
    } else {
      await sendToConversation(
        `[OMNI-READ-INPUT slug="${slug}"] 请把以下原文按段落整理并调用 open_studio(page={ kind: "reading", readingMeta: { sourceTitle: "${title || '精读材料'}" }, ... }) 推到右侧精读区（并把核心陌生概念放进 prereqTerms），供我划词精读：\n\n${srcText}`
      );
    }
  });
  document.getElementById('btn-toggle-diagram-order')?.addEventListener('click', () => {
    state.diagramFirst = !state.diagramFirst;
    render();
  });

  // Pre-lesson 60s warmup interactions
  document.getElementById('btn-skip-warmup')?.addEventListener('click', () => {
    state.warmupDismissed = true;
    render();
  });
  document.getElementById('warmup-card-face')?.addEventListener('click', () => {
    state.warmupFlipped = !state.warmupFlipped;
    render();
  });
  document.querySelectorAll('[data-warmup-outcome]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const outcome = btn.getAttribute('data-warmup-outcome');
      const kind = btn.getAttribute('data-warmup-kind');
      const id = btn.getAttribute('data-warmup-id');
      try {
        const snap =
          kind === 'mistake'
            ? await callServer('app_review_mistake', { slug, mistakeId: id, outcome })
            : await callServer('app_review_flashcard', { slug, cardId: id, outcome });
        state.warmupFlipped = false;
        state.warmupIdx = 0;
        applyWorkspacePayload(snap, { preserveView: true });
        if (snap?.warmupPack?.dailyCompleted || !snap?.warmupPack?.cards?.length) {
          showToast('🎉 开课热身完成！记忆通道已激活');
        } else {
          showToast(outcome === 'good' ? '🟢 已记录，下一张热身卡' : '🔴 已记下，之后会更早强化');
        }
      } catch (err) {
        showToast(`更新热身卡失败：${err?.message || err}`, { isError: true });
      }
    });
  });

  // Roadmap start step buttons
  document.querySelectorAll('[data-roadmap-start-step]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const stepNum = btn.getAttribute('data-roadmap-start-step');
      const topic = btn.getAttribute('data-roadmap-start-topic');
      await sendToConversation(
        `[OMNI-ROADMAP-START slug="${slug}" step="${stepNum}" topic="${topic}"] 我选定从第 ${stepNum} 层「${topic}」开始学习！请严格按平实说明书风格（先列 prereqTerms 新词定义、再无跳步写透正文、再配清晰结构图与 30 秒微输出通关关），调用 open_studio 推送这一课。`
      );
    });
  });

  // Inline 30s micro-output check events
  if (page) {
    document.getElementById('micro-check-input')?.addEventListener('input', (e) => {
      state.drafts.micro[page.id] = e.target.value;
    });
  }
  document.getElementById('btn-submit-micro-check')?.addEventListener('click', async () => {
    const ans = document.getElementById('micro-check-input')?.value?.trim() || '';
    if (!ans) {
      showToast('先写 1–2 句你自己的回答再提交通关～');
      return;
    }
    const ok = await sendToConversation(
      `[OMNI-CHECK slug="${slug}" pageId="${page?.id || ''}" topic="${page?.topic || page?.title || ''}"] 这是我的 30 秒微输出作答：\n${ans}\n\n请认真检验是否抓住了核心机制：① 若通关，请调用 open_studio 更新该知识点熟练度并推进下一台阶（同时更新本页 microCheck.status="passed"）；② 若有漏点或偏差，请诚实指出缺哪一步、记入真实错题，并让我补答一句过关。`
    );
    if (ok && page) {
      delete state.drafts.micro[page.id];
    }
  });
  document.getElementById('btn-defer-micro-check')?.addEventListener('click', async () => {
    if (!slug || !page) return;
    try {
      const snap = await callServer('app_update_micro_check', {
        slug,
        pageId: page.id,
        status: 'deferred',
        learnerAnswer: state.drafts.micro[page.id] || '',
      });
      applyWorkspacePayload(snap, { preserveView: true });
      showToast('已记入待验证欠账（暂不提升熟练度），你可以继续往后看');
    } catch (err) {
      showToast(`标记欠账失败：${err?.message || err}`, { isError: true });
    }
  });
  document.getElementById('btn-retry-micro-check')?.addEventListener('click', async () => {
    if (!slug || !page) return;
    try {
      const snap = await callServer('app_update_micro_check', {
        slug,
        pageId: page.id,
        status: 'pending',
      });
      applyWorkspacePayload(snap, { preserveView: true });
    } catch (err) {
      showToast(`重置失败：${err?.message || err}`, { isError: true });
    }
  });

  document.getElementById('btn-toggle-tree')?.addEventListener('click', () => {
    state.treeOpen = !state.treeOpen;
    render();
  });
  document.getElementById('btn-close-tree')?.addEventListener('click', () => {
    state.treeOpen = false;
    render();
  });
  document.getElementById('tree-backdrop')?.addEventListener('click', () => {
    state.treeOpen = false;
    render();
  });
  document.getElementById('tree-search-input')?.addEventListener('input', (e) => {
    state.treeSearch = e.target.value;
    const pos = e.target.selectionStart;
    render();
    const el = document.getElementById('tree-search-input');
    if (el) {
      el.focus();
      el.setSelectionRange(pos, pos);
    }
  });
  document.getElementById('btn-toggle-notes')?.addEventListener('click', (e) => {
    e.stopPropagation();
    state.notesOpen = !state.notesOpen;
    render();
  });
  document.getElementById('btn-close-notes')?.addEventListener('click', () => {
    state.notesOpen = false;
    render();
  });
  document.querySelectorAll('[data-note-tab]').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.activeNoteIdx = Number(btn.getAttribute('data-note-tab')) || 0;
      render();
    });
  });
  document.getElementById('btn-jump-latest-page')?.addEventListener('click', (e) => {
    const pid = e.currentTarget.getAttribute('data-latest-page');
    if (pid) openPageById(slug, pid, true);
  });

  // Open page from overlay tree (always closes overlay cleanly so reading stays unobstructed!)
  document.querySelectorAll('[data-open-page]').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.treeOpen = false;
      void openPageById(slug, btn.getAttribute('data-open-page'));
    });
  });

  // Breadcrumb navigation & reliable local pop-stack (uses parentPageId fallback!)
  document.querySelectorAll('[data-crumb-page]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const pid = btn.getAttribute('data-crumb-page');
      if (pid && pid !== page?.id) openPageById(slug, pid);
    });
  });
  const popHandler = async (e) => {
    const pid = e.currentTarget.getAttribute('data-target-page') || page?.parentPageId || '';
    const topic = e.currentTarget.getAttribute('data-target-topic') || '上一层';
    if (pid && (await openPageById(slug, pid))) {
      showToast(`已本地弹回：${topic}`);
      return;
    }
    await sendToConversation(`我已经明白这个底层词了，请弹回上一层主线「${topic}」继续往下讲。`);
  };
  document.getElementById('btn-pop-stack')?.addEventListener('click', popHandler);
  document.getElementById('btn-pop-stack-gate')?.addEventListener('click', popHandler);

  // Step controls
  const stepCount = getStepCount(page);
  document.getElementById('btn-prev-step')?.addEventListener('click', () => {
    state.showAllSteps = false;
    state.step = Math.max(1, state.step - 1);
    render();
  });
  document.getElementById('btn-next-step')?.addEventListener('click', () => {
    state.showAllSteps = false;
    state.step = Math.min(Math.max(1, stepCount), state.step + 1);
    render();
  });
  document.getElementById('btn-toggle-all-steps')?.addEventListener('click', () => {
    state.showAllSteps = !state.showAllSteps;
    render();
  });
  document.querySelectorAll('[data-goto-step]').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.showAllSteps = false;
      state.step = Number(btn.getAttribute('data-goto-step')) || 1;
      render();
    });
  });

  // Blackbox term pills & SVG [data-term] click -> zero-jump floating popover right above element
  const openTermPopover = (el, term) => {
    const stageInner = document.querySelector('.stage-inner');
    if (!stageInner) return;
    clearSelectedPillMarks();
    if (el.classList?.contains('term-pill')) el.classList.add('pill-selected');
    const rect = el.getBoundingClientRect();
    const stageRect = stageInner.getBoundingClientRect();
    state.popover = {
      text: term,
      blockId: el.closest?.('[data-block-id]')?.getAttribute('data-block-id') || '',
      occurrence: 0,
      relTop: rect.top - stageRect.top,
      relBottom: rect.bottom - stageRect.top,
      relCenterX: (rect.left + rect.right) / 2 - stageRect.left,
      pageId: page?.id || '',
      inputOpen: false,
      question: '',
    };
    syncPopoverDom();
  };
  document.querySelectorAll('[data-term-pill]').forEach((btn) => {
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      openTermPopover(btn, btn.getAttribute('data-term-pill'));
    });
  });
  document.querySelectorAll('#wb-svg-stage [data-term]').forEach((el) => {
    el.addEventListener('click', (e) => {
      e.stopPropagation();
      const term = el.getAttribute('data-term') || el.textContent?.trim() || '';
      if (term) openTermPopover(el, term);
    });
  });

  // Highlighted anchors -> open floating margin mini-card focused on that exact note
  document.querySelectorAll('[data-focus-note]').forEach((el) => {
    el.addEventListener('click', (e) => {
      e.stopPropagation();
      const noteId = el.getAttribute('data-focus-note');
      const idx = (page?.marginNotes || []).findIndex((n) => n.id === noteId);
      state.activeNoteIdx = idx >= 0 ? idx : 0;
      state.notesOpen = true;
      render();
    });
  });

  // Deep-dive from margin card -> asks AI for a REAL full step-by-step lesson (no fake cloned page!)
  document.querySelectorAll('[data-deepdive-note]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      if (!slug || !page) return;
      const term = btn.getAttribute('data-deepdive-term') || '';
      const prompt = buildMarginAskPrompt({
        page,
        text: term,
        blockId: '',
        occurrence: 0,
        question: '旁白小卡片我还没完全吃透，请专门开一节完整分步图解和推导把我彻底讲明白',
        expand: true,
      });
      state.notesOpen = false;
      render();
      await sendToConversation(prompt);
    });
  });

  // Draft persistence listeners (never lose typing when toggling drawers!)
  if (page) {
    document.querySelectorAll('.quiz-answer-input').forEach((ta) => {
      ta.addEventListener('input', () => {
        const idx = ta.getAttribute('data-quiz-idx');
        if (!state.drafts.quiz[page.id]) state.drafts.quiz[page.id] = {};
        state.drafts.quiz[page.id][idx] = ta.value;
      });
    });
    document.getElementById('defense-answer-input')?.addEventListener('input', (e) => {
      state.drafts.defense[page.id] = e.target.value;
    });
    document.getElementById('retell-input')?.addEventListener('input', (e) => {
      state.drafts.retell[page.id] = e.target.value;
    });
  }

  // Retell / Devil's Advocate / Variant gate buttons
  document.getElementById('btn-open-retell')?.addEventListener('click', () => {
    state.retellOpen = !state.retellOpen;
    render();
  });
  document.getElementById('btn-close-retell')?.addEventListener('click', () => {
    state.retellOpen = false;
    render();
  });
  document.getElementById('btn-send-retell')?.addEventListener('click', async () => {
    const text = document.getElementById('retell-input')?.value?.trim() || '';
    if (!text) {
      showToast('先随便写两句你自己的理解再提交～');
      return;
    }
    const ok = await sendToConversation(
      `[OMNI-RETELL slug="${slug}" pageId="${page?.id || ''}"] 我来用自己的话复述「${page?.title || ''}」：\n${text}\n\n请调用 open_studio(page={ kind: "retell_diff", ... }) 并排画出「我脑子里的模型（错处标红、漏项画虚线空框）」和「修正后的思维模型」，并更新我的掌握度。`
    );
    if (ok && page) {
      delete state.drafts.retell[page.id];
      state.retellOpen = false;
      render();
    }
  });
  document.getElementById('btn-ask-devil')?.addEventListener('click', async () => {
    await sendToConversation(
      `[OMNI-DRILL slug="${slug}" pageId="${page?.id || ''}"] 请针对「${page?.title || ''}」发起「杠精 2 连追问」，调用 open_studio(page={ kind: "quiz", quiz: { mode: "devil_advocate", ... } }) 出题考我细节。`
    );
  });
  document.getElementById('btn-ask-variant')?.addEventListener('click', async () => {
    await sendToConversation(
      `[OMNI-VARIANT slug="${slug}" pageId="${page?.id || ''}"] 请针对「${page?.title || ''}」出一组精简的「条件变式 + 跨场景迁移题」，调用 open_studio(page={ kind: "quiz", quiz: { mode: "variant_ladder", ... } }) 测我能不能触类旁通。`
    );
  });
  document.getElementById('btn-primary-gate')?.addEventListener('click', async (e) => {
    const kind = e.currentTarget.getAttribute('data-gate-kind');
    const customPrompt = e.currentTarget.getAttribute('data-gate-prompt');
    if (kind === 'retell') {
      state.retellOpen = true;
      render();
      return;
    }
    await sendToConversation(
      customPrompt || `继续针对「${page?.title || ''}」推进下一步推荐验收（${kind}）。`
    );
  });
  document.getElementById('btn-start-first-due')?.addEventListener('click', async (e) => {
    const topic = e.currentTarget.getAttribute('data-topic');
    await sendToConversation(
      `继续学 ${slug}，按栈式白盒开讲待补前置「${topic}」，并调用 open_studio 发布第一张分步白板。`
    );
  });

  // Quiz & defense submit (explicitly includes quizItemIndex & [DEMO] flags!)
  document.getElementById('btn-submit-quiz')?.addEventListener('click', async () => {
    const items = page?.quiz?.items || [];
    const answers = [...document.querySelectorAll('.quiz-answer-input')].map((ta, idx) => {
      const it = items[idx] || {};
      const demoTag = it.isDemo ? ' [isDemo=true 演示题，绝不计入真实错题本]' : '';
      return `Q${idx + 1} (quizItemIndex=${idx}${demoTag})：${ta.value.trim() || '（不会/跳过）'}`;
    });
    const ok = await sendToConversation(
      `[OMNI-GRADE slug="${slug}" quizPageId="${page?.id || ''}"] 这是我的作答，请逐题白盒批改并调用 open_studio 更新掌握度与错题（若记录错题请附带 quizPageId 与 quizItemIndex，严禁把演示题写入真实错题）：\n${answers.join('\n')}`
    );
    if (ok && page) {
      delete state.drafts.quiz[page.id];
      render();
    }
  });
  document.getElementById('btn-submit-defense')?.addEventListener('click', async () => {
    const ans = document.getElementById('defense-answer-input')?.value?.trim() || '';
    if (!ans) {
      showToast('先写一段你的口语回答再提交给评委～');
      return;
    }
    const ok = await sendToConversation(
      `[OMNI-DEFENSE slug="${slug}" pageId="${page?.id || ''}"] 评委你好，这是我的回答：\n${ans}\n\n请指出扣分点、给 30 秒高分话术，并调用 open_studio 记录真实防雷错题与下一轮压测。`
    );
    if (ok && page) {
      delete state.drafts.defense[page.id];
      render();
    }
  });

  // Map view events (XMind-class infinite canvas + true 100% fullscreen)
  document.querySelectorAll('[data-map-sub]').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.mapSub = btn.getAttribute('data-map-sub');
      state.mindmapFullscreen = false;
      state.mindmapLeafTopic = '';
      render();
      if (state.mapSub === 'summary') loadSummaryMapIfNeeded({ preserveViewport: false });
    });
  });
  document.querySelectorAll('[data-summary-scope]').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.summaryScope = btn.getAttribute('data-summary-scope');
      loadSummaryMapIfNeeded({ preserveViewport: false });
    });
  });
  document.querySelectorAll('[data-mm-act]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const act = btn.getAttribute('data-mm-act');
      if (act === 'zoom-in') mindmapCanvasHandle?.zoomBy(1.25);
      else if (act === 'zoom-out') mindmapCanvasHandle?.zoomBy(0.8);
      else if (act === 'fit') {
        mindmapCanvasHandle?.fitToViewport();
        if (mindmapCanvasHandle) state.mindmapTransform = mindmapCanvasHandle.getTransform();
      } else if (act === 'depth-2') {
        const byDepth = state.summaryMeta?.branchIdsByDepth || {};
        state.collapsedMindmapIds.clear();
        for (const [depStr, ids] of Object.entries(byDepth)) {
          if (Number(depStr) >= 2 && Array.isArray(ids)) {
            for (const id of ids) state.collapsedMindmapIds.add(id);
          }
        }
        void loadSummaryMapIfNeeded({ preserveViewport: false });
      } else if (act === 'expand-all') {
        state.collapsedMindmapIds.clear();
        void loadSummaryMapIfNeeded({ preserveViewport: false });
      }
    });
  });
  const bindMindmapSearch = (elId) => {
    const inp = document.getElementById(elId);
    if (!inp) return;
    inp.addEventListener('input', (e) => {
      state.mindmapSearch = e.target.value;
    });
    inp.addEventListener('keydown', (e) => {
      if (e.key !== 'Enter') return;
      e.preventDefault();
      const q = inp.value.trim().toLowerCase();
      if (!q) return;
      const list = state.summaryMeta?.searchableTopics || (ws?.subject?.topics || []);
      const hit = list.find((t) => String(t.topic || '').toLowerCase().includes(q));
      if (!hit) {
        showToast(`导图中未找到包含「${inp.value.trim()}」的知识点`);
        return;
      }
      const ancestors = state.summaryMeta?.topicAncestors?.[hit.topic] || [];
      let changedCollapse = false;
      for (const bid of ancestors) {
        if (state.collapsedMindmapIds.has(bid)) {
          state.collapsedMindmapIds.delete(bid);
          changedCollapse = true;
        }
      }
      state.mindmapLeafTopic = hit.topic;
      if (changedCollapse) {
        state.pendingFocusTopic = hit.topic;
        void loadSummaryMapIfNeeded({ preserveViewport: true });
      } else {
        mindmapCanvasHandle?.focusTopic?.(hit.topic, { targetScale: 1.15 });
        if (mindmapCanvasHandle) state.mindmapTransform = mindmapCanvasHandle.getTransform();
        render();
      }
    });
  };
  bindMindmapSearch('mm-search-input-inline');
  bindMindmapSearch('mm-search-input-fs');
  document.querySelectorAll('[data-open-note-slug]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const nSlug = btn.getAttribute('data-open-note-slug');
      const note = (ws?.detailNotes || []).find((n) => n.slug === nSlug);
      if (note) openModal(`📄 要点笔记：${note.topic}`, renderMarkdown(note.content));
    });
  });
  document.getElementById('btn-zoom-summary')?.addEventListener('click', () => {
    if (!state.summarySvg) return;
    state.mindmapTransform = null; // refit cleanly for true 100% fullscreen viewport
    state.mindmapLeafTopic = '';
    state.mindmapFullscreen = true;
    render();
  });
  document.getElementById('btn-exit-mm-fullscreen')?.addEventListener('click', () => {
    state.mindmapTransform = null; // refit cleanly back to inline viewport
    state.mindmapFullscreen = false;
    render();
  });
  document.getElementById('btn-close-mm-leaf')?.addEventListener('click', () => {
    if (mindmapCanvasHandle) state.mindmapTransform = mindmapCanvasHandle.getTransform();
    state.mindmapLeafTopic = '';
    render();
  });
  document.querySelectorAll('[data-mm-learn-topic]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const topic = btn.getAttribute('data-mm-learn-topic');
      state.mindmapFullscreen = false;
      state.mindmapLeafTopic = '';
      render();
      await sendToConversation(
        `请针对 ${slug} 的「${topic}」开一节平实白盒课（先定义新词、无跳步推导、配清晰结构图与 30 秒微输出通关关），调用 open_studio 刷到右侧工作台。`
      );
    });
  });
  document.querySelectorAll('[data-mm-goto-outline]').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.selectedTopic = btn.getAttribute('data-mm-goto-outline') || '';
      state.mindmapFullscreen = false;
      state.mindmapLeafTopic = '';
      state.mapSub = 'graph';
      render();
    });
  });
  document.querySelectorAll('[data-toggle-outline]').forEach((el) => {
    el.addEventListener('click', () => {
      const id = el.getAttribute('data-toggle-outline');
      if (!id) return;
      if (state.collapsedOutlineIds.has(id)) state.collapsedOutlineIds.delete(id);
      else state.collapsedOutlineIds.add(id);
      render();
    });
  });
  document.getElementById('btn-expand-all-outline')?.addEventListener('click', () => {
    if (state.collapsedOutlineIds.size > 0) {
      state.collapsedOutlineIds.clear();
    } else {
      const tree = buildOutlineTree(ws?.subject);
      const collect = (nodes) => {
        for (const n of nodes) {
          if (n.kind === 'branch' && n.children.length) {
            state.collapsedOutlineIds.add(n.id);
            collect(n.children);
          }
        }
      };
      collect(tree.children);
    }
    render();
  });
  document.querySelectorAll('[data-select-topic]').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.selectedTopic = btn.getAttribute('data-select-topic');
      render();
    });
  });
  document.querySelectorAll('[data-audit-level]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const level = Number(btn.getAttribute('data-audit-level'));
      const topic = btn.getAttribute('data-audit-topic');
      try {
        const snap = await callServer('app_update_topic_level', { slug, topic, level });
        applyWorkspacePayload(snap, { preserveView: true });
        showToast(`已调整「${topic}」熟练度为 ${level}/5`);
      } catch (err) {
        showToast(`保存失败（已保留原状）：${err?.message || err}`, { isError: true, ms: 4000 });
      }
    });
  });
  document.getElementById('btn-drill-from-node')?.addEventListener('click', async (e) => {
    const topic = e.currentTarget.getAttribute('data-topic');
    await sendToConversation(
      `请针对 ${slug} 的「${topic}」开一节分步图解 + 完整推导课，调用 open_studio 刷到右侧工作台。`
    );
  });
  document.querySelectorAll('[data-jump-page]').forEach((btn) => {
    btn.addEventListener('click', () => openPageById(slug, btn.getAttribute('data-jump-page'), true));
  });

  // Detail note modal viewer (complete Markdown rendering, zero raw `**` / `###` leakage!)
  const openNoteBySlug = (noteSlug) => {
    const note = (ws?.detailNotes || []).find((n) => n.slug === noteSlug);
    if (!note) return;
    openModal(`📄 要点笔记：${note.topic}`, renderMarkdown(note.content));
  };
  document.getElementById('btn-view-detail-note')?.addEventListener('click', (e) => {
    openNoteBySlug(e.currentTarget.getAttribute('data-note-slug'));
  });

  // Review view events (2 pure tabs: review_cards | mistake_cards + discreet export button)
  document.querySelectorAll('[data-review-sub]').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.reviewSub = btn.getAttribute('data-review-sub');
      state.flashFilter = 'due';
      state.flashIdx = 0;
      state.flashFlipped = false;
      state.retestCardId = '';
      render();
    });
  });
  document.getElementById('btn-open-export-modal')?.addEventListener('click', () => openExportModal());
  document.querySelectorAll('[data-flash-filter]').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.flashFilter = btn.getAttribute('data-flash-filter');
      state.flashIdx = 0;
      state.flashFlipped = false;
      state.retestCardId = '';
      render();
    });
  });
  document.querySelectorAll('[data-toggle-bank-id]').forEach((el) => {
    el.addEventListener('click', () => {
      const id = el.getAttribute('data-toggle-bank-id');
      if (!id) return;
      if (state.expandedBankIds.has(id)) state.expandedBankIds.delete(id);
      else state.expandedBankIds.add(id);
      render();
    });
  });
  document.querySelectorAll('[data-retest-card-id]').forEach((btn) => {
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      state.retestCardId = btn.getAttribute('data-retest-card-id') || '';
      state.flashFlipped = false;
      render();
    });
  });
  document.getElementById('btn-exit-retest')?.addEventListener('click', () => {
    state.retestCardId = '';
    state.flashFlipped = false;
    render();
  });
  document.getElementById('flashcard-box')?.addEventListener('click', (e) => {
    if (e.target.closest?.('button')) return;
    state.flashFlipped = !state.flashFlipped;
    render();
  });
  document.getElementById('btn-flash-prev')?.addEventListener('click', () => {
    state.flashIdx -= 1;
    state.flashFlipped = false;
    render();
  });
  document.getElementById('btn-flash-next')?.addEventListener('click', () => {
    state.flashIdx += 1;
    state.flashFlipped = false;
    render();
  });
  // Review flashcards (memory curve, 2 buttons, no day spam)
  document.querySelectorAll('[data-review-card-outcome]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const outcome = btn.getAttribute('data-review-card-outcome');
      const cardId = btn.getAttribute('data-card-id');
      try {
        const snap = await callServer('app_review_flashcard', { slug, cardId, outcome });
        state.flashFlipped = false;
        state.retestCardId = '';
        applyWorkspacePayload(snap, { preserveView: true });
        showToast(outcome === 'good' ? '🟢 已记录，系统将按遗忘曲线自动安排下次复习' : '🔴 已记下，之后会更早强化这张卡');
      } catch (err) {
        showToast(`更新闪卡失败：${err?.message || err}`, { isError: true });
      }
    });
  });
  // Mistake flashcards (memory curve, 2 buttons + subtle archive link)
  document.querySelectorAll('[data-flash-outcome]').forEach((btn) => {
    btn.addEventListener('click', async (e) => {
      e.stopPropagation();
      const outcome = btn.getAttribute('data-flash-outcome');
      const mistakeId = btn.getAttribute('data-mistake-id');
      try {
        const snap = await callServer('app_review_mistake', { slug, mistakeId, outcome });
        state.flashFlipped = false;
        state.retestCardId = '';
        applyWorkspacePayload(snap, { preserveView: true });
        showToast(
          outcome === 'resolved'
            ? '✅ 已移出错题本'
            : outcome === 'good'
              ? '🟢 已记录，后续按遗忘曲线复查巩固'
              : '🔴 已记下，之后会再次抽查这道题'
        );
      } catch (err) {
        showToast(`更新错题失败：${err?.message || err}`, { isError: true });
      }
    });
  });

  // Export actions inside discreet export modal
  document.querySelectorAll('[data-run-export]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const layout = btn.getAttribute('data-run-export');
      try {
        const res = await callServer('app_export_guide', { slug, layout });
        state.exportResult = res;
        openExportModal();
        showToast(`已保存${layout === 'compact' ? '精简速查版' : '完整图解版'}讲义！`);
      } catch (err) {
        showToast(`导出失败：${err?.message || err}`, { isError: true });
      }
    });
  });
  document.getElementById('btn-open-export-file')?.addEventListener('click', async () => {
    const filePath = state.exportResult?.filePath;
    if (!filePath) return;
    if (mcpApp) {
      try {
        const res = await mcpApp.request(
          {
            method: 'com.google.antigravity/toggle-aux-pane',
            params: { tabType: 'fileView', uri: toFileUri(filePath) },
          },
          z.object({ isError: z.boolean().optional() }).passthrough()
        );
        if (!res?.isError) {
          showToast('已在侧栏打开独立讲义文件！');
          return;
        }
      } catch {
        // graceful fallback below
      }
    }
    try {
      await navigator.clipboard.writeText(filePath);
      showToast('已复制讲义完整路径，在资源管理器/浏览器打开按 Ctrl+P 即可打印 PDF！', { ms: 4200 });
    } catch {
      openModal('在浏览器打开以下文件即可按 Ctrl+P 另存为 PDF', `<code>${esc(filePath)}</code>`);
    }
  });
  document.getElementById('btn-copy-export-path')?.addEventListener('click', async () => {
    const filePath = state.exportResult?.filePath;
    if (!filePath) return;
    try {
      await navigator.clipboard.writeText(filePath);
      showToast('已复制讲义完整路径！');
    } catch {
      openModal('讲义文件路径', `<code>${esc(filePath)}</code>`);
    }
  });

  // Modal close
  document.getElementById('btn-close-modal')?.addEventListener('click', closeModal);
  document.getElementById('modal-backdrop')?.addEventListener('click', (e) => {
    if (e.target.id === 'modal-backdrop') closeModal();
  });
}

// ---------- Accurate Block + Occurrence Text Selection ----------

function computeSelectionBlockAndOccurrence(sel, text) {
  const range = sel.getRangeAt(0);
  const startNode = range.startContainer.nodeType === 3 ? range.startContainer.parentElement : range.startContainer;
  const endNode = range.endContainer.nodeType === 3 ? range.endContainer.parentElement : range.endContainer;
  const startBlock = startNode?.closest?.('[data-block-id]');
  const endBlock = endNode?.closest?.('[data-block-id]');
  // Cross-block selection: treat as unanchored quote so margin notes never mis-bind to the first block!
  if (!startBlock || (endBlock && startBlock !== endBlock)) {
    return { blockId: '', occurrence: 0 };
  }

  const blockId = startBlock.getAttribute('data-block-id') || '';
  try {
    const prefixRange = document.createRange();
    prefixRange.selectNodeContents(startBlock);
    prefixRange.setEnd(range.startContainer, range.startOffset);
    const beforeText = prefixRange.toString();
    let count = 0;
    let pos = 0;
    while ((pos = beforeText.indexOf(text, pos)) >= 0) {
      count += 1;
      pos += Math.max(1, text.length);
    }
    return { blockId, occurrence: count };
  } catch {
    return { blockId, occurrence: 0 };
  }
}

// Dismiss selection popover & floating margin card when clicking outside
document.addEventListener('mousedown', (e) => {
  if (
    state.notesOpen &&
    !e.target.closest?.('#notes-float-card') &&
    !e.target.closest?.('#btn-toggle-notes') &&
    !e.target.closest?.('.anchor-mark') &&
    !e.target.closest?.('#float-popover')
  ) {
    state.notesOpen = false;
    const card = document.getElementById('notes-float-card');
    if (card) card.classList.add('hidden');
    document.getElementById('btn-toggle-notes')?.classList.remove('active');
  }
  if (!state.popover) return;
  if (
    e.target.closest?.('#float-popover') ||
    e.target.closest?.('[data-term-pill]') ||
    e.target.closest?.('#wb-svg-stage [data-term]')
  ) {
    return;
  }
  closePopover();
});

document.addEventListener('mouseup', (e) => {
  if (state.view !== 'learn') return;
  if (
    e.target.closest?.('#float-popover') ||
    e.target.closest?.('button') ||
    e.target.closest?.('textarea') ||
    e.target.closest?.('input')
  ) {
    return;
  }
  const sel = window.getSelection();
  if (!sel || sel.rangeCount === 0) return;
  const text = sel.toString().trim().replace(/\s+/g, ' ');
  if (text.length < 2 || text.length > 1200) return;

  const range = sel.getRangeAt(0);
  const toEl = (node) => (node?.nodeType === 3 ? node.parentElement : node);
  const startHost = toEl(range.startContainer)?.closest?.('[data-selectable="true"]');
  const endHost = toEl(range.endContainer)?.closest?.('[data-selectable="true"]');
  const commonHost = toEl(range.commonAncestorContainer)?.closest?.('[data-selectable="true"]');
  if (!startHost && !endHost && !commonHost) return;

  const stageInner = document.querySelector('.stage-inner');
  if (!stageInner) return;

  clearSelectedPillMarks();
  const { blockId, occurrence } = computeSelectionBlockAndOccurrence(sel, text);
  // Multi-line selection: anchor cleanly to the first visible line rect so the bubble sits right above line 1!
  const clientRects = [...range.getClientRects()].filter((r) => r.width > 1 && r.height > 1);
  const rect = clientRects[0] || range.getBoundingClientRect();
  const stageRect = stageInner.getBoundingClientRect();
  state.popover = {
    text,
    blockId,
    occurrence,
    relTop: rect.top - stageRect.top,
    relBottom: rect.bottom - stageRect.top,
    relCenterX: (rect.left + rect.right) / 2 - stageRect.left,
    pageId: state.workspace?.activePage?.id || '',
    inputOpen: false,
    question: '',
  };
  syncPopoverDom();
});

document.addEventListener('keydown', (e) => {
  const tag = e.target?.tagName || '';
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || e.target?.isContentEditable) return;
  // Esc priority: modal -> mindmap leaf card -> fullscreen mindmap -> overlay history drawer
  if (e.key === 'Escape' && state.modal) {
    state.modal = null;
    render();
    return;
  }
  if (e.key === 'Escape' && state.view === 'map' && state.mindmapLeafTopic) {
    if (mindmapCanvasHandle) state.mindmapTransform = mindmapCanvasHandle.getTransform();
    state.mindmapLeafTopic = '';
    render();
    return;
  }
  if (e.key === 'Escape' && state.mindmapFullscreen) {
    state.mindmapTransform = null;
    state.mindmapFullscreen = false;
    render();
    return;
  }
  if (e.key === 'Escape' && state.view === 'learn' && state.treeOpen) {
    state.treeOpen = false;
    render();
    return;
  }
  if (tag === 'BUTTON' || tag === 'A') return;
  if (state.view === 'learn' && state.workspace?.activePage?.svg) {
    const total = getStepCount(state.workspace.activePage);
    if (total > 1) {
      if (e.key === 'ArrowRight') {
        state.showAllSteps = false;
        state.step = Math.min(total, state.step + 1);
        render();
      } else if (e.key === 'ArrowLeft') {
        state.showAllSteps = false;
        state.step = Math.max(1, state.step - 1);
        render();
      }
    }
  }
});

// ---------- Bootstrap ----------

async function handleIncomingToolResult(result) {
  state.receivedToolResult = true;
  if (result?.isError) {
    const txt = result?.content?.map?.((c) => c.text).join(' ') || '工具调用返回错误';
    showToast(txt, { isError: true, ms: 4000 });
    return;
  }
  const sc = result?.structuredContent;
  if (sc && sc.pointerOnly) {
    await refreshWorkspace({
      slug: sc.activeSlug || state.pendingToolTarget?.slug,
      view: sc.view || state.pendingToolTarget?.view || 'learn',
      pageId: sc.activePageId || state.pendingToolTarget?.pageId,
      focusNoteId: sc.focusNoteId || '',
    });
    return;
  }
  if (sc && typeof sc === 'object' && ('subjects' in sc || 'activePage' in sc)) {
    applyWorkspacePayload(sc);
    return;
  }
  // Fallback when host dropped oversized result (only tool input survived)
  await refreshWorkspace({
    slug: state.pendingToolTarget?.slug,
    view: state.pendingToolTarget?.view || 'learn',
    pageId: state.pendingToolTarget?.pageId,
  });
}

async function boot() {
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) void checkForExternalUpdates({ force: true });
  });
  window.addEventListener('focus', () => {
    void checkForExternalUpdates({ force: true });
  });

  if (window.__OMNI_TEST_BRIDGE__) {
    testBridge = window.__OMNI_TEST_BRIDGE__;
    window.__applyOmniHostContext = applyHostContext;
    window.__handleOmniToolResult = handleIncomingToolResult;
    window.__triggerOmniSyncCheck = () => checkForExternalUpdates({ force: true });
    state.canMessage = Boolean(testBridge.canMessage);
    state.canUpdateContext = Boolean(testBridge.canUpdateContext);
    if (testBridge.hostContext) applyHostContext(testBridge.hostContext);
    await refreshWorkspace(testBridge.initialTarget || {});
    return;
  }

  mcpApp = new App({ name: 'Omni-Learn Studio', version: '2.0.0' }, {});

  // Register ALL handlers BEFORE connect() per MCP Apps specification
  mcpApp.ontoolinput = ({ arguments: args } = {}) => {
    if (args && typeof args === 'object') {
      state.pendingToolTarget = {
        slug: args.slug || '',
        view: args.view || 'learn',
        pageId: args.pageId || args.marginNote?.targetPageId || args.page?.id || '',
      };
    }
  };
  mcpApp.ontoolresult = (result) => {
    void handleIncomingToolResult(result);
  };
  mcpApp.onhostcontextchanged = (ctx) => applyHostContext(ctx);

  await mcpApp.connect();

  const caps = mcpApp.getHostCapabilities() || {};
  state.canMessage = Boolean(caps.message);
  state.canUpdateContext = Boolean(caps.updateModelContext);

  applyHostContext(mcpApp.getHostContext());

  // Short grace window so host's immediate ontoolresult wins over default fallback (prevents P1-10 race!)
  setTimeout(() => {
    if (!state.receivedToolResult && !state.workspace) {
      void refreshWorkspace({
        slug: state.pendingToolTarget?.slug,
        view: state.pendingToolTarget?.view || 'learn',
        pageId: state.pendingToolTarget?.pageId,
      });
    }
    scheduleRevisionSync(2500);
  }, 120);
}

boot().catch((err) => {
  const root = document.getElementById('app');
  if (root) {
    root.innerHTML = `<div style="padding:24px;font-family:sans-serif"><h3>Omni-Learn 初始化失败</h3><pre>${esc(err?.message || err)}</pre></div>`;
  }
});
