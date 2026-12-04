#!/usr/bin/env node
/**
 * Zero-dependency real headless Chrome CDP UI check for Omni-Learn MCP App.
 * Uses 1 single Chrome instance (never Edge) + Node 22 native WebSocket CDP +
 * tiny localhost HTTP bridge backed by real store.mjs / summary-map.mjs / exporter.mjs.
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  addMarginNote,
  addMistake,
  bumpWorkspaceRevision,
  expandMarginNoteToPage,
  getFullWorkspaceSnapshot,
  getPage,
  getWarmupPack,
  getWorkspaceRevision,
  hydrateRoadmapPage,
  initSubject,
  listAllModels,
  loadState,
  reviewFlashcard,
  reviewMistake,
  saveDetailNote,
  saveMentalModel,
  savePage,
  setPageColorTag,
  updatePageMicroCheck,
  upsertFlashcard,
  upsertTopic,
} from '../store.mjs';
import { buildSummaryMapSvg } from '../summary-map.mjs';
import { exportStudyGuide } from '../exporter.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PLUGIN_ROOT = path.resolve(HERE, '..', '..');
const APP_HTML = path.join(PLUGIN_ROOT, 'ui', 'dist', 'app.html');
const SHOT_DIR = process.env.OMNI_SCREENSHOT_DIR || '';

function findChromeExecutable() {
  const candidates = [
    process.env.CHROME_BIN,
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
    path.join(os.homedir(), 'AppData', 'Local', 'Google', 'Chrome', 'Application', 'chrome.exe'),
  ].filter(Boolean);
  const found = candidates.find((p) => fs.existsSync(p));
  if (!found) throw new Error('Google Chrome executable not found');
  return found;
}

const delay = (ms) => new Promise((r) => setTimeout(r, ms));

function seedRichStudyFixture(home) {
  initSubject(home, {
    slug: 'sys-arch',
    title: 'Distributed Systems Internals',
    mode: 'tech',
    goal: 'Master consensus, replication, and isolation whitebox internals',
    outline: [
      ['Consensus', 'Leader Election'],
      ['Consistency Models'],
      ['Distributed Storage'],
    ],
    today: '2026-12-03',
  });

  upsertTopic(
    home,
    'sys-arch',
    {
      topic: 'Raft Leader Election & Split Vote',
      level: 3,
      module: 'Consensus',
      path: ['Consensus', 'Leader Election'],
      notes: 'Randomized election timeout breaks symmetric split votes.',
      source: 'Ongaro & Ousterhout (2014) Section 5.2',
      prerequisites: ['Quorum Intersection'],
      evidence: { kind: 'retell', note: 'Passed retell diff with zero gaps' },
    },
    '2026-12-03'
  );
  upsertTopic(
    home,
    'sys-arch',
    {
      topic: 'Quorum Intersection',
      level: 0,
      module: 'Consensus',
      path: ['Consensus', 'Leader Election', 'Safety Proofs'],
      notes: 'Missing prereq: why majority Q1 and Q2 must share at least one node.',
    },
    '2026-12-03'
  );
  upsertTopic(
    home,
    'sys-arch',
    {
      topic: 'Linearizability vs Sequential Consistency',
      level: 1,
      module: 'Consistency Models',
      path: ['Consistency Models'],
      notes: 'Real-time ordering constraint separates linearizability.',
    },
    '2026-12-03'
  );

  // Seed 2 review flashcards (1 due today, 1 scheduled later)
  upsertFlashcard(
    home,
    'sys-arch',
    {
      topic: 'Raft Leader Election & Split Vote',
      front: 'Why can Raft never elect two distinct leaders in the same Term?',
      back: 'Each server votes at most once per Term and winning requires a majority quorum; by Pigeonhole Principle any two majorities share at least one voter.',
      dueToday: true,
    },
    '2026-12-03'
  );
  upsertFlashcard(
    home,
    'sys-arch',
    {
      topic: 'Linearizability vs Sequential Consistency',
      front: 'What single constraint separates Linearizability from Sequential Consistency?',
      back: 'Real-time wall-clock precedence: if op A completes before op B starts, A must appear before B.',
      dueToday: false,
    },
    '2026-12-03'
  );

  saveDetailNote(
    home,
    'sys-arch',
    {
      topic: 'Raft Leader Election & Split Vote',
      noteSlug: 'raft-election',
      module: 'Module 1: Consensus',
      essence: 'Term numbers + majority quorum guarantee at most one leader per term.',
      definition: 'Quorum = floor(N/2) + 1; Candidate wins iff it gets >= Quorum votes in currentTerm.',
      derivation: '1) Each node votes at most once per term; 2) Any two majorities overlap in >=1 node; 3) Therefore two distinct candidates cannot both win in the same term.',
      source: 'Raft Paper Section 5.2',
      boundary: 'Network partition with minority side cannot commit writes; stale leader steps down upon seeing higher term.',
    },
    '2026-12-03'
  );

  addMistake(
    home,
    'sys-arch',
    {
      topic: 'Raft Leader Election & Split Vote',
      kind: 'derivation',
      question: 'Does Raft leader election safety require synchronized physical wall clocks across servers?',
      gap: 'Thought leader election safety depended on synchronized wall clocks.',
      fix: 'No — safety depends solely on monotonic logical Term + majority intersection; clocks only affect liveness (election timeout).',
      source: 'Raft Paper Section 5.2',
    },
    '2026-12-02'
  );
  // Future-scheduled mistake (NOT due on 2026-12-03) to test due-only flashcard queue
  const futureMistake = addMistake(
    home,
    'sys-arch',
    {
      topic: 'Linearizability vs Sequential Consistency',
      kind: 'boundary',
      gap: 'Confused linearizability with sequential consistency under concurrent ops.',
      fix: 'Linearizability adds a real-time wall-clock precedence constraint.',
    },
    '2026-12-03'
  );
  {
    const stTmp = loadState(home, 'sys-arch');
    const fm = stTmp.mistakes.find((m) => m.id === futureMistake.id);
    if (fm) fm.nextReviewAt = '2026-12-20';
    fs.writeFileSync(path.join(home, 'sys-arch', 'state.json'), JSON.stringify(stTmp, null, 2));
  }

  const wbPage = savePage(
    home,
    'sys-arch',
    {
      title: 'Why Raft Never Elects Two Leaders in One Term',
      topic: 'Raft Leader Election & Split Vote',
      kind: 'whiteboard',
      stack: [
        { topic: 'Distributed Consensus', level: '主线' },
        { topic: 'Raft Leader Election', level: 'L-1' },
      ],
      summary: 'One vote per term + majority overlap makes dual leaders mathematically impossible.',
      prereqTerms: [
        { term: 'Quorum（多数派集合）', brief: '指集群中严格超过半数节点构成的集合，例如 5 个节点里的任意 3 个节点。' },
        { term: 'Term（逻辑任期）', brief: '每个节点本地维护的单调递增整数编号，用来区分先后顺序，不依赖物理时钟。' },
      ],
      whitebox: {
        premises: ['Cluster has N nodes; Quorum = floor(N/2)+1 and every Quorum shares a voter', 'Each node casts at most 1 vote per Term'],
        derivation: '1) Suppose Candidate A and Candidate B both win in Term T.\\n2) Then |Votes(A)| + |Votes(B)| >= N + 1 > N. By **Pigeonhole** Principle, at least one voter voted for both in Term T — contradiction!\\n3) Code literal `\\n` stays intact.',
        counterExample: 'What if a network partition isolates the old leader? The old leader stays in Term T-1, cannot collect majority ACKs, and steps down once it hears Term T. Even if a long paragraph explains every nuance of split-brain protection across five nodes under asymmetric packet loss, selecting this entire 260-character passage must still reliably trigger the floating popover right above its first line without silently dropping the selection.',
        source: 'Raft Paper Section 5.2',
      },
      contrastTable: {
        title: 'Leader Election Safety vs Liveness',
        columns: ['维度', 'Election Safety（安全性）', 'Election Liveness（活性）'],
        rows: [
          ['核心目标', '同一任期绝不选出两个 Leader', '出现平票后能尽快重新选出新 Leader'],
          ['依赖机制', '一任一票 + 多数派交集', '随机化选举超时（Randomized Timeout）'],
        ],
      },
      microCheck: {
        mode: 'explain',
        prompt: '请用 1–2 句话说明：为什么即使物理时钟完全不同步，Raft 同一任期也绝不会选出两个 Leader？',
        hint: '抓住“多数派交集”和“一任一票”两个条件。',
      },
      svg: `<svg viewBox="0 0 760 300" xmlns="http://www.w3.org/2000/svg">
        <g data-step="1">
          <circle cx="130" cy="100" r="34" fill="var(--ol-accent-bg)" stroke="var(--ol-accent)" stroke-width="2"/>
          <text x="130" y="105" text-anchor="middle" font-size="13" font-weight="700" fill="var(--ol-text)">Candidate A</text>
          <circle cx="320" cy="100" r="34" fill="var(--ol-warning-bg)" stroke="var(--ol-warning)" stroke-width="2"/>
          <text x="320" y="105" text-anchor="middle" font-size="13" font-weight="700" fill="var(--ol-text)">Overlap Node</text>
          <line x1="166" y1="100" x2="284" y2="100" stroke="var(--ol-accent)" stroke-width="2.5"/>
        </g>
        <g data-say="1">
          <text x="390" y="88" font-size="14" font-weight="700" fill="var(--ol-accent)">第 1 步：多数派必定重叠</text>
          <text x="390" y="112" font-size="13" fill="var(--ol-text)">5 个节点里任意两个 ≥3 的集合，必共享至少 1 个节点。</text>
        </g>
        <g data-step="2">
          <circle cx="130" cy="220" r="34" fill="var(--ol-danger-bg)" stroke="var(--ol-danger)" stroke-width="2"/>
          <text x="130" y="225" text-anchor="middle" font-size="13" font-weight="700" fill="var(--ol-text)">Candidate B</text>
          <line x1="164" y1="208" x2="290" y2="120" stroke="var(--ol-danger)" stroke-width="2.5" stroke-dasharray="6 4"/>
        </g>
        <g data-say="2">
          <text x="390" y="210" font-size="14" font-weight="700" fill="var(--ol-danger)">第 2 步：一任一票锁死矛盾</text>
          <text x="390" y="234" font-size="13" fill="var(--ol-text)">重叠节点在 Term T 只能投 1 票，B 必然拿不到多数派！</text>
        </g>
      </svg>`,
      steps: [
        { say: '第 1 步：任意两个多数派在抽屉原理下至少共享 1 个重叠节点。' },
        { say: '第 2 步：每个节点在同一 Term 内最多投 1 票，因此不可能同时选出两个 Leader。' },
      ],
      blackboxTerms: [
        { term: 'Quorum Intersection', brief: '任意两个过半数集合必然有交集' },
        { term: 'Monotonic Term', brief: '单调递增逻辑任期号，不依赖物理时钟' },
      ],
      nextRecommendation: { kind: 'retell', label: '🎤 30秒复述双图查漏', prompt: '' },
    },
    '2026-12-03'
  );

  // Attach evidence with clickable pageId to Raft topic
  upsertTopic(
    home,
    'sys-arch',
    {
      topic: 'Raft Leader Election & Split Vote',
      level: 3,
      evidence: { kind: 'whiteboard', pageId: wbPage.id, note: 'Completed whiteboard derivation' },
    },
    '2026-12-03'
  );

  // Cross-markup anchor ("**Pigeonhole** Principle") + 2nd-occurrence anchor ("Quorum", occurrence=1)
  // Also include a legacy AI-fabricated rhetorical `question` to verify UI filters it out cleanly!
  addMarginNote(
    home,
    'sys-arch',
    wbPage.id,
    {
      anchorText: 'Pigeonhole Principle',
      anchorBlockId: 'wb_derivation',
      anchorOccurrence: 0,
      term: '抽屉原理为什么必有重叠节点',
      question: '现在顺了吗？想一想现实里是不是一模一样？',
      explanation: 'If N+1 votes are distributed among N voters, at least one voter must hold 2 votes — violating one-vote-per-term.',
      prereqs: ['Quorum Intersection'],
      miniSvg: '<svg viewBox="0 0 280 90" xmlns="http://www.w3.org/2000/svg"><rect x="10" y="15" width="110" height="56" rx="8" fill="var(--ol-accent-bg)" stroke="var(--ol-accent)"/><text x="65" y="48" text-anchor="middle" font-size="13" fill="var(--ol-text)">N+1 Votes</text><rect x="160" y="15" width="110" height="56" rx="8" fill="var(--ol-danger-bg)" stroke="var(--ol-danger)"/><text x="215" y="48" text-anchor="middle" font-size="13" fill="var(--ol-text)">N Voters</text></svg>',
    },
    '2026-12-03'
  );
  addMarginNote(
    home,
    'sys-arch',
    wbPage.id,
    {
      anchorText: 'Quorum',
      anchorBlockId: 'wb_premises',
      anchorOccurrence: 1,
      term: '多数派集合重叠与容错上限说明',
      question: '',
      explanation: 'Anchored specifically on the 2nd occurrence of Quorum in premises.',
    },
    '2026-12-03'
  );

  const roadmapPage = savePage(
    home,
    'sys-arch',
    {
      title: '学习阶梯：分布式共识到底怎么保证不脑裂？',
      topic: '分布式共识学习阶梯',
      kind: 'roadmap',
      roadmap: {
        goal: '从最底层原语一路吃透分布式共识与一致性模型',
        intro: '下面按依赖顺序由底层到顶层排好，请点选你开始觉得模糊的那一层。',
        steps: [
          { index: 1, topic: 'Quorum Intersection', summary: '为什么任意两个过半数集合必然有交集', whyNeeded: '没有交集就没法防止双主' },
          { index: 2, topic: 'Raft Leader Election & Split Vote', summary: '单任期一票制与随机超时选主', whyNeeded: '解决谁有权主导日志写入' },
          { index: 3, topic: 'Linearizability vs Sequential Consistency', summary: '强一致与顺序一致的精确界限', whyNeeded: '决定读请求到底能否读到旧值' },
        ],
      },
    },
    '2026-12-03'
  );

  const quizPage = savePage(
    home,
    'sys-arch',
    {
      title: 'Variant Check: Raft Split Vote',
      topic: 'Raft Leader Election & Split Vote',
      kind: 'quiz',
      parentPageId: wbPage.id,
      quiz: {
        mode: 'variant_ladder',
        items: [
          { tier: 'variant', prompt: 'What happens if N=4 and a 2-2 partition occurs?', hint: 'Check quorum floor(4/2)+1 = 3.' },
          { tier: 'example', prompt: 'Demo warm-up: what is Term?', hint: 'Logical clock.', isDemo: true },
        ],
      },
    },
    '2026-12-03'
  );

  const retellPage = savePage(
    home,
    'sys-arch',
    {
      title: 'Retell Diff: Raft Election Safety',
      topic: 'Raft Leader Election & Split Vote',
      kind: 'retell_diff',
      parentPageId: wbPage.id,
      retell: {
        learnerText: 'Nodes vote for the fastest candidate with synchronized clocks.',
        verdict: 'Clock sync is NOT required for safety — only Term + Quorum Intersection matter.',
        learnerSvg: '<svg viewBox="0 0 420 180" xmlns="http://www.w3.org/2000/svg"><rect x="20" y="40" width="160" height="60" rx="8" fill="var(--ol-danger-bg)" stroke="var(--ol-danger)" stroke-width="2"/><text x="100" y="75" text-anchor="middle" font-size="13" fill="var(--ol-danger)">误：依赖时钟同步</text><rect x="220" y="40" width="170" height="60" rx="8" fill="none" stroke="var(--ol-muted)" stroke-dasharray="6 4" stroke-width="2"/><text x="305" y="75" text-anchor="middle" font-size="13" fill="var(--ol-muted)">漏了：多数派交集</text></svg>',
        correctedSvg: '<svg viewBox="0 0 420 180" xmlns="http://www.w3.org/2000/svg"><rect x="20" y="40" width="160" height="60" rx="8" fill="var(--ol-success-bg)" stroke="var(--ol-success)" stroke-width="2"/><text x="100" y="75" text-anchor="middle" font-size="13" fill="var(--ol-text)">逻辑 Term 一任一票</text><rect x="220" y="40" width="170" height="60" rx="8" fill="var(--ol-success-bg)" stroke="var(--ol-success)" stroke-width="2"/><text x="305" y="75" text-anchor="middle" font-size="13" fill="var(--ol-text)">多数派必有交集</text></svg>',
        modelName: 'Raft Election Safety Model',
        gaps: ['Majority quorum intersection', 'Logical term instead of wall clock'],
      },
    },
    '2026-12-03'
  );

  const readingPage = savePage(
    home,
    'sys-arch',
    {
      title: 'Reading: Raft Paper Section 5.2',
      topic: 'Raft Leader Election & Split Vote',
      kind: 'reading',
      parentPageId: wbPage.id,
      readingMeta: {
        sourceTitle: 'In Search of an Understandable Consensus Algorithm',
        citation: 'Section 5.2 · Leader Election',
      },
      readingBlocks: [
        {
          id: 'b1',
          heading: 'Heartbeat and Election Timeout',
          text: 'Raft uses randomized election timeouts to ensure that split votes are rare and that they are resolved quickly.',
          citation: 'p.6',
        },
        {
          id: 'b2',
          heading: 'Election Safety Invariant',
          text: 'At most one leader can be elected in a given term because each server votes for at most one candidate per term and a majority quorum is required.',
          citation: 'p.7',
        },
      ],
    },
    '2026-12-03'
  );

  const st = loadState(home, 'sys-arch');
  st.activePageId = wbPage.id;
  fs.writeFileSync(path.join(home, 'sys-arch', 'state.json'), JSON.stringify(st, null, 2));
  return {
    wbPageId: wbPage.id,
    roadmapPageId: roadmapPage.id,
    quizPageId: quizPage.id,
    retellPageId: retellPage.id,
    readingPageId: readingPage.id,
  };
}

let failNextAudit = false;
let latestExportHtml = '';

function handleAppTool(home, name, args = {}) {
  switch (name) {
    case 'app_get_workspace': {
      const snap = getFullWorkspaceSnapshot(home, args.slug, '2026-12-03');
      if (args.pageId && snap.activeSlug) {
        const chosen = getPage(home, snap.activeSlug, args.pageId);
        if (chosen) snap.activePage = hydrateRoadmapPage(chosen, snap.subject);
      }
      return snap;
    }
    case 'app_get_page': {
      const p = getPage(home, args.slug, args.pageId);
      const st = loadState(home, args.slug);
      return { page: hydrateRoadmapPage(p, st) };
    }
    case 'app_check_revision':
      return getWorkspaceRevision(home, args.slug, '2026-12-03');
    case 'app_get_warmup':
      return getWarmupPack(home, args.slug, { currentTopic: args.currentTopic || '', maxCards: args.maxCards || 3, today: '2026-12-03' });
    case 'app_update_micro_check': {
      const page = updatePageMicroCheck(home, args.slug, args.pageId, {
        status: args.status,
        learnerAnswer: args.learnerAnswer,
        feedback: args.feedback,
      }, '2026-12-03');
      bumpWorkspaceRevision();
      const snap = getFullWorkspaceSnapshot(home, args.slug, '2026-12-03');
      snap.activePage = hydrateRoadmapPage(page, snap.subject);
      return snap;
    }
    case 'app_list_models':
      return { models: listAllModels(home, args.slug || '') };
    case 'app_expand_note_to_page': {
      const { page } = expandMarginNoteToPage(home, args.slug, args.pageId, args.noteId, '2026-12-03');
      const snap = getFullWorkspaceSnapshot(home, args.slug, '2026-12-03');
      snap.activePage = page;
      return snap;
    }
    case 'app_set_page_tag': {
      const page = setPageColorTag(home, args.slug, args.pageId, args.colorTag);
      const snap = getFullWorkspaceSnapshot(home, args.slug, '2026-12-03');
      snap.activePage = page;
      return snap;
    }
    case 'app_save_mental_model': {
      saveMentalModel(home, args.slug, args, '2026-12-03');
      const snap = getFullWorkspaceSnapshot(home, args.slug, '2026-12-03');
      if (args.sourcePageId) snap.activePage = getPage(home, args.slug, args.sourcePageId);
      return snap;
    }
    case 'app_update_topic_level':
      if (failNextAudit) {
        failNextAudit = false;
        throw new Error('Injected storage write failure');
      }
      upsertTopic(home, args.slug, { topic: args.topic, level: args.level }, '2026-12-03');
      return getFullWorkspaceSnapshot(home, args.slug, '2026-12-03');
    case 'app_review_flashcard':
      reviewFlashcard(home, args.slug, args.cardId, { outcome: args.outcome, today: '2026-12-03' });
      return getFullWorkspaceSnapshot(home, args.slug, '2026-12-03');
    case 'app_review_mistake':
      reviewMistake(home, args.slug, args.mistakeId, { outcome: args.outcome, today: '2026-12-03' });
      return getFullWorkspaceSnapshot(home, args.slug, '2026-12-03');
    case 'app_get_summary_map':
      return buildSummaryMapSvg(loadState(home, args.slug), {
        scope: args.scope || 'all',
        today: '2026-12-03',
        collapsedIds: args.collapsedIds || [],
      });
    case 'app_export_guide': {
      const exp = exportStudyGuide(home, args.slug, { layout: args.layout || 'spacious', today: '2026-12-03' });
      latestExportHtml = exp.html;
      return exp;
    }
    default:
      throw new Error(`Unknown tool: ${name}`);
  }
}

class CdpClient {
  constructor(wsUrl) {
    this.ws = new WebSocket(wsUrl);
    this.seq = 0;
    this.pending = new Map();
    this.errors = [];
    this.ready = new Promise((resolve, reject) => {
      this.ws.addEventListener('open', resolve, { once: true });
      this.ws.addEventListener('error', reject, { once: true });
    });
    this.ws.addEventListener('message', (ev) => {
      const msg = JSON.parse(String(ev.data));
      if (msg.id && this.pending.has(msg.id)) {
        const { resolve, reject } = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        if (msg.error) reject(new Error(msg.error.message || JSON.stringify(msg.error)));
        else resolve(msg.result);
      } else if (msg.method === 'Runtime.exceptionThrown') {
        this.errors.push(`exception: ${msg.params?.exceptionDetails?.text || JSON.stringify(msg.params)}`);
      } else if (msg.method === 'Runtime.consoleAPICalled' && msg.params?.type === 'error') {
        this.errors.push(`console.error: ${(msg.params.args || []).map((a) => a.value ?? a.description).join(' ')}`);
      }
    });
  }
  async send(method, params = {}) {
    await this.ready;
    const id = ++this.seq;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }
  async evalJson(expr) {
    const res = await this.send('Runtime.evaluate', {
      expression: `(async () => { ${expr} })()`,
      awaitPromise: true,
      returnByValue: true,
    });
    if (res.exceptionDetails) {
      throw new Error(`Eval failed: ${res.exceptionDetails.text} ${res.exceptionDetails.exception?.description || ''}`);
    }
    return res.result?.value;
  }
  async screenshot(filePath) {
    const res = await this.send('Page.captureScreenshot', { format: 'png' });
    fs.writeFileSync(filePath, Buffer.from(res.data, 'base64'));
  }
  close() {
    try { this.ws.close(); } catch {}
  }
}

async function run() {
  const chromeBin = findChromeExecutable();
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'omni-ui-test-'));
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'omni-chrome-prof-'));
  const { wbPageId, roadmapPageId, quizPageId, retellPageId, readingPageId } = seedRichStudyFixture(home);
  if (SHOT_DIR) fs.mkdirSync(SHOT_DIR, { recursive: true });

  const sentMessages = [];
  const rawHtml = fs.readFileSync(APP_HTML, 'utf8');

  // Local test harness server injects window.__OMNI_TEST_BRIDGE__ before the bundled script runs
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    if (req.method === 'GET' && url.pathname === '/__export_latest') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(latestExportHtml || '<html><body>empty</body></html>');
      return;
    }
    if (req.method === 'GET' && url.pathname === '/') {
      const mode = url.searchParams.get('mode') || 'aux';
      const bridgeScript = `<script>
        window.__OMNI_TEST_BRIDGE__ = {
          canMessage: ${mode === 'aux' ? 'true' : 'false'},
          canUpdateContext: ${mode === 'aux' ? 'true' : 'false'},
          hostContext: {
            theme: 'light',
            styles: {
              variables: {
                '--color-background-primary': 'rgba(255, 255, 255, 0.92)',
                '--color-background-secondary': 'rgba(241, 245, 249, 0.55)',
                '--color-background-tertiary': 'rgba(226, 232, 240, 0.45)',
                '--color-text-primary': '#111827',
                '--color-text-secondary': '#64748b',
                '--color-border-primary': '#e2e8f0'
              }
            }
          },
          async callServerTool(name, args) {
            const r = await fetch('/__tool', { method: 'POST', headers: {'content-type':'application/json'}, body: JSON.stringify({ name, args }) });
            const j = await r.json();
            if (!r.ok) throw new Error(j.error || 'tool failed');
            return j.result;
          },
          async sendMessage(text) {
            await fetch('/__msg', { method: 'POST', headers: {'content-type':'application/json'}, body: JSON.stringify({ text }) });
            return true;
          }
        };
      </script>`;
      const injected = rawHtml.replace('<div id="app"></div>', `<div id="app"></div>${bridgeScript}`);
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(injected);
      return;
    }
    if (req.method === 'POST' && (url.pathname === '/__tool' || url.pathname === '/__msg')) {
      let body = '';
      req.on('data', (c) => (body += c));
      req.on('end', () => {
        try {
          const data = JSON.parse(body || '{}');
          if (url.pathname === '/__msg') {
            sentMessages.push(data.text);
            res.writeHead(200, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ ok: true }));
            return;
          }
          const result = handleAppTool(home, data.name, data.args);
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ result }));
        } catch (err) {
          res.writeHead(500, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ error: err.message }));
        }
      });
      return;
    }
    res.writeHead(404);
    res.end('not found');
  });

  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;
  const baseUrl = `http://127.0.0.1:${port}`;

  // Launch 1 single headless Chrome instance
  const chrome = spawn(
    chromeBin,
    [
      '--headless=new',
      '--disable-gpu',
      '--no-first-run',
      '--no-default-browser-check',
      '--remote-debugging-port=0',
      `--user-data-dir=${userDataDir}`,
      '--window-size=1200,840',
      'about:blank',
    ],
    { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true }
  );

  let wsBase = '';
  const stderrChunks = [];
  chrome.stderr.on('data', (chunk) => {
    const s = chunk.toString('utf8');
    stderrChunks.push(s);
    const m = s.match(/DevTools listening on (ws:\/\/[^\s]+)/);
    if (m) wsBase = m[1];
  });

  for (let i = 0; i < 60 && !wsBase; i++) await delay(100);
  if (!wsBase) throw new Error(`Chrome failed to expose DevTools: ${stderrChunks.join('')}`);

  const debugPort = new URL(wsBase).port;
  const targets = await (await fetch(`http://127.0.0.1:${debugPort}/json/list`)).json();
  const pageTarget = targets.find((t) => t.type === 'page') || targets[0];
  const cdp = new CdpClient(pageTarget.webSocketDebuggerUrl);

  try {
    await cdp.send('Page.enable');
    await cdp.send('Runtime.enable');
    await cdp.send('Emulation.setDeviceMetricsOverride', {
      width: 1200,
      height: 840,
      deviceScaleFactor: 1,
      mobile: false,
    });

    await cdp.send('Page.navigate', { url: `${baseUrl}/?mode=aux` });
    for (let i = 0; i < 40; i++) {
      const ready = await cdp.evalJson('return Boolean(document.querySelector(".page-title"));');
      if (ready) break;
      await delay(100);
    }

    // 1. v1.5 Pre-lesson warmup + Pre-training strip + Prose-first order + Contrast table + Micro-check gate + Vibe step fading + DOM anchors
    const lightCheck = await cdp.evalJson(`
      const tree = document.querySelector('.tree-drawer');
      const bg = getComputedStyle(document.documentElement).getPropertyValue('--ol-surface').trim();
      const say1 = document.querySelector('[data-say="1"]')?.style.opacity;
      const say2 = document.querySelector('[data-say="2"]')?.style.opacity;
      const overflow = document.documentElement.scrollWidth > window.innerWidth + 2;
      const derivEl = document.querySelector('[data-block-id="wb_derivation"]');
      const derivMarks = [...(derivEl?.querySelectorAll('mark.anchor-mark') || [])].map((m) => m.textContent);
      const derivText = derivEl?.textContent || '';
      const prem0Text = document.querySelector('[data-block-id="wb_premises"]')?.innerHTML || '';
      const hasWarmup = Boolean(document.getElementById('warmup-banner'));
      const prereqCount = document.querySelectorAll('.prereq-item').length;
      const contrastRows = document.querySelectorAll('.contrast-table tbody tr').length;
      const manualEl = document.querySelector('.manual-article');
      const wbShellEl = document.querySelector('.whiteboard-shell');
      const proseBeforeDiagram = Boolean(manualEl && wbShellEl && (manualEl.compareDocumentPosition(wbShellEl) & Node.DOCUMENT_POSITION_FOLLOWING));
      const hasMicroCheck = Boolean(document.getElementById('micro-check-card'));
      const stepCardCount = document.querySelectorAll('[data-block-id="wb_derivation"] .step-prose-card').length;
      const topbarHasReadingBtn = Boolean(document.querySelector('.topbar #btn-open-reading-modal'));
      const gatePrimaryCount = document.querySelectorAll('.gate-strip .primary-btn').length;
      const hasGateMore = Boolean(document.querySelector('.gate-strip .gate-more'));
      const colorTags = document.querySelectorAll('[data-set-tag]').length;
      const hasStarBtn = Boolean(document.getElementById('btn-star-wb'));
      const hasBlackboxRow = Boolean(document.querySelector('.blackbox-row'));
      const notesFloatHidden = Boolean(document.querySelector('#notes-float-card.hidden'));
      const notesBtnText = document.getElementById('btn-toggle-notes')?.textContent || '';
      const gateMoreText = document.querySelector('.gate-more summary')?.textContent?.trim() || '';
      return { treeCollapsed: tree?.classList.contains('collapsed'), bg, say1, say2, overflow, derivMarks, derivText, prem0Text, hasWarmup, prereqCount, contrastRows, proseBeforeDiagram, hasMicroCheck, stepCardCount, topbarHasReadingBtn, gatePrimaryCount, hasGateMore, colorTags, hasStarBtn, hasBlackboxRow, notesFloatHidden, notesBtnText, gateMoreText };
    `);
    assert.equal(lightCheck.treeCollapsed, true, 'Left tree drawer must start collapsed');
    assert.match(lightCheck.bg, /^rgb\(/, `Translucent host --ol-surface must synthesize to opaque rgb(), got ${lightCheck.bg}`);
    assert.equal(lightCheck.hasWarmup, true, 'Pre-lesson 60s warmup banner must appear when due cards exist');
    assert.equal(lightCheck.prereqCount, 2, 'Pre-training vocabulary strip must render 2 prereqTerms');
    assert.equal(lightCheck.contrastRows, 2, 'Contrast table must render 2 comparison rows');
    assert.equal(lightCheck.proseBeforeDiagram, true, 'Default learning flow must put manual prose BEFORE diagram');
    assert.equal(lightCheck.hasMicroCheck, true, '30s micro-output check card must render inline at lesson bottom');
    assert.ok(lightCheck.stepCardCount >= 2, `Step-prose derivation must render airy .step-prose-card blocks, got ${lightCheck.stepCardCount}`);
    assert.equal(lightCheck.topbarHasReadingBtn, false, 'Topbar must NOT contain jarring reading button (relocated to overlay drawer footer)');
    assert.equal(lightCheck.gatePrimaryCount, 0, 'Pending micro-check must gate the bottom skip button to prevent passive skimming');
    assert.equal(lightCheck.say1, '1');
    assert.equal(lightCheck.say2, '0');
    assert.equal(lightCheck.overflow, false, 'No horizontal overflow on Learn view');
    assert.equal(lightCheck.colorTags, 0, 'Color tag squares must be completely removed');
    assert.equal(lightCheck.hasStarBtn, false, 'Manual star-model button must be removed');
    assert.equal(lightCheck.hasBlackboxRow, false, 'Bottom blackbox terms bar must be completely removed');
    assert.equal(lightCheck.notesFloatHidden, true, 'Margin notes must NEVER auto-open when loading/returning to page');
    assert.match(lightCheck.notesBtnText, /本页旁白\s*2/);
    assert.equal(lightCheck.gateMoreText, '🧪 考考我 ▾');
    assert.ok(!lightCheck.derivText.includes('\\n2)'), `Escaped \\n2) must render as real newline, got ${lightCheck.derivText}`);
    assert.ok(lightCheck.derivText.includes('`') || lightCheck.derivText.includes('\\n'), 'Code span literal \\n preserved');
    assert.ok(lightCheck.derivMarks.join('').includes('Pigeonhole'), `Cross-markup anchor must highlight Pigeonhole Principle, got ${JSON.stringify(lightCheck.derivMarks)}`);
    assert.match(lightCheck.prem0Text, /Quorum = floor.*every <mark class="anchor-mark"[^>]*>Quorum<\/mark>/, `2nd-occurrence anchor must mark the 2nd Quorum, got ${lightCheck.prem0Text}`);
    assert.equal(lightCheck.hasGateMore, true, 'Secondary gate options must collapse into .gate-more');

    if (SHOT_DIR) await cdp.screenshot(path.join(SHOT_DIR, '01a-v15-warmup-prose-first-light.png'));

    // Skip warmup for this session, verify diagram-order toggle, and step forward
    await cdp.evalJson('document.getElementById("btn-skip-warmup").click();');
    await delay(140);
    await cdp.evalJson('document.getElementById("btn-next-step").click();');
    await delay(280);
    const step2Check = await cdp.evalJson(`
      return {
        warmupGone: !document.getElementById('warmup-banner'),
        say1: document.querySelector('[data-say="1"]')?.style.opacity,
        say2: document.querySelector('[data-say="2"]')?.style.opacity,
      };
    `);
    assert.equal(step2Check.warmupGone, true, 'Skipping warmup must dismiss banner cleanly');
    assert.equal(step2Check.say1, '0.32', 'Passed data-say="1" must fade to 0.32');
    assert.equal(step2Check.say2, '1', 'Current data-say="2" must highlight at 1');
    if (SHOT_DIR) await cdp.screenshot(path.join(SHOT_DIR, '01-learn-whiteboard-light.png'));

    // 1a. CRITICAL v2.0 UX CHECK: scroll down to counterExample & select >200-char multi-line paragraph -> ZERO scroll jump, popover appears ABOVE line 1 with [旁白速解 | 追根深挖 | 引用], plus multi-quote dock!
    const scrollSelectCheck = await cdp.evalJson(`
      const mainStage = document.querySelector('.main-stage');
      mainStage.scrollTop = 220;
      const beforeScroll = mainStage.scrollTop;
      const counterBox = document.querySelector('[data-block-id="wb_counter"] .manual-prose') || document.querySelector('[data-block-id="wb_counter"]');
      const range = document.createRange();
      range.selectNodeContents(counterBox);
      const sel = window.getSelection();
      sel.removeAllRanges();
      sel.addRange(range);
      const selLen = sel.toString().trim().length;
      const firstRect = [...range.getClientRects()].find((r) => r.width > 1 && r.height > 1) || range.getBoundingClientRect();
      counterBox.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }));
      const pop = document.querySelector('#float-popover:not(.hidden)');
      const popRect = pop ? pop.getBoundingClientRect() : null;
      const afterScroll = mainStage.scrollTop;
      const hasQuote = Boolean(pop?.querySelector('.pop-quote'));
      const hasCloseX = Boolean(pop?.querySelector('#btn-pop-close'));
      const btnTexts = [...(pop?.querySelectorAll('button') || [])].map((b) => b.textContent.trim());
      mainStage.scrollTop = beforeScroll + 20;
      mainStage.dispatchEvent(new Event('scroll'));
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
      const stillOpenAfterScrollAndEsc = Boolean(document.querySelector('#float-popover:not(.hidden)'));
      return {
        beforeScroll,
        afterScroll,
        selLen,
        hasPop: Boolean(pop),
        aboveFirstLine: popRect ? popRect.bottom <= firstRect.top + 8 : false,
        hasQuote,
        hasCloseX,
        btnTexts,
        stillOpenAfterScrollAndEsc,
      };
    `);
    assert.ok(scrollSelectCheck.selLen >= 200, `Expected >200-char long paragraph selection, got ${scrollSelectCheck.selLen}`);
    assert.equal(scrollSelectCheck.afterScroll, scrollSelectCheck.beforeScroll, 'Selecting long paragraph must NEVER jump scrollTop!');
    assert.equal(scrollSelectCheck.hasPop, true, 'Long >200-char paragraph selection MUST open popover');
    assert.equal(scrollSelectCheck.aboveFirstLine, true, 'Multi-line selection popover must anchor right ABOVE the first line');
    assert.equal(scrollSelectCheck.hasQuote, false, 'Popover must NOT duplicate selected quote text');
    assert.equal(scrollSelectCheck.hasCloseX, false, 'Popover must NOT have an X close button');
    assert.deepEqual(scrollSelectCheck.btnTexts, ['💬 旁白速解', '🔎 追根深挖', '📎 引用']);
    assert.equal(scrollSelectCheck.stillOpenAfterScrollAndEsc, true, 'Scroll and Esc must NOT dismiss popover');
    if (SHOT_DIR) await cdp.screenshot(path.join(SHOT_DIR, '02-scrolled-long-selection-popover.png'));

    // Test multi-quote dock: quote 2 selections -> add custom question -> send [OMNI-MARGIN-BATCH]
    await cdp.evalJson('document.getElementById("btn-pop-quote").click();');
    await delay(120);
    await cdp.evalJson(`
      const premEl = document.querySelector('[data-block-id="wb_premises"] li');
      const r2 = document.createRange();
      r2.selectNodeContents(premEl);
      const s2 = window.getSelection();
      s2.removeAllRanges();
      s2.addRange(r2);
      premEl.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }));
    `);
    await delay(100);
    await cdp.evalJson('document.getElementById("btn-pop-quote").click();');
    await delay(120);
    const quoteDockCheck = await cdp.evalJson(`
      const dock = document.querySelector('#quote-dock:not(.hidden)');
      const chips = document.querySelectorAll('#quote-dock .quote-chip').length;
      const inp = document.getElementById('quote-question-input');
      if (inp) {
        inp.value = '这两处放在一起看有什么因果关系？';
        inp.dispatchEvent(new Event('input', { bubbles: true }));
      }
      return { visible: Boolean(dock), chips };
    `);
    assert.equal(quoteDockCheck.visible, true, 'Multi-quote dock must appear after clicking 📎 引用');
    assert.equal(quoteDockCheck.chips, 2, 'Multi-quote dock must hold 2 queued quotes');
    if (SHOT_DIR) await cdp.screenshot(path.join(SHOT_DIR, '02a-v20-multi-quote-dock.png'));
    await cdp.evalJson('document.getElementById("btn-send-quotes").click();');
    await delay(140);
    const batchMsg = sentMessages[sentMessages.length - 1];
    assert.match(batchMsg, /\[OMNI-MARGIN-BATCH/, 'Multi-quote dock must send [OMNI-MARGIN-BATCH] for >=2 quotes');
    assert.match(batchMsg, /这两处放在一起看有什么因果关系/);
    const dockClosedAfterSend = await cdp.evalJson('return Boolean(document.querySelector("#quote-dock.hidden"));');
    assert.equal(dockClosedAfterSend, true, 'Quote dock must clear and hide after sending');

    // Defer micro-check (honest debt path) -> unlocks gate bar without raising topic level; also verify micro-check submit
    await cdp.evalJson('document.querySelector(".page-title").dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));');
    await cdp.evalJson('document.getElementById("btn-defer-micro-check").click();');
    await delay(200);
    const afterDefer = await cdp.evalJson(`
      return {
        unlockedGate: document.querySelectorAll('.gate-strip .primary-btn').length,
        hasDeferredBadge: document.getElementById('micro-check-card')?.textContent?.includes('已记待验证欠账') || false,
      };
    `);
    assert.equal(afterDefer.unlockedGate, 1, 'Deferring micro-check must unlock bottom gate button');
    assert.equal(afterDefer.hasDeferredBadge, true, 'Deferred micro-check must display honest pending-verification notice');

    // Test Roadmap page: deferred topic honestly shows pending-verify (yellow) instead of green mastered!
    await cdp.evalJson(`document.querySelector('[data-open-page="${roadmapPageId}"]').click();`);
    await delay(220);
    const rmCheck = await cdp.evalJson(`
      return {
        steps: document.querySelectorAll('.roadmap-step-card').length,
        pendingVerifyCount: document.querySelectorAll('.roadmap-step-card.pending-verify').length,
        masteredCount: document.querySelectorAll('.roadmap-step-card.mastered').length,
      };
    `);
    assert.equal(rmCheck.steps, 3, 'Roadmap page must render 3 dependency steps');
    assert.equal(rmCheck.pendingVerifyCount, 1, 'Deferred topic must honestly show yellow pending-verify badge on roadmap');
    assert.equal(rmCheck.masteredCount, 0, 'Deferred topic must NOT falsely show green mastered');
    // Now mark micro-check passed on wbPage -> reload roadmap -> immediately turns green mastered!
    updatePageMicroCheck(home, 'sys-arch', wbPageId, { status: 'passed', learnerAnswer: '多数派必交集且每任期最多投一票' }, '2026-12-03');
    await cdp.evalJson(`document.querySelector('[data-open-page="${roadmapPageId}"]').click();`);
    await delay(220);
    const rmAfterPass = await cdp.evalJson('return document.querySelectorAll(".roadmap-step-card.mastered").length;');
    assert.equal(rmAfterPass, 1, 'Passing micro-check must immediately turn roadmap step green mastered');
    if (SHOT_DIR) await cdp.screenshot(path.join(SHOT_DIR, '02c-v15-roadmap-ladder.png'));
    await cdp.evalJson('document.querySelector(\'[data-roadmap-start-step="1"]\').click();');
    await delay(150);
    assert.match(sentMessages[sentMessages.length - 1], /\[OMNI-ROADMAP-START/);

    // Test overlay Learning History drawer (must NOT squeeze .main-stage width!) + relocated reading modal entry
    const mainWidthBeforeDrawer = await cdp.evalJson('return document.querySelector(".main-stage").getBoundingClientRect().width;');
    await cdp.evalJson('document.getElementById("btn-toggle-tree").click();');
    await delay(160);
    const overlayDrawerCheck = await cdp.evalJson(`
      const drawer = document.querySelector('.tree-drawer');
      const backdrop = document.getElementById('tree-backdrop');
      const mainW = document.querySelector('.main-stage').getBoundingClientRect().width;
      const cs = drawer ? getComputedStyle(drawer) : null;
      return {
        isOpen: Boolean(drawer && !drawer.classList.contains('collapsed')),
        position: cs?.position || '',
        backdropVisible: Boolean(backdrop && !backdrop.classList.contains('hidden')),
        mainW,
        hasReadingBtnInsideDrawer: Boolean(drawer?.querySelector('#btn-open-reading-modal')),
      };
    `);
    assert.equal(overlayDrawerCheck.isOpen, true, 'Learning History drawer must open cleanly');
    assert.equal(overlayDrawerCheck.position, 'absolute', 'Learning History drawer must be an overlay (position: absolute)');
    assert.equal(overlayDrawerCheck.backdropVisible, true, 'Overlay drawer must show clickable translucent backdrop');
    assert.ok(Math.abs(overlayDrawerCheck.mainW - mainWidthBeforeDrawer) <= 1, `Overlay drawer must NEVER squeeze .main-stage width (${mainWidthBeforeDrawer} vs ${overlayDrawerCheck.mainW})`);
    assert.equal(overlayDrawerCheck.hasReadingBtnInsideDrawer, true, 'Reading import CTA must live cleanly at drawer bottom');
    if (SHOT_DIR) await cdp.screenshot(path.join(SHOT_DIR, '02d-v20-overlay-history-drawer.png'));

    await cdp.evalJson('document.getElementById("btn-open-reading-modal").click();');
    await delay(120);
    await cdp.evalJson(`
      document.getElementById('read-source-title').value = 'Raft Consensus Paper Section 5';
      document.getElementById('read-source-text').value = 'Raft achieves consensus by first electing a distinguished leader, then giving the leader complete responsibility for managing the replicated log.';
      document.getElementById('btn-submit-reading-input').click();
    `);
    await delay(150);
    assert.match(sentMessages[sentMessages.length - 1], /\[OMNI-READ-INPUT/);

    // Switch back to wbPage before outside-close / quiz checks
    await cdp.evalJson(`document.querySelector('[data-open-page="${wbPageId}"]').click();`);
    await delay(200);

    // 1b. Historical page shows '回到最新一课' + Quiz draft preservation + [OMNI-GRADE] metadata
    await cdp.evalJson(`document.querySelector('[data-open-page="${quizPageId}"]').click();`);
    await delay(220);
    const histJumpBtn = await cdp.evalJson('return Boolean(document.getElementById("btn-jump-latest-page"));');
    assert.equal(histJumpBtn, true, 'Viewing historical non-latest page must show 回到最新一课 instead of stale rec');
    await cdp.evalJson(`
      const t0 = document.querySelector('[data-quiz-idx="0"]');
      const t1 = document.querySelector('[data-quiz-idx="1"]');
      t0.value = 'Neither side gets 3 votes so both stall.';
      t0.dispatchEvent(new Event('input', { bubbles: true }));
      t1.value = 'Monotonic epoch integer.';
      t1.dispatchEvent(new Event('input', { bubbles: true }));
      document.getElementById('btn-toggle-tree')?.click();
    `);
    await delay(180);
    const draftAfterRerender = await cdp.evalJson('return document.querySelector(\'[data-quiz-idx="0"]\')?.value || "";');
    assert.equal(draftAfterRerender, 'Neither side gets 3 votes so both stall.', 'Quiz draft must survive toggling drawer');
    await cdp.evalJson('document.getElementById("btn-submit-quiz").click();');
    await delay(180);
    const quizMsg = sentMessages[sentMessages.length - 1];
    assert.match(quizMsg, /\[OMNI-GRADE/);
    assert.match(quizMsg, new RegExp(`quizPageId="${quizPageId}"`));
    assert.match(quizMsg, /quizItemIndex=1\s+\[isDemo=true/);

    // Switch back to whiteboard page -> margin notes MUST STAY CLOSED until user clicks badge!
    await cdp.evalJson(`document.querySelector('[data-open-page="${wbPageId}"]').click();`);
    await delay(220);
    const closedOnReturn = await cdp.evalJson('return Boolean(document.querySelector("#notes-float-card.hidden"));');
    assert.equal(closedOnReturn, true, 'Returning to a page with margin notes must NOT auto-open floating card');

    // 2. Screenshot 2 fix: Click prominent 本页旁白 badge -> wrapped pills with ZERO horizontal scrollbar & NO AI-fabricated '问：' -> click 追根深挖 sends [OMNI-EXPAND]
    await cdp.evalJson('document.getElementById("btn-toggle-notes").click();');
    await delay(150);
    const floatCardCheck = await cdp.evalJson(`
      const tabRow = document.querySelector('.notes-tab-row');
      const bodyTxt = document.querySelector('.notes-float-body')?.textContent || '';
      return {
        visible: Boolean(document.querySelector('#notes-float-card:not(.hidden)')),
        tabs: document.querySelectorAll('[data-note-tab]').length,
        hasHorizontalScroll: tabRow ? tabRow.scrollWidth > tabRow.clientWidth + 2 : false,
        hasBogusQuestion: bodyTxt.includes('现在顺了吗') || bodyTxt.includes('问：'),
      };
    `);
    assert.equal(floatCardCheck.visible, true, 'Clicking badge must open floating margin mini-card');
    assert.equal(floatCardCheck.tabs, 2, 'Floating mini-card must show switcher pills for 2 notes');
    assert.equal(floatCardCheck.hasHorizontalScroll, false, 'Wrapped margin tabs must NEVER show horizontal scrollbar!');
    assert.equal(floatCardCheck.hasBogusQuestion, false, 'AI-fabricated rhetorical question must be stripped from floating card!');
    if (SHOT_DIR) await cdp.screenshot(path.join(SHOT_DIR, '02b-floating-margin-mini-card.png'));

    await cdp.evalJson('document.querySelector("[data-deepdive-note]").click();');
    await delay(180);
    const expandMsg = sentMessages[sentMessages.length - 1];
    assert.match(expandMsg, /\[OMNI-EXPAND/);
    assert.match(expandMsg, /抽屉原理为什么必有重叠节点/);

    // 2b. Screenshot 4 fix: External open_studio write (deep-dive page) MUST auto-refresh already-open pane without clicking chat pop-out!
    const deepDive = savePage(
      home,
      'sys-arch',
      {
        title: '深挖：抽屉原理与多数派交集严格证明',
        topic: '抽屉原理严格证明',
        kind: 'whiteboard',
        parentPageId: wbPageId,
        whitebox: {
          premises: ['集合全集共有 N 个节点'],
          derivation: '任意两个大小大于 N/2 的子集，元素总数之和严格大于 N，必至少共享 1 个元素。',
          counterExample: '若允许平分 N/2，则两个半数集合可以完全不相交。',
        },
      },
      '2026-12-03'
    );
    bumpWorkspaceRevision();
    const synced = await cdp.evalJson('return await window.__triggerOmniSyncCheck();');
    await delay(220);
    const autoSwitchedTitle = await cdp.evalJson('return document.querySelector(".page-title")?.textContent || "";');
    assert.equal(synced, true, 'Zero-token revision sync must detect newly written deep-dive page');
    assert.match(autoSwitchedTitle, /深挖：抽屉原理与多数派交集严格证明/, 'Pane must auto-switch to newly published deep-dive page!');

    // Navigate back to wbPage for dark-theme contrast test
    await cdp.evalJson(`document.querySelector('[data-open-page="${wbPageId}"]').click();`);
    await delay(200);

    // 4. Switch to genuine Dark Translucent Host Theme via real applyHostContext & verify bg/fg, primary-btn, and anchor-mark contrast >= 4.5
    await cdp.evalJson(`
      window.__applyOmniHostContext({
        theme: 'dark',
        styles: {
          variables: {
            '--color-background-primary': 'rgba(18, 20, 24, 0.92)',
            '--color-background-secondary': 'rgba(27, 31, 38, 0.72)',
            '--color-background-tertiary': 'rgba(37, 43, 53, 0.65)',
            '--color-text-primary': '#f1f5f9',
            '--color-text-secondary': '#94a3b8',
            '--color-border-primary': '#2e3643'
          }
        }
      });
    `);
    await delay(260);
    const darkContrast = await cdp.evalJson(`
      const cs = getComputedStyle(document.documentElement);
      const parseRgba = (s) => {
        const nums = (s.match(/[\\d.]+/g) || ['0','0','0','1']).map(Number);
        return [nums[0] || 0, nums[1] || 0, nums[2] || 0, nums.length > 3 ? nums[3] : 1];
      };
      const blend = (fg, bg) => [
        fg[0]*fg[3] + bg[0]*(1-fg[3]),
        fg[1]*fg[3] + bg[1]*(1-fg[3]),
        fg[2]*fg[3] + bg[2]*(1-fg[3]),
      ];
      const lum = ([r,g,b]) => {
        const l = [r,g,b].map(c => { const x = c/255; return x <= 0.03928 ? x/12.92 : Math.pow((x+0.055)/1.055, 2.4); });
        return 0.2126*l[0] + 0.7152*l[1] + 0.0722*l[2];
      };
      const cr = (c1, c2) => (Math.max(lum(c1), lum(c2)) + 0.05) / (Math.min(lum(c1), lum(c2)) + 0.05);
      const bg = parseRgba(cs.getPropertyValue('--ol-bg'));
      const fg = parseRgba(cs.getPropertyValue('--ol-text'));
      const pbtn = document.querySelector('.primary-btn');
      const pbtnCs = getComputedStyle(pbtn);
      const mark = document.querySelector('mark.anchor-mark');
      const markCs = getComputedStyle(mark);
      const markBg = blend(parseRgba(markCs.backgroundColor), bg);
      return {
        pageRatio: cr(bg, fg),
        btnRatio: cr(parseRgba(pbtnCs.backgroundColor), parseRgba(pbtnCs.color)),
        markRatio: cr(markBg, parseRgba(markCs.color)),
      };
    `);
    assert.ok(darkContrast.pageRatio >= 4.5, `Dark page contrast must be >= 4.5, got ${JSON.stringify(darkContrast)}`);
    assert.ok(darkContrast.btnRatio >= 4.5, `Dark primary-btn contrast must be >= 4.5, got ${JSON.stringify(darkContrast)}`);
    assert.ok(darkContrast.markRatio >= 4.5, `Dark anchor-mark contrast must be >= 4.5, got ${JSON.stringify(darkContrast)}`);

    await cdp.evalJson(`document.querySelector('[data-open-page="${retellPageId}"]').click();`);
    await delay(240);
    const retellAutoTag = await cdp.evalJson('return document.querySelector(".retell-col.corrected")?.textContent || "";');
    assert.match(retellAutoTag, /已自动归档/);
    if (SHOT_DIR) await cdp.screenshot(path.join(SHOT_DIR, '03-learn-retell-diff-dark.png'));

    // Restore light theme via real applyHostContext for Map & Review
    await cdp.evalJson(`
      window.__applyOmniHostContext({
        theme: 'light',
        styles: {
          variables: {
            '--color-background-primary': 'rgba(255, 255, 255, 0.92)',
            '--color-background-secondary': 'rgba(241, 245, 249, 0.55)',
            '--color-text-primary': '#111827',
            '--color-text-secondary': '#64748b',
            '--color-border-primary': '#e2e8f0'
          }
        }
      });
    `);

    // 5. Map view: Multi-level collapsible outline tree + error preservation + clean right card + XMind mindmap collapse/zoom
    await cdp.evalJson('document.querySelector(\'[data-view="map"]\').click();');
    await delay(200);
    const outlineCheck = await cdp.evalJson(`
      return {
        branches: document.querySelectorAll('.outline-row.branch-row').length,
        skeletons: document.querySelectorAll('.outline-row.skeleton-row').length,
        leaves: document.querySelectorAll('.outline-row.leaf-row').length,
      };
    `);
    assert.ok(outlineCheck.branches >= 4, `Expected multi-level branches >= 4, got ${JSON.stringify(outlineCheck)}`);
    assert.ok(outlineCheck.skeletons >= 1, 'Expected unstarted skeleton branch');
    assert.equal(outlineCheck.leaves, 3);

    // Inject server failure -> UI must show error toast and NOT mutate local topic level (Quorum Intersection stays 0/5)
    failNextAudit = true;
    await cdp.evalJson('document.querySelector(\'[data-audit-level="5"]\').click();');
    await delay(260);
    const errCheck = await cdp.evalJson(`
      return {
        toastErr: Boolean(document.querySelector('#toast.error')),
        drawerTxt: document.querySelector('.audit-drawer')?.textContent || '',
      };
    `);
    assert.equal(errCheck.toastErr, true, 'Failed server call must surface error toast');
    assert.match(errCheck.drawerTxt, /0\/5/, 'Failed server call must keep existing topic level intact');

    // Now succeed on Quorum Intersection, then select Raft topic to verify clickable lesson link
    await cdp.evalJson('document.querySelector(\'[data-audit-level="4"]\').click();');
    await delay(250);
    const drawerTxt = await cdp.evalJson('return document.querySelector(".audit-drawer")?.textContent || "";');
    assert.match(drawerTxt, /4\/5/);
    if (SHOT_DIR) await cdp.screenshot(path.join(SHOT_DIR, '04a-map-multilevel-outline.png'));

    await cdp.evalJson('document.querySelector(\'[data-select-topic="Raft Leader Election & Split Vote"]\')?.click();');
    await delay(180);
    await cdp.evalJson('document.querySelector("[data-jump-page]")?.click();');
    await delay(250);
    const jumpedTitle = await cdp.evalJson('return document.querySelector(".page-title")?.textContent || "";');
    assert.match(jumpedTitle, /Why Raft Never Elects Two Leaders/);

    await cdp.evalJson('document.querySelector(\'[data-view="map"]\').click();');
    await delay(150);
    await cdp.evalJson('document.querySelector(\'[data-map-sub="summary"]\').click();');
    await delay(300);
    const mmCheck = await cdp.evalJson(`
      const vp = document.querySelector('#mindmap-stage .mm-canvas-viewport');
      const svg = document.querySelector('#mindmap-stage svg');
      const hasLegacyLayer = Boolean(document.querySelector('#mindmap-stage .mm-canvas-layer'));
      const beforeVb = svg?.getAttribute('viewBox') || '';
      const rect = vp.getBoundingClientRect();
      // Real left-button drag across native SVG viewBox canvas -> MUST pan viewBox with ZERO text selection!
      vp.dispatchEvent(new MouseEvent('mousedown', { button: 0, clientX: rect.left + 200, clientY: rect.top + 140, bubbles: true, cancelable: true }));
      window.dispatchEvent(new MouseEvent('mousemove', { button: 0, clientX: rect.left + 320, clientY: rect.top + 210, bubbles: true, cancelable: true }));
      window.dispatchEvent(new MouseEvent('mouseup', { button: 0, clientX: rect.left + 320, clientY: rect.top + 210, bubbles: true }));
      const afterDragVb = svg?.getAttribute('viewBox') || '';
      const selectedAfterDrag = window.getSelection()?.toString() || '';
      // Real cursor-centered wheel zoom
      const zoomBefore = document.getElementById('mm-zoom-label-inline')?.textContent || '';
      vp.dispatchEvent(new WheelEvent('wheel', { deltaY: -180, clientX: rect.left + 260, clientY: rect.top + 160, bubbles: true, cancelable: true }));
      const afterZoomVb = svg?.getAttribute('viewBox') || '';
      const zoomAfter = document.getElementById('mm-zoom-label-inline')?.textContent || '';
      return {
        hasSvg: Boolean(svg),
        hasLegacyLayer,
        toggles: document.querySelectorAll('[data-mm-toggle]').length,
        topics: document.querySelectorAll('[data-mm-topic]').length,
        dragged: beforeVb !== afterDragVb,
        zoomedVb: afterDragVb !== afterZoomVb,
        selectedAfterDrag,
        zoomChanged: zoomBefore !== zoomAfter,
      };
    `);
    assert.equal(mmCheck.hasSvg, true);
    assert.equal(mmCheck.hasLegacyLayer, false, 'v2.0 native viewBox mindmap must NOT use rasterized .mm-canvas-layer');
    assert.ok(mmCheck.toggles >= 2, 'Interactive mindmap must have collapsible branches');
    assert.equal(mmCheck.topics, 3);
    assert.equal(mmCheck.dragged, true, 'Left-drag must pan SVG viewBox smoothly');
    assert.equal(mmCheck.zoomedVb, true, 'Wheel zoom must update SVG viewBox natively (crisp vector rendering)');
    assert.equal(mmCheck.selectedAfterDrag, '', 'Dragging mindmap must select ZERO text!');
    assert.equal(mmCheck.zoomChanged, true, 'Mouse wheel must update zoom readout');
    if (SHOT_DIR) await cdp.screenshot(path.join(SHOT_DIR, '04b-map-xmind-tree.png'));

    // Wait past post-drag synthetic-click suppression window, then click leaf topic -> pops floating card NEXT TO THE NODE!
    await delay(110);
    await cdp.evalJson('document.querySelector(\'[data-mm-act="fit"]\').click();');
    await delay(120);
    await cdp.evalJson('document.querySelector(\'[data-mm-topic]\').dispatchEvent(new MouseEvent("click", { bubbles: true }));');
    await delay(180);
    const leafCardCheck = await cdp.evalJson(`
      const card = document.querySelector('#mm-leaf-card:not(.hidden)');
      const stage = document.getElementById('mindmap-stage');
      const node = document.querySelector('[data-mm-topic]');
      if (!card || !stage || !node) return { visible: false };
      const cr = card.getBoundingClientRect();
      const sr = stage.getBoundingClientRect();
      const nr = node.getBoundingClientRect();
      const horizGap = Math.min(Math.abs(cr.left - nr.right), Math.abs(nr.left - cr.right), Math.abs(cr.left - nr.left));
      const vertDist = Math.abs(cr.top - nr.top);
      return {
        visible: true,
        insideStage: cr.left >= sr.left && cr.right <= sr.right + 2 && cr.top >= sr.top && cr.bottom <= sr.bottom + 2,
        nearNode: horizGap < 140 && vertDist < 180,
        cardLeft: Math.round(cr.left - sr.left),
        cardTop: Math.round(cr.top - sr.top),
      };
    `);
    assert.equal(leafCardCheck.visible, true, 'Clicking a leaf topic on mindmap must pop floating mini-card');
    assert.equal(leafCardCheck.insideStage, true, 'Node-adjacent floating card must stay inside stage bounds');
    assert.equal(leafCardCheck.nearNode, true, `Floating card must anchor near the clicked node, got ${JSON.stringify(leafCardCheck)}`);
    if (SHOT_DIR) await cdp.screenshot(path.join(SHOT_DIR, '04b2-map-node-adjacent-card.png'));

    // Test mindmap search + focus & zoom to ~240% to visually inspect native vector text crispness
    await cdp.evalJson(`
      document.getElementById('btn-close-mm-leaf')?.click();
      const search = document.getElementById('mm-search-input-inline');
      search.value = 'Quorum';
      search.dispatchEvent(new Event('input', { bubbles: true }));
      search.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    `);
    await delay(180);
    // Zoom in several times via toolbar '+' to verify ~240% crisp native SVG rendering
    await cdp.evalJson(`
      const zIn = document.querySelector('[data-mm-act="zoom-in"]');
      for (let i = 0; i < 6; i++) zIn.click();
    `);
    await delay(180);
    const highZoomCheck = await cdp.evalJson(`
      const lbl = document.getElementById('mm-zoom-label-inline')?.textContent || '0%';
      const pct = parseInt(lbl, 10) || 0;
      const svg = document.querySelector('#mindmap-stage svg');
      const tf = svg ? getComputedStyle(svg).transform : 'none';
      return { pct, tf };
    `);
    assert.ok(highZoomCheck.pct >= 180, `Expected high zoom >= 180% for vector sharpness test, got ${highZoomCheck.pct}%`);
    assert.equal(highZoomCheck.tf, 'none', `SVG must NEVER use CSS transform scaling (causes blur), got ${highZoomCheck.tf}`);
    if (SHOT_DIR) await cdp.screenshot(path.join(SHOT_DIR, '04d-map-240pct-vector-sharp.png'));
    await cdp.evalJson('document.querySelector(\'[data-mm-act="fit"]\').click();');
    await delay(120);

    // Click true 100% fullscreen -> verify full viewport size + viewBox drag & wheel zoom work inside fullscreen + Esc exits!
    await cdp.evalJson('document.getElementById("btn-zoom-summary").click();');
    await delay(220);
    const fsCheck = await cdp.evalJson(`
      const ov = document.getElementById('mm-fullscreen-overlay');
      const ovRect = ov ? ov.getBoundingClientRect() : { width: 0, height: 0 };
      const vp = ov?.querySelector('.mm-canvas-viewport');
      const svg = ov?.querySelector('svg');
      const beforeVb = svg?.getAttribute('viewBox') || '';
      const r = vp.getBoundingClientRect();
      vp.dispatchEvent(new MouseEvent('mousedown', { button: 0, clientX: r.left + 240, clientY: r.top + 200, bubbles: true, cancelable: true }));
      window.dispatchEvent(new MouseEvent('mousemove', { button: 0, clientX: r.left + 390, clientY: r.top + 260, bubbles: true, cancelable: true }));
      window.dispatchEvent(new MouseEvent('mouseup', { button: 0, clientX: r.left + 390, clientY: r.top + 260, bubbles: true }));
      const afterVb = svg?.getAttribute('viewBox') || '';
      const zBefore = document.getElementById('mm-zoom-label-fs')?.textContent || '';
      vp.dispatchEvent(new WheelEvent('wheel', { deltaY: -180, clientX: r.left + 300, clientY: r.top + 220, bubbles: true, cancelable: true }));
      const zAfter = document.getElementById('mm-zoom-label-fs')?.textContent || '';
      return {
        fullW: ovRect.width >= window.innerWidth - 2,
        fullH: ovRect.height >= window.innerHeight - 2,
        dragged: beforeVb !== afterVb,
        zoomed: zBefore !== zAfter,
        sel: window.getSelection()?.toString() || '',
      };
    `);
    assert.equal(fsCheck.fullW && fsCheck.fullH, true, 'Fullscreen mindmap must occupy true 100% viewport');
    assert.equal(fsCheck.dragged, true, 'Fullscreen mindmap must support native viewBox left-drag panning');
    assert.equal(fsCheck.zoomed, true, 'Fullscreen mindmap must support cursor-centered wheel zoom');
    assert.equal(fsCheck.sel, '', 'Fullscreen mindmap drag must select ZERO text');
    if (SHOT_DIR) await cdp.screenshot(path.join(SHOT_DIR, '04c-map-true-fullscreen.png'));

    // Exit fullscreen via Esc
    await cdp.evalJson('document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));');
    await delay(180);
    assert.equal(await cdp.evalJson('return Boolean(document.getElementById("mm-fullscreen-overlay"));'), false);

    // Test 展开到2级 button + Click branch toggle -> collapses subtree cleanly
    await cdp.evalJson('document.querySelector(\'[data-mm-act="depth-2"]\').click();');
    await delay(200);
    await cdp.evalJson('document.querySelector(\'[data-mm-act="expand-all"]\').click();');
    await delay(200);
    await cdp.evalJson('document.querySelector(\'[data-mm-toggle="br_Consensus"]\').dispatchEvent(new MouseEvent("click", { bubbles: true }));');
    await delay(250);
    const collapsedTopics = await cdp.evalJson('return document.querySelectorAll("[data-mm-topic]").length;');
    assert.equal(collapsedTopics, 1, 'Collapsing Consensus branch must hide its 2 child topics');
    // Re-expand
    await cdp.evalJson('document.querySelector(\'[data-mm-toggle="br_Consensus"]\').dispatchEvent(new MouseEvent("click", { bubbles: true }));');
    await delay(250);

    // 6. Review view: Strictly 2 tabs (复习闪卡 | 错题闪卡) + discreet ↓导出讲义 button; 今日待刷 vs 全部题库 browse bank!
    await cdp.evalJson('document.querySelector(\'[data-view="review"]\').click();');
    await delay(200);
    const revTabs = await cdp.evalJson(`
      return {
        tabs: [...document.querySelectorAll('[data-review-sub]')].map((b) => b.textContent.trim()),
        hasExportMini: Boolean(document.getElementById('btn-open-export-modal')),
        revBtns: [...document.querySelectorAll('[data-review-card-outcome]')].map((b) => b.textContent.trim()),
      };
    `);
    assert.deepEqual(revTabs.tabs, ['🔁 复习闪卡', '❌ 错题闪卡'], 'Redundant 笔记 tab must be removed from Review view');
    assert.equal(revTabs.hasExportMini, true);
    assert.deepEqual(revTabs.revBtns, ['🔴 没记住', '🟢 记住了'], 'Review flashcards must have exactly 2 clean buttons with NO day labels');
    await cdp.evalJson('document.getElementById("flashcard-box").click();');
    await delay(140);
    if (SHOT_DIR) await cdp.screenshot(path.join(SHOT_DIR, '05a-review-flashcard-2btn.png'));
    await cdp.evalJson('document.querySelector(\'[data-review-card-outcome="good"]\').click();');
    await delay(250);
    const revAfterGood = await cdp.evalJson('return document.querySelector(".empty-hero")?.textContent || "";');
    assert.match(revAfterGood, /今天该复习的闪卡已全部刷完/);

    // Switch to 全部题库 -> MUST render browse-bank list with ✓ 今日已刷 pill and ZERO rating buttons until clicking 重新自测!
    await cdp.evalJson('document.querySelector(\'[data-flash-filter="all"]\').click();');
    await delay(200);
    const bankCheck = await cdp.evalJson(`
      const items = document.querySelectorAll('.card-bank-item');
      const pills = [...document.querySelectorAll('.card-status-pill')].map((p) => p.textContent.trim());
      const ratingBtns = document.querySelectorAll('[data-review-card-outcome]').length;
      document.querySelector('[data-toggle-bank-id]')?.click();
      return { count: items.length, pills, ratingBtns };
    `);
    await delay(120);
    const bankExpanded = await cdp.evalJson('return Boolean(document.querySelector(".card-bank-answer"));');
    assert.ok(bankCheck.count >= 1, '全部题库 must list all flashcards in browse-bank view');
    assert.ok(bankCheck.pills.some((p) => p.includes('今日已刷')), `Answered flashcard must show 今日已刷 badge, got ${JSON.stringify(bankCheck.pills)}`);
    assert.equal(bankCheck.ratingBtns, 0, '全部题库 browse mode must NOT show active rating buttons directly');
    assert.equal(bankExpanded, true, 'Clicking a card in 全部题库 must expand its answer inline');
    if (SHOT_DIR) await cdp.screenshot(path.join(SHOT_DIR, '05b-v20-flashcard-browse-bank.png'));

    // Click 重新自测 -> enters single-card practice mode with 2 rating buttons
    await cdp.evalJson('document.querySelector("[data-retest-card-id]").click();');
    await delay(160);
    const retestBtns = await cdp.evalJson('return document.querySelectorAll("[data-review-card-outcome]").length;');
    assert.equal(retestBtns, 2, 'Clicking 重新自测 must enter explicit single-card practice mode');
    await cdp.evalJson('document.getElementById("btn-exit-retest").click();');
    await delay(140);

    // Switch to 错题闪卡
    await cdp.evalJson('document.querySelector(\'[data-review-sub="mistake_cards"]\').click();');
    await delay(200);
    const mkCheck = await cdp.evalJson(`
      return {
        btns: [...document.querySelectorAll('[data-flash-outcome]:not(.flash-subtle-link)')].map((b) => b.textContent.trim()),
        cardTxt: document.getElementById('flashcard-box')?.textContent || '',
      };
    `);
    assert.deepEqual(mkCheck.btns, ['🔴 还是不会', '🟢 搞定了'], 'Mistake flashcards must have exactly 2 buttons with NO day labels');
    assert.match(mkCheck.cardTxt, /synchronized physical wall clocks/, 'Mistake card front must show the actual question');
    await cdp.evalJson('document.querySelector(\'[data-flash-outcome="good"]\').click();');
    await delay(250);
    const mkAfterGood = await cdp.evalJson('return document.querySelector(".empty-hero")?.textContent || "";');
    assert.match(mkAfterGood, /今天该复习的错题已全部刷完/);

    // Click discreet ↓导出 button -> opens export modal -> generates spacious HTML
    await cdp.evalJson('document.getElementById("btn-open-export-modal").click();');
    await delay(150);
    await cdp.evalJson('document.querySelector(\'[data-run-export="spacious"]\').click();');
    let hasPreview = false;
    for (let i = 0; i < 40; i++) {
      hasPreview = await cdp.evalJson('return Boolean(document.getElementById("export-preview-box"));');
      if (hasPreview) break;
      await delay(100);
    }
    assert.equal(hasPreview, true, 'CSP-safe DOM export preview box must render inside export modal');
    const hasOpenExportBtn = await cdp.evalJson('return Boolean(document.getElementById("btn-open-export-file"));');
    assert.equal(hasOpenExportBtn, true);
    await cdp.evalJson('document.getElementById("btn-close-modal").click();');
    await delay(120);

    // 7. Narrow 420px Aux Pane viewport test (Mindmap scroll + Learn Reading selection)
    await cdp.send('Emulation.setDeviceMetricsOverride', {
      width: 420,
      height: 820,
      deviceScaleFactor: 1,
      mobile: false,
    });
    await cdp.evalJson('document.querySelector(\'[data-view="map"]\').click();');
    await delay(180);
    await cdp.evalJson('document.querySelector(\'[data-map-sub="summary"]\').click();');
    await delay(260);
    const narrowSummaryCheck = await cdp.evalJson(`
      const vp = document.querySelector('#mindmap-stage .mm-canvas-viewport');
      const svg = document.querySelector('#mindmap-stage svg');
      const vpRect = vp ? vp.getBoundingClientRect() : { width: 0 };
      const svgRect = svg ? svg.getBoundingClientRect() : { width: 0 };
      return {
        vpWidth: vpRect.width,
        svgRendered: svgRect.width > 120,
        pageOverflow: document.documentElement.scrollWidth > window.innerWidth + 2,
      };
    `);
    assert.equal(narrowSummaryCheck.svgRendered, true, '420px Mindmap infinite canvas must fit and render crisply');
    assert.equal(narrowSummaryCheck.pageOverflow, false, 'Infinite mindmap stage must not cause page-level overflow at 420px');

    await cdp.evalJson('document.querySelector(\'[data-view="learn"]\').click();');
    await delay(150);
    await cdp.evalJson(`document.querySelector('[data-open-page="${readingPageId}"]')?.click();`);
    await delay(250);
    const narrowCheck = await cdp.evalJson(`
      const p = document.querySelector('.reading-block p');
      if (p && p.firstChild) {
        const range = document.createRange();
        range.setStart(p.firstChild, 10);
        range.setEnd(p.firstChild, 38);
        const sel = window.getSelection();
        sel.removeAllRanges();
        sel.addRange(range);
        p.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }));
      }
      return {
        treeCollapsed: document.querySelector('.tree-drawer')?.classList.contains('collapsed'),
        overflow: document.documentElement.scrollWidth > window.innerWidth + 2,
        popVisible: Boolean(document.querySelector('#float-popover:not(.hidden)')),
        hasNotesBtnOnZero: Boolean(document.getElementById('btn-toggle-notes')),
      };
    `);
    assert.equal(narrowCheck.treeCollapsed, true, 'Tree drawer must auto-collapse after selecting page on narrow 420px Aux Pane');
    assert.equal(narrowCheck.overflow, false, 'Zero horizontal overflow at 420px Aux Pane width');
    assert.equal(narrowCheck.popVisible, true, 'Real text selection in Reading mode must open floating popover');
    assert.equal(narrowCheck.hasNotesBtnOnZero, false, 'Notes button must be hidden when page has 0 margin notes');
    if (SHOT_DIR) await cdp.screenshot(path.join(SHOT_DIR, '06-narrow-420px-reading-selection.png'));

    // 8. Real Chrome A4 PDF Print check on Spacious HTML export (verifies light SVG vars have NO black boxes!)
    await cdp.send('Emulation.setDeviceMetricsOverride', {
      width: 900,
      height: 1100,
      deviceScaleFactor: 1,
      mobile: false,
    });
    await cdp.send('Page.navigate', { url: `${baseUrl}/__export_latest` });
    await delay(300);
    await cdp.send('Emulation.setEmulatedMedia', { media: 'print' });
    await delay(150);
    const printSvgCheck = await cdp.evalJson(`
      const circle = document.querySelector('.svg-wrap svg circle');
      const fill = circle ? getComputedStyle(circle).fill : '';
      return { fill };
    `);
    assert.notEqual(printSvgCheck.fill, 'rgb(0, 0, 0)', `Print SVG circle must NOT resolve to black box, got ${printSvgCheck.fill}`);
    const pdfRes = await cdp.send('Page.printToPDF', { printBackground: true, preferCSSPageSize: true });
    assert.ok(Buffer.from(pdfRes.data, 'base64').length > 4000, 'Real A4 printToPDF must produce valid non-empty PDF');
    if (SHOT_DIR) {
      await cdp.evalJson('document.querySelector(".svg-wrap")?.scrollIntoView();');
      await delay(120);
      await cdp.screenshot(path.join(SHOT_DIR, '07-print-spacious-svg.png'));
    }
    await cdp.send('Emulation.setEmulatedMedia', { media: '' });

    // 9. Global full-screen mode capability gating
    await cdp.send('Emulation.setDeviceMetricsOverride', {
      width: 1200,
      height: 840,
      deviceScaleFactor: 1,
      mobile: false,
    });
    await cdp.send('Page.navigate', { url: `${baseUrl}/?mode=global` });
    await delay(350);
    const topbarTxt = await cdp.evalJson('return document.querySelector(".topbar")?.textContent || "";');
    assert.match(topbarTxt, /全屏复盘/);

    assert.deepEqual(cdp.errors, [], `Zero console/page errors expected, got: ${cdp.errors.join('; ')}`);
    console.log('BROWSER_UI_CHECK_OK (BROWSER_LAUNCHES=1, v2.0 full UI + step-prose + overlay-drawer + multi-quote + native-viewBox-mindmap + node-card + browse-bank + dark contrast + A4 PDF print, 0 errors)');
  } finally {
    cdp.close();
    chrome.kill();
    server.close();
    await delay(200);
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    fs.rmSync(userDataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
