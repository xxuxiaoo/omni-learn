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
  getWarmupPack,
  getWorkspaceRevision,
  initSubject,
  loadState,
  savePage,
  updatePageMicroCheck,
  upsertFlashcard,
  upsertTopic,
} from '../store.mjs';
import { createOmniLearnServer } from '../server.mjs';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';

function makeTmpHome() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'omni-learn-v15-'));
}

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
    upsertTopic(home, 'demo', { topic: '随机事件', level: 4, path: ['模块一', '基础'] }, '2026-12-04');
    upsertTopic(home, 'demo', { topic: '条件概率', level: 1, path: ['模块一', '基础'], prerequisites: ['随机事件'] }, '2026-12-04');

    const roadmap = savePage(
      home,
      'demo',
      {
        kind: 'roadmap',
        title: '学习阶梯：条件概率',
        roadmap: {
          goal: '理解已知事件怎样影响概率计算',
          intro: '先选你感到模糊的那一层开始',
          steps: [
            { index: 1, topic: '随机事件', summary: '由若干可能结果构成的集合', whyNeeded: '最底层概念' },
            { index: 2, topic: '条件概率', summary: '已知某一事件发生时的概率', whyNeeded: '区分已知条件前后的概率' },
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
        title: '条件概率',
        topic: '条件概率',
        prereqTerms: [{ term: '样本空间', brief: '一次随机试验的全部可能结果组成的集合。' }],
        whitebox: {
          premises: ['前提一'],
          derivation: '第一步推导\\n第二步推导',
          counterExample: '常见误解反驳',
          source: '概率论教材：条件概率',
        },
        contrastTable: {
          title: '无条件概率 vs 条件概率',
          columns: ['概念', '计算范围'],
          rows: [
            ['无条件概率', '整个样本空间'],
            ['条件概率', '已知发生的事件内'],
          ],
        },
        microCheck: {
          mode: 'explain',
          prompt: '请用 1-2 句话说明已知一次掷骰结果为偶数后，掷出 6 的概率为什么会变化。',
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
    let tp = st.topics.find((t) => t.topic === '条件概率');
    assert.equal(tp.level, 1);
    assert.equal(tp.pendingVerification, true);

    // Passing micro-check clears pendingVerification
    updatePageMicroCheck(home, 'demo', lesson.id, { status: 'passed', learnerAnswer: '因为在等可能的偶数结果中只剩 2、4、6' }, '2026-12-04');
    st = loadState(home, 'demo');
    tp = st.topics.find((t) => t.topic === '条件概率');
    assert.equal(tp.pendingVerification, false);

    // Warmup pack caps at 3 cards, prioritizes related flashcards + urgent mistakes
    upsertFlashcard(home, 'demo', { topic: '随机事件', front: 'Q1', back: 'A1' }, '2026-12-01');
    upsertFlashcard(home, 'demo', { topic: '无关概念', front: 'Q2', back: 'A2' }, '2026-12-01');
    upsertFlashcard(home, 'demo', { topic: '另一个概念', front: 'Q3', back: 'A3' }, '2026-12-01');
    addMistake(home, 'demo', { topic: '条件概率', question: '错题Q', gap: '漏掉条件事件', fix: '仅在已知事件内计算概率' }, '2026-12-01');

    const warmup = getWarmupPack(home, 'demo', { currentTopic: '条件概率', maxCards: 3, today: '2026-12-04' });
    assert.equal(warmup.cards.length, 3);
    assert.equal(warmup.dailyGoal, 3);
    assert.equal(warmup.cards[0].topic, '随机事件');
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
        subjectInit: { title: '同步测试', mode: 'theory' },
        page: { title: '第1课', topic: '第1课', kind: 'whiteboard', microCheck: { mode: 'explain', prompt: '一句话解释' } },
      },
    });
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
    const p2 = await client.callTool({
      name: 'open_studio',
      arguments: {
        slug: 'sync-test',
        page: { title: '深挖页', topic: '深挖主题', kind: 'whiteboard', parentPageId: rev1.activePageId },
      },
    });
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
    assert.ok(Array.isArray(ctxRes.structuredContent.warmupDue));
    assert.ok(Array.isArray(ctxRes.structuredContent.pendingVerifications));

    await client.close();
    await server.close();
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});
