import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  addMarginNote,
  addMistake,
  applyForgettingCurve,
  getFullWorkspaceSnapshot,
  getPage,
  getWarmupPack,
  getWorkspaceRevision,
  initSubject,
  loadState,
  reconcilePathToOutline,
  savePage,
  updatePageMicroCheck,
  upsertFlashcard,
  upsertTopic,
} from '../store.mjs';
import { createOmniLearnServer, lintStudioSubmission } from '../server.mjs';
import { buildSummaryMapSvg } from '../summary-map.mjs';
import { escapeHtml } from '../sanitize.mjs';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';

function makeTmpHome() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'omni-learn-v15-'));
}

test('v2 summary map wraps titles, keeps mastery visible, and indexes the complete branch tree', () => {
  const topic = '社会必要劳动时间如何决定商品的价值量';
  const longTopic = `${'劳动时间与价值量的关系'.repeat(8)} <&>`;
  const path = ['政治经济学', '商品与价值', '价值量'];
  const state = {
    title: '理论学科知识图谱与复习路线',
    outline: [path, ['政治经济学', '资本积累'], ['科学社会主义']],
    topics: [
      { topic, path, level: 0 },
      { topic: longTopic, path, level: 5 },
      { topic: '__proto__', path: ['科学社会主义'], level: 2 },
    ],
  };
  const map = buildSummaryMapSvg(state, { today: '2026-12-04' });
  const groups = [...map.svg.matchAll(/<g\b[^>]*>[\s\S]*?<\/g>/g)].map(([group]) => group);
  const getTopicGroup = (name) => groups.find((group) => group.includes(`data-mm-topic="${escapeHtml(name)}"`));
  const getLabelLines = (group) => [...group.matchAll(/<text\b[^>]*font-size="12"[^>]*>([^<]*)<\/text>/g)]
    .map(([, label]) => label);

  const topicGroup = getTopicGroup(topic);
  const labels = getLabelLines(topicGroup);
  assert.equal(labels.length, 2);
  assert.equal(labels.join(''), topic, 'A title that fits on two lines must remain complete');
  assert.match(topicGroup, /height="46"/);
  assert.match(topicGroup, />0\/5<\/text>/);
  const longGroup = getTopicGroup(longTopic);
  assert.equal(getLabelLines(longGroup).length, 2);
  assert.match(getLabelLines(longGroup)[1], /…$/);
  assert.ok(longGroup.includes(`<title>${escapeHtml(longTopic)}</title>`));
  assert.match(longGroup, />5\/5<\/text>/);
  assert.doesNotMatch(map.svg, /学科多级知识导图|还没学 0/);

  const ancestors = ['br_政治经济学', 'br_政治经济学/商品与价值', 'br_政治经济学/商品与价值/价值量'];
  assert.deepEqual(map.branchIdsByDepth, {
    1: ['br_政治经济学', 'br_科学社会主义'],
    2: ['br_政治经济学/商品与价值', 'br_政治经济学/资本积累'],
    3: ['br_政治经济学/商品与价值/价值量'],
  });
  assert.match(map.svg, /data-mm-depth="2" data-mm-id="br_政治经济学\/资本积累"/);
  assert.deepEqual(map.topicAncestors[topic], ancestors);
  assert.deepEqual(map.topicAncestors.__proto__, ['br_科学社会主义']);
  assert.deepEqual(map.searchableTopics, state.topics);

  const collapsed = buildSummaryMapSvg(state, { collapsedIds: ['br_政治经济学'] });
  assert.ok(!collapsed.svg.includes(`data-mm-topic="${topic}"`));
  assert.deepEqual(collapsed.branchIdsByDepth, map.branchIdsByDepth);
  assert.deepEqual(collapsed.topicAncestors, map.topicAncestors);
  assert.deepEqual(collapsed.searchableTopics, map.searchableTopics);
});

test('v2 summary map preserves grapheme clusters and normalizes legacy mastery badges', () => {
  const glyph = 'e\u0301';
  const topic = glyph.repeat(100);
  const map = buildSummaryMapSvg({ topics: [{ topic, module: 'Core' }] });
  const group = map.svg.match(/<g\b[^>]*data-mm-topic="[^"]*"[^>]*>[\s\S]*?<\/g>/)[0];
  const labels = [...group.matchAll(/<text\b[^>]*font-size="12"[^>]*>([^<]*)<\/text>/g)].map(([, label]) => label);
  assert.deepEqual(labels, [glyph.repeat(38), `${glyph.repeat(37)}…`]);
  assert.ok(group.includes(`<title>${topic}</title>`));
  assert.match(group, />0\/5<\/text>/);
  assert.deepEqual(map.searchableTopics, [{ topic, path: ['Core'], level: 0 }]);
});

test('v2 writes reconcile prefixed paths against the outline while legacy states still load', () => {
  const legacy = '模块二：分布式系统（共识与复制）';
  const outline = [['分布式系统', '共识协议'], ['存储引擎']];
  assert.deepEqual(reconcilePathToOutline([legacy], '', outline), ['分布式系统']);
  assert.deepEqual(reconcilePathToOutline(`${legacy} > 共识协议`, '', outline), ['分布式系统', '共识协议']);
  assert.deepEqual(reconcilePathToOutline(null, legacy, outline), ['分布式系统']);
  assert.deepEqual(reconcilePathToOutline([], [legacy, '共识协议'], outline), ['分布式系统', '共识协议']);
  assert.deepEqual(reconcilePathToOutline([legacy], '', [[' ', ' 分布式系统 ']]), ['分布式系统']);
  assert.deepEqual(reconcilePathToOutline(['分布式系'], '', outline), ['分布式系统']);
  assert.deepEqual(reconcilePathToOutline(['模块三: 高并发调度机制'], '', outline), ['高并发调度机制']);
  assert.deepEqual(reconcilePathToOutline(['模块百、分布式系统（专题）'], '', []), ['分布式系统（专题）']);
  assert.deepEqual(reconcilePathToOutline(['分布式系统'], '', [...outline, ['分布式系统实践']]), ['分布式系统']);
  assert.deepEqual(reconcilePathToOutline(['分布式系'], '', [['分布式系统'], ['分布式系统史']]), ['分布式系']);

  const home = makeTmpHome();
  try {
    const slug = 'outline-test';
    const state = initSubject(home, { slug, outline });
    state.topics.push({ topic: '历史知识点', module: legacy, path: [legacy, '共识协议'], level: 1 });
    const stateFile = path.join(home, slug, 'state.json');
    const legacyPage = { id: 'pg_legacy', title: '旧课', kind: 'whiteboard', summary: '旧课正文' };
    const pagesDir = path.join(home, slug, 'pages');
    fs.mkdirSync(pagesDir, { recursive: true });
    fs.writeFileSync(path.join(pagesDir, `${legacyPage.id}.json`), `\uFEFF${JSON.stringify(legacyPage)}`);
    fs.writeFileSync(stateFile, JSON.stringify({ ...state, schemaVersion: 1, activePageId: legacyPage.id }));
    assert.equal(loadState(home, slug).topics[0].module, legacy);
    assert.deepEqual(getPage(home, slug, legacyPage.id), legacyPage);
    assert.equal(getFullWorkspaceSnapshot(home, slug).activePage.summary, legacyPage.summary);

    const updated = upsertTopic(home, slug, { topic: '历史知识点', level: 2 }).topic;
    assert.deepEqual(updated.path, ['分布式系统', '共识协议']);
    assert.equal(updated.module, '分布式系统');
    const added = upsertTopic(home, slug, { topic: '新知识点', level: 1, module: legacy }).topic;
    assert.deepEqual(added.path, ['分布式系统']);
    assert.equal(added.module, '分布式系统');
    upsertTopic(home, slug, { topic: '新知识点', level: 2, path: `${legacy} / 多数派选举` });
    const saved = loadState(home, slug).topics.find((t) => t.topic === '新知识点');
    assert.deepEqual(saved.path, ['分布式系统', '多数派选举']);
    assert.equal(saved.module, saved.path[0]);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('v2 submission lint reports exact wording, missing micro-checks, rhetorical prompts, and legacy prefixes', () => {
  const page = {
    kind: 'whiteboard',
    summary: '冷酷引力。供少涨。',
    whitebox: { premises: ['0人手'], derivation: '3人月' },
    svg: '<svg><text>铁笼</text></svg>',
    steps: [{ say: '像积木一样' }],
    microCheck: { prompt: '  ' },
  };
  const marginNote = { explanation: '拆笼', miniSvg: '<svg><text>货多跌</text></svg>', question: '现在顺了吗？' };
  const memoryUpdates = [
    { topic: '商品', path: [' 模块二：政治经济学（专题）'] },
    { topic: '货币', module: '模块2: 政治经济学' },
  ];
  const warnings = lintStudioSubmission({ profile: '零比喻', page, marginNote, memoryUpdates });
  assert.equal(warnings.length, 12);
  assert.ok(warnings.some((warning) => /page\.summary.*冷酷引力.*literal terms/.test(warning)));
  assert.ok(warnings.some((warning) => /page\.summary.*供少涨.*full sentences/.test(warning)));
  assert.ok(warnings.some((warning) => /page\.whitebox\.premises\[0\].*0人手/.test(warning)));
  assert.ok(warnings.some((warning) => /page\.whitebox\.derivation.*3人月/.test(warning)));
  assert.ok(warnings.some((warning) => /page\.svg.*铁笼/.test(warning)));
  assert.ok(warnings.some((warning) => /page\.steps\[0\]\.say.*像积木一样/.test(warning)));
  assert.ok(warnings.some((warning) => /marginNote\.explanation.*拆笼/.test(warning)));
  assert.ok(warnings.some((warning) => /marginNote\.miniSvg.*货多跌/.test(warning)));
  assert.ok(warnings.includes('Missing page.microCheck (30s micro-output check required for whiteboard lessons)'));
  assert.ok(warnings.includes('marginNote.question appears to be an AI-generated rhetorical prompt; leave empty unless user explicitly typed a question'));
  assert.ok(warnings.some((warning) => /memoryUpdates\[0\].*模块二：.*auto-cleaned/.test(warning)));
  assert.ok(warnings.some((warning) => /memoryUpdates\[1\].*模块2:.*auto-cleaned/.test(warning)));
  const [ignoredModule] = lintStudioSubmission({
    memoryUpdates: [{ topic: '商品', path: ['政治经济学'], module: '模块二：政治经济学' }],
  });
  assert.match(ignoredModule, /memoryUpdates\[0\]\.module.*ignored because path\[0\] takes precedence/);
  assert.deepEqual(lintStudioSubmission({ memoryUpdates: null }), []);
  assert.equal(lintStudioSubmission({ profile: '严禁使用各类比喻', page: { kind: 'reading', summary: '拍脑袋' } }).length, 1);
  assert.deepEqual(lintStudioSubmission({ page, isNewPage: false }), []);
  assert.deepEqual(lintStudioSubmission({
    profile: '零比喻',
    page: { kind: 'whiteboard', summary: '价值量由社会必要劳动时间决定。', microCheck: { prompt: '解释决定关系。' } },
    marginNote: { question: '社会必要劳动时间如何计算？' },
  }), []);
});

test('Orbit-style gentle forgetting curve does not reset mature cards back to 1 day on lapse', () => {
  const mature = { stabilityDays: 60, difficulty: 1.9, reps: 4, lapses: 0, streak: 4, lastReviewedAt: '2026-10-01' };
  const afterAgain = applyForgettingCurve(mature, 'again', '2026-12-04');
  assert.ok(afterAgain.stabilityDays >= 18 && afterAgain.stabilityDays < 60, `Expected gentle step-back, got ${afterAgain.stabilityDays}`);
  assert.equal(afterAgain.lapses, 1);

  const fresh = { stabilityDays: 1, difficulty: 2.0, reps: 0, lapses: 0, streak: 0, lastReviewedAt: '2026-12-03' };
  const freshAgain = applyForgettingCurve(fresh, 'again', '2026-12-04');
  assert.equal(freshAgain.stabilityDays, 1);
  assert.equal(freshAgain.nextReviewAt, '2026-12-05');
});

test('v1.5 roadmap hydration, prereqTerms, contrastTable, microCheck deferral & warmupPack', () => {
  const home = makeTmpHome();
  try {
    initSubject(home, {
      slug: 'demo',
      title: '演示学科',
      mode: 'theory',
      outline: [['模块一'], ['模块二']],
      today: '2026-12-04',
    });
    upsertTopic(home, 'demo', { topic: '商品二因素', level: 4, path: ['模块一', '基础'] }, '2026-12-04');
    upsertTopic(home, 'demo', { topic: '社会必要劳动时间', level: 1, path: ['模块一', '基础'], prerequisites: ['商品二因素'] }, '2026-12-04');

    const roadmap = savePage(
      home,
      'demo',
      {
        kind: 'roadmap',
        title: '学习阶梯：劳动价值论',
        roadmap: {
          goal: '理解价值规律如何起作用',
          intro: '先选你感到模糊的那一层开始',
          steps: [
            { index: 1, topic: '商品二因素', summary: '使用价值与价值的区别', whyNeeded: '最底层概念' },
            { index: 2, topic: '社会必要劳动时间', summary: '决定价值量的尺度', whyNeeded: '没有它就分不清个别耗时和平均耗时' },
          ],
        },
      },
      '2026-12-04'
    );

    const snap1 = getFullWorkspaceSnapshot(home, 'demo', '2026-12-04');
    assert.equal(snap1.activePage.id, roadmap.id);
    assert.equal(snap1.activePage.roadmap.steps[0].mastered, true);
    assert.equal(snap1.activePage.roadmap.steps[0].level, 4);
    assert.equal(snap1.activePage.roadmap.steps[1].mastered, false);

    const lesson = savePage(
      home,
      'demo',
      {
        kind: 'whiteboard',
        title: '社会必要劳动时间',
        topic: '社会必要劳动时间',
        prereqTerms: [{ term: '供求关系', brief: '市场上买家想要买的数量和卖家拿出来卖的数量之间的对比关系。' }],
        whitebox: {
          premises: ['前提一'],
          derivation: '第一步推导\\n第二步推导',
          counterExample: '常见误解反驳',
          source: 'Standard Textbook Ch. 1',
        },
        contrastTable: {
          title: '价值 vs 价格',
          columns: ['概念', '决定因素'],
          rows: [
            ['价值', '社会必要劳动时间'],
            ['价格', '围绕价值随供求波动'],
          ],
        },
        microCheck: {
          mode: 'explain',
          prompt: '请用 1-2 句话说明供求平衡时为什么手机依然比椅子贵。',
        },
      },
      '2026-12-04'
    );

    assert.equal(lesson.prereqTerms.length, 1);
    assert.equal(lesson.contrastTable.rows.length, 2);
    assert.equal(lesson.whitebox.derivation, '第一步推导\n第二步推导');
    assert.equal(lesson.microCheck.status, 'pending');

    // Deferring micro-check must mark pendingVerification WITHOUT raising topic level
    updatePageMicroCheck(home, 'demo', lesson.id, { status: 'deferred' }, '2026-12-04');
    let st = loadState(home, 'demo');
    let tp = st.topics.find((t) => t.topic === '社会必要劳动时间');
    assert.equal(tp.level, 1);
    assert.equal(tp.pendingVerification, true);

    // Passing micro-check clears pendingVerification
    updatePageMicroCheck(home, 'demo', lesson.id, { status: 'passed', learnerAnswer: '因为平均劳动时间不同' }, '2026-12-04');
    st = loadState(home, 'demo');
    tp = st.topics.find((t) => t.topic === '社会必要劳动时间');
    assert.equal(tp.pendingVerification, false);

    // Warmup pack caps at 3 cards, prioritizes related flashcards + urgent mistakes
    upsertFlashcard(home, 'demo', { topic: '商品二因素', front: 'Q1', back: 'A1' }, '2026-12-01');
    upsertFlashcard(home, 'demo', { topic: '无关概念', front: 'Q2', back: 'A2' }, '2026-12-01');
    upsertFlashcard(home, 'demo', { topic: '另一个概念', front: 'Q3', back: 'A3' }, '2026-12-01');
    addMistake(home, 'demo', { topic: '社会必要劳动时间', question: '错题Q', gap: '漏掉平均条件', fix: '按全行业正常平均算' }, '2026-12-01');

    const warmup = getWarmupPack(home, 'demo', { currentTopic: '社会必要劳动时间', maxCards: 3, today: '2026-12-04' });
    assert.equal(warmup.cards.length, 3);
    assert.equal(warmup.dailyGoal, 3);
    assert.equal(warmup.cards[0].topic, '商品二因素');
    assert.ok(warmup.cards.some((c) => c.kind === 'mistake'));
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('getWorkspaceRevision & MCP APP_ONLY tools immediately reflect new pages and margin notes', async () => {
  const home = makeTmpHome();
  try {
    const server = createOmniLearnServer({ home });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: 'test-client', version: '1.0.0' });
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);

    const p1 = await client.callTool({
      name: 'open_studio',
      arguments: {
        slug: 'sync-test',
        subjectInit: { title: '同步测试', mode: 'theory', outline: [['政治经济学', '商品'], ['政治经济学', '货币'], ['科学社会主义']] },
        page: { title: '第1课', topic: '第1课', kind: 'whiteboard', microCheck: { mode: 'explain', prompt: '一句话解释' } },
      },
    });
    assert.doesNotMatch(p1.content[0].text, /QUALITY-LINT/);
    const rev1 = (await client.callTool({ name: 'app_check_revision', arguments: { slug: 'sync-test' } })).structuredContent;
    assert.equal(rev1.activePageId, p1.structuredContent.activePageId);
    assert.equal(rev1.pageCount, 1);

    // Add margin note externally via open_studio -> revision & latestNoteId must change immediately
    await client.callTool({
      name: 'open_studio',
      arguments: {
        slug: 'sync-test',
        marginNote: {
          targetPageId: rev1.activePageId,
          anchorText: '第1课',
          term: '速解卡片',
          question: '',
          explanation: '平实大白话速解内容。',
        },
      },
    });
    const rev2 = (await client.callTool({ name: 'app_check_revision', arguments: { slug: 'sync-test' } })).structuredContent;
    assert.notEqual(rev2.revision, rev1.revision);
    assert.ok(rev2.latestNoteId.startsWith('mn_'));

    // Publish deep-dive page -> revision & activePageId must immediately advance
    fs.writeFileSync(path.join(home, 'sync-test', 'profile.md'), '零比喻', 'utf8');
    const p2 = await client.callTool({
      name: 'open_studio',
      arguments: {
        slug: 'sync-test',
        page: { title: '深挖页', topic: '深挖主题', parentPageId: rev1.activePageId, summary: '供少涨。' },
        memoryUpdates: [{ topic: '深挖主题', level: 1, path: ['模块二：政治经济学（专题）', '商品'] }],
      },
    });
    assert.ok(!p2.isError);
    assert.match(p2.content[0].text, /\[QUALITY-LINT WARNINGS\][\s\S]*page\.summary.*供少涨/);
    assert.match(p2.content[0].text, /Missing page\.microCheck/);
    assert.match(p2.content[0].text, /auto-cleaned.*Reuse "政治经济学"/);
    assert.equal(p2.structuredContent.pointerOnly, true);
    assert.equal(getPage(home, 'sync-test', p2.structuredContent.activePageId).kind, 'whiteboard');
    assert.deepEqual(loadState(home, 'sync-test').topics[0].path, ['政治经济学', '商品']);
    const rev3 = (await client.callTool({ name: 'app_check_revision', arguments: { slug: 'sync-test' } })).structuredContent;
    assert.notEqual(rev3.revision, rev2.revision);
    assert.equal(rev3.activePageId, p2.structuredContent.activePageId);
    assert.equal(rev3.pageCount, 2);

    // Defer microCheck via APP_ONLY tool
    const deferRes = await client.callTool({
      name: 'app_update_micro_check',
      arguments: { slug: 'sync-test', pageId: rev1.activePageId, status: 'deferred' },
    });
    assert.equal(deferRes.structuredContent.activePage.microCheck.status, 'deferred');

    // Verify get_study_context returns warmupDue and pendingVerifications cleanly
    const ctxRes = await client.callTool({ name: 'get_study_context', arguments: { slug: 'sync-test' } });
    assert.match(ctxRes.content[0].text, /Canonical outline .*\["政治经济学","科学社会主义"\]/);
    assert.ok(Array.isArray(ctxRes.structuredContent.warmupDue));
    assert.ok(Array.isArray(ctxRes.structuredContent.pendingVerifications));

    await client.close();
    await server.close();
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});
