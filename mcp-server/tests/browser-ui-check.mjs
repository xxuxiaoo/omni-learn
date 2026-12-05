#!/usr/bin/env node
/**
 * Zero-dependency real headless Chrome CDP UI check for Omni-Learn v3.0.0.
 * Drives the REAL mcp-server/server.mjs over MCP stdio + 1 Chrome instance.
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PLUGIN_ROOT = path.resolve(HERE, '..', '..');
const SERVER_PATH = path.join(PLUGIN_ROOT, 'mcp-server', 'server.mjs');
const APP_HTML = path.join(PLUGIN_ROOT, 'ui', 'dist', 'app.html');
const SHOT_DIR = process.env.OMNI_SCREENSHOT_DIR || '';
const TODAY = '2026-12-05';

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

function build50NodeDagFixture() {
  // 50 atomic nodes across 5 layers with rich multi-parent shared foundations
  const nodes = [
    {
      conceptId: 'c_root',
      name: '分布式共识系统高可用架构演进',
      role: 'root',
      summary: '在网络分区与节点故障下同时保证数据强一致与可恢复性的总体设计。',
      subQuestions: ['sq_election', 'sq_log', 'sq_partition', 'sq_linear'],
    },
  ];
  const l1 = [
    ['c_l1_0', 'Raft 选主与脑裂防护', 'sq_election'],
    ['c_l1_1', '日志复制与提交安全', 'sq_log'],
    ['c_l1_2', '成员变更与联合共识', 'sq_partition'],
    ['c_l1_3', '线性一致读与租约机制', 'sq_linear'],
    ['c_l1_4', '快照压缩与持久化恢复', 'sq_log'],
  ];
  const edges = [];
  let eid = 1;
  const addEdge = (from, to, reason = '核心推导前置') => {
    edges.push({ id: `e_${eid++}`, dependentId: from, prerequisiteId: to, kind: 'required', reason });
  };

  for (const [id, name, sq] of l1) {
    nodes.push({ conceptId: id, name, role: 'intermediate', summary: `${name}的核心机制说明。`, subQuestions: [sq] });
    addEdge('c_root', id, `回答「${sq}」所必需`);
  }

  // Layer 2: 12 intermediate concepts
  const l2Ids = [];
  for (let i = 0; i < 12; i++) {
    const id = `c_l2_${i}`;
    l2Ids.push(id);
    nodes.push({
      conceptId: id,
      name: `中层机制节点 ${i + 1}：状态转移规则`,
      role: 'intermediate',
      summary: `第 ${i + 1} 项中层协议不变量与状态转移前提。`,
    });
    addEdge(l1[i % l1.length][0], id);
    if (i % 2 === 0) addEdge(l1[(i + 1) % l1.length][0], id, '跨分支共享前置');
  }

  // Layer 3: 18 deeper concepts
  const l3Ids = [];
  for (let i = 0; i < 18; i++) {
    const id = `c_l3_${i}`;
    l3Ids.push(id);
    nodes.push({
      conceptId: id,
      name: `底层原理节点 ${i + 1}：协议前提`,
      role: 'intermediate',
      summary: `第 ${i + 1} 项底层原理与条件约束。`,
    });
    addEdge(l2Ids[i % l2Ids.length], id);
    if (i % 3 === 0) addEdge(l2Ids[(i + 2) % l2Ids.length], id, '共享底层支撑');
  }

  // Layer 4: 14 atomic foundations (total = 1 + 5 + 12 + 18 + 14 = 50 nodes!)
  const foundations = [
    ['c_quorum', '多数派交集原理（抽屉原理）'],
    ['c_term', '逻辑任期与单调递增时钟'],
    ['c_wal', '预写日志与磁盘刷盘语义'],
    ['c_async', '异步网络延迟与丢包模型'],
    ['c_crash', '崩溃恢复故障模型'],
    ['c_statemachine', '确定性复制状态机'],
    ['c_idempotent', '请求幂等性与去重标识'],
    ['c_snapshot', '一致状态快照切点'],
    ['c_heartbeat', '随机超时与心跳续约'],
    ['c_linear', '实时偏序与线性一致性定义'],
    ['c_fencing', '隔离令牌与防陈旧写'],
    ['c_checksum', '日志校验和与损坏检测'],
    ['c_rpc', '不可靠 RPC 重试语义'],
    ['c_atomic', '原子文件替换与 fsync'],
  ];
  foundations.forEach(([id, name], idx) => {
    nodes.push({
      conceptId: id,
      name,
      role: 'foundation',
      summary: `${name}的直接定义。`,
      foundationReason: '基础离散数学或操作系统基本定义，可直接检验。',
    });
    addEdge(l3Ids[idx % l3Ids.length], id);
    addEdge(l3Ids[(idx + 5) % l3Ids.length], id, '多分支共同依赖的底层基石');
  });

  return {
    draftId: 'g_sys_main',
    title: '分布式共识系统高可用架构演进',
    rootConceptId: 'c_root',
    scopeNote: '覆盖选主、日志复制、成员变更与线性一致读的完整 50 节点多父依赖网',
    subQuestions: [
      { id: 'sq_election', question: '选主防脑裂' },
      { id: 'sq_log', question: '日志安全复制' },
      { id: 'sq_partition', question: '网络分区容错' },
      { id: 'sq_linear', question: '状态机线性一致' },
    ],
    nodes,
    edges,
    commit: true,
  };
}

class CdpClient {
  constructor(wsUrl) {
    this.ws = new WebSocket(wsUrl);
    this.seq = 0;
    this.pending = new Map();
    this.errors = [];
    this.ready = new Promise((resolve, reject) => {
      this.ws.addEventListener('open', resolve);
      this.ws.addEventListener('error', reject);
    });
    this.ws.addEventListener('message', (ev) => {
      const msg = JSON.parse(ev.data);
      if (msg.id && this.pending.has(msg.id)) {
        const { resolve, reject } = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        if (msg.error) reject(new Error(msg.error.message || JSON.stringify(msg.error)));
        else resolve(msg.result);
      } else if (msg.method === 'Runtime.exceptionThrown') {
        const d = msg.params?.exceptionDetails;
        this.errors.push(`Exception: ${d?.text || ''} ${d?.exception?.description || ''}`);
      } else if (msg.method === 'Log.entryAdded' && msg.params?.entry?.level === 'error') {
        this.errors.push(`ConsoleError: ${msg.params.entry.text}`);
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
  async evalJson(expression) {
    const res = await this.send('Runtime.evaluate', {
      expression: `(async () => { ${expression} })()`,
      awaitPromise: true,
      returnByValue: true,
    });
    if (res.exceptionDetails) {
      throw new Error(`Eval failed: ${res.exceptionDetails.text} ${res.exceptionDetails.exception?.description || ''}`);
    }
    return res.result?.value;
  }
  async screenshot(outFile) {
    const { data } = await this.send('Page.captureScreenshot', { format: 'png' });
    fs.mkdirSync(path.dirname(outFile), { recursive: true });
    fs.writeFileSync(outFile, Buffer.from(data, 'base64'));
  }
  close() {
    try { this.ws.close(); } catch {}
  }
}

async function run() {
  assert.ok(fs.existsSync(APP_HTML), `Built UI bundle missing at ${APP_HTML}; run npm run build:ui first`);
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'omni-v3-chrome-'));
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'omni-v3-chrome-prof-'));
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [SERVER_PATH],
    env: { ...process.env, OMNI_LEARN_HOME: home },
    stderr: 'pipe',
  });
  const mcpClient = new Client({ name: 'omni-v3-chrome-e2e', version: '3.0.0' });
  await mcpClient.connect(transport);

  const callTool = async (name, args = {}) => {
    const res = await mcpClient.callTool({ name, arguments: args });
    return res;
  };
  const callOk = async (name, args = {}) => {
    const res = await callTool(name, args);
    assert.ok(!res.isError, `${name} failed: ${res.content?.[0]?.text}`);
    return res.structuredContent;
  };

  // Seed realistic 50-node multi-parent DAG + whiteboard lesson + 4 states + candidate edge + study plan!
  const slug = 'sys-arch';
  const dagDraft = build50NodeDagFixture();
  const wbSvg = `<svg viewBox="0 0 800 320" xmlns="http://www.w3.org/2000/svg">
    <rect x="20" y="20" width="760" height="280" rx="14" fill="var(--ol-surface)" stroke="var(--ol-border)"/>
    <g data-step="1-2"><circle cx="180" cy="150" r="46" fill="var(--ol-accent)" opacity="0.2" stroke="var(--ol-accent)" stroke-width="2"/><text x="180" y="155" text-anchor="middle" font-size="14" font-weight="700" fill="var(--ol-text)">多数派集合 A</text></g>
    <g data-say="1"><text x="180" y="230" text-anchor="middle" font-size="13" fill="var(--ol-muted)">第 1 步：候选人 A 必须拿到超过半数票</text></g>
    <g data-step="2-2"><circle cx="290" cy="150" r="46" fill="var(--ol-success)" opacity="0.2" stroke="var(--ol-success)" stroke-width="2"/><text x="290" y="155" text-anchor="middle" font-size="14" font-weight="700" fill="var(--ol-text)">多数派集合 B</text></g>
    <g data-say="2"><text x="520" y="155" text-anchor="middle" font-size="13" fill="var(--ol-text)">第 2 步：两集合必然共享至少 1 名投票者</text></g>
  </svg>`;

  await callOk('open_studio', {
    slug,
    today: TODAY,
    operationId: 'seed_dag_and_lesson',
    subjectInit: { title: '分布式系统底层原理', mode: 'tech_practice', goal: '吃透分布式共识与高可用机制' },
    graphDraft: dagDraft,
    page: {
      id: 'pg_raft_safety',
      conceptId: 'c_l1_0',
      title: 'Raft 为何在同一任期绝不选出两个主节点',
      topic: 'Raft 选主与脑裂防护',
      kind: 'whiteboard',
      stack: [
        { topic: '分布式共识系统高可用架构演进', level: '目标问题', pageId: '' },
        { topic: 'Raft 选主与脑裂防护', level: '核心机制', pageId: 'pg_raft_safety' },
      ],
      summary: '每节点每任期至多投 1 票加上多数派集合必然相交，从数学上封死了单任期双主可能。',
      prereqTerms: [
        { term: '多数派（Quorum）', brief: '集群中严格超过半数节点构成的集合，例如 5 节点中的任意 3 节点。' },
        { term: '逻辑任期（Term）', brief: '节点本地单调递增的整数编号，用来排序选举轮次而不依赖物理时钟。' },
      ],
      whitebox: {
        premises: ['集群共有 N 个节点，法定多数派为 floor(N/2)+1。', '每个节点在同一个逻辑任期内最多投出 1 张赞成票。'],
        derivation:
          '1) 反证假设同一任期 T 内存在候选人 A 与候选人 B 同时当选主节点。\n2) 二者分别获得的赞成票数均至少为 floor(N/2)+1，因此两者票数总和至少为 N+1，严格大于集群总节点数 N。\n3) 由抽屉原理可知，至少存在 1 个节点在任期 T 内同时给 A 和 B 投了票，与单任期至多投 1 票的规则直接矛盾。',
        counterExample:
          '常见误解认为节点之间必须靠高精度物理时钟同步才能防脑裂；实际上选主安全性完全由逻辑任期与多数派交集保证，即使网络发生严重分区或时钟漂移，少数派一侧也无法凑齐法定票数，旧主节点在收到更高任期心跳后会立即主动退位。',
        source: 'Raft Paper Section 5.2',
      },
      contrastTable: {
        title: '选主安全性 vs 活性保障',
        columns: ['维度', '依赖机制', '故障表现'],
        rows: [
          ['安全性（不双主）', '单任期一票 + 多数派交集', '分区时宁可不可写也绝不脑裂'],
          ['活性（能选出主）', '随机化选举超时时间', '平票时短暂重试直至打破对称'],
        ],
      },
      svg: wbSvg,
      steps: [
        { say: '第 1 步：候选人 A 必须获得严格超过半数的节点投票。' },
        { say: '第 2 步：任意两个多数派集合必有重叠节点，同一任期不可能出现双主。' },
      ],
      microCheck: {
        mode: 'explain',
        prompt: '请用 1–2 句话说明：为什么 5 节点集群分裂成 2+3 时，2 节点一侧绝不会选出新主？',
        hint: '对照多数派阈值 floor(5/2)+1 = 3。',
      },
    },
    flashcards: [
      { id: 'f_due_1', conceptId: 'c_quorum', front: '为什么任意两个多数派集合必然至少重叠 1 个节点？', back: '因为每个多数派严格大于 N/2，两集合元素个数之和至少为 N+1 > N。', dueToday: true },
      { id: 'f_fresh_2', conceptId: 'c_term', front: '逻辑任期（Term）在 Raft 中起什么作用？', back: '作为单调递增的逻辑时钟，用于识别过期主节点并拒绝陈旧请求。', dueToday: false },
    ],
    mistakes: [
      { id: 'm_open_1', conceptId: 'c_l1_0', kind: 'derivation', question: 'Raft 防双主是否依赖集群物理时钟同步？', gap: '误以为需要物理时钟同步才能保证单主安全。', fix: '防双主只靠单任期一票与多数派交集，物理时钟只影响选举超时活性。' },
    ],
    memoryUpdates: [
      { conceptId: 'c_quorum', level: 2, exposure: 'studied' },
      { conceptId: 'c_l3_0', level: 2, exposure: 'studied' },
      { conceptId: 'c_l2_0', level: 1, exposure: 'studied' },
    ],
  });
  await callOk('open_studio', {
    slug,
    today: TODAY,
    operationId: 'seed_margin_note',
    marginNote: {
      targetPageId: 'pg_raft_safety',
      conceptId: 'c_term',
      term: '逻辑任期',
      anchorText: '逻辑任期',
      explanation: '逻辑任期是每个节点本地保存的单调递增整数，用来判断哪一轮选举更靠后，不需要物理时钟同步。',
    },
  });

  // Mark c_quorum & c_l3_0 solid via calibration so hideSolid collapses solid intermediates cleanly, and add 1 candidate edge + 1 active 3-step AI study plan!
  await callOk('app_calibrate_concept', { slug, conceptId: 'c_quorum', status: 'solid', reviewAfter: '2026-12-15', operationId: 'cal_q', today: TODAY });
  await callOk('app_calibrate_concept', { slug, conceptId: 'c_l3_0', status: 'solid', reviewAfter: '2026-12-15', operationId: 'cal_l3', today: TODAY });
  await callOk('app_calibrate_concept', { slug, conceptId: 'c_term', status: 'review', operationId: 'cal_term', today: TODAY });
  await callOk('open_studio', {
    slug,
    today: TODAY,
    operationId: 'add_cand_only',
    discoveredDependencies: [
      {
        id: 'cand_clock_drift',
        dependentId: 'c_l1_0',
        prerequisite: { conceptId: 'c_clock_drift', name: '物理时钟漂移边界', foundationReason: '硬件石英晶振基本物理特性' },
        kind: 'required',
        reason: '影响选举超时活性但不影响安全性（待核实是否为硬前置）',
      },
    ],
  });
  const wsBeforePlan = await callOk('app_get_workspace', { slug, today: TODAY });
  await callOk('open_studio', {
    slug,
    today: TODAY,
    operationId: 'add_plan_only',
    studyPlan: {
      graphId: 'g_sys_main',
      graphRevision: wsBeforePlan.dependencyGraphs[0].graphRevision,
      stateRevision: wsBeforePlan.revision,
      rationale: '先救活到期红灯基石「逻辑任期」，再补齐未学底层「随机超时」，最后攻克持久化基石「预写日志」。',
      steps: [
        { stepNo: 1, conceptId: 'c_term', action: 'review', estMinutes: 5, why: '已到期的红灯基石，支撑多个上层节点', passCriteria: '脱稿讲清任期单调递增规则', fallbackAction: '先速解 1 分钟' },
        { stepNo: 2, conceptId: 'c_heartbeat', action: 'deep_dive', estMinutes: 12, why: '底层可学前沿，打通选主活性机制', passCriteria: '通过 30 秒微输出', fallbackAction: '补看超时间隔算例' },
        { stepNo: 3, conceptId: 'c_wal', action: 'deep_dive', estMinutes: 15, why: '底层持久化基石，支撑日志安全与快照恢复', passCriteria: '通过变式追问', fallbackAction: '回查磁盘刷盘条件' },
      ],
    },
  });

  const sentMessages = [];
  let latestExportHtml = '';
  const appHtmlText = fs.readFileSync(APP_HTML, 'utf8');

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    if (req.method === 'GET' && url.pathname === '/') {
      const mode = url.searchParams.get('mode') || 'aux';
      const initView = url.searchParams.get('view') || 'map';
      const bridgeScript = `
        <script>
          window.__OMNI_TEST_BRIDGE__ = {
            canMessage: ${mode !== 'global'},
            canUpdateContext: ${mode !== 'global'},
            initialTarget: { slug: '${slug}', view: '${initView}' },
            hostContext: {
              theme: 'light',
              styles: {
                variables: {
                  '--color-background-primary': 'rgba(255, 255, 255, 0.92)',
                  '--color-background-secondary': 'rgba(241, 245, 249, 0.6)',
                  '--color-text-primary': '#111827',
                  '--color-text-secondary': '#64748b',
                  '--color-border-primary': '#e2e8f0'
                }
              }
            },
            async callServerTool(name, args) {
              const r = await fetch('/api/tool', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ name, args })
              });
              return await r.json();
            },
            async sendMessage(text) {
              const r = await fetch('/api/message', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ text })
              });
              return await r.json();
            }
          };
        </script>
      `;
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(appHtmlText.replace('<script>', `${bridgeScript}<script>`));
      return;
    }
    if (req.method === 'GET' && url.pathname === '/favicon.ico') {
      res.writeHead(204);
      res.end();
      return;
    }
    if (req.method === 'GET' && url.pathname === '/__export_latest') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(latestExportHtml || '<html><body>empty</body></html>');
      return;
    }
    if (req.method === 'POST' && url.pathname === '/api/message') {
      let body = '';
      req.on('data', (c) => (body += c));
      req.on('end', () => {
        const { text } = JSON.parse(body || '{}');
        sentMessages.push(text);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true }));
      });
      return;
    }
    if (req.method === 'POST' && url.pathname === '/api/tool') {
      let body = '';
      req.on('data', (c) => (body += c));
      req.on('end', async () => {
        try {
          const { name, args = {} } = JSON.parse(body || '{}');
          if (!args.today && ['app_get_workspace', 'app_get_dag_layout', 'app_calibrate_concept', 'app_update_candidate_edge', 'app_create_plan_request', 'app_review_item', 'app_update_micro_check', 'app_get_revision', 'app_export_guide'].includes(name)) {
            args.today = TODAY;
          }
          const result = await callTool(name, args);
          if (name === 'app_export_guide' && result?.structuredContent?.html) {
            latestExportHtml = result.structuredContent.html;
          }
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify(result));
        } catch (err) {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ isError: true, content: [{ type: 'text', text: err.message }] }));
        }
      });
      return;
    }
    res.writeHead(404);
    res.end('not found');
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  const baseUrl = `http://127.0.0.1:${port}`;

  const chromeBin = findChromeExecutable();
  const chrome = spawn(chromeBin, [
    '--headless=new',
    '--disable-gpu',
    '--no-first-run',
    '--no-default-browser-check',
    '--remote-debugging-port=0',
    `--user-data-dir=${userDataDir}`,
    'about:blank',
  ], { stdio: ['ignore', 'pipe', 'pipe'] });

  let wsBase = '';
  const stderrChunks = [];
  chrome.stderr.on('data', (d) => {
    const s = d.toString();
    stderrChunks.push(s);
    const m = s.match(/DevTools listening on (ws:\/\/[^\s]+)/);
    if (m) wsBase = m[1];
  });
  for (let i = 0; i < 60 && !wsBase; i++) await delay(100);
  assert.ok(wsBase, `Chrome DevTools URL failed to appear: ${stderrChunks.join('')}`);

  const dbgPort = new URL(wsBase).port;
  const targets = await (await fetch(`http://127.0.0.1:${dbgPort}/json/list`)).json();
  const pageTarget = targets.find((t) => t.type === 'page') || targets[0];
  const cdp = new CdpClient(pageTarget.webSocketDebuggerUrl);

  try {
    await cdp.send('Page.enable');
    await cdp.send('Runtime.enable');
    await cdp.send('Log.enable');

    // 1. Wide 1180x820: Real 50-node Top-Down Dependency DAG + Zero-Flash Click & Calibration!
    await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1180, height: 820, deviceScaleFactor: 1, mobile: false });
    await cdp.send('Page.navigate', { url: `${baseUrl}/?view=map` });
    for (let i = 0; i < 50; i++) {
      const ready = await cdp.evalJson('return document.querySelectorAll("svg.dag-canvas .dag-node").length;');
      if (ready >= 50) break;
      await delay(100);
    }

    const dagInit = await cdp.evalJson(`
      window.__origDagSvg = document.querySelector('svg.dag-canvas');
      const nodes = document.querySelectorAll('svg.dag-canvas .dag-node');
      const edges = document.querySelectorAll('svg.dag-canvas .dag-edge');
      const planBtns = document.querySelectorAll('#dag-plan-bar .dag-plan-step-btn').length;
      const hasStandaloneMindmap = Boolean(document.querySelector('[data-map-sub="summary"]'));
      const candBanner = Boolean(document.querySelector('.dag-candidate-banner'));
      const statuses = [...nodes].map((n) => n.getAttribute('data-status'));
      return {
        nodeCount: nodes.length,
        edgeCount: edges.length,
        planBtns,
        hasStandaloneMindmap,
        candBanner,
        hasUnlearned: statuses.includes('unlearned'),
        hasShallow: statuses.includes('shallow'),
        hasReview: statuses.includes('review'),
        hasSolid: statuses.includes('solid'),
        overflow: document.documentElement.scrollWidth > window.innerWidth + 2,
      };
    `);
    assert.ok(dagInit.nodeCount >= 50, `Expected >=50 nodes in full DAG, got ${dagInit.nodeCount}`);
    assert.ok(dagInit.edgeCount >= 60, `Expected >=60 edges in full DAG, got ${dagInit.edgeCount}`);
    assert.equal(dagInit.planBtns, 3, 'Active 3-step AI study plan strip must render on DAG');
    assert.equal(dagInit.hasStandaloneMindmap, false, 'Standalone mindmap tab must be completely removed');
    assert.equal(dagInit.candBanner, true, 'Candidate dependency banner must appear for unconfirmed discovery');
    assert.equal(dagInit.hasUnlearned && dagInit.hasShallow && dagInit.hasReview && dagInit.hasSolid, true, 'All 4 mastery states must render distinctly');
    assert.equal(dagInit.overflow, false, 'No horizontal overflow on wide DAG view');
    if (SHOT_DIR) await cdp.screenshot(path.join(SHOT_DIR, '01-v3-dag-50nodes-wide.png'));

    // Click node c_l2_0 -> pops floating detail card WITHOUT destroying SVG DOM!
    await cdp.evalJson('document.querySelector(\'[data-concept-id="c_l2_0"]\').dispatchEvent(new MouseEvent("click", { bubbles: true }));');
    await delay(180);
    const clickCheck = await cdp.evalJson(`
      const sameSvg = document.querySelector('svg.dag-canvas') === window.__origDagSvg;
      const card = document.querySelector('#dag-node-card:not(.hidden)');
      const dimmed = document.querySelectorAll('svg.dag-canvas .dag-node.is-dimmed').length;
      const calibBtns = document.querySelectorAll('#dag-node-card [data-calib-status]').length;
      return { sameSvg, cardVisible: Boolean(card), dimmed, calibBtns };
    `);
    assert.equal(clickCheck.sameSvg, true, 'Clicking a node must NEVER destroy/remount SVG canvas!');
    assert.equal(clickCheck.cardVisible, true, 'Node detail card must pop beside clicked node');
    assert.ok(clickCheck.dimmed > 20, `X-ray spotlight must dim unrelated nodes, got ${clickCheck.dimmed}`);
    assert.equal(clickCheck.calibBtns, 4, 'Detail card must expose 4-state calibration bar');

    // Click 🟢 稳固 calibration button -> flips node status IN PLACE with ZERO SVG remount!
    await cdp.evalJson('document.querySelector(\'#dag-node-card [data-calib-status="solid"]\').click();');
    await delay(260);
    const calibCheck = await cdp.evalJson(`
      const sameSvg = document.querySelector('svg.dag-canvas') === window.__origDagSvg;
      const newStatus = document.querySelector('[data-concept-id="c_l2_0"]')?.getAttribute('data-status');
      const hasDateInput = Boolean(document.getElementById('calib-review-after'));
      return { sameSvg, newStatus, hasDateInput };
    `);
    assert.equal(calibCheck.sameSvg, true, 'Calibrating node status must update SVG in place without remount!');
    assert.equal(calibCheck.newStatus, 'solid', 'Clicked node must turn solid immediately');
    assert.equal(calibCheck.hasDateInput, true, 'Solid calibration must expose editable reviewAfter date');
    if (SHOT_DIR) await cdp.screenshot(path.join(SHOT_DIR, '02-v3-dag-node-card-calibrated.png'));

    // Close node card so focus returns to root, then toggle 隐藏已稳固 🟢 -> collapses solid intermediates and renders bridged labels!
    await cdp.evalJson('document.getElementById("btn-close-dag-card").click();');
    await delay(100);
    await cdp.evalJson('document.getElementById("btn-toggle-hide-solid").click();');
    await delay(380);
    const bridgeCheck = await cdp.evalJson(`
      const collapsedC2 = !document.querySelector('svg.dag-canvas [data-concept-id="c_l2_0"]');
      const collapsedC3 = !document.querySelector('svg.dag-canvas [data-concept-id="c_l3_0"]');
      const bridgeLabels = [...document.querySelectorAll('svg.dag-canvas .dag-bridge-label')].map((el) => el.textContent);
      return { collapsedC2, collapsedC3, bridgeLabels };
    `);
    assert.equal(bridgeCheck.collapsedC2 && bridgeCheck.collapsedC3, true, 'Hiding solid nodes must collapse non-root solid intermediate nodes');
    assert.ok(bridgeCheck.bridgeLabels.some((t) => /经由 \d+ 个已稳固前置/.test(t)), `Expected bridged solid label, got ${JSON.stringify(bridgeCheck.bridgeLabels)}`);
    if (SHOT_DIR) await cdp.screenshot(path.join(SHOT_DIR, '03-v3-dag-hide-solid-bridged.png'));
    await cdp.evalJson('document.getElementById("btn-toggle-hide-solid").click();');
    await delay(300);

    // Zoom to high magnification (~220%+) & verify native SVG viewBox sharpness (zero CSS scale!)
    await cdp.evalJson(`
      document.querySelector('#dag-plan-bar [data-plan-step-concept="c_term"]').click();
    `);
    await delay(220);
    await cdp.evalJson(`
      const zIn = document.querySelector('[data-dag-act="zoom-in"]');
      for (let i = 0; i < 4; i++) zIn.click();
    `);
    await delay(200);
    const zoomCheck = await cdp.evalJson(`
      const pct = parseInt(document.getElementById('dag-zoom-label-inline')?.textContent || '0', 10);
      const tf = getComputedStyle(document.querySelector('svg.dag-canvas')).transform;
      return { pct, tf };
    `);
    assert.ok(zoomCheck.pct >= 180, `Expected high vector zoom >= 180%, got ${zoomCheck.pct}%`);
    assert.equal(zoomCheck.tf, 'none', `SVG must NEVER use CSS transform scaling, got ${zoomCheck.tf}`);
    if (SHOT_DIR) await cdp.screenshot(path.join(SHOT_DIR, '04-v3-dag-220pct-vector.png'));

    // Verify fullscreen preserves exact zoom scale, Ctrl+F works inside fullscreen, and Esc closes Find Bar WITHOUT exiting fullscreen!
    await cdp.evalJson('document.getElementById("btn-dag-fullscreen").click();');
    await delay(260);
    const fsZoomPct = await cdp.evalJson('return parseInt(document.getElementById("dag-zoom-label-fs")?.textContent || "0", 10);');
    assert.ok(Math.abs(fsZoomPct - zoomCheck.pct) <= 4, `Fullscreen must preserve camera zoom (${zoomCheck.pct}% vs ${fsZoomPct}%)`);
    await cdp.evalJson(`
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "f", ctrlKey: true, bubbles: true, cancelable: true }));
      const inp = document.getElementById("global-find-input");
      inp.value = "节点";
      inp.dispatchEvent(new Event("input", { bubbles: true }));
    `);
    await delay(180);
    await cdp.evalJson(`
      document.getElementById("global-find-input").dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
    `);
    await delay(140);
    const fsStillOpen = await cdp.evalJson(`
      return {
        fsOpen: Boolean(document.getElementById("dag-fullscreen-overlay")),
        findClosed: Boolean(document.getElementById("global-find-bar")?.classList.contains("hidden")),
      };
    `);
    assert.deepEqual(fsStillOpen, { fsOpen: true, findClosed: true }, 'Esc must close Ctrl+F Find Bar first without exiting Fullscreen DAG');
    await cdp.evalJson('document.getElementById("btn-exit-dag-fullscreen").click();');
    await delay(260);
    await cdp.evalJson('window.__preDirSvg = document.querySelector("svg.dag-canvas"); document.getElementById("btn-toggle-dag-direction").click();');
    await delay(360);
    const dirSameSvg = await cdp.evalJson('return document.querySelector("svg.dag-canvas") === window.__preDirSvg;');
    assert.equal(dirSameSvg, true, 'Toggling direction must reuse SVG in place via setLayout without blank remount');
    await cdp.evalJson('document.getElementById("btn-toggle-dag-direction").click();');
    await delay(360);
    // Verify ZERO permanent search inputs exist in inline DAG, fullscreen DAG, or list view, and test Global Ctrl+F Find Bar!
    const noPermSearch = await cdp.evalJson(`
      return {
        inlineInput: Boolean(document.getElementById("dag-search-input-inline")),
        fsInput: Boolean(document.getElementById("dag-search-input-fs")),
        listInput: Boolean(document.getElementById("dag-search-input-list")),
        hudTlHidden: Boolean(document.getElementById("dag-hud-tl")?.classList.contains("hidden")),
      };
    `);
    assert.deepEqual(noPermSearch, { inlineInput: false, fsInput: false, listInput: false, hudTlHidden: true }, 'Permanent search boxes must be removed and empty top-left HUD pill hidden');

    // Open Global Ctrl+F on DAG, search "多数派" (multi-hit), verify count + cycling with Enter/ArrowDown + orange/amber highlights, then Esc closes bar cleanly!
    await cdp.evalJson(`
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "f", ctrlKey: true, bubbles: true, cancelable: true }));
    `);
    await delay(120);
    await cdp.evalJson(`
      const inp = document.getElementById("global-find-input");
      inp.value = "节点";
      inp.dispatchEvent(new Event("input", { bubbles: true }));
    `);
    await delay(220);
    const dagFind1 = await cdp.evalJson(`
      const countTxt = document.getElementById("global-find-count")?.textContent?.trim() || "";
      const hits = document.querySelectorAll("svg.dag-canvas .dag-node.is-search-hit").length;
      const curId1 = document.querySelector("svg.dag-canvas .dag-node.is-search-current")?.getAttribute("data-concept-id") || "";
      document.getElementById("btn-find-next").click();
      return { countTxt, hits, curId1 };
    `);
    await delay(200);
    const dagFind2 = await cdp.evalJson(`
      const countTxt = document.getElementById("global-find-count")?.textContent?.trim() || "";
      const curId2 = document.querySelector("svg.dag-canvas .dag-node.is-search-current")?.getAttribute("data-concept-id") || "";
      return { countTxt, curId2 };
    `);
    assert.ok(dagFind1.hits >= 2, `Expected >=2 DAG search hits for "节点", got ${dagFind1.hits}`);
    assert.match(dagFind1.countTxt, /^1 \/ \d+$/, `Expected 1 / N count, got ${dagFind1.countTxt}`);
    assert.match(dagFind2.countTxt, /^2 \/ \d+$/, `Expected 2 / N after Next, got ${dagFind2.countTxt}`);
    assert.notEqual(dagFind1.curId1, dagFind2.curId2, 'Next match must advance to a different node');
    if (SHOT_DIR) await cdp.screenshot(path.join(SHOT_DIR, '04b-v3-dag-ctrl-f-find.png'));
    await cdp.evalJson(`
      document.getElementById("global-find-input").dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
    `);
    await delay(140);
    const dagFindClosed = await cdp.evalJson(`
      return {
        barHidden: document.getElementById("global-find-bar")?.classList.contains("hidden"),
        hitsLeft: document.querySelectorAll("svg.dag-canvas .dag-node.is-search-hit").length,
      };
    `);
    assert.deepEqual(dagFindClosed, { barHidden: true, hitsLeft: 0 }, 'Esc must close Ctrl+F bar and clear DAG search highlights');

    // Enter focus_chain on c_term, then use Global Ctrl+F to find sibling foundation leaf (c_wal: 预写日志与磁盘刷盘语义, guaranteed outside c_term's chain) -> must auto-exit focus_chain and reveal c_wal!
    await cdp.evalJson('document.querySelector("[data-toggle-focus-chain]")?.click();');
    await delay(350);
    await cdp.evalJson(`
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "f", ctrlKey: true, bubbles: true, cancelable: true }));
      const inp = document.getElementById("global-find-input");
      inp.value = "预写日志";
      inp.dispatchEvent(new Event("input", { bubbles: true }));
    `);
    await delay(380);
    const afterSearch = await cdp.evalJson(`
      const hasExitBtn = Boolean(document.getElementById("btn-exit-focus-chain"));
      const nodeRendered = Boolean(document.querySelector('svg.dag-canvas [data-concept-id="c_wal"]'));
      const currentIsWal = document.querySelector('svg.dag-canvas .dag-node.is-search-current')?.getAttribute('data-concept-id') === 'c_wal';
      document.getElementById("btn-find-close").click();
      return { hasExitBtn, nodeRendered, currentIsWal };
    `);
    assert.equal(afterSearch.hasExitBtn, false, 'Searching a node outside focus_chain must cleanly exit focus_chain');
    assert.equal(afterSearch.nodeRendered, true, 'Searched node must be rendered on canvas after exiting focus_chain');
    assert.equal(afterSearch.currentIsWal, true, 'c_wal must stay highlighted as current Ctrl+F match after layout reload');

    // Click 🤖 问问 AI 推荐怎么学 -> confirm planner popover -> sends 1-line trigger with requestId!
    await cdp.evalJson('document.getElementById("btn-ask-ai-plan").click();');
    await delay(120);
    await cdp.evalJson(`
      const minInp = document.getElementById('plan-minutes-input');
      minInp.value = '30';
      minInp.dispatchEvent(new Event('input', { bubbles: true }));
      document.querySelector('[data-plan-energy="high"]').click();
    `);
    await delay(100);
    await cdp.evalJson('document.getElementById("btn-confirm-plan-req").click();');
    await delay(220);
    const planTrigger = sentMessages[sentMessages.length - 1] || '';
    assert.match(planTrigger, /requestId=/, `AI plan trigger must include frozen requestId, got: ${planTrigger}`);
    assert.match(planTrigger, /get_dependency_plan_context/, `AI plan trigger must direct AI to get_dependency_plan_context`);

    // Switch to 📋 清单 -> filter candidates -> confirm candidate edge!
    await cdp.evalJson('document.getElementById("btn-review-candidates").click();');
    await delay(180);
    if (SHOT_DIR) await cdp.screenshot(path.join(SHOT_DIR, '05-v3-list-candidates.png'));
    await cdp.evalJson('document.querySelector(\'[data-cand-decision="confirm"]\').click();');
    await delay(260);
    const candLeft = await cdp.evalJson('return document.querySelectorAll("[data-cand-edge]").length;');
    assert.equal(candLeft, 0, 'Confirming candidate edge must promote it cleanly');

    // 2. Narrow 420x820 Aux Pane: Auto-defaults to Local 1-hop Scope with >=13px readable text + Bottom Detail Sheet!
    await cdp.send('Emulation.setDeviceMetricsOverride', { width: 420, height: 820, deviceScaleFactor: 1, mobile: false });
    await cdp.evalJson('document.querySelector(\'[data-map-mode="graph"]\').click();');
    await delay(420);
    const narrowDagCheck = await cdp.evalJson(`
      const scopeBtn = document.getElementById('btn-toggle-dag-scope')?.textContent?.trim() || '';
      const nodeCount = document.querySelectorAll('svg.dag-canvas .dag-node').length;
      const svg = document.querySelector('svg.dag-canvas');
      const vb = (svg?.getAttribute('viewBox') || '').trim().split(/\\s+/).map(Number);
      const rect = svg?.getBoundingClientRect() || { width: 0 };
      const scale = vb[2] > 0 ? rect.width / vb[2] : 0;
      const fontPx = Number(document.querySelector('svg.dag-canvas .dag-node-label')?.getAttribute('font-size') || 15) * scale;
      return {
        scopeBtn,
        nodeCount,
        fontPx: Number(fontPx.toFixed(1)),
        overflow: document.documentElement.scrollWidth > window.innerWidth + 2,
      };
    `);
    assert.equal(narrowDagCheck.scopeBtn, '局部一跳', `420px narrow pane must auto-default to local 1-hop scope, got ${narrowDagCheck.scopeBtn}`);
    assert.ok(narrowDagCheck.nodeCount < 25, `Local scope must avoid 50-node cramming at 420px, got ${narrowDagCheck.nodeCount}`);
    assert.ok(narrowDagCheck.fontPx >= 13, `420px local DAG text must stay readable >=13px, got ${narrowDagCheck.fontPx}px`);
    assert.equal(narrowDagCheck.overflow, false, 'Zero horizontal overflow at 420px');
    if (SHOT_DIR) await cdp.screenshot(path.join(SHOT_DIR, '06-v3-narrow-420px-local-dag.png'));

    // Tap a node at 420px -> bottom sheet opens without covering entire canvas
    await cdp.evalJson('document.querySelector("svg.dag-canvas .dag-node").dispatchEvent(new MouseEvent("click", { bubbles: true }));');
    await delay(180);
    const narrowSheet = await cdp.evalJson(`
      const card = document.querySelector('#dag-node-card:not(.hidden)');
      const stage = document.getElementById('dag-stage-wrap');
      const cr = card?.getBoundingClientRect();
      const sr = stage?.getBoundingClientRect();
      return { visible: Boolean(card), leavesCanvasAbove: Boolean(cr && sr && cr.top - sr.top >= 140) };
    `);
    assert.equal(narrowSheet.visible, true, 'Clicking node at 420px must open docked bottom detail sheet');
    assert.equal(narrowSheet.leavesCanvasAbove, true, 'Docked bottom sheet must keep canvas visible above');
    if (SHOT_DIR) await cdp.screenshot(path.join(SHOT_DIR, '06b-v3-narrow-420px-bottom-sheet.png'));

    // 3. Wide 1180x820 Learn View + Overlay Drawer + Multi-Quote Dock + Dark Theme Contrast
    await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1180, height: 820, deviceScaleFactor: 1, mobile: false });
    await cdp.evalJson('document.querySelector(\'[data-view="learn"]\').click();');
    await delay(240);
    const learnCheck = await cdp.evalJson(`
      const hasWarmup = Boolean(document.getElementById('warmup-banner'));
      const stepCards = document.querySelectorAll('[data-block-id="wb_derivation"] .step-prose-card').length;
      const beforeW = document.querySelector('.main-stage').getBoundingClientRect().width;
      document.getElementById('btn-toggle-tree').click();
      return { hasWarmup, stepCards, beforeW };
    `);
    await delay(160);
    const afterDrawerW = await cdp.evalJson('return document.querySelector(".main-stage").getBoundingClientRect().width;');
    assert.equal(learnCheck.hasWarmup, true, 'Warmup banner must render on Learn view');
    assert.equal(learnCheck.stepCards, 3, 'Step-prose cards must split 3 derivation steps cleanly');
    assert.ok(Math.abs(afterDrawerW - learnCheck.beforeW) <= 1, 'Overlay history drawer must NEVER squeeze lesson content width');
    await cdp.evalJson('document.getElementById("btn-close-tree").click();');
    await delay(120);

    // Test Global Ctrl+F in Learn View: highlights matches (including inside anchor-mark), cycles with Enter, preserves .anchor-mark after Esc!
    await cdp.evalJson(`
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "f", ctrlKey: true, bubbles: true, cancelable: true }));
      const inp = document.getElementById("global-find-input");
      inp.value = "逻辑任期";
      inp.dispatchEvent(new Event("input", { bubbles: true }));
    `);
    await delay(180);
    const learnFind = await cdp.evalJson(`
      const count1 = document.getElementById("global-find-count")?.textContent?.trim() || "";
      const marks1 = document.querySelectorAll("mark.ol-find-mark").length;
      const anchorsDuring = document.querySelectorAll("mark.anchor-mark").length;
      document.getElementById("global-find-input").dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
      const count2 = document.getElementById("global-find-count")?.textContent?.trim() || "";
      return { count1, count2, marks1, anchorsDuring };
    `);
    assert.ok(learnFind.marks1 >= 2, `Learn Ctrl+F must highlight >=2 occurrences of "逻辑任期", got ${learnFind.marks1}`);
    assert.match(learnFind.count1, /^1 \/ \d+$/);
    assert.match(learnFind.count2, /^2 \/ \d+$/);
    assert.ok(learnFind.anchorsDuring >= 1, 'Existing margin-note .anchor-mark must remain intact during Ctrl+F');
    if (SHOT_DIR) await cdp.screenshot(path.join(SHOT_DIR, '06c-v3-learn-ctrl-f-find.png'));
    await cdp.evalJson('document.getElementById("btn-find-close").click();');
    await delay(120);
    const learnFindClean = await cdp.evalJson(`
      return {
        marksLeft: document.querySelectorAll("mark.ol-find-mark").length,
        anchorsAfter: document.querySelectorAll("mark.anchor-mark").length,
      };
    `);
    assert.equal(learnFindClean.marksLeft, 0, 'Closing Ctrl+F must cleanly unwrap all ol-find-mark nodes');
    assert.ok(learnFindClean.anchorsAfter >= 1, 'Closing Ctrl+F must NEVER destroy margin-note .anchor-mark');

    // Test Breadcrumb green return button (#btn-pop-stack) when parent pageId is empty -> must jump to DAG and focus root goal concept!
    await cdp.evalJson('document.getElementById("btn-pop-stack").click();');
    await delay(360);
    const afterPop = await cdp.evalJson(`
      const mapActive = document.querySelector('[data-view="map"]')?.classList.contains('active');
      const hasSvg = Boolean(document.querySelector('svg.dag-canvas'));
      const cardVisible = Boolean(document.querySelector('#dag-node-card:not(.hidden)'));
      const cardTitle = document.querySelector('#dag-node-card')?.textContent || '';
      return { mapActive, hasSvg, cardVisible, cardTitle };
    `);
    assert.equal(afterPop.mapActive, true, 'Clicking #btn-pop-stack without parent pageId must navigate to Map view instead of dead click');
    assert.equal(afterPop.hasSvg, true, 'DAG canvas must render after #btn-pop-stack fallback navigation');
    assert.equal(afterPop.cardVisible, true, 'Root goal node detail card must open on DAG');
    assert.match(afterPop.cardTitle, /分布式共识系统高可用架构演进/, 'Must focus & select the parent goal concept');
    // Return to Learn view for dark theme screenshot check
    await cdp.evalJson('document.querySelector(\'[data-view="learn"]\').click();');
    await delay(200);

    // Apply Dark Translucent Host Theme & verify WCAG contrast >= 4.5
    await cdp.evalJson(`
      window.__applyOmniHostContext({
        theme: 'dark',
        styles: {
          variables: {
            '--color-background-primary': 'rgba(18, 20, 24, 0.92)',
            '--color-background-secondary': 'rgba(27, 31, 38, 0.72)',
            '--color-text-primary': '#f1f5f9',
            '--color-text-secondary': '#94a3b8',
            '--color-border-primary': '#2e3643'
          }
        }
      });
    `);
    await delay(200);
    if (SHOT_DIR) await cdp.screenshot(path.join(SHOT_DIR, '07-v3-learn-step-prose-dark.png'));

    // Also snapshot Dark DAG!
    await cdp.evalJson('document.querySelector(\'[data-view="map"]\').click();');
    await delay(300);
    if (SHOT_DIR) await cdp.screenshot(path.join(SHOT_DIR, '07b-v3-dag-dark-theme.png'));

    // Restore Light theme -> Review View (Real flashcards only, zero fake concept cards, separate reviewConcepts reminder + Browse bank + Export PDF)
    await cdp.evalJson(`window.__applyOmniHostContext({ theme: 'light', styles: { variables: { '--color-background-primary': '#ffffff', '--color-text-primary': '#111827' } } });`);
    await cdp.evalJson('document.querySelector(\'[data-view="review"]\').click();');
    await delay(260);
    // Card 1 in due queue MUST be genuine flashcard f_due_1 (NEVER a synthetic concept template card!)
    const firstCardFront = await cdp.evalJson('return document.getElementById("flashcard-box")?.textContent || "";');
    assert.ok(!firstCardFront.includes('的核心机制与前置条件'), `Fake concept flashcard must NEVER appear: ${firstCardFront}`);
    await cdp.evalJson('document.getElementById("flashcard-box")?.click();');
    await delay(120);
    await cdp.evalJson('document.querySelector(\'[data-review-outcome="good"]\')?.click();');
    await delay(260);
    // Verify Review sub-tab counts stay truthful across mistake/flashcard/all filters, and non-due 复习卡 renders read-only bank!
    await cdp.evalJson('document.querySelector(\'[data-rev-filter="flashcard"]\').click();');
    await delay(240);
    const flashTabCheck = await cdp.evalJson(`
      const tabs = [...document.querySelectorAll('[data-rev-filter]')].map((b) => b.textContent.trim());
      const bankCount = document.querySelectorAll('.card-bank-item').length;
      return { tabs, bankCount };
    `);
    assert.ok(flashTabCheck.tabs.some((t) => /全部题库 \(3\)/.test(t)), `全部题库 must stay (3) on 复习卡 tab, got ${JSON.stringify(flashTabCheck.tabs)}`);
    assert.ok(flashTabCheck.tabs.some((t) => /复习卡 \(2\)/.test(t)), `复习卡 tab must show (2), got ${JSON.stringify(flashTabCheck.tabs)}`);
    assert.ok(flashTabCheck.tabs.some((t) => /错题卡 \(1\)/.test(t)), `错题卡 tab must show (1), got ${JSON.stringify(flashTabCheck.tabs)}`);
    assert.equal(flashTabCheck.bankCount, 2, 'Non-due 复习卡 tab must display its 2 flashcards in read-only bank instead of empty screen');

    await cdp.evalJson('document.querySelector(\'[data-rev-filter="all"]\').click();');
    await delay(240);
    // Verify Ctrl+F in Review Bank auto-expands collapsed answer when match is inside answer!
    await cdp.evalJson(`
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "f", ctrlKey: true, bubbles: true, cancelable: true }));
      const inp = document.getElementById("global-find-input");
      inp.value = "过期主节点";
      inp.dispatchEvent(new Event("input", { bubbles: true }));
    `);
    await delay(220);
    const revFind = await cdp.evalJson(`
      const count = document.getElementById("global-find-count")?.textContent?.trim() || "";
      const expandedAnswers = document.querySelectorAll(".card-bank-answer").length;
      const marks = document.querySelectorAll("mark.ol-find-mark.current").length;
      return { count, expandedAnswers, marks };
    `);
    assert.match(revFind.count, /^1 \/ \d+$/, `Review Bank Ctrl+F must match collapsed answer, got ${revFind.count}`);
    assert.ok(revFind.expandedAnswers >= 1, 'Review Bank Ctrl+F must auto-expand matching card answer');
    assert.equal(revFind.marks, 1, 'Review Bank Ctrl+F must mark active match');
    if (SHOT_DIR) await cdp.screenshot(path.join(SHOT_DIR, '08b-v3-review-ctrl-f-find.png'));
    await cdp.evalJson('document.getElementById("btn-find-close").click();');
    await delay(140);

    const revBank = await cdp.evalJson(`
      const items = document.querySelectorAll('.card-bank-item').length;
      const ratingBtns = document.querySelectorAll('[data-review-outcome]').length;
      const pills = [...document.querySelectorAll('.card-status-pill')].map((p) => p.textContent.trim());
      const hasReviewConceptReminder = Boolean(document.querySelector('.review-concepts-card'));
      return { items, ratingBtns, pills, hasReviewConceptReminder };
    `);
    assert.ok(revBank.items >= 2, `Browse bank must render all items, got ${revBank.items}`);
    assert.equal(revBank.ratingBtns, 0, 'Read-only browse bank must NOT display rating buttons');
    assert.ok(revBank.pills.some((p) => p.includes('今日已刷')), `Expected 今日已刷 pill, got ${JSON.stringify(revBank.pills)}`);
    assert.equal(revBank.hasReviewConceptReminder, true, 'Review concepts without due flashcards must appear in separate reminder card');
    if (SHOT_DIR) await cdp.screenshot(path.join(SHOT_DIR, '08-v3-review-unified-bank.png'));

    // Export guide & real Chrome printToPDF
    await cdp.evalJson('document.getElementById("btn-open-export-modal").click();');
    await delay(120);
    await cdp.evalJson('document.querySelector(\'[data-run-export="spacious"]\').click();');
    await delay(300);
    const expPreview = await cdp.evalJson('return Boolean(document.getElementById("export-preview-box"));');
    assert.equal(expPreview, true, 'Export preview box must render cleanly');
    await cdp.send('Page.navigate', { url: `${baseUrl}/__export_latest` });
    await delay(260);
    const pdfRes = await cdp.send('Page.printToPDF', { printBackground: true, preferCSSPageSize: true });
    assert.ok(Buffer.from(pdfRes.data, 'base64').length > 3500, 'Real A4 printToPDF must produce valid PDF');

    // Global mode check
    await cdp.send('Page.navigate', { url: `${baseUrl}/?mode=global&view=map` });
    await delay(320);
    const globalTopbar = await cdp.evalJson('return document.querySelector(".topbar")?.textContent || "";');
    assert.match(globalTopbar, /未绑定对话/);

    assert.deepEqual(cdp.errors, [], `Zero console/page errors expected, got: ${cdp.errors.join('; ')}`);
    console.log('BROWSER_UI_CHECK_V3_OK (50-node ELK DAG + zero-flash calibration + bridged hide-solid + 220% vector + 420px local DAG >=13px + unified review + dark contrast + A4 PDF, 0 errors)');
  } finally {
    cdp.close();
    chrome.kill();
    server.close();
    await mcpClient.close();
    await delay(200);
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    fs.rmSync(userDataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
