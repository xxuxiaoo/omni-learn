import {
  App,
  applyDocumentTheme,
  applyHostStyleVariables,
} from '@modelcontextprotocol/ext-apps';
import { z } from 'zod';
import { mountDagCanvas } from './dag-canvas.js';

const LEVEL_LABELS = {
  0: '还没学',
  1: '刚接触',
  2: '有印象',
  3: '讲得清',
  4: '问不倒',
  5: '会迁移',
};

const STATUS_META = {
  unlearned: { label: '未学', dot: '⚪', short: '未学' },
  shallow: { label: '浅学 / 需深化', dot: '🟡', short: '浅学' },
  review: { label: '待复习 / 有错题', dot: '🔴', short: '待复习' },
  solid: { label: '熟练且记得', dot: '🟢', short: '稳固' },
};

const ROLE_LABELS = {
  root: '顶层目标',
  intermediate: '中间节点',
  foundation: '触底基石',
};

const ACTION_LABELS = {
  learn: '学新概念',
  deep_dive: '深挖白盒',
  quick_explain: '速解唤醒',
  review: '抽查复习',
  diagnose: '起点诊断',
  revisit: '回看巩固',
  assess: '微输出验收',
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
  view: 'learn', // 'learn' | 'map' | 'review'
  mapMode: 'graph', // 'graph' | 'list'
  selectedGraphId: '',
  dagScopePreference: 'auto', // 'auto' | 'full' | 'local'
  dagDirection: 'DOWN', // 'DOWN' | 'RIGHT'
  dagFocusChainId: '',
  dagMobileMinimapOpen: false,
  savedCameraBeforeFs: null,
  dagHideSolid: false,
  dagFullscreen: false,
  dagFocusConceptId: '',
  selectedConceptId: '',
  dagSpotlightMode: 'neighbors', // 'neighbors' | 'chain' | 'none'
  dagListFilter: 'all', // 'all' | 'unlearned' | 'shallow' | 'review' | 'solid' | 'candidates'
  dagZoomPercent: 100,
  dagLayout: null,
  pendingDagFocusId: '',
  find: {
    open: false,
    query: '',
    index: 0,
    total: 0,
    mode: '',
    matches: [],
  },
  planPopoverOpen: false,
  planMinutes: 25,
  planEnergy: 'medium',
  reviewFilter: 'due', // 'due' | 'flashcard' | 'mistake' | 'all'
  retestItemKey: '',
  expandedBankIds: new Set(),
  treeOpen: false,
  treeSearch: '',
  notesOpen: false,
  activeNoteIdx: 0,
  retellOpen: false,
  diagramFirst: false,
  step: 1,
  showAllSteps: false,
  warmupDismissed: false,
  warmupIdx: 0,
  warmupFlipped: false,
  flashIdx: 0,
  flashFlipped: false,
  quotes: [],
  quoteQuestion: '',
  exportResult: null,
  canMessage: false,
  canUpdateContext: false,
  workspace: null,
  popover: null,
  modal: null,
  drafts: {
    quiz: {},
    defense: {},
    retell: {},
    micro: {},
  },
  pendingToolTarget: null,
  receivedToolResult: false,
  lastRevision: -1,
  lastSeenPageId: '',
  lastSeenGraphId: '',
  awaitingAiUntil: 0,
};

let fetchSeq = 0;
let dagLayoutSeq = 0;
let opCounter = 0;
let mcpApp = null;
let testBridge = null;
let dagCanvasHandle = null;
let dagMountedKey = '';
let syncTimer = null;
let syncInFlight = false;
let findComposing = false;

// ---------- Utilities ----------

function nextOpId(prefix = 'op') {
  opCounter += 1;
  return `${prefix}_${Date.now().toString(36)}_${opCounter}`;
}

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

function isNarrowPane() {
  return (window.innerWidth || 960) <= 580;
}

function effectiveDagScope() {
  if (state.dagFocusChainId) return 'focus_chain';
  if (state.dagFullscreen) return 'full';
  if (state.dagScopePreference === 'full' || state.dagScopePreference === 'local') {
    return state.dagScopePreference;
  }
  return isNarrowPane() ? 'local' : 'full';
}

function activeSlugOf(ws = state.workspace) {
  return ws?.subject?.slug || '';
}

function activeGraphRef(ws = state.workspace) {
  const graphs = ws?.dependencyGraphs || [];
  if (!graphs.length) return null;
  if (state.selectedGraphId) {
    const exact = graphs.find((g) => g.id === state.selectedGraphId);
    if (exact) return exact;
  }
  const byActive = ws?.subject?.activeGraphId
    ? graphs.find((g) => g.id === ws.subject.activeGraphId)
    : null;
  return byActive || graphs.find((g) => g.status === 'published') || graphs[0];
}

function planStepMapForGraph(graph) {
  const map = new Map();
  for (const st of graph?.activePlan?.steps || []) {
    if (st.conceptId && !map.has(st.conceptId)) {
      map.set(st.conceptId, st.stepNo);
    }
  }
  return map;
}

function conceptNameById(conceptId, ws = state.workspace) {
  return ws?.concepts?.[conceptId]?.name || conceptId || '未命名概念';
}

function statusOfConcept(conceptId, ws = state.workspace) {
  return (
    ws?.statuses?.[conceptId] || {
      status: 'unlearned',
      reasonCode: 'no_exposure',
      reasonDetail: '尚未学习',
      source: 'none',
      effectiveLevel: 0,
      verifiedLevel: 0,
      pendingVerification: false,
      retrievability: null,
      nextCheckAt: '',
      reviewAfter: '',
      openMistakeCount: 0,
      dueFlashcardCount: 0,
      hasRealRecall: false,
    }
  );
}

function validLinkedPagesForConcept(conceptId, ws = state.workspace) {
  const pages = ws?.pages || [];
  if (!conceptId || !pages.length) return [];
  return pages.filter((p) => Array.isArray(p.conceptIds) && p.conceptIds.includes(conceptId));
}

function statusCountsSummary(ws = state.workspace) {
  const statuses = Object.values(ws?.statuses || {});
  const counts = { unlearned: 0, shallow: 0, review: 0, solid: 0 };
  for (const s of statuses) {
    if (s?.status in counts) counts[s.status] += 1;
  }
  return { ...counts, total: statuses.length };
}

function resolveConceptIdForTopic(topic, ws = state.workspace) {
  const t = String(topic || '').trim();
  if (!t || !ws) return '';
  const graph = activeGraphRef(ws);
  if (graph?.rootConceptId && graph.title) {
    const gt = graph.title.trim();
    if (gt === t || gt.includes(t) || t.includes(gt)) return graph.rootConceptId;
  }
  const entries = Object.entries(ws.concepts || {});
  for (const [id, c] of entries) {
    if (String(c?.name || '').trim() === t) return id;
  }
  for (const [id, c] of entries) {
    if ((c?.aliases || []).some((a) => String(a || '').trim() === t)) return id;
  }
  for (const [id, c] of entries) {
    const name = String(c?.name || '').trim();
    if (name && (name.includes(t) || t.includes(name))) return id;
  }
  return '';
}

function resolvePageIdForTopic(topic, currentPageId = '', ws = state.workspace) {
  const t = String(topic || '').trim();
  if (!t || !ws) return '';
  const hit = (ws.pages || []).find(
    (p) => p.id !== currentPageId && (String(p.title || '').trim() === t || String(p.topic || '').trim() === t)
  );
  return hit?.id || '';
}

function resetSubjectViewState() {
  state.selectedGraphId = '';
  state.dagScopePreference = 'auto';
  state.dagDirection = 'DOWN';
  state.dagFocusChainId = '';
  state.dagMobileMinimapOpen = false;
  state.savedCameraBeforeFs = null;
  state.dagHideSolid = false;
  state.dagFullscreen = false;
  state.dagFocusConceptId = '';
  state.selectedConceptId = '';
  state.dagSpotlightMode = 'neighbors';
  state.dagListFilter = 'all';
  state.dagLayout = null;
  state.pendingDagFocusId = '';
  state.find = { open: false, query: '', index: 0, total: 0, mode: '', matches: [] };
  syncGlobalFindBarDom();
  state.planPopoverOpen = false;
  state.expandedBankIds.clear();
  state.exportResult = null;
  state.treeSearch = '';
  state.flashIdx = 0;
  state.flashFlipped = false;
  state.retestItemKey = '';
  state.warmupDismissed = false;
  state.warmupIdx = 0;
  state.warmupFlipped = false;
  state.quotes = [];
  state.quoteQuestion = '';
  state.popover = null;
  destroyDagCanvas();
}

function destroyDagCanvas() {
  if (dagCanvasHandle) {
    dagCanvasHandle.destroy();
    dagCanvasHandle = null;
  }
  dagMountedKey = '';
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

// ---------- Host Theme & Contrast Synthesis ----------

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
  if (contrastRatio(bg1Rgb, textRgb) < 4.5) textRgb = rgbFromCss(ctx, fallbackText, bg1);
  let mutedRgb = rgbFromCss(ctx, vars['--color-text-secondary'] || fallbackMuted, bg1);
  if (contrastRatio(bg1Rgb, mutedRgb) < 3.0) mutedRgb = rgbFromCss(ctx, fallbackMuted, bg1);
  const borderRgb = rgbFromCss(ctx, vars['--color-border-primary'] || fallbackBorder, bg1);

  root.style.setProperty('--ol-bg', bg1);
  root.style.setProperty('--ol-surface', toRgbStr(bg2Rgb));
  root.style.setProperty('--ol-surface-2', toRgbStr(bg3Rgb));
  root.style.setProperty('--ol-text', toRgbStr(textRgb));
  root.style.setProperty('--ol-muted', toRgbStr(mutedRgb));
  root.style.setProperty('--ol-border', toRgbStr(borderRgb));
  root.style.setProperty('--dag-bridge-halo', bg1);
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

// ---------- MCP Server Calls & Messaging ----------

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

async function copyTextReliably(text) {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // Sandboxed iframe or expired transient activation; try synchronous execCommand fallback
  }
  try {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.setAttribute('readonly', '');
    ta.style.cssText = 'position:fixed;left:-9999px;top:0;opacity:0';
    document.body.appendChild(ta);
    ta.focus();
    ta.select();
    const ok = document.execCommand('copy');
    ta.remove();
    return Boolean(ok);
  } catch {
    return false;
  }
}

async function sendToConversation(promptText, fallbackCopyNotice = '当前窗口未绑定活动对话，已自动复制指令，贴回左侧聊天框回车即可执行！') {
  // Dynamically re-check host capability (e.g. if conversation started after pane opened) and attempt direct send!
  if (mcpApp && !state.canMessage) {
    const freshCaps = mcpApp.getHostCapabilities?.() || {};
    if (freshCaps.message) state.canMessage = true;
  }
  if (state.canMessage || (mcpApp && !testBridge)) {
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
        throw new Error('当前无活动对话');
      }
      state.canMessage = true;
      markAwaitingAi();
      showToast('已直接发给当前对话 AI，完成后右侧会自动刷新…', { ms: 3200 });
      return true;
    } catch (err) {
      if (state.canMessage) {
        showToast(`直发失败：${err?.message || err}（切换复制兜底）`, { isError: true, ms: 3800 });
      }
    }
  }
  if (await copyTextReliably(promptText)) {
    showToast(fallbackCopyNotice, { ms: 4200 });
    return false;
  }
  openModal(
    '当前窗口未绑定活动对话',
    `
      <div style="display:flex;flex-direction:column;gap:10px">
        <div style="font-size:12.5px;line-height:1.6;color:var(--ol-muted)">
          左侧目前是尚未开聊的空白「新对话」（或从左侧栏独立打开的全屏页），Antigravity 宿主尚未给本面板分配对话通道，所以暂时不能自动替你发消息。<br/>
          <strong style="color:var(--ol-text)">省心用法</strong>：切到已有对话，或先在左侧随便发一句（如「继续学习」）建立对话后，右侧面板里的所有按钮都会<strong>全自动直发给 AI</strong>，不需要任何复制。
        </div>
        <textarea id="fallback-prompt-textarea" class="textarea-box" style="min-height:110px" readonly>${esc(promptText)}</textarea>
        <div style="display:flex;justify-content:flex-end;gap:8px">
          <button id="btn-copy-fallback-prompt" class="primary-btn">📋 一键复制指令</button>
        </div>
      </div>
    `
  );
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

// ---------- Workspace State & Zero-Token Revision Sync ----------

function applyWorkspacePayload(payload, { preserveView = false, focusNoteId = '', keepDagCanvas = false } = {}) {
  if (!payload || typeof payload !== 'object') return;
  const prevPageId = state.workspace?.activePage?.id || '';
  state.workspace = payload;
  if (Number.isInteger(payload.revision)) state.lastRevision = payload.revision;
  if (payload.subject?.activePageId) state.lastSeenPageId = payload.subject.activePageId;
  if (payload.subject?.activeGraphId) state.lastSeenGraphId = payload.subject.activeGraphId;

  if (!preserveView && payload.view && ['learn', 'map', 'review'].includes(payload.view)) {
    state.view = payload.view === 'learn' && !payload.activePage && payload.subject?.activeGraphId ? 'map' : payload.view;
  }

  const graphs = payload.dependencyGraphs || [];
  if (!state.selectedGraphId || !graphs.some((g) => g.id === state.selectedGraphId)) {
    state.selectedGraphId = payload.subject?.activeGraphId || graphs[0]?.id || '';
  }

  const newPage = payload.activePage;
  if (newPage && newPage.id !== prevPageId) {
    state.step = 1;
    state.showAllSteps = false;
    state.retellOpen = false;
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

  if (keepDagCanvas && dagCanvasHandle && state.view === 'map' && state.mapMode === 'graph') {
    dagCanvasHandle.updateNodeStatuses(payload.statuses || {});
    const g = activeGraphRef(payload);
    dagCanvasHandle.setPlanSteps(planStepMapForGraph(g));
    syncDagOverlayDom();
    syncTopbarStatsDom();
    return;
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

async function checkForExternalUpdates({ force = false } = {}) {
  if (syncInFlight) return false;
  if (!force && document.hidden) {
    scheduleRevisionSync(4000);
    return false;
  }
  if (!mcpApp && !testBridge?.callServerTool) return false;

  syncInFlight = true;
  try {
    const slug = activeSlugOf();
    const rev = await callServer('app_get_revision', slug ? { slug } : {});
    if (!rev || !Number.isInteger(rev.revision)) return false;

    if (state.lastRevision < 0) {
      state.lastRevision = rev.revision;
      state.lastSeenPageId = rev.activePageId || '';
      state.lastSeenGraphId = rev.activeGraphId || '';
      return false;
    }

    if (rev.revision === state.lastRevision) return false;

    const prevPage = state.lastSeenPageId;
    const prevGraph = state.lastSeenGraphId;
    const isAwaiting = Date.now() < state.awaitingAiUntil;
    state.lastRevision = rev.revision;
    if (rev.activePageId) state.lastSeenPageId = rev.activePageId;
    if (rev.activeGraphId) state.lastSeenGraphId = rev.activeGraphId;

    const newPage = Boolean(rev.activePageId && rev.activePageId !== prevPage);
    const newGraph = Boolean(rev.activeGraphId && rev.activeGraphId !== prevGraph);

    if (newGraph && !newPage) {
      state.awaitingAiUntil = 0;
      state.selectedGraphId = rev.activeGraphId;
      await refreshWorkspace({ slug: rev.slug || slug, view: 'map', preserveView: false });
      showToast('已同步新生成的知识依赖图');
      return true;
    }
    if (newPage) {
      const shouldJump = isAwaiting || state.view === 'learn';
      state.awaitingAiUntil = 0;
      await refreshWorkspace({
        slug: rev.slug || slug,
        view: shouldJump ? 'learn' : state.view,
        preserveView: !shouldJump,
      });
      if (shouldJump) showToast('已自动同步最新课程页面');
      return true;
    }

    await refreshWorkspace({
      slug: rev.slug || slug,
      view: state.view,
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

async function refreshWorkspace({ slug, view, pageId, graphId, focusNoteId = '', preserveView = false } = {}) {
  const seq = ++fetchSeq;
  try {
    const snap = await callServer('app_get_workspace', {
      ...(slug ? { slug } : {}),
      ...(view ? { view } : {}),
      reviewFilter: state.reviewFilter === 'all' ? 'all' : state.reviewFilter,
    });
    if (seq !== fetchSeq) return;
    if (graphId) state.selectedGraphId = graphId;
    if (pageId && snap?.subject?.slug && snap.activePage?.id !== pageId) {
      try {
        const pr = await callServer('app_get_page', { slug: snap.subject.slug, pageId });
        if (seq !== fetchSeq) return;
        if (pr?.page) snap.activePage = pr.page;
      } catch {
        // fall back to workspace activePage
      }
    }
    applyWorkspacePayload(snap, { preserveView, focusNoteId });
  } catch (err) {
    if (seq !== fetchSeq) return;
    showToast(`加载工作台失败：${err?.message || err}`, { isError: true, ms: 4000 });
  }
}

// ---------- Server-Side ELK DAG Layout & Zero-Flash Canvas ----------

async function loadDagLayout({ preserveViewport = false, focusAfterId = '', selectAfter = true } = {}) {
  const ws = state.workspace;
  const slug = activeSlugOf(ws);
  const graph = activeGraphRef(ws);
  if (!slug || !graph) {
    state.dagLayout = null;
    destroyDagCanvas();
    return;
  }
  const seq = ++dagLayoutSeq;
  const scope = effectiveDagScope();
  const focusId =
    (scope === 'focus_chain' ? state.dagFocusChainId : '') ||
    state.dagFocusConceptId ||
    state.selectedConceptId ||
    graph.activePlan?.steps?.[0]?.conceptId ||
    graph.rootConceptId ||
    '';

  try {
    const layout = await callServer('app_get_dag_layout', {
      slug,
      graphId: graph.id,
      scope,
      direction: state.dagDirection,
      ...(focusId ? { focusConceptId: focusId } : {}),
      hideSolid: state.dagHideSolid,
    });
    if (seq !== dagLayoutSeq) return;
    state.dagLayout = layout;
    if (!state.dagFocusConceptId && layout.focusConceptId) {
      state.dagFocusConceptId = layout.focusConceptId;
    }
    mountOrUpdateDagCanvas({ preserveViewport });
    if (focusAfterId && dagCanvasHandle) {
      const cardOffsetX = selectAfter && window.innerWidth > 680 ? -160 : 0;
      dagCanvasHandle.focusNode(focusAfterId, { targetScale: Math.max(0.95, dagCanvasHandle.getTransform()?.scale || 0.95), offsetX: cardOffsetX });
      if (selectAfter) {
        dagCanvasHandle.setSpotlight(focusAfterId, {
          mode: state.dagSpotlightMode === 'none' ? 'neighbors' : state.dagSpotlightMode,
          planStepIds: [...planStepMapForGraph(graph).keys()],
        });
      }
    }
    syncDagOverlayDom();
    syncDagHudControlsDom();
    if (state.find.open && state.find.query.trim() && state.view === 'map' && state.mapMode === 'graph') {
      runGlobalFind({ jump: false, preserveIndex: true });
    }
  } catch (err) {
    if (seq !== dagLayoutSeq) return;
    showToast(`生成依赖图布局失败：${err?.message || err}`, { isError: true });
  }
}

function mountOrUpdateDagCanvas({ preserveViewport = false } = {}) {
  const layout = state.dagLayout;
  const ws = state.workspace;
  if (!layout || !ws) return;
  const mountId = state.dagFullscreen ? 'dag-canvas-mount-fs' : 'dag-canvas-mount-inline';
  const host = document.getElementById(mountId);
  if (!host) return;
  const graph = activeGraphRef(ws);
  const planMap = planStepMapForGraph(graph);
  const planStepIds = [...planMap.keys()];

  if (dagCanvasHandle && dagMountedKey === mountId && host.contains(host.querySelector('svg.dag-canvas'))) {
    dagCanvasHandle.setLayout(layout, { preserveViewport });
    dagCanvasHandle.updateNodeStatuses(ws.statuses || {});
    dagCanvasHandle.setPlanSteps(planMap);
    dagCanvasHandle.setSpotlight(state.selectedConceptId, {
      mode: state.selectedConceptId ? state.dagSpotlightMode : 'none',
      planStepIds,
    });
    if (state.find.open && state.find.mode === 'dag' && state.find.matches.length) {
      dagCanvasHandle.setSearchMatches(state.find.matches, state.find.matches[state.find.index] || '');
    }
    updateZoomLabelFromCamera();
    positionDagNodeCard();
    return;
  }

  destroyDagCanvas();
  host.innerHTML = '';
  dagMountedKey = mountId;
  const minimapEl = document.getElementById(state.dagFullscreen ? 'dag-minimap-fs' : 'dag-minimap-inline');
  dagCanvasHandle = mountDagCanvas(host, layout, {
    ariaLabel: graph?.title || '知识依赖图',
    minScale: 0.12,
    minimapContainer: minimapEl,
    formatBridgeLabel: (count) => `经由 ${count} 个已稳固前置`,
    formatNodeMeta: (node) => {
      if (node.role === 'root') return `顶层总目标 · 直连前置 ${node.prereqCount ?? 0}`;
      if (node.role === 'foundation') return `底层基石 · 支撑 ${node.dependentCount ?? 0} 项`;
      const stLabel = STATUS_META[node.status]?.short || '未学';
      return `${stLabel} · 前置 ${node.prereqCount ?? 0} · 支撑 ${node.dependentCount ?? 0}`;
    },
    onViewportChange: (cam) => {
      state.dagZoomPercent = Math.max(10, Math.round((cam?.scale || 1) * 100));
      updateZoomLabelFromCamera();
      positionDagNodeCard();
    },
    onNodeClick: (conceptId) => {
      state.selectedConceptId = conceptId;
      const g = activeGraphRef();
      const pIds = [...planStepMapForGraph(g).keys()];
      dagCanvasHandle?.setSpotlight(conceptId, {
        mode: state.dagSpotlightMode === 'none' ? 'neighbors' : state.dagSpotlightMode,
        planStepIds: pIds,
      });
      syncDagOverlayDom();
      // If right-side docked card would cover the clicked node on wide screen, pan it gently into the clear left-center zone!
      if (window.innerWidth > 680 && dagCanvasHandle) {
        const hostEl = document.getElementById(state.dagFullscreen ? 'dag-fs-stage' : 'dag-stage-wrap');
        const nr = dagCanvasHandle.getNodeRect(conceptId);
        if (hostEl && nr) {
          const hr = hostEl.getBoundingClientRect();
          const relRight = nr.right - hr.left;
          const relLeft = nr.left - hr.left;
          if (relRight > hostEl.clientWidth - 356 && relLeft > 360) {
            const curScale = dagCanvasHandle.getTransform()?.scale || 0.85;
            dagCanvasHandle.focusNode(conceptId, { targetScale: curScale, offsetX: -165 });
          }
        }
      }
      positionDagNodeCard();
    },
  });
  dagCanvasHandle.updateNodeStatuses(ws.statuses || {});
  dagCanvasHandle.setPlanSteps(planMap);
  if (state.savedCameraBeforeFs) {
    const { cx, cy, scale } = state.savedCameraBeforeFs;
    state.savedCameraBeforeFs = null;
    dagCanvasHandle.setCameraCenter(cx, cy, scale);
  }
  if (state.selectedConceptId) {
    dagCanvasHandle.setSpotlight(state.selectedConceptId, {
      mode: state.dagSpotlightMode,
      planStepIds,
    });
  }
  if (state.find.open && state.find.mode === 'dag' && state.find.matches.length) {
    dagCanvasHandle.setSearchMatches(state.find.matches, state.find.matches[state.find.index] || '');
  }
  updateZoomLabelFromCamera();
  positionDagNodeCard();

  // Clicking blank canvas dismisses node detail card without destroying SVG
  host.addEventListener('click', (e) => {
    if (e.target.closest?.('[data-concept-id]') || e.target.closest?.('#dag-node-card')) return;
    if (state.selectedConceptId) {
      state.selectedConceptId = '';
      dagCanvasHandle?.setSpotlight('', { mode: 'none' });
      syncDagOverlayDom();
    }
  });
}

function updateZoomLabelFromCamera() {
  if (!dagCanvasHandle) return;
  const pct = Math.max(10, Math.round((dagCanvasHandle.getTransform()?.scale || 1) * 100));
  state.dagZoomPercent = pct;
  const lbl = document.getElementById(state.dagFullscreen ? 'dag-zoom-label-fs' : 'dag-zoom-label-inline');
  if (lbl) lbl.textContent = `${pct}%`;
}

function positionDagNodeCard() {
  const card = document.getElementById('dag-node-card');
  if (!card || card.classList.contains('hidden') || !state.selectedConceptId || !dagCanvasHandle) return;
  if (window.innerWidth <= 600) return; // CSS pins bottom sheet cleanly on narrow pane
  const host = card.parentElement;
  if (!host) return;
  const nodeRect = dagCanvasHandle.getNodeRect(state.selectedConceptId);
  const hostRect = host.getBoundingClientRect();
  const hostW = host.clientWidth || 640;
  const cardW = card.offsetWidth || 330;
  const margin = 12;

  // Dock cleanly at top-right (or top-left when selected node sits on the right half),
  // guaranteeing zero bottom clipping and never covering a zoomed-in centered node.
  let placeLeft = false;
  if (nodeRect) {
    const relCx = (nodeRect.left + nodeRect.right) / 2 - hostRect.left;
    if (relCx > hostW * 0.54) placeLeft = true;
  }
  const left = placeLeft ? margin : Math.max(margin, hostW - cardW - margin);
  const top = placeLeft && state.dagFocusChainId ? 58 : margin;
  card.style.left = `${Math.round(left)}px`;
  card.style.top = `${top}px`;
  card.style.maxHeight = placeLeft && state.dagFocusChainId ? 'calc(100% - 118px)' : 'calc(100% - 144px)';
}

function syncTopbarStatsDom() {
  const chip = document.getElementById('topbar-stat-chip');
  if (!chip) return;
  const c = statusCountsSummary();
  chip.textContent = `稳固 ${c.solid}/${c.total} · 待复习 ${c.review}`;
}

function syncDagHudControlsDom() {
  const scope = effectiveDagScope();
  const isRightDir = state.dagDirection === 'RIGHT';
  for (const id of ['btn-toggle-dag-direction', 'btn-toggle-dag-direction-fs']) {
    const btn = document.getElementById(id);
    if (!btn) continue;
    btn.classList.toggle('active', isRightDir);
    btn.textContent = isRightDir ? '→ 横排' : '↓ 竖排';
  }
  for (const id of ['btn-toggle-hide-solid', 'btn-toggle-hide-solid-fs']) {
    const btn = document.getElementById(id);
    if (!btn) continue;
    btn.classList.toggle('active', state.dagHideSolid);
    btn.textContent = id.endsWith('-fs')
      ? (state.dagHideSolid ? '已隐藏稳固 🟢' : '隐藏已稳固 🟢')
      : (state.dagHideSolid ? '已隐稳固 🟢' : '隐稳固 🟢');
  }
  const scopeBtn = document.getElementById('btn-toggle-dag-scope');
  if (scopeBtn) {
    scopeBtn.classList.toggle('active', scope === 'local');
    scopeBtn.textContent = scope === 'local' ? '局部一跳' : '完整图';
  }
  const hudTl = document.getElementById('dag-hud-tl');
  if (hudTl) hudTl.classList.toggle('hidden', !state.dagFocusChainId);
  const exitSlot = document.getElementById('dag-focus-exit-slot');
  if (exitSlot) {
    exitSlot.innerHTML = state.dagFocusChainId
      ? `<button id="btn-exit-focus-chain" class="icon-btn active" title="退出隔离聚焦，回到完整依赖网">← 返回全景（隔离：${esc(conceptNameById(state.dagFocusChainId).slice(0, 10))}）</button>`
      : '';
    exitSlot.querySelector('#btn-exit-focus-chain')?.addEventListener('click', () => exitFocusChainInPlace());
  }
  const exitSlotFs = document.getElementById('dag-focus-exit-slot-fs');
  if (exitSlotFs) {
    exitSlotFs.innerHTML = state.dagFocusChainId
      ? `<button id="btn-exit-focus-chain-fs" class="icon-btn active">← 返回完整全景</button>`
      : '';
    exitSlotFs.querySelector('#btn-exit-focus-chain-fs')?.addEventListener('click', () => exitFocusChainInPlace());
  }
}

function exitFocusChainInPlace() {
  state.dagFocusChainId = '';
  state.dagSpotlightMode = 'neighbors';
  if (state.mapMode === 'graph' && dagCanvasHandle) {
    syncDagHudControlsDom();
    void loadDagLayout({ preserveViewport: false });
  } else {
    render();
  }
}

function jumpOrRevealConceptOnDag(targetId) {
  const g = activeGraphRef();
  if (!targetId || !g) return;
  state.selectedConceptId = targetId;
  if (state.mapMode !== 'graph' || !dagCanvasHandle) {
    render();
    return;
  }
  const inCurrent = Boolean(state.dagLayout?.nodes?.some((n) => n.conceptId === targetId));
  if (!inCurrent) {
    if (state.dagFocusChainId) {
      state.dagFocusChainId = '';
      state.dagSpotlightMode = 'neighbors';
      showToast(`「${conceptNameById(targetId)}」不在当前隔离链中，已自动切回完整图定位`);
    } else if (effectiveDagScope() === 'local') {
      state.dagFocusConceptId = targetId;
    }
    syncDagHudControlsDom();
    void loadDagLayout({ preserveViewport: false, focusAfterId: targetId });
    return;
  }
  const cardOffsetX = window.innerWidth > 680 ? -160 : 0;
  dagCanvasHandle.focusNode(targetId, { targetScale: Math.max(0.95, dagCanvasHandle.getTransform()?.scale || 0.95), offsetX: cardOffsetX });
  dagCanvasHandle.setSpotlight(targetId, {
    mode: state.dagSpotlightMode === 'none' ? 'neighbors' : state.dagSpotlightMode,
    planStepIds: [...planStepMapForGraph(g).keys()],
  });
  syncDagOverlayDom();
  positionDagNodeCard();
}

function syncDagOverlayDom() {
  const card = document.getElementById('dag-node-card');
  if (card) {
    if (!state.selectedConceptId || !state.workspace?.concepts?.[state.selectedConceptId]) {
      card.classList.add('hidden');
      card.innerHTML = '';
    } else {
      card.classList.remove('hidden');
      card.innerHTML = renderConceptDetailInner(state.selectedConceptId, { inCanvas: true });
      bindConceptDetailEvents(card);
    }
  }
  const legend = document.getElementById('dag-legend-bar');
  if (legend) {
    const g = activeGraphRef();
    const c = g?.counts || statusCountsSummary();
    legend.innerHTML = renderLegendItemsHtml(c);
  }
}

// ---------- Global Ctrl+F Floating Find Engine ----------

function ensureGlobalFindBar() {
  let bar = document.getElementById('global-find-bar');
  if (bar) return bar;
  bar = document.createElement('div');
  bar.id = 'global-find-bar';
  bar.className = 'global-find-bar hidden';
  bar.setAttribute('role', 'search');
  bar.setAttribute('aria-label', '页面内搜索');
  bar.innerHTML = `
    <span style="font-size:13px;opacity:0.75;user-select:none">🔍</span>
    <input id="global-find-input" class="global-find-input" type="text" placeholder="搜索当前页 (Enter 下一个)…" autocomplete="off" spellcheck="false" />
    <span id="global-find-count" class="global-find-count"></span>
    <button id="btn-find-prev" class="global-find-btn" title="上一个 (Shift+Enter / ↑)" aria-label="上一个">↑</button>
    <button id="btn-find-next" class="global-find-btn" title="下一个 (Enter / ↓)" aria-label="下一个">↓</button>
    <button id="btn-find-close" class="global-find-btn" title="关闭 (Esc)" aria-label="关闭">✕</button>
  `;
  document.body.appendChild(bar);

  const inp = bar.querySelector('#global-find-input');
  inp.addEventListener('compositionstart', () => {
    findComposing = true;
  });
  inp.addEventListener('compositionend', () => {
    findComposing = false;
    state.find.query = inp.value;
    runGlobalFind({ jump: true, preserveIndex: false });
  });
  inp.addEventListener('input', () => {
    state.find.query = inp.value;
    if (!findComposing) runGlobalFind({ jump: true, preserveIndex: false });
  });
  inp.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      closeGlobalFind();
      return;
    }
    if (e.isComposing || findComposing) return;
    if (e.key === 'Enter') {
      e.preventDefault();
      if (state.find.total > 0) stepGlobalFind(e.shiftKey ? -1 : 1);
      else runGlobalFind({ jump: true, preserveIndex: false });
    } else if (e.key === 'ArrowDown' && state.find.total > 0) {
      e.preventDefault();
      stepGlobalFind(1);
    } else if (e.key === 'ArrowUp' && state.find.total > 0) {
      e.preventDefault();
      stepGlobalFind(-1);
    }
  });
  bar.querySelector('#btn-find-prev').addEventListener('click', () => {
    stepGlobalFind(-1);
    inp.focus();
  });
  bar.querySelector('#btn-find-next').addEventListener('click', () => {
    stepGlobalFind(1);
    inp.focus();
  });
  bar.querySelector('#btn-find-close').addEventListener('click', () => {
    closeGlobalFind();
  });
  return bar;
}

function syncGlobalFindBarDom() {
  const bar = ensureGlobalFindBar();
  bar.classList.toggle('hidden', !state.find.open);
  const inp = bar.querySelector('#global-find-input');
  if (inp && inp.value !== state.find.query) inp.value = state.find.query;
  const countEl = bar.querySelector('#global-find-count');
  const prevBtn = bar.querySelector('#btn-find-prev');
  const nextBtn = bar.querySelector('#btn-find-next');
  const hasQuery = Boolean(state.find.query.trim());
  const total = state.find.total || 0;
  if (countEl) {
    if (!hasQuery) {
      countEl.textContent = '';
      countEl.classList.remove('empty');
    } else if (total === 0) {
      countEl.textContent = '0 / 0';
      countEl.classList.add('empty');
    } else {
      countEl.textContent = `${state.find.index + 1} / ${total}`;
      countEl.classList.remove('empty');
    }
  }
  if (prevBtn) prevBtn.disabled = total <= 0;
  if (nextBtn) nextBtn.disabled = total <= 0;
}

function clearDomFindMarks() {
  const appRoot = document.getElementById('app');
  if (!appRoot) return;
  const touchedParents = new Set();
  appRoot.querySelectorAll('mark.ol-find-mark').forEach((mark) => {
    const parent = mark.parentNode;
    if (!parent) return;
    while (mark.firstChild) parent.insertBefore(mark.firstChild, mark);
    mark.remove();
    touchedParents.add(parent);
  });
  touchedParents.forEach((p) => {
    try {
      p.normalize();
    } catch {
      // ignore detached parent
    }
  });
  appRoot.querySelectorAll('.dag-list-row.find-hit, .dag-list-row.find-current').forEach((el) => {
    el.classList.remove('find-hit', 'find-current');
  });
  appRoot.querySelectorAll('.card-bank-item.find-hit, .card-bank-item.find-current').forEach((el) => {
    el.classList.remove('find-hit', 'find-current');
  });
}

function clearFindHighlights() {
  clearDomFindMarks();
  dagCanvasHandle?.setSearchMatches([], '');
}

function highlightDomMatches(roots, queryLower) {
  const hits = [];
  const skipSelector = 'script, style, svg, textarea, input, select, .hidden, #global-find-bar, #float-popover, .toast, mark.ol-find-mark';
  for (const root of roots) {
    if (!root) continue;
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    let node;
    while ((node = walker.nextNode())) {
      const val = node.nodeValue || '';
      if (!val.trim()) continue;
      const parentEl = node.parentElement;
      if (!parentEl || parentEl.closest(skipSelector)) continue;
      const lower = val.toLowerCase();
      let pos = 0;
      const ranges = [];
      while ((pos = lower.indexOf(queryLower, pos)) >= 0) {
        ranges.push([pos, pos + queryLower.length]);
        pos += Math.max(1, queryLower.length);
      }
      if (ranges.length) hits.push({ node, ranges });
    }
  }
  const marks = [];
  for (const { node, ranges } of hits) {
    const nodeMarks = [];
    for (let i = ranges.length - 1; i >= 0; i--) {
      const [s, e] = ranges[i];
      const mid = node.splitText(s);
      mid.splitText(e - s);
      const m = document.createElement('mark');
      m.className = 'ol-find-mark';
      mid.parentNode.insertBefore(m, mid);
      m.appendChild(mid);
      nodeMarks.push(m);
    }
    nodeMarks.reverse();
    marks.push(...nodeMarks);
  }
  return marks;
}

function applyDomFindCurrent(scroll = true) {
  const marks = state.find.matches || [];
  document.querySelectorAll('#app .card-bank-item.find-hit, #app .card-bank-item.find-current').forEach((el) => {
    el.classList.remove('find-hit', 'find-current');
  });
  marks.forEach((m, idx) => {
    if (!m || !m.isConnected) return;
    m.classList.toggle('current', idx === state.find.index);
    const card = m.closest('.card-bank-item');
    if (card) {
      card.classList.add('find-hit');
      if (idx === state.find.index) card.classList.add('find-current');
    }
  });
  const cur = marks[state.find.index];
  if (scroll && cur && cur.isConnected) {
    cur.scrollIntoView({ behavior: 'smooth', block: 'center', inline: 'nearest' });
  }
}

function applyListFindCurrent(scroll = true) {
  const q = state.find.query.trim().toLowerCase();
  const ids = state.find.matches || [];
  const curId = ids[state.find.index] || '';
  const hitSet = new Set(ids);
  document.querySelectorAll('.dag-list-row[data-select-list-concept]').forEach((row) => {
    const cid = row.getAttribute('data-select-list-concept') || '';
    row.classList.toggle('find-hit', hitSet.has(cid));
    row.classList.toggle('find-current', cid === curId);
    row.classList.toggle('selected', Boolean(curId) && cid === curId);
  });
  if (curId) {
    state.selectedConceptId = curId;
    const inspector = document.getElementById('dag-list-inspector');
    if (inspector) {
      inspector.innerHTML = renderConceptDetailInner(curId, { inCanvas: false });
      bindConceptDetailEvents(inspector);
    }
    const row = document.querySelector(`.dag-list-row[data-select-list-concept="${CSS.escape(curId)}"]`);
    if (scroll && row) {
      row.scrollIntoView({ behavior: 'smooth', block: 'center', inline: 'nearest' });
    }
  }
  clearDomFindMarks();
  document.querySelectorAll('.dag-list-row[data-select-list-concept]').forEach((row) => {
    const cid = row.getAttribute('data-select-list-concept') || '';
    row.classList.toggle('find-hit', hitSet.has(cid));
    row.classList.toggle('find-current', cid === curId);
  });
  if (q) {
    const marks = highlightDomMatches(
      [document.querySelector('.dag-list-panel'), document.getElementById('dag-list-inspector')],
      q
    );
    marks.forEach((m) => {
      const inCurRow = curId && m.closest(`.dag-list-row[data-select-list-concept="${CSS.escape(curId)}"]`);
      const inInspector = m.closest('#dag-list-inspector');
      if (inCurRow || inInspector) m.classList.add('current');
    });
  }
}

function focusDagSearchMatch(targetId) {
  const g = activeGraphRef();
  if (!targetId || !g || !dagCanvasHandle) return;
  const inCurrent = Boolean(state.dagLayout?.nodes?.some((n) => n.conceptId === targetId));
  if (!inCurrent) {
    if (state.dagFocusChainId) {
      state.dagFocusChainId = '';
      state.dagSpotlightMode = 'neighbors';
      showToast(`「${conceptNameById(targetId)}」不在当前隔离链中，已自动切回完整图定位`);
    } else if (state.dagHideSolid && statusOfConcept(targetId).status === 'solid') {
      state.dagHideSolid = false;
      showToast(`「${conceptNameById(targetId)}」属于已隐藏的稳固节点，已自动展开定位`);
    } else if (effectiveDagScope() === 'local') {
      state.dagFocusConceptId = targetId;
    }
    syncDagHudControlsDom();
    void loadDagLayout({ preserveViewport: false, focusAfterId: targetId, selectAfter: false });
    return;
  }
  let offsetX = 0;
  const openCard = document.querySelector('#dag-node-card:not(.hidden)');
  if (openCard && window.innerWidth > 680) {
    const stageEl = openCard.parentElement;
    if (stageEl) {
      const cr = openCard.getBoundingClientRect();
      const sr = stageEl.getBoundingClientRect();
      const cardCenterRel = (cr.left + cr.right) / 2 - sr.left;
      offsetX = cardCenterRel < sr.width / 2 ? 170 : -170;
    }
  }
  dagCanvasHandle.focusNode(targetId, {
    targetScale: Math.max(0.92, dagCanvasHandle.getTransform()?.scale || 0.92),
    offsetX,
  });
  dagCanvasHandle.setSearchMatches(state.find.matches, targetId);
}

function runGlobalFind({ jump = true, preserveIndex = false } = {}) {
  const rawQ = String(state.find.query || '');
  const q = rawQ.trim().toLowerCase();
  const prevMode = state.find.mode;
  const prevCurKey =
    preserveIndex && (prevMode === 'dag' || prevMode === 'list')
      ? state.find.matches[state.find.index] || ''
      : '';
  const prevIdx = preserveIndex ? state.find.index : 0;

  clearFindHighlights();

  if (!state.find.open || !q) {
    state.find.mode = '';
    state.find.matches = [];
    state.find.total = 0;
    state.find.index = 0;
    syncGlobalFindBarDom();
    return;
  }

  const ws = state.workspace;
  const graph = activeGraphRef(ws);

  // 1) Active Modal takes priority over background content
  const modalCard = state.modal ? document.querySelector('#modal-backdrop .modal-card') : null;
  if (modalCard) {
    const marks = highlightDomMatches([modalCard], q);
    state.find.mode = 'dom';
    state.find.matches = marks;
    state.find.total = marks.length;
    state.find.index = marks.length ? Math.min(prevIdx, marks.length - 1) : 0;
    if (marks.length) applyDomFindCurrent(jump);
    syncGlobalFindBarDom();
    return;
  }

  // 2) DAG Graph View (inline or fullscreen)
  if (state.view === 'map' && state.mapMode === 'graph' && graph) {
    const graphIds = Array.isArray(graph.nodeIds) && graph.nodeIds.length
      ? graph.nodeIds
      : Object.keys(ws?.concepts || {});
    const layoutPos = new Map();
    for (const n of state.dagLayout?.nodes || []) {
      layoutPos.set(n.conceptId, { layer: n.layerIndex ?? 999, y: n.y ?? 0, x: n.x ?? 0 });
    }
    const matchedIds = graphIds
      .filter((id) => {
        const c = ws?.concepts?.[id];
        if (!c) return false;
        return `${c.name || ''} ${(c.aliases || []).join(' ')} ${c.summary || ''}`.toLowerCase().includes(q);
      })
      .sort((a, b) => {
        const pa = layoutPos.get(a);
        const pb = layoutPos.get(b);
        if (pa && !pb) return -1;
        if (!pa && pb) return 1;
        if (pa && pb) return pa.layer - pb.layer || pa.y - pb.y || pa.x - pb.x;
        return String(ws?.concepts?.[a]?.name || a).localeCompare(String(ws?.concepts?.[b]?.name || b));
      });
    state.find.mode = 'dag';
    state.find.matches = matchedIds;
    state.find.total = matchedIds.length;
    if (prevCurKey && matchedIds.includes(prevCurKey)) {
      state.find.index = matchedIds.indexOf(prevCurKey);
    } else {
      state.find.index = matchedIds.length ? Math.min(prevIdx, matchedIds.length - 1) : 0;
    }
    const curId = matchedIds[state.find.index] || '';
    dagCanvasHandle?.setSearchMatches(matchedIds, curId);
    if (jump && curId) focusDagSearchMatch(curId);
    syncGlobalFindBarDom();
    return;
  }

  // 3) DAG List View
  if (state.view === 'map' && state.mapMode === 'list') {
    const rowIds = [...document.querySelectorAll('.dag-list-row[data-select-list-concept]')].map(
      (el) => el.getAttribute('data-select-list-concept') || ''
    );
    const matchedIds = rowIds.filter((id) => {
      const c = ws?.concepts?.[id];
      if (!c) return false;
      const cat = Array.isArray(c.categories)
        ? c.categories.map((x) => (Array.isArray(x) ? x.join(' ') : x)).join(' ')
        : '';
      return `${c.name || ''} ${(c.aliases || []).join(' ')} ${c.summary || ''} ${cat}`.toLowerCase().includes(q);
    });
    state.find.mode = 'list';
    state.find.matches = matchedIds;
    state.find.total = matchedIds.length;
    if (prevCurKey && matchedIds.includes(prevCurKey)) {
      state.find.index = matchedIds.indexOf(prevCurKey);
    } else {
      state.find.index = matchedIds.length ? Math.min(prevIdx, matchedIds.length - 1) : 0;
    }
    if (matchedIds.length) applyListFindCurrent(jump);
    syncGlobalFindBarDom();
    return;
  }

  // 4) Review View: auto-expand collapsed bank answers (or flip flashcard) when match sits in answer
  if (state.view === 'review' && ws?.reviewQueue) {
    const items = ws.reviewQueue.items || [];
    if (document.querySelector('.card-bank-list')) {
      let expandedAny = false;
      for (const entry of items) {
        const key = reviewEntryKey(entry);
        if (state.expandedBankIds.has(key)) continue;
        const info = reviewEntryTexts(entry);
        const answerHay = `${info.back || ''} ${info.gap || ''} ${info.source || ''}`.toLowerCase();
        if (answerHay.includes(q)) {
          state.expandedBankIds.add(key);
          expandedAny = true;
        }
      }
      if (expandedAny) render({ skipGlobalFind: true });
    } else if (document.getElementById('flashcard-box') && !state.flashFlipped) {
      const retestEntry = state.retestItemKey ? items.find((x) => reviewEntryKey(x) === state.retestItemKey) : null;
      const practiceList = retestEntry ? [retestEntry] : items.filter((x) => x.due);
      if (practiceList.length) {
        const idx = ((state.flashIdx % practiceList.length) + practiceList.length) % practiceList.length;
        const info = reviewEntryTexts(practiceList[idx]);
        const frontHas = `${info.badge || ''} ${info.front || ''}`.toLowerCase().includes(q);
        const backHas = `${info.back || ''} ${info.gap || ''} ${info.source || ''}`.toLowerCase().includes(q);
        if (!frontHas && backHas) {
          state.flashFlipped = true;
          render({ skipGlobalFind: true });
        }
      }
    }
  }

  // 5) General DOM text search (Learn view, Review view, open margin notes card)
  const roots = [document.querySelector('.main-stage')];
  if (state.notesOpen) roots.push(document.getElementById('notes-float-card'));
  const marks = highlightDomMatches(roots, q);
  state.find.mode = 'dom';
  state.find.matches = marks;
  state.find.total = marks.length;
  state.find.index = marks.length ? Math.min(prevIdx, marks.length - 1) : 0;
  if (marks.length) applyDomFindCurrent(jump);
  syncGlobalFindBarDom();
}

function stepGlobalFind(delta) {
  if (!state.find.open || state.find.total <= 0) return;
  const total = state.find.total;
  state.find.index = ((state.find.index + delta) % total + total) % total;
  syncGlobalFindBarDom();
  if (state.find.mode === 'dag') {
    const curId = state.find.matches[state.find.index];
    dagCanvasHandle?.setSearchMatches(state.find.matches, curId);
    focusDagSearchMatch(curId);
  } else if (state.find.mode === 'list') {
    applyListFindCurrent(true);
  } else {
    applyDomFindCurrent(true);
  }
}

function openGlobalFind() {
  const bar = ensureGlobalFindBar();
  const sel = String(window.getSelection?.()?.toString() || '').trim();
  if (!state.find.open && sel.length >= 1 && sel.length <= 60 && !/\r|\n/.test(sel)) {
    state.find.query = sel;
  }
  state.find.open = true;
  syncGlobalFindBarDom();
  const inp = bar.querySelector('#global-find-input');
  if (inp) {
    inp.focus();
    inp.select();
  }
  if (state.find.query.trim()) {
    runGlobalFind({ jump: true, preserveIndex: false });
  }
}

function closeGlobalFind() {
  if (!state.find.open) return;
  state.find.open = false;
  state.find.matches = [];
  state.find.total = 0;
  state.find.index = 0;
  state.find.mode = '';
  clearFindHighlights();
  syncGlobalFindBarDom();
}

// ---------- SVG Step Engine & Anchor Highlighting ----------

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
  for (let i = segments.length - 1; i >= 0; i--) {
    const { node: tn, localStart, localEnd } = segments[i];
    if (localEnd <= localStart) continue;
    const mid = tn.splitText(localStart);
    mid.splitText(localEnd - localStart);
    const mark = document.createElement('mark');
    mark.className = 'anchor-mark';
    mark.setAttribute('data-focus-note', noteId);
    mark.title = '点击查看本页旁白小卡片';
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
    if (!targets.length) targets = [...document.querySelectorAll('[data-anchor-scope="true"]')];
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
  const activeSlug = activeSlugOf(ws);
  const c = statusCountsSummary(ws);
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
        <span id="topbar-stat-chip" class="stat-chip" title="当前科目已稳固掌握数与待复习数">稳固 ${c.solid}/${c.total} · 待复习 ${c.review}</span>
        ${!state.canMessage ? `<span class="stat-chip" title="当前窗口未绑定活动对话（如空白新对话或左侧栏独立打开）；在已开聊对话的右侧打开后，点按钮会自动直发给 AI">未绑定对话</span>` : ''}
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
  const walk = (pid, depth) => {
    for (const item of byParent.get(pid) || []) {
      ordered.push({ ...item, depth });
      walk(item.id, depth + 1);
    }
  };
  walk('__root__', 0);

  const q = state.treeSearch.trim().toLowerCase();
  const visibleItems = q ? ordered.filter((p) => `${p.title} ${p.topic || ''}`.toLowerCase().includes(q)) : ordered;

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
    : `<div style="padding:14px;color:var(--ol-muted);font-size:12px">${pages.length ? '没有匹配的课程记录' : '还没有课程记录，从依赖图或对话开始第一课后会自动收纳在这里。'}</div>`;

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

// ---------- v3.0 Dependency Graph View (The Single Hero of 🗺️ 图谱) ----------

function renderLegendItemsHtml(counts) {
  return `
    <span class="dag-legend-item"><span class="status-dot unlearned"></span>未学 ${counts.unlearned || 0}</span>
    <span class="dag-legend-item"><span class="status-dot shallow"></span>浅学 ${counts.shallow || 0}</span>
    <span class="dag-legend-item"><span class="status-dot review"></span>待复习 ${counts.review || 0}</span>
    <span class="dag-legend-item"><span class="status-dot solid"></span>稳固 ${counts.solid || 0}</span>
  `;
}

function renderConceptDetailInner(conceptId, { inCanvas = false } = {}) {
  const ws = state.workspace;
  const concept = ws?.concepts?.[conceptId];
  if (!concept) return '<div style="color:var(--ol-muted);font-size:12.5px">点击任意概念节点查看详情、改状态或开课。</div>';

  const st = statusOfConcept(conceptId, ws);
  const rec = ws?.learningRecords?.[conceptId];
  const graph = activeGraphRef(ws);
  const layout = state.dagLayout;
  const nodeMeta = layout?.nodes?.find((n) => n.conceptId === conceptId);
  const prereqIds = layout?.adjacency?.prereqsById?.[conceptId] || [];
  const parentIds = layout?.adjacency?.dependentsById?.[conceptId] || [];
  const candidateEdges = (graph?.candidates || []).filter(
    (e) => e.status === 'candidate' && (e.dependentId === conceptId || e.prerequisiteId === conceptId)
  );
  const linkedPages = validLinkedPagesForConcept(conceptId, ws).slice(-2);
  const stMeta = STATUS_META[st.status] || STATUS_META.unlearned;
  const sourceLabel =
    st.source === 'calibration'
      ? '学习者自评'
      : st.source === 'verified'
        ? '微输出已验证'
        : st.source === 'mistake'
          ? '存在开放错题'
          : st.source === 'recall'
            ? '遗忘曲线判定'
            : st.source === 'exposure'
              ? '已接触未通关'
              : '尚无学习记录';

  const reviewDateStr =
    st.status === 'solid' && st.reviewAfter
      ? `复查日 ${st.reviewAfter}`
      : st.nextCheckAt
        ? `下次检查 ${st.nextCheckAt}`
        : '';

  return `
    <div style="display:flex;justify-content:space-between;align-items:flex-start;gap:8px;flex-shrink:0">
      <div style="min-width:0">
        <div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap">
          <span class="kb-tag">${esc(ROLE_LABELS[nodeMeta?.role] || '知识概念')}</span>
          <span style="font-size:11px;color:var(--ol-muted)">${esc(sourceLabel)}${reviewDateStr ? ` · ${esc(reviewDateStr)}` : ''}</span>
        </div>
        <div style="font-size:14.5px;font-weight:750;margin-top:3px;line-height:1.35">${esc(concept.name)}</div>
      </div>
      ${inCanvas ? `<button id="btn-close-dag-card" class="icon-btn" style="height:24px;padding:0 7px;flex-shrink:0">✕</button>` : ''}
    </div>

    <div class="dag-card-scroll">
    ${concept.summary ? `<div style="font-size:12.5px;line-height:1.6;color:var(--ol-text)">${fmtRich(concept.summary)}</div>` : ''}
    <div style="font-size:12px;color:var(--ol-muted);background:var(--ol-surface);padding:6px 9px;border-radius:8px;line-height:1.5">
      <strong>${stMeta.dot} ${stMeta.label}</strong>（${st.status === 'review' && st.effectiveLevel === 0 ? '待复查巩固' : `${st.effectiveLevel}/5 ${LEVEL_LABELS[st.effectiveLevel] || ''}`}）${
        st.reasonDetail && !/^[a-zA-Z0-9_-]{3,24}$/.test(st.reasonDetail) ? `· ${esc(st.reasonDetail)}` : ''
      }
      ${st.openMistakeCount > 0 ? `<div style="color:var(--ol-danger);margin-top:2px">⚠ 有 ${st.openMistakeCount} 条开放错题待攻克</div>` : ''}
    </div>

    <div>
      <div style="font-size:11.5px;font-weight:700;color:var(--ol-muted);margin-bottom:5px">手动修正状态（同步写入记忆档案）</div>
      <div class="dag-calib-row">
        ${['unlearned', 'shallow', 'review', 'solid']
          .map(
            (code) => `<button class="dag-calib-btn ${st.status === code ? 'active' : ''}" data-calib-concept="${esc(conceptId)}" data-calib-status="${code}">${STATUS_META[code].dot} ${STATUS_META[code].short}</button>`
          )
          .join('')}
      </div>
      ${
        st.status === 'solid'
          ? `<div style="display:flex;align-items:center;gap:6px;margin-top:6px;font-size:11.5px;color:var(--ol-muted)">
              <span>轻检日期：</span>
              <input id="calib-review-after" type="date" value="${esc(st.reviewAfter || rec?.calibration?.reviewAfter || '')}" style="height:24px;padding:0 6px;border:1px solid var(--ol-border);border-radius:6px;background:var(--ol-bg);color:var(--ol-text);font-size:11.5px" />
              <button class="flash-subtle-link" data-save-review-after="${esc(conceptId)}">保存</button>
            </div>`
          : ''
      }
    </div>

    ${
      prereqIds.length
        ? `<div>
            <div style="font-size:11.5px;font-weight:700;color:var(--ol-muted);margin-bottom:4px">前置依赖（${prereqIds.length}）</div>
            <div class="dag-dep-chips">
              ${prereqIds
                .map((pid) => {
                  const pst = statusOfConcept(pid, ws).status;
                  return `<button class="dag-dep-chip" data-jump-concept="${esc(pid)}"><span class="status-dot ${pst}"></span>${esc(conceptNameById(pid, ws))}</button>`;
                })
                .join('')}
            </div>
          </div>`
        : ''
    }

    ${
      parentIds.length
        ? `<div>
            <div style="font-size:11.5px;font-weight:700;color:var(--ol-muted);margin-bottom:4px">支撑的上层概念（${parentIds.length}）</div>
            <div class="dag-dep-chips">
              ${parentIds
                .map((pid) => {
                  const pst = statusOfConcept(pid, ws).status;
                  return `<button class="dag-dep-chip" data-jump-concept="${esc(pid)}"><span class="status-dot ${pst}"></span>${esc(conceptNameById(pid, ws))}</button>`;
                })
                .join('')}
            </div>
          </div>`
        : ''
    }

    ${
      candidateEdges.length
        ? `<div style="display:flex;flex-direction:column;gap:5px">
            <div style="font-size:11.5px;font-weight:700;color:var(--ol-warning)">待核实候选关系（${candidateEdges.length}）</div>
            ${candidateEdges
              .map(
                (ce) => `
              <div class="dag-candidate-row">
                <span style="min-width:0;line-height:1.4">${esc(conceptNameById(ce.dependentId, ws))} → ${esc(conceptNameById(ce.prerequisiteId, ws))}${ce.reason ? `<br><span style="color:var(--ol-muted)">${esc(ce.reason)}</span>` : ''}</span>
                <div style="display:flex;gap:4px;flex-shrink:0">
                  <button class="primary-btn" style="padding:3px 7px;font-size:11px" data-cand-edge="${esc(ce.id)}" data-cand-decision="confirm">✓ 确认</button>
                  <button class="secondary-btn" style="padding:3px 7px;font-size:11px" data-cand-edge="${esc(ce.id)}" data-cand-decision="reject">✕ 忽略</button>
                </div>
              </div>`
              )
              .join('')}
          </div>`
        : ''
    }

    </div>
    <div class="dag-card-actions">
      <button class="primary-btn" style="font-size:12px;padding:6px 10px" data-node-deep="${esc(conceptId)}">🚀 深挖学习</button>
      <button class="secondary-btn" style="font-size:12px;padding:6px 10px" data-node-quick="${esc(conceptId)}">⚡ 速解</button>
      ${
        linkedPages.length
          ? `<button class="secondary-btn" style="font-size:12px;padding:6px 10px" data-jump-page="${esc(linkedPages[linkedPages.length - 1].id)}">📖 回看课程</button>`
          : ''
      }
      ${
        inCanvas
          ? `<button class="icon-btn" style="height:28px;font-size:11.5px" data-toggle-spotlight-mode="1">${state.dagSpotlightMode === 'chain' ? '仅直连前后置' : '亮完整追溯链'}</button>
             <button class="icon-btn ${state.dagFocusChainId === conceptId ? 'active' : ''}" style="height:28px;font-size:11.5px" data-toggle-focus-chain="${esc(conceptId)}">${state.dagFocusChainId === conceptId ? '← 返回完整全景' : '🔍 隔离重排此链'}</button>`
          : ''
      }
      ${
        inCanvas && effectiveDagScope() === 'local'
          ? `<button class="icon-btn" style="height:28px;font-size:11.5px" data-center-local="${esc(conceptId)}">🎯 聚焦此点</button>`
          : ''
      }
    </div>
  `;
}

function renderPlanPopover() {
  if (!state.planPopoverOpen) return '';
  return `
    <div id="dag-plan-popover" class="dag-plan-popover">
      <div style="display:flex;align-items:center;gap:10px;flex-wrap:wrap;font-size:12.5px">
        <label style="display:inline-flex;align-items:center;gap:5px">
          <span>本次可用</span>
          <input id="plan-minutes-input" type="number" min="5" max="180" step="5" value="${state.planMinutes}" style="width:62px;height:28px;padding:0 6px;border:1px solid var(--ol-border);border-radius:7px;background:var(--ol-surface);color:var(--ol-text)" />
          <span>分钟</span>
        </label>
        <div style="display:inline-flex;align-items:center;gap:4px">
          <span>当前精力：</span>
          ${[
            ['low', '低'],
            ['medium', '中'],
            ['high', '高'],
          ]
            .map(
              ([val, lbl]) => `<button class="icon-btn ${state.planEnergy === val ? 'active' : ''}" data-plan-energy="${val}" style="height:26px;padding:0 8px">${lbl}</button>`
            )
            .join('')}
        </div>
      </div>
      <div style="display:flex;align-items:center;gap:6px">
        <button id="btn-cancel-plan-pop" class="secondary-btn" style="padding:5px 10px;font-size:12px">取消</button>
        <button id="btn-confirm-plan-req" class="primary-btn" style="padding:5px 12px;font-size:12px">🤖 结合全量画像生成学习计划</button>
      </div>
    </div>
  `;
}

function renderActivePlanBar(graph) {
  const plan = graph?.activePlan;
  if (!plan || !Array.isArray(plan.steps) || !plan.steps.length) return '';
  return `
    <div id="dag-plan-bar" class="dag-plan-bar">
      <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap">
        <strong style="font-size:12.5px;color:var(--ol-accent)">🧭 AI 推荐学习路径（点步骤在图上定位或直接开课）</strong>
        <span style="font-size:11.5px;color:var(--ol-muted)">${esc(plan.rationale || '')}</span>
      </div>
      <div class="dag-plan-steps">
        ${plan.steps
          .map(
            (st) => `
          <button class="dag-plan-step-btn ${state.selectedConceptId === st.conceptId ? 'active' : ''}" data-plan-step-concept="${esc(st.conceptId)}" title="${esc(st.why || '')}">
            <span class="dag-plan-step-num">${st.stepNo}</span>
            <span>${esc(conceptNameById(st.conceptId))}</span>
            <span style="opacity:0.75;font-size:11px">· ${esc(ACTION_LABELS[st.action] || st.action)}${st.estMinutes ? ` ${st.estMinutes}分` : ''}</span>
          </button>`
          )
          .join('')}
      </div>
    </div>
  `;
}

function renderDagListMode(ws, graph) {
  const allIds = Object.keys(ws.concepts || {});
  const candConceptIds = new Set(
    (graph?.candidates || [])
      .filter((e) => e.status === 'candidate')
      .flatMap((e) => [e.dependentId, e.prerequisiteId])
  );

  const filtered = allIds.filter((id) => {
    const st = statusOfConcept(id, ws).status;
    if (state.dagListFilter === 'candidates' && !candConceptIds.has(id)) return false;
    if (['unlearned', 'shallow', 'review', 'solid'].includes(state.dagListFilter) && st !== state.dagListFilter) return false;
    return true;
  });

  const selectedId =
    state.selectedConceptId && filtered.includes(state.selectedConceptId)
      ? state.selectedConceptId
      : filtered[0] || '';

  return `
    <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap">
      <div class="sub-switch">
        ${[
          ['all', `全部 (${allIds.length})`],
          ['review', '🔴 待复习'],
          ['shallow', '🟡 浅学'],
          ['unlearned', '⚪ 未学'],
          ['solid', '🟢 稳固'],
          ...(candConceptIds.size ? [['candidates', `⚠ 候选 (${candConceptIds.size})`]] : []),
        ]
          .map(
            ([k, lbl]) => `<button class="sub-tab ${state.dagListFilter === k ? 'active' : ''}" data-list-filter="${k}">${lbl}</button>`
          )
          .join('')}
      </div>
    </div>

    <div class="dag-list-layout">
      <div class="dag-list-panel">
        ${
          filtered.length
            ? filtered
                .map((id) => {
                  const c = ws.concepts[id];
                  const st = statusOfConcept(id, ws);
                  const cat = Array.isArray(c.categories) && c.categories.length
                    ? (Array.isArray(c.categories[0]) ? c.categories[0].join(' › ') : c.categories[0])
                    : '';
                  return `
                    <button class="dag-list-row ${id === selectedId ? 'selected' : ''}" data-select-list-concept="${esc(id)}">
                      <div style="display:flex;align-items:center;gap:8px;min-width:0">
                        <span class="status-dot ${st.status}"></span>
                        <div style="min-width:0">
                          <div style="font-size:13.5px;font-weight:650;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${esc(c.name)}</div>
                          ${cat ? `<div style="font-size:11px;color:var(--ol-muted)">${esc(cat)}</div>` : ''}
                        </div>
                      </div>
                      <span class="kb-tag">${STATUS_META[st.status].short} · ${st.effectiveLevel}/5</span>
                    </button>`;
                })
                .join('')
            : '<div class="empty-hero" style="padding:24px"><p>当前筛选下没有匹配的知识概念。</p></div>'
        }
      </div>
      <aside class="dag-list-inspector" id="dag-list-inspector">
        ${selectedId ? renderConceptDetailInner(selectedId, { inCanvas: false }) : '<div style="color:var(--ol-muted)">点左侧任意概念查看详情。</div>'}
      </aside>
    </div>
  `;
}

function renderMapView() {
  const ws = state.workspace;
  const subj = ws?.subject;
  if (!subj) {
    return `<div class="empty-hero"><h3>尚无科目档案</h3><p>在左侧聊天框说出你想深入学习的主题，AI 会先为你拆出完整原子知识依赖网。</p></div>`;
  }

  const graphs = ws.dependencyGraphs || [];
  const graph = activeGraphRef(ws);
  const conceptTotal = Object.keys(ws.concepts || {}).length;
  const scope = effectiveDagScope();

  const graphPicker =
    graphs.length > 1
      ? `<select id="dag-graph-select" class="dag-graph-select" aria-label="切换目标依赖图">
          ${graphs.map((g) => `<option value="${esc(g.id)}" ${g.id === graph?.id ? 'selected' : ''}>🎯 ${esc(g.title)}</option>`).join('')}
        </select>`
      : graph
        ? `<strong style="font-size:14px">🎯 ${esc(graph.title)}</strong>`
        : `<strong style="font-size:14px">🕸️ 知识依赖图</strong>`;

  const headBar = `
    <div class="dag-head-bar">
      <div class="dag-head-left">
        ${graphPicker}
        <div class="sub-switch">
          <button class="sub-tab ${state.mapMode === 'graph' ? 'active' : ''}" data-map-mode="graph">🕸️ 依赖图</button>
          <button class="sub-tab ${state.mapMode === 'list' ? 'active' : ''}" data-map-mode="list">📋 清单 (${conceptTotal})</button>
        </div>
      </div>
      <div class="dag-head-right">
        ${
          graph
            ? `<button id="btn-ask-ai-plan" class="primary-btn" style="padding:5px 11px;font-size:12.5px">🤖 问问 AI 推荐怎么学</button>`
            : `<button id="btn-request-first-dag" class="primary-btn" style="padding:5px 11px;font-size:12.5px">🕸️ 让 AI 拆解完整依赖网</button>`
        }
      </div>
    </div>
  `;

  if (state.mapMode === 'list') {
    return `<div class="dag-shell">${headBar}${renderPlanPopover()}${renderDagListMode(ws, graph)}</div>`;
  }

  if (!graph) {
    const c = statusCountsSummary(ws);
    return `
      <div class="dag-shell">
        ${headBar}
        <div class="empty-hero">
          <h3>准备好按 v3.0 依赖网从头起步了</h3>
          <p>当前科目已保留 <strong>${c.total}</strong> 个概念档案（稳固 ${c.solid} · 浅学 ${c.shallow} · 待复习 ${c.review} · 未学 ${c.unlearned}）。在左侧聊天框提出你的研究问题，AI 第一轮会为你生成自顶向下的完整多父原子依赖网并自动对接你的熟练度染 4 色。</p>
          <div style="display:flex;gap:8px;justify-content:center;flex-wrap:wrap">
            <button id="btn-request-first-dag-hero" class="primary-btn">🕸️ 让 AI 为新大问题生成完整依赖网</button>
            ${conceptTotal > 0 ? `<button class="secondary-btn" data-map-mode="list">📋 查看已保留的 ${conceptTotal} 个概念熟练度</button>` : ''}
          </div>
        </div>
      </div>
    `;
  }

  const candCount = (graph.candidates || []).filter((e) => e.status === 'candidate').length;
  const counts = graph.counts || statusCountsSummary(ws);
  const isRightDir = state.dagDirection === 'RIGHT';

  return `
    <div class="dag-shell dag-immersive-shell">
      ${headBar}
      ${renderPlanPopover()}
      ${renderActivePlanBar(graph)}
      ${
        candCount > 0
          ? `<div class="dag-candidate-banner">
              <span>⚠ 发现 <strong>${candCount}</strong> 条学习中自动识别的「待核实候选前置」（虚线显示，暂不锁路径）</span>
              <button class="secondary-btn" style="padding:3px 9px;font-size:12px" id="btn-review-candidates">去核对候选</button>
            </div>`
          : ''
      }
      <div id="dag-stage-wrap" class="dag-stage-wrap">
        <div id="dag-canvas-mount-inline" class="dag-canvas-mount"></div>

        <div id="dag-hud-tl" class="dag-hud-pill dag-hud-tl ${state.dagFocusChainId ? '' : 'hidden'}">
          <span id="dag-focus-exit-slot">${
            state.dagFocusChainId
              ? `<button id="btn-exit-focus-chain" class="icon-btn active" title="退出隔离聚焦，回到完整依赖网">← 返回全景（隔离：${esc(conceptNameById(state.dagFocusChainId, ws).slice(0, 10))}）</button>`
              : ''
          }</span>
        </div>

        <div class="dag-hud-bottom-row">
          <div class="dag-hud-pill dag-hud-legend">
            <div id="dag-legend-bar" class="dag-legend">${renderLegendItemsHtml(counts)}</div>
            <span style="font-size:11px;color:var(--ol-muted);border-left:1px solid var(--ol-border);padding-left:7px"><span style="color:var(--dag-edge-prereq);font-weight:650">● 前置</span> · <span style="color:var(--dag-edge-dep);font-weight:650">● 支撑</span></span>
          </div>

          <div class="dag-hud-pill dag-hud-dock">
            <button class="icon-btn" data-dag-act="zoom-out" title="缩小">−</button>
            <span class="icon-btn" id="dag-zoom-label-inline" style="cursor:default;min-width:42px;justify-content:center">${state.dagZoomPercent}%</span>
            <button class="icon-btn" data-dag-act="zoom-in" title="放大">+</button>
            <button class="icon-btn" data-dag-act="fit" title="完整全景适配">总览</button>
            <button id="btn-toggle-dag-direction" class="icon-btn ${isRightDir ? 'active' : ''}" title="切换自顶向下或自左向右展开">${isRightDir ? '→ 横排' : '↓ 竖排'}</button>
            <button id="btn-toggle-hide-solid" class="icon-btn ${state.dagHideSolid ? 'active' : ''}" title="收缩已稳固节点，跨过路径自动标注经由前置数">${state.dagHideSolid ? '已隐稳固 🟢' : '隐稳固 🟢'}</button>
            <button id="btn-toggle-dag-scope" class="icon-btn ${scope === 'local' ? 'active' : ''}" title="切换局部一跳大字视图或完整图视图">${scope === 'local' ? '局部一跳' : '完整图'}</button>
            <button id="btn-toggle-mobile-minimap" class="icon-btn dag-mobile-mm-btn ${state.dagMobileMinimapOpen ? 'active' : ''}" title="展开或收起缩略导航小地图">🗺</button>
            <button id="btn-dag-fullscreen" class="icon-btn" title="全屏沉浸查看">⛶</button>
          </div>
        </div>

        <div id="dag-minimap-inline" class="dag-minimap-box ${state.dagMobileMinimapOpen ? 'mobile-open' : ''}" title="全景缩略导航图（点击或拖拽视口框瞬间漫游）"></div>
        ${state.dagFullscreen ? '' : `<aside id="dag-node-card" class="dag-node-card ${state.selectedConceptId ? '' : 'hidden'}">${state.selectedConceptId ? renderConceptDetailInner(state.selectedConceptId, { inCanvas: true }) : ''}</aside>`}
      </div>
    </div>
  `;
}

function renderDagFullscreenOverlay() {
  if (!state.dagFullscreen || state.view !== 'map' || state.mapMode !== 'graph') return '';
  const graph = activeGraphRef();
  if (!graph) return '';
  const isRightDir = state.dagDirection === 'RIGHT';
  return `
    <div id="dag-fullscreen-overlay" class="dag-fullscreen-overlay">
      <div class="dag-fs-toolbar">
        <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap">
          <strong style="font-size:14px">🎯 ${esc(graph.title)}</strong>
          <button id="btn-toggle-dag-direction-fs" class="icon-btn ${isRightDir ? 'active' : ''}">${isRightDir ? '→ 横排' : '↓ 竖排'}</button>
          <button id="btn-toggle-hide-solid-fs" class="icon-btn ${state.dagHideSolid ? 'active' : ''}">${state.dagHideSolid ? '已隐藏稳固 🟢' : '隐藏已稳固 🟢'}</button>
          <span id="dag-focus-exit-slot-fs">${state.dagFocusChainId ? `<button id="btn-exit-focus-chain-fs" class="icon-btn active">← 返回完整全景</button>` : ''}</span>
        </div>
        <div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap">
          <button class="icon-btn" data-dag-act="zoom-out">−</button>
          <span class="icon-btn" id="dag-zoom-label-fs" style="cursor:default">${state.dagZoomPercent}%</span>
          <button class="icon-btn" data-dag-act="zoom-in">+</button>
          <button class="icon-btn" data-dag-act="fit">全景适配</button>
          <button class="primary-btn" id="btn-exit-dag-fullscreen">✕ 退出全屏</button>
        </div>
      </div>
      <div id="dag-fs-stage" class="dag-fs-stage">
        <div id="dag-canvas-mount-fs" class="dag-canvas-mount"></div>
        <div id="dag-minimap-fs" class="dag-minimap-box" title="全景缩略导航图（点击或拖拽视口框瞬间漫游）"></div>
        <aside id="dag-node-card" class="dag-node-card ${state.selectedConceptId ? '' : 'hidden'}">${state.selectedConceptId ? renderConceptDetailInner(state.selectedConceptId, { inCanvas: true }) : ''}</aside>
      </div>
    </div>
  `;
}

// ---------- Learn View (Preserving v2.0 Strengths + v3.0 Integration) ----------

function renderWarmupBanner() {
  // Never display warmup banner on an empty pre-lesson landing screen, and ONLY show genuine paired Q&A flashcards/mistakes.
  if (!state.workspace?.activePage) return '';
  const pack = state.workspace?.warmupPack;
  const items = (Array.isArray(pack?.items) ? pack.items : []).filter((it) => it.kind === 'flashcard' || it.kind === 'mistake');
  if (state.warmupDismissed || !items.length || (pack.completedToday || 0) >= 3) return '';
  const idx = ((state.warmupIdx % items.length) + items.length) % items.length;
  const entry = items[idx];
  const conceptLabel = conceptNameById(entry.conceptIds?.[0]) || entry.item?.topic || '复习巩固';
  const frontText = entry.kind === 'mistake' ? entry.item.question || entry.item.gap : entry.item.front;
  const backText = entry.kind === 'mistake' ? entry.item.fix : entry.item.back;

  return `
    <section class="warmup-banner" id="warmup-banner">
      <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap">
        <div style="font-size:12.5px;font-weight:750;color:var(--ol-text)">⚡ 开课前 60 秒轻热身（第 ${idx + 1} / ${items.length} 项 · ${entry.kind === 'mistake' ? '错题回顾' : '遗忘点加固'}）</div>
        <button id="btn-skip-warmup" class="flash-subtle-link">本次先跳过</button>
      </div>
      <div id="warmup-card-face" class="warmup-card-face">
        <div style="display:flex;justify-content:space-between;align-items:center;gap:6px">
          <span class="tier-badge ${entry.kind === 'mistake' ? 'devil' : ''}">${esc(conceptLabel)}</span>
          <span style="font-size:11px;color:var(--ol-muted)">${state.warmupFlipped ? '点击翻回问题' : '先想 5 秒，点此看答案'}</span>
        </div>
        ${
          state.warmupFlipped
            ? `${entry.kind === 'mistake' && entry.item.gap ? `<div style="font-size:12px;color:var(--ol-danger)">上次错因：${fmtRich(entry.item.gap)}</div>` : ''}<div style="font-size:13.5px;line-height:1.65;white-space:pre-wrap">${fmtRich(backText)}</div>`
            : `<div style="font-size:14px;font-weight:650;line-height:1.65;white-space:pre-wrap">${fmtRich(frontText)}</div>`
        }
      </div>
      <div style="display:flex;justify-content:flex-end;gap:8px;flex-wrap:wrap">
        <button class="secondary-btn" data-warmup-outcome="again" data-warmup-kind="${esc(entry.kind)}" data-warmup-id="${esc(entry.itemId)}">🔴 没记住</button>
        <button class="primary-btn" data-warmup-outcome="good" data-warmup-kind="${esc(entry.kind)}" data-warmup-id="${esc(entry.itemId)}">🟢 记住了</button>
      </div>
    </section>
  `;
}

function renderBreadcrumb(page) {
  const stack = Array.isArray(page?.stack) ? page.stack : [];
  const graph = activeGraphRef();
  if (!stack.length) {
    return `
      <div class="breadcrumb-bar">
        <div class="crumb-trail">
          ${graph ? `<button class="crumb-btn" data-goto-graph-view="1">🕸️ 返回依赖图：${esc(graph.title)}</button>` : `<span style="color:var(--ol-muted)">🎯 ${esc(state.workspace?.subject?.goal || page?.title || '')}</span>`}
        </div>
        ${page?.parentPageId ? `<button id="btn-pop-stack" class="pop-stack-btn" data-target-page="${esc(page.parentPageId)}" data-target-topic="" data-target-concept="">← 回到上一层</button>` : ''}
      </div>
    `;
  }
  const trail = stack
    .map((item, idx) => {
      const isLast = idx === stack.length - 1;
      const label = item.level ? `[${item.level}] ${item.topic}` : item.topic;
      const rawPid = idx === stack.length - 2 ? item.pageId || page.parentPageId || '' : item.pageId || '';
      const resolvedPid = isLast ? '' : rawPid || resolvePageIdForTopic(item.topic, page?.id);
      const resolvedCid = isLast ? '' : resolveConceptIdForTopic(item.topic);
      return `${idx > 0 ? '<span class="crumb-sep">›</span>' : ''}<button class="crumb-btn ${isLast ? 'current' : ''}" data-crumb-idx="${idx}" data-crumb-page="${esc(resolvedPid)}" data-target-topic="${esc(item.topic || '')}" data-target-concept="${esc(resolvedCid)}">${esc(label)}</button>`;
    })
    .join('');
  const parentItem = stack.length >= 2 ? stack[stack.length - 2] : null;
  const popTargetId = parentItem?.pageId || page.parentPageId || resolvePageIdForTopic(parentItem?.topic, page?.id) || '';
  const popTargetCid = resolveConceptIdForTopic(parentItem?.topic);
  return `
    <div class="breadcrumb-bar">
      <div class="crumb-trail">${graph ? `<button class="crumb-btn" data-goto-graph-view="1">🕸️ 依赖图</button><span class="crumb-sep">›</span>` : ''}${trail}</div>
      ${stack.length >= 2 || page.parentPageId ? `<button id="btn-pop-stack" class="pop-stack-btn" data-target-page="${esc(popTargetId)}" data-target-topic="${esc(parentItem?.topic || '')}" data-target-concept="${esc(popTargetCid)}">← 懂了，回到：${esc(parentItem?.topic || '上一层')}</button>` : ''}
    </div>
  `;
}

function renderPrereqStrip(page) {
  const list = Array.isArray(page?.prereqTerms) ? page.prereqTerms : [];
  if (!list.length) return '';
  return `
    <section class="prereq-strip" data-selectable="true" data-block-id="prereq_strip" data-anchor-scope="true">
      <div class="prereq-strip-title">先认清本节会用到的词汇（不空降生词）</div>
      <div class="prereq-list">
        ${list.map((pt) => `<div class="prereq-item"><strong>${esc(pt.term)}</strong>：${fmtRich(pt.brief)}</div>`).join('')}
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
          <thead><tr>${ct.columns.map((c) => `<th>${fmtRich(c)}</th>`).join('')}</tr></thead>
          <tbody>${ct.rows.map((r) => `<tr>${r.map((cell) => `<td>${fmtRich(cell)}</td>`).join('')}</tr>`).join('')}</tbody>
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
        <span style="font-size:11.5px;color:var(--ol-muted)">任意字句划词即可速解 / 深挖 / 批量引用（发现新前置自动入依赖图）</span>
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

function renderMicroCheckSection(page) {
  const mc = page?.microCheck;
  if (!mc || !mc.prompt) return '';
  const modeMeta = {
    explain: { tag: '30 秒微输出 · 一句话拆解', placeholder: '用 1–2 句你自己的大白话回答即可…' },
    spot_error: { tag: '30 秒微输出 · 抓虫挑错', placeholder: '指出上面哪句话有逻辑或立场错误，并说明原因…' },
    variant: { tag: '30 秒微输出 · 条件变式快判', placeholder: '条件改变后结果怎么变？用 1–2 句话说清因果…' },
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
            ? '<span style="font-size:11.5px;color:var(--ol-warning);font-weight:650">已记待验证欠账（补答通关后才升稳固）</span>'
            : '<span style="font-size:11.5px;color:var(--ol-muted)">防“看懂即忘” · 20 秒验证真懂</span>'
        }
      </div>
      ${mc.contextText ? `<div class="micro-context-box" data-selectable="true">${fmtRich(mc.contextText)}</div>` : ''}
      <div style="font-size:14px;font-weight:650;line-height:1.6;white-space:pre-wrap" data-selectable="true">${fmtRich(mc.prompt)}</div>
      ${mc.hint ? `<details style="font-size:12px;color:var(--ol-muted)"><summary style="cursor:pointer">💡 看 1 句思路提示</summary><div style="margin-top:4px;white-space:pre-wrap">${fmtRich(mc.hint)}</div></details>` : ''}
      <textarea id="micro-check-input" class="textarea-box" style="min-height:66px" placeholder="${info.placeholder}">${esc(savedDraft)}</textarea>
      <div class="micro-foot">
        <button id="btn-submit-micro-check" class="primary-btn">✓ 提交通关，解锁下一节</button>
        <button id="btn-defer-micro-check" class="flash-subtle-link">先记欠账，稍后再补</button>
      </div>
    </section>
  `;
}

function renderGateBar(page) {
  const ws = state.workspace;
  const pages = ws?.pages || [];
  const latestPageId = ws?.subject?.activePageId || (pages.length ? pages[pages.length - 1].id : '');
  const isHistoricalPage = Boolean(latestPageId && page?.id && page.id !== latestPageId);
  const microPending = Boolean(page?.microCheck && page.microCheck.prompt && page.microCheck.status === 'pending');
  const graph = activeGraphRef(ws);

  let leftHtml = '';
  if (isHistoricalPage) {
    leftHtml = `
      <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap">
        <span style="font-size:12px;color:var(--ol-muted)">正在回看历史页</span>
        <button id="btn-jump-latest-page" class="primary-btn" data-latest-page="${esc(latestPageId)}">↩ 回到最新一课</button>
      </div>
    `;
  } else if (microPending) {
    leftHtml = `<span style="font-size:12px;color:var(--ol-muted)">完成上方「30 秒微输出」即自动更新依赖图状态并推进下一节点</span>`;
  } else {
    leftHtml = `
      <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap">
        <span style="font-size:12px;color:var(--ol-muted)">下一步：</span>
        ${
          graph
            ? `<button class="primary-btn" data-goto-graph-view="1">🕸️ 回依赖图选下一节点</button>`
            : `<button id="btn-open-retell-primary" class="primary-btn">🎤 自己讲一遍查漏</button>`
        }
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
    const graph = activeGraphRef(ws);
    const c = statusCountsSummary(ws);
    return `
      ${renderWarmupBanner()}
      <div class="empty-hero">
        <h3>${subj ? `准备好了：${esc(subj.title)}` : '欢迎来到 Omni-Learn v3.0 深度学习工作台'}</h3>
        <p>${
          graph
            ? `当前目标依赖网「${esc(graph.title)}」共 ${graph.nodeCount} 个节点（已稳固 ${graph.counts?.solid || 0} · 待复习 ${graph.counts?.review || 0}）。点下方直达依赖图选起点，或让 AI 根据全量画像推荐下一步。`
            : subj
              ? `已保留 ${c.total} 个概念熟练度记录（稳固 ${c.solid} · 浅学 ${c.shallow} · 待复习 ${c.review}）。直接在左侧聊天框抛出你的大问题，AI 第一轮会为你拆出完整的自顶向下原子依赖网，不灌废话。`
              : '直接在左侧聊天框说“我想系统搞懂 XX，先给我完整依赖网”，右侧会自动点亮自顶向下多父依赖图。'
        }</p>
        <div style="display:flex;gap:8px;justify-content:center;flex-wrap:wrap">
          ${
            graph
              ? `<button class="primary-btn" data-goto-graph-view="1">🕸️ 打开目标依赖图</button>`
              : `<button id="btn-request-first-dag-learn" class="primary-btn">🕸️ 让 AI 生成完整知识依赖网</button>`
          }
          ${c.total > 0 ? `<button class="secondary-btn" data-goto-list-view="1">📋 查看已保留的熟练度档案</button>` : ''}
        </div>
      </div>
    `;
  }

  const notes = page.marginNotes || [];
  let mainCanvas = '';

  if (page.kind === 'whiteboard') {
    const stepCount = getStepCount(page);
    const curStep = Math.min(Math.max(1, state.step), Math.max(1, stepCount));
    const stepInfo = Array.isArray(page.steps) && page.steps[curStep - 1] ? page.steps[curStep - 1] : null;
    const dotsHtml =
      stepCount > 1
        ? `<div class="step-dots">${Array.from({ length: stepCount }, (_, i) => `<button class="step-dot ${!state.showAllSteps && i + 1 === curStep ? 'active' : ''}" data-goto-step="${i + 1}" aria-label="第 ${i + 1} 步"></button>`).join('')}</div>`
        : '';
    const hasProse = Boolean(page.whitebox && (page.whitebox.derivation || page.whitebox.premises?.length || page.whitebox.counterExample));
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
              ${stepCount > 1 ? `<button id="btn-toggle-all-steps" class="icon-btn ${state.showAllSteps ? 'active' : ''}">${state.showAllSteps ? '回到分步' : '看完整终图'}</button>` : ''}
              ${hasProse ? `<button id="btn-toggle-diagram-order" class="icon-btn">${state.diagramFirst ? '↓ 放到正文后' : '↑ 置顶对照'}</button>` : ''}
            </div>
          </div>
          <div id="wb-svg-stage" class="svg-stage" data-selectable="true" data-block-id="wb_svg">${prefixLocalSvg(page.svg, 'wb')}</div>
          ${stepInfo && !state.showAllSteps ? `<div class="step-caption-bar" data-selectable="true" data-block-id="wb_step_${curStep}" data-anchor-scope="true"><span class="step-tag">第 ${curStep} 步</span><div style="white-space:pre-wrap">${fmtRich(stepInfo.say)}</div></div>` : ''}
          ${dotsHtml}
        </section>`
      : '';
    mainCanvas = `
      ${renderPrereqStrip(page)}
      ${state.diagramFirst ? `${diagramShell}${renderWhiteboxSection(page)}${renderContrastTable(page)}` : `${renderWhiteboxSection(page)}${renderContrastTable(page)}${diagramShell}`}
      ${renderMicroCheckSection(page)}
    `;
  } else if (page.kind === 'reading') {
    const blocks = Array.isArray(page.readingBlocks) ? page.readingBlocks : [];
    const readingDiagram = page.svg
      ? `<details class="whitebox-box" open><summary><span>🖼️ 配套结构图</span></summary><div id="wb-svg-stage" class="svg-stage" style="margin-top:10px" data-selectable="true">${prefixLocalSvg(page.svg, 'wb')}</div></details>`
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
            return `<div class="reading-block" data-block-id="${esc(bid)}" data-anchor-scope="true">${b.heading ? `<h3>${esc(b.heading)}</h3>` : ''}${b.text ? `<p>${fmtRich(b.text)}</p>` : ''}${b.citation ? `<div style="font-size:11px;color:var(--ol-muted);margin-top:3px">出处：${esc(b.citation)}</div>` : ''}</div>`;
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
      <div class="card-box"><div style="font-size:13px;color:var(--ol-muted);white-space:pre-wrap">${fmtRich(page.quiz.intro || '用你自己的话写出思路，提交后 AI 会逐题讲清对错。')}</div></div>
      ${items
        .map(
          (it, idx) => `
        <div class="quiz-item" data-block-id="q_${idx}" data-anchor-scope="true">
          <div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap">
            <span class="tier-badge ${it.tier === 'devil' ? 'devil' : ''}">Q${idx + 1} · ${tierLabels[it.tier] || it.tier || '检验'}</span>
            ${it.isDemo ? '<span class="tier-badge demo">演示题（不计入错题本）</span>' : ''}
          </div>
          <div style="font-size:14px;font-weight:600;white-space:pre-wrap" data-selectable="true">${fmtRich(it.prompt)}</div>
          ${it.hint ? `<details style="font-size:12px;color:var(--ol-muted)"><summary style="cursor:pointer">💡 看 1 句思路提示</summary><div style="margin-top:4px;white-space:pre-wrap">${fmtRich(it.hint)}</div></details>` : ''}
          <textarea class="textarea-box quiz-answer-input" data-quiz-idx="${idx}" placeholder="用你自己的话写出思路（草稿自动保留）…">${esc(savedQuizDraft[idx] || '')}</textarea>
        </div>`
        )
        .join('')}
      <div style="display:flex;justify-content:flex-end"><button id="btn-submit-quiz" class="primary-btn">📨 提交作答，让 AI 批改</button></div>
    `;
  } else if (page.kind === 'defense' && page.defense) {
    const df = page.defense;
    const savedDefenseDraft = state.drafts.defense[page.id] || '';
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
              </details>`
            : ''
        }
      </div>
      ${renderWhiteboxSection(page)}
    `;
  } else if (page.kind === 'roadmap' && page.roadmap) {
    const steps = Array.isArray(page.roadmap.steps) ? page.roadmap.steps : [];
    mainCanvas = `
      <div class="card-box" style="font-size:12.5px;color:var(--ol-muted)">历史归档页（旧版线性学习阶梯，v3.0 起已全面升级为「🗺️ 图谱 → 依赖图」）。</div>
      <section class="roadmap-shell">
        ${steps.map((st, i) => `<div class="roadmap-step-card"><div style="display:flex;gap:8px"><span class="roadmap-step-num">${st.index || i + 1}</span><div><strong>${esc(st.topic)}</strong><div style="font-size:12.5px;color:var(--ol-muted)">${fmtRich(st.summary || '')}</div></div></div></div>`).join('')}
      </section>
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
        <textarea id="retell-input" class="textarea-box" placeholder="别背书，用几句自己的话讲清前提、因果和边界…">${esc(savedRetellDraft)}</textarea>
        <div style="display:flex;justify-content:flex-end;margin-top:8px"><button id="btn-send-retell" class="primary-btn">🔁 生成对比图查漏</button></div>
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
          ? `<div class="page-actions"><button id="btn-toggle-notes" class="notes-badge-btn ${state.notesOpen ? 'active' : ''}">💬 本页旁白 <span class="badge-num">${notes.length}</span></button></div>`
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
          .map((n, i) => `<button class="note-tab-pill ${i === idx ? 'active' : ''}" data-note-tab="${i}">${esc(n.term || n.anchorText || `旁白${i + 1}`)}</button>`)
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

// ---------- Unified Review View (v3.0 Single Flip-Card Engine) ----------

function reviewEntryKey(entry) {
  return `${entry.kind}:${entry.itemId}`;
}

function reviewEntryTexts(entry) {
  const conceptLabel = conceptNameById(entry.conceptIds?.[0]) || entry.item?.topic || '知识巩固';
  if (entry.kind === 'mistake') {
    return {
      badge: `${conceptLabel} · 错题`,
      isMistake: true,
      front: entry.item.question || entry.item.gap,
      gap: entry.item.question ? entry.item.gap : '',
      back: entry.item.fix,
      source: entry.item.source || '',
    };
  }
  if (entry.kind === 'flashcard') {
    return {
      badge: `${conceptLabel} · 闪卡`,
      isMistake: false,
      front: entry.item.front,
      gap: '',
      back: entry.item.back,
      source: entry.item.source || '',
    };
  }
  return {
    badge: `${conceptLabel} · 概念复查`,
    isMistake: false,
    front: `请用 1–2 句话脱稿讲清「${entry.item.name}」的核心机制与前置条件。`,
    gap: '',
    back: entry.item.summary || '（回看课程或概念详情检验要点）',
    source: entry.item.source || '',
  };
}

function renderReviewBankList(items, today, hintText = '') {
  if (!items.length) {
    return `<div class="empty-hero"><h3>题库为空</h3><p>每学完一个概念节点，复习闪卡和真实错题会自动沉淀在这里。</p></div>`;
  }
  const banner = hintText || '只读清单浏览模式：清晰查看每张卡的真实状态，不会误触发打分；想重练某张卡请点右上角「重新自测」。';
  return `
    <div style="font-size:12px;color:var(--ol-muted)">${esc(banner)}</div>
    <div class="card-bank-list">
      ${items
        .map((entry) => {
          const key = reviewEntryKey(entry);
          const info = reviewEntryTexts(entry);
          const mem = entry.kind === 'concept' ? state.workspace?.learningRecords?.[entry.itemId]?.memory : null;
          const reps = Number(entry.item?.reps ?? entry.item?.reviewCount ?? mem?.reps ?? 0);
          const lastDate = String(
            entry.item?.lastReviewedAt || entry.item?.lastOutcomeAt || mem?.lastRecallAt || mem?.lastOutcomeAt || ''
          ).slice(0, 10);
          const reviewedToday = lastDate === today;
          let pillClass = 'scheduled';
          let pillText = entry.dueAt ? `下次复习 ${entry.dueAt}` : '已排期';
          if (reviewedToday && !entry.due) {
            pillClass = 'done';
            pillText = `✓ 今日已刷 · 下次 ${entry.dueAt || ''}`;
          } else if (reps === 0 && entry.kind === 'flashcard') {
            pillClass = 'scheduled';
            pillText = '尚未首刷';
          } else if (entry.due) {
            pillClass = 'due';
            pillText = '待复习';
          }
          const expanded = state.expandedBankIds.has(key);
          return `
            <div class="card-bank-item" data-bank-key="${esc(key)}">
              <div class="card-bank-head">
                <span class="tier-badge ${info.isMistake ? 'devil' : ''}">${esc(info.badge)}</span>
                <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap">
                  <span class="card-status-pill ${pillClass}">${esc(pillText)}</span>
                  <button class="flash-subtle-link" data-retest-key="${esc(key)}">重新自测</button>
                </div>
              </div>
              <div style="font-size:14px;font-weight:650;line-height:1.65;cursor:pointer" data-toggle-bank-key="${esc(key)}">${fmtRich(info.front)}</div>
              ${
                expanded
                  ? `<div class="card-bank-answer">${info.gap ? `<div style="font-size:12px;color:var(--ol-danger);margin-bottom:6px">上次错因：${fmtRich(info.gap)}</div>` : ''}${fmtRich(info.back)}${info.source ? `<div style="margin-top:6px;font-size:11.5px;color:var(--ol-muted)">出处：${esc(info.source)}</div>` : ''}</div>`
                  : `<div style="font-size:11.5px;color:var(--ol-muted);cursor:pointer" data-toggle-bank-key="${esc(key)}">点击展开参考答案 ▾</div>`
              }
            </div>
          `;
        })
        .join('')}
    </div>
  `;
}

function renderReviewConceptsReminder(reviewConcepts) {
  const list = Array.isArray(reviewConcepts) ? reviewConcepts : [];
  if (!list.length) return '';
  return `
    <section class="review-concepts-card">
      <div style="font-size:12.5px;font-weight:750;color:var(--ol-danger)">🔴 图谱中有 ${list.length} 个待复查概念（暂无对应闪卡，绝不硬拼模板假题）</div>
      ${list
        .map(
          (rc) => `
        <div class="review-concept-row">
          <div style="min-width:0">
            <strong style="font-size:13px">${esc(rc.name)}</strong>
            ${rc.reasonDetail && !/^[a-zA-Z0-9_-]{3,24}$/.test(rc.reasonDetail) ? `<span style="font-size:11.5px;color:var(--ol-muted);margin-left:6px">${esc(rc.reasonDetail)}</span>` : ''}
          </div>
          <div style="display:flex;gap:6px;flex-shrink:0">
            <button class="secondary-btn" style="padding:3px 9px;font-size:11.5px" data-goto-review-concept="${esc(rc.conceptId)}">🗺️ 在图谱查看</button>
            <button class="primary-btn" style="padding:3px 9px;font-size:11.5px" data-quiz-review-concept="${esc(rc.conceptId)}">🎯 让 AI 出检验题</button>
          </div>
        </div>`
        )
        .join('')}
    </section>
  `;
}

function renderReviewView() {
  const ws = state.workspace;
  const subj = ws?.subject;
  const queue = ws?.reviewQueue;
  if (!subj || !queue) {
    return `<div class="empty-hero"><h3>尚无复习资料</h3><p>开始第一课后，复习闪卡、错题与待复查概念会统一汇总在这里（本地离线刷卡，0 耗额）。</p></div>`;
  }

  const completedToday = queue.completedToday || 0;
  const dailyDone = completedToday >= 3;
  const allItems = queue.items || [];
  const totalCount = queue.total ?? allItems.length;
  const flashcardCount = queue.flashcardCount ?? allItems.filter((x) => x.kind === 'flashcard').length;
  const mistakeCount = queue.mistakeCount ?? allItems.filter((x) => x.kind === 'mistake').length;
  const retestEntry = state.retestItemKey ? allItems.find((x) => reviewEntryKey(x) === state.retestItemKey) : null;

  const subBar = `
    <div class="review-head-bar">
      <div class="sub-switch">
        <button class="sub-tab ${state.reviewFilter === 'due' && !retestEntry ? 'active' : ''}" data-rev-filter="due">🔁 今日待刷 (${queue.dueCount || 0})</button>
        <button class="sub-tab ${state.reviewFilter === 'flashcard' && !retestEntry ? 'active' : ''}" data-rev-filter="flashcard">🃏 复习卡 (${flashcardCount})</button>
        <button class="sub-tab ${state.reviewFilter === 'mistake' && !retestEntry ? 'active' : ''}" data-rev-filter="mistake">❌ 错题卡 (${mistakeCount})</button>
        <button class="sub-tab ${state.reviewFilter === 'all' && !retestEntry ? 'active' : ''}" data-rev-filter="all">📋 全部题库 (${totalCount})</button>
      </div>
      <button id="btn-open-export-modal" class="export-mini-btn" title="导出带快照修订号的可打印离线讲义">↓ 导出讲义</button>
    </div>
  `;

  const dailyBar = `
    <div class="daily-progress-bar ${dailyDone ? 'done' : ''}">
      <span>${
        dailyDone
          ? `🎉 今日轻刷已达标（已刷 ${completedToday} 项）— 可以体面收工，或切「全部题库」自由翻看`
          : `⚡ 今日轻刷小目标：已完成 ${completedToday} / 3 项（温和遗忘曲线，不堆焦虑）`
      }</span>
      ${retestEntry ? `<button id="btn-exit-retest" class="icon-btn">← 返回题库清单</button>` : ''}
    </div>
  `;

  if (state.reviewFilter === 'all' && !retestEntry) {
    return `${subBar}${dailyBar}${renderReviewBankList(allItems, ws.today)}${renderReviewConceptsReminder(queue.reviewConcepts)}`;
  }

  const practiceList = retestEntry
    ? [retestEntry]
    : allItems.filter((x) => x.due);

  if (!practiceList.length) {
    if ((state.reviewFilter === 'flashcard' || state.reviewFilter === 'mistake') && allItems.length > 0) {
      const kindName = state.reviewFilter === 'mistake' ? '错题卡' : '复习卡';
      const hint = `今日暂无到期${kindName}，以下展示该类别全部 ${allItems.length} 项（只读浏览，点右上角「重新自测」可随时抽练）。`;
      return `${subBar}${dailyBar}${renderReviewBankList(allItems, ws.today, hint)}${renderReviewConceptsReminder(queue.reviewConcepts)}`;
    }
    const emptyMsg =
      state.reviewFilter === 'mistake'
        ? totalCount > 0
          ? `当前没有待解决的错题卡（全部题库中共有 ${totalCount} 张卡片，可切「复习卡」或「全部题库」查看）。`
          : '目前没有待解决的错题记录，答错或有薄弱点时会自动收录到这里。'
        : totalCount > 0
          ? `题库中共有 ${totalCount} 项按遗忘曲线排在之后日期，可切「复习卡」或「全部题库」查看状态或指定重新自测。`
          : '学完概念并沉淀成对编写的真实闪卡或错题后，会按遗忘曲线自动浮现在这里。';
    return `
      ${subBar}
      ${dailyBar}
      <div class="empty-hero">
        <h3>🎉 当前筛选下没有待刷项！</h3>
        <p>${emptyMsg}</p>
      </div>
      ${renderReviewConceptsReminder(queue.reviewConcepts)}
    `;
  }

  const idx = ((state.flashIdx % practiceList.length) + practiceList.length) % practiceList.length;
  const entry = practiceList[idx];
  const info = reviewEntryTexts(entry);

  return `
    ${subBar}
    ${dailyBar}
    <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap">
      <span style="font-size:12.5px;color:var(--ol-muted)">${retestEntry ? '单卡自测模式 · 完成后自动返回题库清单' : `第 ${idx + 1} / ${practiceList.length} 项 · 点击卡片翻面核对答案`}</span>
      ${practiceList.length > 1 ? `<div style="display:flex;gap:6px"><button id="btn-flash-prev" class="icon-btn">← 上一张</button><button id="btn-flash-next" class="icon-btn">下一张 →</button></div>` : ''}
    </div>
    <div id="flashcard-box" class="flashcard ${state.flashFlipped ? 'flipped' : ''}">
      <div>
        <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:10px;gap:8px;flex-wrap:wrap">
          <span class="tier-badge ${info.isMistake ? 'devil' : ''}">${esc(info.badge)}</span>
          ${
            info.isMistake
              ? `<button class="flash-subtle-link" data-review-outcome="resolved" data-review-kind="mistake" data-review-id="${esc(entry.itemId)}">移出错题本</button>`
              : `<span style="font-size:11.5px;color:var(--ol-muted)">${state.flashFlipped ? '背面 · 参考答案' : '正面 · 主动回忆'}</span>`
          }
        </div>
        ${
          state.flashFlipped
            ? `${info.gap ? `<div style="font-size:12.5px;color:var(--ol-danger);margin-bottom:8px;white-space:pre-wrap">上次踩坑：${fmtRich(info.gap)}</div>` : ''}<div style="font-size:14.5px;line-height:1.75;white-space:pre-wrap">${fmtRich(info.back)}</div>${info.source ? `<div style="margin-top:10px;font-size:11.5px;color:var(--ol-muted)">出处：${esc(info.source)}</div>` : ''}`
            : `<div style="font-size:15px;line-height:1.75;font-weight:650;white-space:pre-wrap">${fmtRich(info.front)}</div>`
        }
      </div>
      <div style="font-size:12px;color:var(--ol-muted);text-align:right">
        ${state.flashFlipped ? '点击可翻回提问' : '先自己想想答案，再点卡片翻面 →'}
      </div>
    </div>
    <div style="display:flex;justify-content:center;gap:12px;flex-wrap:wrap">
      <button class="secondary-btn" style="min-width:128px" data-review-outcome="again" data-review-kind="${esc(entry.kind)}" data-review-id="${esc(entry.itemId)}">${info.isMistake ? '🔴 还是不会' : '🔴 没记住'}</button>
      <button class="primary-btn" style="min-width:128px" data-review-outcome="good" data-review-kind="${esc(entry.kind)}" data-review-id="${esc(entry.itemId)}">${info.isMistake ? '🟢 搞定了' : '🟢 记住了'}</button>
    </div>
  `;
}

// ---------- Selection Popover & Modals ----------

function renderPopoverHtml() {
  if (!state.popover) return '';
  return `
    <div class="pop-actions">
      <button id="btn-pop-margin" class="pop-btn pop-btn-primary">💬 旁白速解</button>
      <button id="btn-pop-expand" class="pop-btn pop-btn-secondary">🔎 追根深挖</button>
      <button id="btn-pop-quote" class="pop-btn pop-btn-secondary">📎 引用</button>
    </div>
  `;
}

function syncPopoverDom() {
  const el = document.getElementById('float-popover');
  const stageInner = document.querySelector('.stage-inner');
  if (!el || !stageInner) return;
  const p = state.popover;
  if (!p) {
    el.classList.add('hidden');
    el.innerHTML = '';
    return;
  }
  el.innerHTML = renderPopoverHtml();
  el.classList.remove('hidden');
  const popW = el.offsetWidth || 260;
  const popH = el.offsetHeight || 42;
  const maxW = stageInner.clientWidth || 680;
  const left = Math.max(8, Math.min(maxW - popW - 8, p.relCenterX - popW / 2));
  const top = p.relTop - popH - 8 >= 4 ? p.relTop - popH - 8 : p.relBottom + 8;
  el.style.left = `${left}px`;
  el.style.top = `${top}px`;

  const page = state.workspace?.activePage;
  document.getElementById('btn-pop-margin')?.addEventListener('click', async () => {
    const prompt = buildMarginAskPrompt({ page, text: p.text, blockId: p.blockId, occurrence: p.occurrence, question: '', expand: false });
    closePopover();
    await sendToConversation(prompt);
  });
  document.getElementById('btn-pop-expand')?.addEventListener('click', async () => {
    const prompt = buildMarginAskPrompt({ page, text: p.text, blockId: p.blockId, occurrence: p.occurrence, question: '', expand: true });
    closePopover();
    await sendToConversation(prompt);
  });
  document.getElementById('btn-pop-quote')?.addEventListener('click', () => {
    state.quotes.push({ id: `q_${Date.now()}_${state.quotes.length}`, text: p.text, blockId: p.blockId, occurrence: p.occurrence });
    closePopover();
    render();
    showToast(`已加入引用栏（共 ${state.quotes.length} 处）`);
  });
}

function closePopover() {
  state.popover = null;
  const el = document.getElementById('float-popover');
  if (el) {
    el.classList.add('hidden');
    el.innerHTML = '';
  }
}

function renderModal() {
  if (!state.modal) return '';
  return `
    <div id="modal-backdrop" class="modal-backdrop">
      <div class="modal-card" role="dialog" aria-modal="true">
        <div class="modal-head">
          <strong style="font-size:15px">${esc(state.modal.title)}</strong>
          <button id="btn-close-modal" class="icon-btn" style="height:26px">✕</button>
        </div>
        <div class="modal-body">${state.modal.bodyHtml}</div>
      </div>
    </div>
  `;
}

function openReadingInputModal() {
  openModal(
    '📄 导入资料进入划词精读',
    `
    <div style="display:flex;flex-direction:column;gap:10px">
      <div style="font-size:12.5px;color:var(--ol-muted)">粘贴一段原著/文章段落，或填写本地文件路径（支持 .pdf / .docx / .pptx / .md / 源码目录），发送后会推送到右侧精读区供划词拆解。</div>
      <input id="read-source-title" class="pop-input" style="padding:8px 10px" placeholder="可选：资料名称（如论文标题 / 教材章节 / 代码模块）" />
      <input id="read-source-path" class="pop-input" style="padding:8px 10px" placeholder="方式 A：本地文件或目录绝对路径（可留空改用下方粘贴）" />
      <textarea id="read-source-text" class="textarea-box" style="min-height:110px" placeholder="方式 B：直接粘贴要精读的原文段落…"></textarea>
      <div style="display:flex;justify-content:flex-end"><button id="btn-submit-reading-input" class="primary-btn">📄 推送到右侧精读区</button></div>
    </div>`
  );
}

function openExportModal() {
  const exp = state.exportResult;
  openModal(
    '🖨️ 导出离线讲义',
    `
    <div class="export-grid">
      <div class="card-box" style="display:flex;flex-direction:column;gap:8px">
        <h4 style="margin:0;font-size:14px">📑 精简速查版</h4>
        <p style="margin:0;font-size:12px;color:var(--ol-muted)">四态概念清单 + 依赖摘要 + 错题要点，适合快速复盘。</p>
        <button class="primary-btn" data-run-export="compact">⚡ 生成精简速查版</button>
      </div>
      <div class="card-box" style="display:flex;flex-direction:column;gap:8px">
        <h4 style="margin:0;font-size:14px">📘 完整图解版</h4>
        <p style="margin:0;font-size:12px;color:var(--ol-muted)">单栏舒展排版，含完整白盒课程与结构图解，可 Ctrl+P 存 PDF。</p>
        <button class="primary-btn" data-run-export="spacious">⚡ 生成完整图解版</button>
      </div>
    </div>
    ${
      exp
        ? `<div class="card-box export-result-card" style="display:flex;flex-direction:column;gap:10px;margin-top:10px">
            <div style="display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:8px">
              <div style="font-size:12px">✅ 已保存（修订 r${exp.revision}）：<code>${esc(exp.relativePath)}</code>（${Math.round(exp.bytes / 1024)} KB）</div>
              <div style="display:flex;gap:6px;flex-wrap:wrap">
                <button id="btn-open-export-file" class="primary-btn">📂 打开文件去打印 PDF</button>
                <button id="btn-copy-export-path" class="secondary-btn">📋 复制路径</button>
              </div>
            </div>
            <div id="export-preview-box" class="export-preview-box layout-${esc(exp.layout)}">${exp.previewFragment || ''}</div>
          </div>`
        : ''
    }`
  );
}

function buildMarginAskPrompt({ page, text, blockId, occurrence, question, expand }) {
  const slug = activeSlugOf();
  const graphId = activeGraphRef()?.id || '';
  const safeTerm = text.length > 26 ? `${text.slice(0, 24)}…` : text;
  const qPart = question
    ? `；学习者亲自输入的追问：「${question}」（原样写入 marginNote.question）`
    : '；学习者未输入追问，marginNote.question 必须留空 ""，严禁自编反问';
  const locPart = blockId ? ` anchorBlockId="${blockId}" anchorOccurrence=${occurrence ?? 0}` : '';
  const discoverHint = graphId
    ? ` 若该内容暴露了依赖图 graphId="${graphId}" 中漏列的前置概念，请在同一事务里通过 discoveredDependencies 自动补入（硬前置标 required，存疑旁支标 candidate）。`
    : '';
  if (expand) {
    return `[OMNI-EXPAND slug="${slug}" parentPageId="${page?.id || ''}" term="${safeTerm}"] 请围绕选段「${text}」专门开一节完整的平实零比喻说明书深挖课（附 30 秒微输出），调用 open_studio 挂在 parentPageId="${page?.id || ''}" 下。${qPart}${discoverHint}`;
  }
  return `[OMNI-MARGIN slug="${slug}" targetPageId="${page?.id || ''}" anchor="${text}"${locPart}] 请针对选段「${text}」在当前页原地贴一张 100–180 字的平实零比喻旁白速解小卡片。${qPart}${discoverHint}`;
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

// ---------- Main Render ----------

function render({ skipGlobalFind = false } = {}) {
  const root = document.getElementById('app');
  if (!root) return;
  const prevScroll = document.querySelector('.main-stage')?.scrollTop || 0;
  const page = state.workspace?.activePage || null;

  let mainContent = '';
  if (state.view === 'learn') mainContent = renderLearnBody(page);
  else if (state.view === 'map') mainContent = renderMapView();
  else mainContent = renderReviewView();

  destroyDagCanvas();

  const isImmersiveDag = state.view === 'map' && state.mapMode === 'graph' && Boolean(activeGraphRef());
  root.innerHTML = `
    ${renderTopbar()}
    <div class="workspace">
      ${renderTreeDrawer()}
      <main class="main-stage">
        <div class="stage-inner ${isImmersiveDag ? 'dag-immersive' : ''}">
          ${mainContent}
          ${renderQuoteDock()}
          <div id="float-popover" class="float-popover hidden"></div>
        </div>
      </main>
    </div>
    ${renderNotesFloatCard(page)}
    ${renderDagFullscreenOverlay()}
    ${renderModal()}
    <div id="toast" class="toast hidden"></div>
  `;

  if (prevScroll > 0 && !isImmersiveDag) {
    const ms = document.querySelector('.main-stage');
    if (ms) ms.scrollTop = prevScroll;
  }

  syncSvgStepsInDom();
  if (state.view === 'learn' && page) applyDomAnchorMarks(page);
  let dagReadySync = false;
  if (isImmersiveDag) {
    const wantScope = effectiveDagScope();
    const pendingFocus = state.pendingDagFocusId;
    state.pendingDagFocusId = '';
    const reuseLayout =
      state.dagLayout &&
      state.dagLayout.graphId === activeGraphRef().id &&
      state.dagLayout.scope === wantScope &&
      (state.dagLayout.direction || 'DOWN') === state.dagDirection &&
      state.dagLayout.hideSolid === state.dagHideSolid &&
      (wantScope !== 'focus_chain' || state.dagLayout.focusConceptId === state.dagFocusChainId) &&
      (!pendingFocus || state.dagLayout.nodes?.some((n) => n.conceptId === pendingFocus));
    if (reuseLayout) {
      mountOrUpdateDagCanvas({ preserveViewport: false });
      dagReadySync = true;
      if (pendingFocus && dagCanvasHandle) {
        const cardOffsetX = window.innerWidth > 680 ? -160 : 0;
        dagCanvasHandle.focusNode(pendingFocus, {
          targetScale: Math.max(0.95, dagCanvasHandle.getTransform()?.scale || 0.95),
          offsetX: cardOffsetX,
        });
        dagCanvasHandle.setSpotlight(pendingFocus, {
          mode: state.dagSpotlightMode === 'none' ? 'neighbors' : state.dagSpotlightMode,
          planStepIds: [...planStepMapForGraph(activeGraphRef()).keys()],
        });
        positionDagNodeCard();
      }
    } else {
      void loadDagLayout({ preserveViewport: false, focusAfterId: pendingFocus });
    }
  }
  bindEvents();
  syncPopoverDom();
  syncGlobalFindBarDom();
  if (!skipGlobalFind && state.find.open && state.find.query.trim()) {
    if (!isImmersiveDag || dagReadySync) {
      runGlobalFind({ jump: false, preserveIndex: false });
    }
  }
}

// ---------- Event Binding ----------

function bindConceptDetailEvents(container) {
  if (!container) return;
  const ws = state.workspace;
  const slug = activeSlugOf(ws);
  const graph = activeGraphRef(ws);

  container.querySelector('#btn-close-dag-card')?.addEventListener('click', () => {
    state.selectedConceptId = '';
    if (!state.dagFocusChainId) state.dagFocusConceptId = '';
    dagCanvasHandle?.setSpotlight('', { mode: 'none' });
    syncDagOverlayDom();
  });

  container.querySelectorAll('[data-calib-concept]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const conceptId = btn.getAttribute('data-calib-concept');
      const status = btn.getAttribute('data-calib-status');
      if (!slug || !conceptId || !status) return;
      try {
        const snap = await callServer('app_calibrate_concept', {
          slug,
          conceptId,
          status,
          operationId: nextOpId('calib'),
          expectedRevision: ws?.revision,
        });
        const keepCanvas = state.view === 'map' && state.mapMode === 'graph' && !state.dagHideSolid;
        applyWorkspacePayload(snap, { preserveView: true, keepDagCanvas: keepCanvas });
        if (state.view === 'map' && state.mapMode === 'graph' && state.dagHideSolid) {
          void loadDagLayout({ preserveViewport: true });
        }
        showToast(`已将「${conceptNameById(conceptId, snap)}」标记为 ${STATUS_META[status].dot} ${STATUS_META[status].short}`);
      } catch (err) {
        showToast(`更新状态失败：${err?.message || err}`, { isError: true });
      }
    });
  });

  container.querySelector('[data-save-review-after]')?.addEventListener('click', async (e) => {
    const conceptId = e.currentTarget.getAttribute('data-save-review-after');
    const dateVal = container.querySelector('#calib-review-after')?.value || '';
    if (!slug || !conceptId || !dateVal) return;
    try {
      const snap = await callServer('app_calibrate_concept', {
        slug,
        conceptId,
        status: 'solid',
        reviewAfter: dateVal,
        operationId: nextOpId('calib_date'),
        expectedRevision: ws?.revision,
      });
      applyWorkspacePayload(snap, { preserveView: true, keepDagCanvas: state.mapMode === 'graph' });
      showToast(`已更新轻检日期为 ${dateVal}`);
    } catch (err) {
      showToast(`更新日期失败：${err?.message || err}`, { isError: true });
    }
  });

  container.querySelectorAll('[data-jump-concept]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const targetId = btn.getAttribute('data-jump-concept');
      if (!targetId) return;
      jumpOrRevealConceptOnDag(targetId);
    });
  });

  container.querySelectorAll('[data-cand-edge]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const edgeId = btn.getAttribute('data-cand-edge');
      const decision = btn.getAttribute('data-cand-decision');
      if (!slug || !graph || !edgeId || !decision) return;
      try {
        const snap = await callServer('app_update_candidate_edge', {
          slug,
          graphId: graph.id,
          edgeId,
          decision,
          operationId: nextOpId('cand'),
          expectedRevision: ws?.revision,
        });
        applyWorkspacePayload(snap, { preserveView: true });
        if (state.mapMode === 'graph') void loadDagLayout({ preserveViewport: true });
        showToast(decision === 'confirm' ? '✓ 已确认为正式前置依赖' : '已忽略该候选关系');
      } catch (err) {
        showToast(`处理候选关系失败：${err?.message || err}`, { isError: true });
      }
    });
  });

  container.querySelector('[data-toggle-spotlight-mode]')?.addEventListener('click', () => {
    state.dagSpotlightMode = state.dagSpotlightMode === 'chain' ? 'neighbors' : 'chain';
    const g = activeGraphRef();
    dagCanvasHandle?.setSpotlight(state.selectedConceptId, {
      mode: state.dagSpotlightMode,
      planStepIds: [...planStepMapForGraph(g).keys()],
    });
    syncDagOverlayDom();
  });

  container.querySelector('[data-toggle-focus-chain]')?.addEventListener('click', (e) => {
    const cid = e.currentTarget.getAttribute('data-toggle-focus-chain') || state.selectedConceptId;
    if (state.dagFocusChainId === cid) {
      exitFocusChainInPlace();
      return;
    }
    if (cid) {
      state.dagFocusChainId = cid;
      state.selectedConceptId = cid;
      state.dagFocusConceptId = cid;
      state.dagSpotlightMode = 'chain';
      if (state.mapMode === 'graph' && dagCanvasHandle) {
        syncDagHudControlsDom();
        void loadDagLayout({ preserveViewport: false });
      } else {
        render();
      }
    }
  });

  container.querySelector('[data-center-local]')?.addEventListener('click', (e) => {
    state.dagFocusConceptId = e.currentTarget.getAttribute('data-center-local') || '';
    void loadDagLayout({ preserveViewport: false });
  });

  container.querySelector('[data-node-deep]')?.addEventListener('click', async (e) => {
    const cid = e.currentTarget.getAttribute('data-node-deep');
    const name = conceptNameById(cid);
    state.dagFullscreen = false;
    await sendToConversation(
      `[OMNI-NODE-DEEP slug="${slug}" graphId="${graph?.id || ''}" conceptId="${cid}"] 请针对概念「${name}」按零比喻平实说明书开一节完整白盒课（若存在未稳固的必要前置请按深度优先提醒或先讲底层），调用 open_studio 发布。`
    );
  });

  container.querySelector('[data-node-quick]')?.addEventListener('click', async (e) => {
    const cid = e.currentTarget.getAttribute('data-node-quick');
    const name = conceptNameById(cid);
    state.dagFullscreen = false;
    await sendToConversation(
      `[OMNI-NODE-QUICK slug="${slug}" graphId="${graph?.id || ''}" conceptId="${cid}"] 请针对概念「${name}」给一段 120–200 字严格零比喻大白话速解（说明它是什么、依赖谁又支撑谁，不打断整体节奏）。`
    );
  });

  container.querySelectorAll('[data-jump-page]').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.dagFullscreen = false;
      void openPageById(slug, btn.getAttribute('data-jump-page'), true);
    });
  });
}

function bindEvents() {
  const ws = state.workspace;
  const slug = activeSlugOf(ws);
  const page = ws?.activePage || null;
  const graph = activeGraphRef(ws);

  // Top 3 views
  document.querySelectorAll('[data-view]').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.view = btn.getAttribute('data-view');
      state.popover = null;
      state.notesOpen = false;
      state.treeOpen = false;
      state.planPopoverOpen = false;
      if (state.view === 'review') {
        void refreshWorkspace({ slug, view: 'review', preserveView: true });
        return;
      }
      render();
    });
  });

  // Quick view jumpers
  document.querySelectorAll('[data-goto-graph-view]').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.view = 'map';
      state.mapMode = 'graph';
      render();
    });
  });
  document.querySelectorAll('[data-goto-list-view]').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.view = 'map';
      state.mapMode = 'list';
      render();
    });
  });

  // Subject switcher
  document.getElementById('subject-select')?.addEventListener('change', async (e) => {
    const nextSlug = e.target.value;
    if (!nextSlug) return;
    resetSubjectViewState();
    await refreshWorkspace({ slug: nextSlug, view: state.view, preserveView: true });
  });

  // Map view events
  document.getElementById('dag-graph-select')?.addEventListener('change', (e) => {
    state.selectedGraphId = e.target.value || '';
    state.selectedConceptId = '';
    state.dagFocusConceptId = '';
    state.dagLayout = null;
    render();
  });
  document.querySelectorAll('[data-map-mode]').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.mapMode = btn.getAttribute('data-map-mode');
      state.dagFullscreen = false;
      render();
    });
  });
  document.getElementById('btn-ask-ai-plan')?.addEventListener('click', () => {
    state.planPopoverOpen = !state.planPopoverOpen;
    render();
  });
  document.getElementById('btn-cancel-plan-pop')?.addEventListener('click', () => {
    state.planPopoverOpen = false;
    render();
  });
  document.getElementById('plan-minutes-input')?.addEventListener('input', (e) => {
    state.planMinutes = Math.max(5, Math.min(180, Number(e.target.value) || 25));
  });
  document.querySelectorAll('[data-plan-energy]').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.planEnergy = btn.getAttribute('data-plan-energy') || 'medium';
      render();
    });
  });
  document.getElementById('btn-confirm-plan-req')?.addEventListener('click', async () => {
    if (!slug || !graph) return;
    try {
      const req = await callServer('app_create_plan_request', {
        slug,
        graphId: graph.id,
        ...(state.selectedConceptId ? { focusConceptId: state.selectedConceptId } : {}),
        availableMinutes: state.planMinutes,
        energyLevel: state.planEnergy,
      });
      state.planPopoverOpen = false;
      render();
      const triggerText = `[OMNI-PLAN slug="${slug}" graphId="${graph.id}" requestId="${req.requestId}"] 请调用 get_dependency_plan_context(slug="${slug}", requestId="${req.requestId}") 读取全量诊断画像，为我制定最优学习计划并通过 open_studio(studyPlan=...) 高亮到依赖图上。`;
      await sendToConversation(triggerText);
    } catch (err) {
      showToast(`创建学习计划请求失败：${err?.message || err}`, { isError: true });
    }
  });

  const requestFirstDag = async () => {
    await sendToConversation(
      `我想在科目 ${slug || '当前科目'} 下开启一个完整主题学习，请先不要输出教学正文，先帮我拆解完整的自顶向下原子知识依赖网（DAG）并通过 open_studio(graphDraft=...) 发布到右侧图谱。`
    );
  };
  document.getElementById('btn-request-first-dag')?.addEventListener('click', requestFirstDag);
  document.getElementById('btn-request-first-dag-hero')?.addEventListener('click', requestFirstDag);
  document.getElementById('btn-request-first-dag-learn')?.addEventListener('click', requestFirstDag);

  document.getElementById('btn-review-candidates')?.addEventListener('click', () => {
    state.mapMode = 'list';
    state.dagListFilter = 'candidates';
    render();
  });

  document.querySelectorAll('[data-plan-step-concept]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const cid = btn.getAttribute('data-plan-step-concept');
      if (!cid) return;
      state.selectedConceptId = cid;
      if (state.mapMode === 'graph' && dagCanvasHandle) {
        const focused = dagCanvasHandle.focusNode(cid, { targetScale: Math.max(1, dagCanvasHandle.getTransform().scale) });
        if (!focused && effectiveDagScope() === 'local') {
          state.dagFocusConceptId = cid;
          void loadDagLayout({ preserveViewport: false });
          return;
        }
        dagCanvasHandle.setSpotlight(cid, { mode: state.dagSpotlightMode, planStepIds: [...planStepMapForGraph(graph).keys()] });
        syncDagOverlayDom();
        positionDagNodeCard();
      } else {
        render();
      }
    });
  });

  document.getElementById('btn-toggle-dag-scope')?.addEventListener('click', () => {
    state.dagFocusChainId = '';
    const cur = effectiveDagScope();
    state.dagScopePreference = cur === 'local' ? 'full' : 'local';
    if (state.mapMode === 'graph' && dagCanvasHandle) {
      syncDagHudControlsDom();
      void loadDagLayout({ preserveViewport: false });
    } else {
      render();
    }
  });

  const toggleDirection = () => {
    state.dagDirection = state.dagDirection === 'DOWN' ? 'RIGHT' : 'DOWN';
    if (state.mapMode === 'graph' && dagCanvasHandle) {
      syncDagHudControlsDom();
      void loadDagLayout({ preserveViewport: false });
    } else {
      render();
    }
  };
  document.getElementById('btn-toggle-dag-direction')?.addEventListener('click', toggleDirection);
  document.getElementById('btn-toggle-dag-direction-fs')?.addEventListener('click', toggleDirection);

  document.getElementById('btn-exit-focus-chain')?.addEventListener('click', exitFocusChainInPlace);
  document.getElementById('btn-exit-focus-chain-fs')?.addEventListener('click', exitFocusChainInPlace);

  document.getElementById('btn-toggle-mobile-minimap')?.addEventListener('click', () => {
    state.dagMobileMinimapOpen = !state.dagMobileMinimapOpen;
    document.getElementById('dag-minimap-inline')?.classList.toggle('mobile-open', state.dagMobileMinimapOpen);
    document.getElementById('btn-toggle-mobile-minimap')?.classList.toggle('active', state.dagMobileMinimapOpen);
  });

  document.querySelectorAll('[data-goto-review-concept]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const cid = btn.getAttribute('data-goto-review-concept');
      if (!cid) return;
      state.selectedConceptId = cid;
      state.dagFocusConceptId = cid;
      state.dagFocusChainId = '';
      state.pendingDagFocusId = cid;
      state.view = 'map';
      state.mapMode = 'graph';
      render();
    });
  });
  document.querySelectorAll('[data-quiz-review-concept]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const cid = btn.getAttribute('data-quiz-review-concept');
      if (!cid) return;
      const name = conceptNameById(cid);
      await sendToConversation(
        `[OMNI-CONCEPT-REVIEW slug="${slug}" conceptId="${cid}"] 概念「${name}」当前标记为待复查但尚未沉淀成对闪卡，请围绕它的核心机制与直接前置出 1 道高质量检验题或成对复习闪卡（零比喻），通过 open_studio 推送。`
      );
    });
  });

  const toggleHideSolid = () => {
    state.dagHideSolid = !state.dagHideSolid;
    if (state.mapMode === 'graph' && dagCanvasHandle) {
      syncDagHudControlsDom();
      void loadDagLayout({ preserveViewport: false });
    } else {
      render();
    }
  };
  document.getElementById('btn-toggle-hide-solid')?.addEventListener('click', toggleHideSolid);
  document.getElementById('btn-toggle-hide-solid-fs')?.addEventListener('click', toggleHideSolid);

  document.querySelectorAll('[data-dag-act]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const act = btn.getAttribute('data-dag-act');
      if (act === 'zoom-in') dagCanvasHandle?.zoomBy(1.25);
      else if (act === 'zoom-out') dagCanvasHandle?.zoomBy(0.8);
      else if (act === 'fit') dagCanvasHandle?.fitToViewport({ animate: true });
    });
  });
  const captureCamForFs = () => {
    const cam = dagCanvasHandle?.getTransform?.();
    if (cam && Number.isFinite(cam.scale)) {
      state.savedCameraBeforeFs = { cx: cam.vx + cam.vw / 2, cy: cam.vy + cam.vh / 2, scale: cam.scale };
    }
  };
  document.getElementById('btn-dag-fullscreen')?.addEventListener('click', () => {
    captureCamForFs();
    state.dagFullscreen = true;
    render();
  });
  document.getElementById('btn-exit-dag-fullscreen')?.addEventListener('click', () => {
    captureCamForFs();
    state.dagFullscreen = false;
    render();
  });

  document.querySelectorAll('[data-list-filter]').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.dagListFilter = btn.getAttribute('data-list-filter') || 'all';
      render();
    });
  });
  document.querySelectorAll('[data-select-list-concept]').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.selectedConceptId = btn.getAttribute('data-select-list-concept') || '';
      render();
    });
  });

  bindConceptDetailEvents(document.getElementById('dag-node-card'));
  bindConceptDetailEvents(document.getElementById('dag-list-inspector'));

  // Learn view & overlay drawer events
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
  document.querySelectorAll('[data-open-page]').forEach((btn) => {
    btn.addEventListener('click', () => void openPageById(slug, btn.getAttribute('data-open-page'), true));
  });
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
      await sendToConversation(`[OMNI-READ-INPUT slug="${slug}"] 请调用 load_source_doc 读取「${srcPath}」${title ? `（标题：${title}）` : ''}，再推入右侧精读区供划词拆解。`);
    } else {
      await sendToConversation(`[OMNI-READ-INPUT slug="${slug}"] 请将以下原文整理推入右侧精读区（sourceTitle: "${title || '精读材料'}"）：\n\n${srcText}`);
    }
  });

  // Warmup banner events (via unified app_review_item)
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
      const itemId = btn.getAttribute('data-warmup-id');
      try {
        const snap = await callServer('app_review_item', {
          slug,
          kind,
          itemId,
          outcome,
          operationId: nextOpId('warmup'),
          expectedRevision: ws?.revision,
        });
        state.warmupFlipped = false;
        state.warmupIdx = 0;
        applyWorkspacePayload(snap, { preserveView: true });
        showToast(outcome === 'good' ? '🟢 已记录，记忆已巩固' : '🔴 已记下，之后会更早强化');
      } catch (err) {
        showToast(`更新热身项失败：${err?.message || err}`, { isError: true });
      }
    });
  });

  // Learn page controls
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
  document.querySelectorAll('.anchor-mark').forEach((mark) => {
    mark.addEventListener('click', (e) => {
      e.stopPropagation();
      const noteId = mark.getAttribute('data-focus-note');
      const idx = (page?.marginNotes || []).findIndex((n) => n.id === noteId);
      if (idx >= 0) {
        state.activeNoteIdx = idx;
        state.notesOpen = true;
        render();
      }
    });
  });
  document.querySelectorAll('[data-deepdive-note]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const term = btn.getAttribute('data-deepdive-term') || '';
      const prompt = buildMarginAskPrompt({ page, text: term, blockId: '', occurrence: 0, question: '', expand: true });
      state.notesOpen = false;
      render();
      await sendToConversation(prompt);
    });
  });

  document.getElementById('btn-prev-step')?.addEventListener('click', () => {
    state.showAllSteps = false;
    state.step = Math.max(1, state.step - 1);
    render();
  });
  document.getElementById('btn-next-step')?.addEventListener('click', () => {
    const total = getStepCount(page);
    state.showAllSteps = false;
    state.step = Math.min(total, state.step + 1);
    render();
  });
  document.getElementById('btn-toggle-all-steps')?.addEventListener('click', () => {
    state.showAllSteps = !state.showAllSteps;
    render();
  });
  document.getElementById('btn-toggle-diagram-order')?.addEventListener('click', () => {
    state.diagramFirst = !state.diagramFirst;
    render();
  });
  document.querySelectorAll('[data-goto-step]').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.showAllSteps = false;
      state.step = Number(btn.getAttribute('data-goto-step')) || 1;
      render();
    });
  });
  document.querySelectorAll('[data-crumb-page], #btn-pop-stack').forEach((btn) => {
    btn.addEventListener('click', () => {
      if (btn.classList.contains('current')) return;
      const pid = btn.getAttribute('data-crumb-page') || btn.getAttribute('data-target-page') || '';
      const topic = btn.getAttribute('data-target-topic') || '';
      const cid = btn.getAttribute('data-target-concept') || resolveConceptIdForTopic(topic);
      if (pid) {
        void openPageById(slug, pid, true);
        return;
      }
      const g = activeGraphRef();
      if (g) {
        const focusId = cid && ws?.concepts?.[cid] ? cid : g.rootConceptId || '';
        state.view = 'map';
        state.mapMode = 'graph';
        state.dagFocusChainId = '';
        if (focusId) {
          state.selectedConceptId = focusId;
          state.dagFocusConceptId = focusId;
          state.pendingDagFocusId = focusId;
        }
        render();
        showToast(
          topic
            ? `「${topic}」尚未单独开课，已回到依赖图定位该节点`
            : '已为你回到知识依赖图'
        );
        return;
      }
      state.treeOpen = true;
      render();
      showToast('上一层暂无独立页面，可在学习记录切换页面');
    });
  });
  document.getElementById('btn-jump-latest-page')?.addEventListener('click', (e) => {
    const pid = e.currentTarget.getAttribute('data-latest-page');
    if (pid) void openPageById(slug, pid, true);
  });

  // Micro-check events
  if (page) {
    document.getElementById('micro-check-input')?.addEventListener('input', (e) => {
      state.drafts.micro[page.id] = e.target.value;
    });
    document.querySelectorAll('.quiz-answer-input').forEach((ta) => {
      ta.addEventListener('input', (e) => {
        const idx = e.target.getAttribute('data-quiz-idx');
        state.drafts.quiz[page.id] = state.drafts.quiz[page.id] || {};
        state.drafts.quiz[page.id][idx] = e.target.value;
      });
    });
    document.getElementById('defense-answer-input')?.addEventListener('input', (e) => {
      state.drafts.defense[page.id] = e.target.value;
    });
    document.getElementById('retell-input')?.addEventListener('input', (e) => {
      state.drafts.retell[page.id] = e.target.value;
    });
  }
  document.getElementById('btn-submit-micro-check')?.addEventListener('click', async () => {
    const ans = document.getElementById('micro-check-input')?.value?.trim() || '';
    if (!ans) {
      showToast('先写 1–2 句你自己的回答再提交通关～');
      return;
    }
    const cid = page?.conceptIds?.[0] || '';
    const ok = await sendToConversation(
      `[OMNI-CHECK slug="${slug}" pageId="${page?.id || ''}" conceptId="${cid}"] 这是我的 30 秒微输出作答：\n${ans}\n\n请认真批改：① 若通关，请调用 open_studio(previousMicroCheckUpdate={ pageId: "${page?.id || ''}", status: "passed", ... }) 更新验证证据与依赖图状态并推进下一节点；② 若有偏差，请诚实指出缺哪一步、记入真实错题并让我补答。`
    );
    if (ok && page) delete state.drafts.micro[page.id];
  });
  document.getElementById('btn-defer-micro-check')?.addEventListener('click', async () => {
    if (!slug || !page) return;
    try {
      const snap = await callServer('app_update_micro_check', {
        slug,
        pageId: page.id,
        status: 'deferred',
        learnerAnswer: state.drafts.micro[page.id] || '',
        operationId: nextOpId('micro_defer'),
        expectedRevision: ws?.revision,
      });
      applyWorkspacePayload(snap, { preserveView: true });
      showToast('已记入待验证欠账（依赖图保持浅学 🟡，补答通过后再变稳固）');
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
        operationId: nextOpId('micro_retry'),
        expectedRevision: ws?.revision,
      });
      applyWorkspacePayload(snap, { preserveView: true });
    } catch (err) {
      showToast(`重置失败：${err?.message || err}`, { isError: true });
    }
  });

  // Multi-quote dock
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
      prompt = buildMarginAskPrompt({ page, text: quotesCopy[0].text, blockId: quotesCopy[0].blockId, occurrence: quotesCopy[0].occurrence, question, expand: false });
    } else {
      const itemsText = quotesCopy
        .map((q, i) => `${i + 1}) 「${q.text}」${q.blockId ? ` (anchorBlockId="${q.blockId}" anchorOccurrence=${q.occurrence ?? 0})` : ''}`)
        .join('\n');
      const qLine = question
        ? `学习者综合追问：「${question}」（请针对该问题逐条解答并理清联系）。`
        : '学习者未输入额外追问，请逐条在当前页挂出独立的 100–180 字平实零比喻旁白卡（marginNote.question 必须留空 ""）。';
      const discoverHint = graph ? ` 若发现依赖图 graphId="${graph.id}" 漏列了前置概念，请顺手通过 discoveredDependencies 自动补入。` : '';
      prompt = `[OMNI-MARGIN-BATCH slug="${slug}" targetPageId="${page?.id || ''}"] 请不要打断主线，也不要强行合开杂烩深挖课。针对以下 ${quotesCopy.length} 处引用分别贴出独立旁白小卡片：\n${itemsText}\n\n${qLine}${discoverHint}`;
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

  // Retell / quiz / defense
  const openRetell = () => {
    state.retellOpen = true;
    render();
  };
  document.getElementById('btn-open-retell')?.addEventListener('click', openRetell);
  document.getElementById('btn-open-retell-primary')?.addEventListener('click', openRetell);
  document.getElementById('btn-close-retell')?.addEventListener('click', () => {
    state.retellOpen = false;
    render();
  });
  document.getElementById('btn-send-retell')?.addEventListener('click', async () => {
    const text = document.getElementById('retell-input')?.value?.trim() || '';
    if (!text) {
      showToast('先写两句你自己的复述再提交～');
      return;
    }
    const ok = await sendToConversation(`[OMNI-RETELL slug="${slug}" pageId="${page?.id || ''}"] 我来复述「${page?.title || ''}」：\n${text}\n\n请调用 open_studio(page={ kind: "retell_diff", ... }) 并排纠偏并按 conceptId 更新验证证据。`);
    if (ok && page) {
      delete state.drafts.retell[page.id];
      state.retellOpen = false;
      render();
    }
  });
  document.getElementById('btn-ask-devil')?.addEventListener('click', () => void sendToConversation(`[OMNI-DRILL slug="${slug}" pageId="${page?.id || ''}"] 请针对「${page?.title || ''}」发起杠精追问测验。`));
  document.getElementById('btn-ask-variant')?.addEventListener('click', () => void sendToConversation(`[OMNI-VARIANT slug="${slug}" pageId="${page?.id || ''}"] 请针对「${page?.title || ''}」出 2 道条件变式与跨场景迁移题。`));
  document.getElementById('btn-submit-quiz')?.addEventListener('click', async () => {
    const items = page?.quiz?.items || [];
    const answers = [...document.querySelectorAll('.quiz-answer-input')].map((ta, idx) => {
      const it = items[idx] || {};
      return `Q${idx + 1} (quizItemIndex=${idx}${it.isDemo ? ' [isDemo=true]' : ''})：${ta.value.trim() || '（不会/跳过）'}`;
    });
    const ok = await sendToConversation(`[OMNI-GRADE slug="${slug}" quizPageId="${page?.id || ''}"] 这是我的作答，请逐题批改并通过 open_studio 按 conceptId 更新验证证据与真实错题：\n${answers.join('\n')}`);
    if (ok && page) {
      delete state.drafts.quiz[page.id];
      render();
    }
  });
  document.getElementById('btn-submit-defense')?.addEventListener('click', async () => {
    const ans = document.getElementById('defense-answer-input')?.value?.trim() || '';
    if (!ans) {
      showToast('先写一段口语回答再提交给评委～');
      return;
    }
    const ok = await sendToConversation(`[OMNI-DEFENSE slug="${slug}" pageId="${page?.id || ''}"] 这是我的模拟答辩回答：\n${ans}`);
    if (ok && page) {
      delete state.drafts.defense[page.id];
      render();
    }
  });

  // Review view events (Unified queue)
  document.querySelectorAll('[data-rev-filter]').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.reviewFilter = btn.getAttribute('data-rev-filter') || 'due';
      state.flashIdx = 0;
      state.flashFlipped = false;
      state.retestItemKey = '';
      void refreshWorkspace({ slug, view: 'review', preserveView: true });
    });
  });
  document.querySelectorAll('[data-toggle-bank-key]').forEach((el) => {
    el.addEventListener('click', () => {
      const key = el.getAttribute('data-toggle-bank-key');
      if (!key) return;
      if (state.expandedBankIds.has(key)) state.expandedBankIds.delete(key);
      else state.expandedBankIds.add(key);
      render();
    });
  });
  document.querySelectorAll('[data-retest-key]').forEach((btn) => {
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      state.retestItemKey = btn.getAttribute('data-retest-key') || '';
      state.flashFlipped = false;
      render();
    });
  });
  document.getElementById('btn-exit-retest')?.addEventListener('click', () => {
    state.retestItemKey = '';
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
  document.querySelectorAll('[data-review-outcome]').forEach((btn) => {
    btn.addEventListener('click', async (e) => {
      e.stopPropagation();
      const outcome = btn.getAttribute('data-review-outcome');
      const kind = btn.getAttribute('data-review-kind');
      const itemId = btn.getAttribute('data-review-id');
      try {
        const snap = await callServer('app_review_item', {
          slug,
          kind,
          itemId,
          outcome,
          operationId: nextOpId('rev'),
          expectedRevision: ws?.revision,
        });
        state.flashFlipped = false;
        state.retestItemKey = '';
        applyWorkspacePayload(snap, { preserveView: true });
        showToast(
          outcome === 'resolved'
            ? '✅ 已移出错题本'
            : outcome === 'good'
              ? '🟢 已记录，依赖图状态与遗忘曲线已同步更新'
              : '🔴 已记下，之后会更早强化巩固'
        );
      } catch (err) {
        showToast(`更新复习项失败：${err?.message || err}`, { isError: true });
      }
    });
  });

  // Export modal
  document.getElementById('btn-open-export-modal')?.addEventListener('click', () => openExportModal());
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
          { method: 'com.google.antigravity/toggle-aux-pane', params: { tabType: 'fileView', uri: toFileUri(filePath) } },
          z.object({ isError: z.boolean().optional() }).passthrough()
        );
        if (!res?.isError) {
          showToast('已在侧栏打开独立讲义文件！');
          return;
        }
      } catch {
        // fallback below
      }
    }
    try {
      await navigator.clipboard.writeText(filePath);
      showToast('已复制讲义路径，打开后按 Ctrl+P 即可打印 PDF！', { ms: 4000 });
    } catch {
      openModal('讲义文件路径', `<code>${esc(filePath)}</code>`);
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

  document.getElementById('btn-copy-fallback-prompt')?.addEventListener('click', async () => {
    const ta = document.getElementById('fallback-prompt-textarea');
    const txt = ta?.value || '';
    if (!txt) return;
    if (await copyTextReliably(txt)) {
      closeModal();
      showToast('✓ 已复制！贴到左侧聊天框发送即可', { ms: 3200 });
    } else {
      ta?.focus();
      ta?.select();
      showToast('已全选文本，按 Ctrl+C 即可复制');
    }
  });
  document.getElementById('btn-close-modal')?.addEventListener('click', closeModal);
  document.getElementById('modal-backdrop')?.addEventListener('click', (e) => {
    if (e.target.id === 'modal-backdrop') closeModal();
  });
}

// ---------- Accurate Block + Occurrence Selection ----------

function computeSelectionBlockAndOccurrence(sel, text) {
  const range = sel.getRangeAt(0);
  const startNode = range.startContainer.nodeType === 3 ? range.startContainer.parentElement : range.startContainer;
  const endNode = range.endContainer.nodeType === 3 ? range.endContainer.parentElement : range.endContainer;
  const startBlock = startNode?.closest?.('[data-block-id]');
  const endBlock = endNode?.closest?.('[data-block-id]');
  if (!startBlock || (endBlock && startBlock !== endBlock)) return { blockId: '', occurrence: 0 };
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

document.addEventListener('mousedown', (e) => {
  if (
    state.notesOpen &&
    !e.target.closest?.('#notes-float-card') &&
    !e.target.closest?.('#btn-toggle-notes') &&
    !e.target.closest?.('.anchor-mark') &&
    !e.target.closest?.('#float-popover')
  ) {
    state.notesOpen = false;
    document.getElementById('notes-float-card')?.classList.add('hidden');
    document.getElementById('btn-toggle-notes')?.classList.remove('active');
  }
  if (state.popover && !e.target.closest?.('#float-popover')) closePopover();
});

document.addEventListener('mouseup', (e) => {
  if (state.view !== 'learn') return;
  if (e.target.closest?.('#float-popover') || e.target.closest?.('button') || e.target.closest?.('textarea') || e.target.closest?.('input')) return;
  const sel = window.getSelection();
  if (!sel || sel.rangeCount === 0) return;
  const text = sel.toString().trim().replace(/\s+/g, ' ');
  if (text.length < 2 || text.length > 1200) return;

  const range = sel.getRangeAt(0);
  const toEl = (node) => (node?.nodeType === 3 ? node.parentElement : node);
  if (!toEl(range.startContainer)?.closest?.('[data-selectable="true"]') && !toEl(range.endContainer)?.closest?.('[data-selectable="true"]') && !toEl(range.commonAncestorContainer)?.closest?.('[data-selectable="true"]')) {
    return;
  }
  const stageInner = document.querySelector('.stage-inner');
  if (!stageInner) return;

  const { blockId, occurrence } = computeSelectionBlockAndOccurrence(sel, text);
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
  };
  syncPopoverDom();
});

window.addEventListener(
  'keydown',
  (e) => {
    if ((e.ctrlKey || e.metaKey) && !e.altKey && (e.key === 'f' || e.key === 'F')) {
      e.preventDefault();
      e.stopPropagation();
      openGlobalFind();
      return;
    }
    if (e.key === 'F3' && state.find.open) {
      e.preventDefault();
      e.stopPropagation();
      stepGlobalFind(e.shiftKey ? -1 : 1);
      return;
    }
  },
  true
);

document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') {
    if (state.find.open) {
      e.preventDefault();
      closeGlobalFind();
      return;
    }
    if (state.modal) {
      closeModal();
      return;
    }
    if (state.planPopoverOpen) {
      state.planPopoverOpen = false;
      render();
      return;
    }
    if (state.view === 'map' && state.mapMode === 'graph' && state.selectedConceptId) {
      state.selectedConceptId = '';
      if (!state.dagFocusChainId) state.dagFocusConceptId = '';
      dagCanvasHandle?.setSpotlight('', { mode: 'none' });
      syncDagOverlayDom();
      return;
    }
    if (state.dagFullscreen) {
      const cam = dagCanvasHandle?.getTransform?.();
      if (cam && Number.isFinite(cam.scale)) {
        state.savedCameraBeforeFs = { cx: cam.vx + cam.vw / 2, cy: cam.vy + cam.vh / 2, scale: cam.scale };
      }
      state.dagFullscreen = false;
      render();
      return;
    }
    if (state.view === 'learn' && state.treeOpen) {
      state.treeOpen = false;
      render();
      return;
    }
  }
  const tag = e.target?.tagName || '';
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || e.target?.isContentEditable) return;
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
      graphId: sc.activeGraphId || sc.graphId || '',
      focusNoteId: sc.focusNoteId || '',
    });
    return;
  }
  if (sc && typeof sc === 'object' && ('subjects' in sc || 'activePage' in sc)) {
    applyWorkspacePayload(sc);
    return;
  }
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

  mcpApp = new App({ name: 'Omni-Learn Studio', version: '3.0.0' }, {});
  mcpApp.ontoolinput = ({ arguments: args } = {}) => {
    if (args && typeof args === 'object') {
      state.pendingToolTarget = {
        slug: args.slug || '',
        view: args.view || (args.graphDraft?.commit || args.commitGraph ? 'map' : 'learn'),
        pageId: args.pageId || args.marginNote?.targetPageId || args.page?.id || '',
      };
    }
  };
  mcpApp.ontoolresult = (result) => void handleIncomingToolResult(result);
  mcpApp.onhostcontextchanged = (ctx) => applyHostContext(ctx);

  await mcpApp.connect();

  const caps = mcpApp.getHostCapabilities() || {};
  state.canMessage = Boolean(caps.message);
  state.canUpdateContext = Boolean(caps.updateModelContext);
  applyHostContext(mcpApp.getHostContext());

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
    root.innerHTML = `<div style="padding:24px;font-family:sans-serif"><h3>Omni-Learn v3.0 初始化失败</h3><pre>${esc(err?.message || err)}</pre></div>`;
  }
});
