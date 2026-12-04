import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { assertValidSlug, prefixSvgIds, sanitizeSvg } from '../sanitize.mjs';
import {
  addMarginNote,
  applyForgettingCurve,
  expandMarginNoteToPage,
  getFullWorkspaceSnapshot,
  initSubject,
  listModels,
  loadState,
  normalizeEscapedNewlines,
  saveDetailNote,
  savePage,
} from '../store.mjs';
import { buildSummaryMapSvg } from '../summary-map.mjs';
import { exportStudyGuide } from '../exporter.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PLUGIN_ROOT = path.resolve(HERE, '..', '..');
const SERVER_ENTRY = path.join(PLUGIN_ROOT, 'mcp-server', 'server.mjs');

function makeTmpHome() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'omni-learn-test-'));
}

test('sanitizeSvg strips dangerous/unknown tags while preserving data-step, data-say, and single/double-quoted IDs', () => {
  const dirty = `
    <svg viewBox="0 0 400 200" onload="alert(1)">
      <defs>
        <marker id="arr"><path d="M0 0 L6 3 L0 6 Z"/></marker>
        <marker id='arr2'><path d="M0 0 L6 3 L0 6 Z"/></marker>
      </defs>
      <script>alert('xss')</script>
      <foreignObject><div>evil</div></foreignObject>
      <customEvilTag data-x="1">bad</customEvilTag>
      <g data-step="1" data-say="1" onclick="evil()">
        <line x1="10" y1="10" x2="100" y2="10" marker-end="url(#arr)" marker-start="url('#arr2')" style="stroke:var(--ol-accent);background:url(https://evil.example/x)"/>
        <a href="javascript:alert(2)"><text x="20" y="40">Safe Label</text></a>
      </g>
    </svg>
  `;
  const clean = sanitizeSvg(dirty);
  assert.doesNotMatch(clean, /<script/i);
  assert.doesNotMatch(clean, /<foreignObject/i);
  assert.doesNotMatch(clean, /<customEvilTag/i);
  assert.doesNotMatch(clean, /\sonclick=/i);
  assert.doesNotMatch(clean, /\sonload=/i);
  assert.doesNotMatch(clean, /javascript:/i);
  assert.doesNotMatch(clean, /https:\/\/evil\.example/i);
  assert.match(clean, /data-step="1"/);
  assert.match(clean, /data-say="1"/);
  assert.match(clean, /Safe Label/);
  assert.match(clean, /url\(#arr\)/);

  const prefixed = prefixSvgIds(clean, 'left');
  assert.match(prefixed, /id="left_arr"/);
  assert.match(prefixed, /id="left_arr2"/);
  assert.match(prefixed, /url\(#left_arr\)/);
  assert.match(prefixed, /url\(#left_arr2\)/);
});

test('UTF-8 BOM state.json loads cleanly, corrupt JSON throws without overwriting, and C++/C# detail notes do not collide', () => {
  const home = makeTmpHome();
  try {
    initSubject(home, { slug: 'lang-sub', title: 'PL Theory', mode: 'tech', today: '2026-12-03' });
    const statePath = path.join(home, 'lang-sub', 'state.json');
    const raw = fs.readFileSync(statePath, 'utf8');
    // Prefix UTF-8 BOM
    fs.writeFileSync(statePath, `\uFEFF${raw}`, 'utf8');
    const bomLoaded = loadState(home, 'lang-sub');
    assert.equal(bomLoaded.title, 'PL Theory');

    // C++ vs C# detail notes must NOT overwrite each other
    const n1 = saveDetailNote(home, 'lang-sub', { topic: 'C++', essence: 'RAII and zero-cost abstractions' }, '2026-12-03');
    const n2 = saveDetailNote(home, 'lang-sub', { topic: 'C#', essence: 'CLR managed memory and LINQ' }, '2026-12-03');
    assert.notEqual(n1.relPath, n2.relPath, 'C++ and C# detail notes must get distinct filenames');
    assert.match(fs.readFileSync(n1.absPath, 'utf8'), /RAII/);
    assert.match(fs.readFileSync(n2.absPath, 'utf8'), /CLR/);
    // Updating C++ must reuse its existing noteFile
    const n1Again = saveDetailNote(home, 'lang-sub', { topic: 'C++', essence: 'RAII updated' }, '2026-12-03');
    assert.equal(n1Again.relPath, n1.relPath);

    // Corrupt JSON must THROW and NEVER silently overwrite existing state
    fs.writeFileSync(statePath, '{ broken json', 'utf8');
    assert.throws(() => loadState(home, 'lang-sub'), /Corrupt JSON/i);
    assert.throws(() => initSubject(home, { slug: 'lang-sub', title: 'Clobber Attempt' }), /Corrupt JSON/i);
    assert.equal(fs.readFileSync(statePath, 'utf8'), '{ broken json');
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('unbounded forgetting curve grows far beyond 14 days and multi-level 4-depth mindmap supports skeleton & collapse', () => {
  // 1. Unbounded memory curve test (must NOT cap at 14 days!)
  let card = { stabilityDays: 1, difficulty: 2.0, reps: 0, lapses: 0, streak: 0, createdAt: '2026-01-01', lastReviewedAt: '' };
  let curDate = '2026-01-02';
  const intervals = [];
  for (let i = 0; i < 6; i++) {
    card = { ...card, ...applyForgettingCurve(card, 'good', curDate) };
    intervals.push(Math.round(card.stabilityDays));
    curDate = card.nextReviewAt;
  }
  assert.ok(intervals[5] > 60, `After 6 successful recalls stability must exceed 60 days (no 14d cap), got ${JSON.stringify(intervals)}`);
  for (let i = 1; i < intervals.length; i++) {
    assert.ok(intervals[i] > intervals[i - 1], `Intervals must strictly increase: ${JSON.stringify(intervals)}`);
  }
  // Forgetting after 6 recalls retains partial stability (>1d) and increases difficulty
  const lapsed = applyForgettingCurve(card, 'again', curDate);
  assert.equal(lapsed.streak, 0);
  assert.equal(lapsed.lapses, 1);
  assert.ok(lapsed.difficulty > card.difficulty);

  // 2. Multi-level 4-depth XMind tree + skeleton outline + collapse
  const mockState = {
    slug: 'distributed-systems',
    title: 'Systems Fundamentals',
    outline: [['Network Protocols'], ['Distributed Systems'], ['Operating Systems']],
    topics: [
      {
        module: 'Distributed Systems',
        path: ['Distributed Systems', 'Consensus', 'Raft'],
        topic: 'Leader Election',
        level: 3,
        nextReviewAt: '2026-12-10',
      },
    ],
    mistakes: [],
  };
  const fullMap = buildSummaryMapSvg(mockState, { scope: 'all', today: '2026-12-03' });
  assert.match(fullMap.svg, /Distributed Systems/);
  assert.match(fullMap.svg, /Consensus/);
  assert.match(fullMap.svg, /Raft/);
  assert.match(fullMap.svg, /Leader Election/);
  assert.match(fullMap.svg, /Operating Systems/);
  assert.match(fullMap.svg, /待开启/);
  assert.match(fullMap.svg, /data-mm-toggle=/);

  const collapsedMap = buildSummaryMapSvg(mockState, {
    scope: 'all',
    today: '2026-12-03',
    collapsedIds: ['br_Distributed Systems'],
  });
  assert.doesNotMatch(collapsedMap.svg, /Leader Election/);
});

test('path traversal slugs are rejected', () => {
  assert.throws(() => assertValidSlug('../evil'));
  assert.throws(() => assertValidSlug('a/b'));
  assert.throws(() => assertValidSlug('UPPER'));
  assert.equal(assertValidSlug('demo_subject-1'), 'demo_subject-1');
});

test('backward-compatible with schemaVersion 1 state.json and isolates demo mistakes', () => {
  const home = makeTmpHome();
  try {
    const dir = path.join(home, 'demo-sub');
    fs.mkdirSync(path.join(dir, 'notes'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'profile.md'), '# Demo Profile\nStrict whitebox mode.\n', 'utf8');
    fs.writeFileSync(
      path.join(dir, 'state.json'),
      JSON.stringify(
        {
          schemaVersion: 1,
          slug: 'demo-sub',
          title: 'Demo Systems',
          mode: 'tech',
          goal: 'Master internals',
          deadline: '',
          sources: [],
          createdAt: '2026-12-01',
          updatedAt: '2026-12-02',
          topics: [
            {
              module: 'Core',
              topic: 'TCP Handshake',
              level: 3,
              reviewCount: 2,
              lastReviewedAt: '2026-12-02',
              nextReviewAt: '2026-12-05',
              notes: 'SYN/SYN-ACK/ACK state transitions',
              source: 'RFC 9293',
              noteFile: 'notes/tcp.md',
            },
          ],
          mistakes: [
            {
              id: 'M001',
              topic: 'TCP Handshake',
              kind: 'derivation',
              gap: 'Confused TIME_WAIT with CLOSE_WAIT',
              fix: 'Active closer enters TIME_WAIT for 2MSL.',
              source: 'RFC 9293',
              status: 'open',
              createdAt: '2026-12-02',
              nextReviewAt: '2026-12-03',
              resolvedAt: '',
              resolutionNote: '',
            },
          ],
          logs: [{ date: '2026-12-02', summary: 'Seeded legacy state.' }],
        },
        null,
        2
      ),
      'utf8'
    );
    fs.writeFileSync(path.join(dir, 'notes', 'tcp.md'), '# 细节卡片：TCP Handshake\n\n## 一句话本质\n3-way sync.\n', 'utf8');

    const loaded = loadState(home, 'demo-sub');
    assert.equal(loaded.topics.length, 1);
    assert.equal(loaded.topics[0].noteFile, 'notes/tcp.md');
    assert.equal(loaded.mistakes[0].id, 'M001');

    const page = savePage(home, 'demo-sub', {
      title: 'TCP State Machine',
      kind: 'whiteboard',
      stack: [{ topic: 'TCP Handshake', level: '主线' }],
      whitebox: {
        derivation: 'Step 1\\nStep 2 with code `\\n` kept intact.',
      },
      svg: '<svg viewBox="0 0 600 260"><g data-step="1"><rect x="10" y="10" width="120" height="40"/></g></svg>',
    });
    assert.equal(page.whitebox.derivation, 'Step 1\nStep 2 with code `\\n` kept intact.');
    assert.equal(normalizeEscapedNewlines('A\\nB'), 'A\nB');
    // Auto-collected into models gallery without any manual bookmark click!
    const autoModels = listModels(home, 'demo-sub');
    assert.ok(autoModels.some((m) => m.sourcePageId === page.id), 'Whiteboard SVG must auto-collect into review gallery');
    const { note } = addMarginNote(home, 'demo-sub', page.id, {
      anchorText: '2MSL',
      term: '2MSL',
      explanation: 'Maximum Segment Lifetime x 2 prevents stale packets.',
      prereqs: ['Sequence Number Wrap'],
    });
    const expanded = expandMarginNoteToPage(home, 'demo-sub', page.id, note.id);
    assert.equal(expanded.page.parentPageId, page.id);
    assert.equal(expanded.page.stack.length, 2);

    const summaryAll = buildSummaryMapSvg(loadState(home, 'demo-sub'), { scope: 'all', today: '2026-12-03' });
    assert.match(summaryAll.svg, /<svg /);
    assert.match(summaryAll.svg, /TCP Handshake/);

    // Overdue topic (nextReviewAt < today) must appear in scope='today' summary map
    const summaryOverdue = buildSummaryMapSvg(loadState(home, 'demo-sub'), { scope: 'today', today: '2026-12-10' });
    assert.match(summaryOverdue.svg, /TCP Handshake/);
    assert.match(summaryOverdue.svg, /共 1 \/ 1 个知识点/);

    const expCompact = exportStudyGuide(home, 'demo-sub', { layout: 'compact', today: '2026-12-03' });
    const expSpacious = exportStudyGuide(home, 'demo-sub', { layout: 'spacious', today: '2026-12-03' });
    assert.ok(fs.existsSync(expCompact.filePath));
    assert.ok(fs.existsSync(expSpacious.filePath));
    assert.match(expCompact.html, /精简速查讲义/);
    assert.match(expSpacious.html, /完整图解/);
    for (const cssVar of ['--ol-accent-bg', '--ol-danger-bg', '--ol-warning-bg', '--ol-success-bg', '--ol-surface-2', '--ol-border-subtle']) {
      assert.ok(expSpacious.html.includes(cssVar), `Spacious export must define print CSS var ${cssVar}`);
    }

    const snap = getFullWorkspaceSnapshot(home, 'demo-sub', '2026-12-03');
    assert.equal(snap.hasProfile, true);
    assert.equal(snap.pages.length, 2);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('full MCP stdio protocol end-to-end: unified open_studio (<15KB pointer), pre-validation, isDemo guard, pagination, and APP_ONLY tools', async () => {
  const home = makeTmpHome();
  const sampleDoc = path.join(home, 'sample-paper.md');
  const filler = 'Invariant proof body text explaining consensus safety guarantees. '.repeat(350); // ~23k chars
  fs.writeFileSync(
    sampleDoc,
    `# Chapter 1: Core Mechanism\nFirst body sentence right under heading.\n\n## Section 1.1\n\n${filler}\n\n## Deep Tail Section\n\nTAIL_MARKER_25K_REACHED: formal proof step at end of long document.\n`,
    'utf8'
  );

  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [SERVER_ENTRY],
    env: { ...process.env, OMNI_LEARN_HOME: home },
  });
  const client = new Client({ name: 'omni-learn-test-client', version: '1.1.0' }, { capabilities: {} });

  try {
    await client.connect(transport);

    // 1. Check UI Resource
    const resList = await client.listResources();
    const uiRes = resList.resources.find((r) => r.uri === 'ui://omni-learn/app.html');
    assert.ok(uiRes, 'ui://omni-learn/app.html resource must exist');
    assert.equal(uiRes.mimeType, 'text/html;profile=mcp-app');

    const readRes = await client.readResource({ uri: 'ui://omni-learn/app.html' });
    const html = readRes.contents[0].text;
    assert.ok(html.length > 5000 && html.length < 10 * 1024 * 1024, 'bundled UI must be non-empty and under 10 MiB');
    assert.doesNotMatch(html, /<script[^>]+src=["']https?:/i, 'no external script CDN allowed under strict CSP');
    assert.doesNotMatch(html, /<link[^>]+href=["']https?:/i, 'no external stylesheet CDN allowed under strict CSP');

    // 2. Check Tool metadata & unified aux_pane open_studio (no separate publish_turn)
    const toolList = await client.listTools();
    const byName = new Map(toolList.tools.map((t) => [t.name, t]));
    assert.ok(byName.has('get_study_context'));
    assert.ok(byName.has('open_studio'));
    assert.ok(byName.has('load_source_doc'));
    assert.equal(byName.has('publish_turn'), false, 'publish_turn must be unified into open_studio');
    assert.deepEqual(byName.get('app_list_models')?._meta?.ui?.visibility, ['app']);

    const openMeta = byName.get('open_studio')._meta;
    assert.equal(openMeta?.ui?.resourceUri, 'ui://omni-learn/app.html');
    const eps = openMeta?.['com.google.antigravity/ui']?.entrypoints || [];
    assert.deepEqual(
      eps.map((e) => e.type).sort(),
      ['aux_pane', 'global']
    );

    const appOnlyTool = byName.get('app_get_workspace');
    assert.deepEqual(appOnlyTool?._meta?.ui?.visibility, ['app']);

    // 3. Entrypoint launch with empty {}
    const emptyOpen = await client.callTool({ name: 'open_studio', arguments: {} });
    assert.equal(emptyOpen.structuredContent.activeSlug, '');
    assert.equal(emptyOpen.structuredContent.pointerOnly, true);

    // 4. Atomic unified open_studio creates subject + whiteboard + topic + detailNote + mistakes
    const pub = await client.callTool({
      name: 'open_studio',
      arguments: {
        slug: 'algo-demo',
        subjectInit: { title: 'Algorithm Internals', mode: 'tech', goal: 'Whitebox mastery' },
        page: {
          title: 'Binary Search Invariants',
          topic: 'Binary Search Invariants',
          kind: 'whiteboard',
          stack: [{ topic: 'Binary Search Invariants', level: '主线' }],
          summary: 'Loop invariant guarantees convergence without infinite loops.',
          whitebox: {
            premises: ['Monotonic predicate f(x)'],
            derivation: 'Maintain f(lo)=false and f(hi)=true; mid shrinks interval strictly.',
            counterExample: 'Using mid = (lo+hi)/2 with lo=mid causes infinite loop when hi=lo+1.',
            source: 'CLRS Ch.2',
          },
          svg: '<svg viewBox="0 0 700 280"><g data-step="1"><rect x="20" y="40" width="200" height="60"/></g><g data-say="1"><text x="20" y="130">Step 1 invariant</text></g></svg>',
          steps: [{ say: 'Step 1 invariant' }],
          blackboxTerms: [{ term: 'Loop Invariant', brief: 'Holds before and after every iteration' }],
          nextRecommendation: { kind: 'retell', label: '🎤 30秒复述双图', prompt: '' },
        },
        memoryUpdates: [
          {
            topic: 'Binary Search Invariants',
            level: 2,
            module: 'Search',
            notes: 'Half-open [lo, hi) avoids off-by-one.',
            path: ['Algorithms', 'Searching'],
            prerequisites: ['Monotonic Predicate'],
            evidenceNote: 'Completed whiteboard step 1',
          },
          {
            topic: 'Monotonic Predicate',
            level: 0,
            module: 'Search',
            path: ['Algorithms', 'Searching'],
            notes: 'Missing prereq',
          },
        ],
        flashcards: [
          {
            topic: 'Binary Search Invariants',
            front: 'Why does half-open [lo, hi) avoid infinite loops in binary search?',
            back: 'Because mid = floor((lo+hi)/2) strictly shrinks hi-lo on every branch.',
          },
        ],
        detailNote: {
          topic: 'Binary Search Invariants',
          noteSlug: 'binary-search',
          essence: 'Shrink search space by preserving boundary invariants.',
          definition: 'f(lo)=0, f(hi)=1, stop when hi-lo==1',
          derivation: 'Each iteration strictly halves hi-lo.',
          boundary: 'Fails if array is unsorted or non-monotonic.',
        },
        mistakes: [
          {
            topic: 'Binary Search Invariants',
            kind: 'boundary',
            gap: 'Off-by-one infinite loop on 2-element interval',
            fix: 'Check rounding direction against update branch.',
          },
          {
            topic: 'Binary Search Invariants',
            kind: 'concept',
            gap: 'Simulated demo error',
            fix: 'Should not appear in real 02-mistakes.md',
            isDemo: true,
          },
        ],
        today: '2026-12-03',
      },
    });
    assert.equal(pub.structuredContent.pointerOnly, true);
    const wbPageId = pub.structuredContent.activePageId;
    assert.ok(wbPageId);
    assert.ok(Buffer.byteLength(JSON.stringify(pub), 'utf8') < 15 * 1024, 'open_studio response must stay under 15 KB');

    const wsAfterPub = await client.callTool({ name: 'app_get_workspace', arguments: { slug: 'algo-demo' } });
    assert.equal(wsAfterPub.structuredContent.subject.topics.length, 2);

    // 4b. Pre-validation rejects bad payload with ZERO half-turn disk writes
    const pageCountBeforeBad = wsAfterPub.structuredContent.pages.length;
    const badRes = await client.callTool({
      name: 'open_studio',
      arguments: {
        slug: 'algo-demo',
        page: { title: 'Should Never Persist', kind: 'whiteboard' },
        detailNote: { topic: 'Bad', noteSlug: '../escape', essence: 'nope' },
      },
    });
    assert.equal(badRes.isError, true, 'Invalid detailNote.noteSlug must fail pre-validation');
    const wsAfterBad = await client.callTool({ name: 'app_get_workspace', arguments: { slug: 'algo-demo' } });
    assert.equal(wsAfterBad.structuredContent.pages.length, pageCountBeforeBad, 'Pre-validation must prevent half-turn page write');

    // Verify demo mistake is NOT written to real 02-mistakes.md
    const mistakesMd = fs.readFileSync(path.join(home, 'algo-demo', '02-mistakes.md'), 'utf8');
    assert.match(mistakesMd, /Off-by-one/);
    assert.doesNotMatch(mistakesMd, /Simulated demo error/);

    // 4c. Quiz page with isDemo item -> server auto-enforces isDemo via quizPageId + quizItemIndex
    const quizPub = await client.callTool({
      name: 'open_studio',
      arguments: {
        slug: 'algo-demo',
        page: {
          title: 'Demo Quiz',
          kind: 'quiz',
          quiz: {
            mode: 'variant_ladder',
            items: [{ tier: 'example', prompt: 'Demo Q', hint: 'Demo hint', isDemo: true }],
          },
        },
        today: '2026-12-03',
      },
    });
    const quizPageId = quizPub.structuredContent.activePageId;
    await client.callTool({
      name: 'open_studio',
      arguments: {
        slug: 'algo-demo',
        mistakes: [
          {
            topic: 'Binary Search Invariants',
            kind: 'concept',
            gap: 'Auto-detected demo quiz gap',
            fix: 'Should stay filtered even when caller omits isDemo',
            quizPageId,
            quizItemIndex: 0,
          },
        ],
        today: '2026-12-03',
      },
    });
    const mistakesMd2 = fs.readFileSync(path.join(home, 'algo-demo', '02-mistakes.md'), 'utf8');
    assert.doesNotMatch(mistakesMd2, /Auto-detected demo quiz gap/);

    // 5. Attach margin note with blockId + occurrence & expand via APP_ONLY tool
    const marginRes = await client.callTool({
      name: 'open_studio',
      arguments: {
        slug: 'algo-demo',
        marginNote: {
          targetPageId: wbPageId,
          anchorText: 'Monotonic predicate',
          anchorBlockId: 'wb-premise-0',
          anchorOccurrence: 0,
          term: 'Monotonic Predicate',
          explanation: 'A boolean property that flips from false to true at most once.',
          prereqs: ['Total Order'],
        },
        today: '2026-12-03',
      },
    });
    const noteId = marginRes.structuredContent.focusNoteId;
    assert.ok(noteId);

    const expandRes = await client.callTool({
      name: 'app_expand_note_to_page',
      arguments: { slug: 'algo-demo', pageId: wbPageId, noteId },
    });
    assert.equal(expandRes.structuredContent.activePage.parentPageId, wbPageId);
    assert.equal(expandRes.structuredContent.activePage.stack[0].pageId, wbPageId);

    // 6. Retell diff + 50 saved mental models -> open_studio payload STILL < 15 KB!
    const retellRes = await client.callTool({
      name: 'open_studio',
      arguments: {
        slug: 'algo-demo',
        page: {
          title: 'Retell: Binary Search',
          kind: 'retell_diff',
          retell: {
            learnerText: 'Just cut array in half until equal.',
            verdict: 'Missed boundary invariant and termination guarantee.',
            learnerSvg: '<svg viewBox="0 0 400 200"><rect x="10" y="10" width="120" height="40" stroke="var(--ol-danger)"/></svg>',
            correctedSvg: '<svg viewBox="0 0 400 200"><rect x="10" y="10" width="120" height="40" stroke="var(--ol-success)"/></svg>',
            modelName: 'Binary Search Invariant Model',
            gaps: ['Termination condition'],
          },
        },
        today: '2026-12-03',
      },
    });
    const retellPageId = retellRes.structuredContent.activePageId;

    const bigSvg = `<svg viewBox="0 0 400 200"><rect x="10" y="10" width="120" height="40"/><text x="20" y="30">${'M'.repeat(2400)}</text></svg>`;
    for (let i = 0; i < 50; i++) {
      await client.callTool({
        name: 'app_save_mental_model',
        arguments: {
          slug: 'algo-demo',
          title: `Model ${i + 1}`,
          svg: bigSvg,
          ...(i === 0 ? { sourcePageId: retellPageId } : {}),
        },
      });
    }
    const slimCheck = await client.callTool({ name: 'open_studio', arguments: { slug: 'algo-demo' } });
    const slimBytes = Buffer.byteLength(JSON.stringify(slimCheck), 'utf8');
    assert.ok(slimBytes < 15 * 1024, `open_studio must stay <15KB even with 50 models, got ${slimBytes}`);

    const modelsList = await client.callTool({ name: 'app_list_models', arguments: {} });
    assert.ok(modelsList.structuredContent.models.length >= 50, `Expected >=50 models, got ${modelsList.structuredContent.models.length}`);

    // 7. Manual Memory Graph calibration, Flashcard review, Summary Map, Export, and full-doc paginated load_source_doc
    const auditRes = await client.callTool({
      name: 'app_update_topic_level',
      arguments: { slug: 'algo-demo', topic: 'Monotonic Predicate', level: 3 },
    });
    const updatedTopic = auditRes.structuredContent.subject.topics.find((t) => t.topic === 'Monotonic Predicate');
    assert.equal(updatedTopic.level, 3);

    const revCardRes = await client.callTool({
      name: 'app_review_flashcard',
      arguments: { slug: 'algo-demo', cardId: 'F001', outcome: 'good' },
    });
    assert.equal(revCardRes.structuredContent.subject.flashcards[0].reps, 1);
    assert.equal(revCardRes.structuredContent.subject.flashcards[0].stabilityDays, 2);

    const flashRes = await client.callTool({
      name: 'app_review_mistake',
      arguments: { slug: 'algo-demo', mistakeId: 'M001', outcome: 'resolved' },
    });
    assert.equal(flashRes.structuredContent.subject.mistakes.find((m) => m.id === 'M001').status, 'resolved');

    const mapRes = await client.callTool({
      name: 'app_get_summary_map',
      arguments: { slug: 'algo-demo', scope: 'all' },
    });
    assert.match(mapRes.structuredContent.svg, /<svg /);

    const expRes = await client.callTool({
      name: 'app_export_guide',
      arguments: { slug: 'algo-demo', layout: 'compact' },
    });
    assert.ok(fs.existsSync(expRes.structuredContent.filePath));

    // Paginate past 20k chars and verify heading/body split on first chunk
    const docHead = await client.callTool({
      name: 'load_source_doc',
      arguments: { targetPath: sampleDoc, chunkOffset: 0, chunkSize: 1200 },
    });
    const ch1Block = docHead.structuredContent.blocks.find((b) => b.heading === 'Chapter 1: Core Mechanism');
    assert.ok(ch1Block, 'Heading block must be split cleanly from body');
    assert.match(ch1Block.text, /First body sentence right under heading/);
    assert.equal(docHead.structuredContent.hasMore, true);

    const docTail = await client.callTool({
      name: 'load_source_doc',
      arguments: { targetPath: sampleDoc, chunkOffset: 20000, chunkSize: 8000 },
    });
    assert.match(docTail.structuredContent.text, /TAIL_MARKER_25K_REACHED/);

    // 8. Context check returns full textual context for the model (traceStack, recent pages, mastered, notes)
    const ctxRes = await client.callTool({
      name: 'get_study_context',
      arguments: { slug: 'algo-demo', today: '2026-12-03' },
    });
    assert.equal(ctxRes.structuredContent.activeSlug, 'algo-demo');
    assert.equal(ctxRes.structuredContent.detailNotesIndex.length, 1);
    const ctxText = ctxRes.content[0].text;
    assert.match(ctxText, /Monotonic Predicate/);
    assert.match(ctxText, /Binary Search Invariants/);
    assert.match(ctxText, /notes\/binary-search\.md/);
    assert.match(ctxText, /Recent pages:/i);
  } finally {
    await client.close();
    fs.rmSync(home, { recursive: true, force: true });
  }
});
