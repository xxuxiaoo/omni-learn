import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { assertValidSlug, sanitizeSvg } from '../sanitize.mjs';
import {
  applyForgettingCurve, calibrateConcept, commitStudioTransaction, computeConceptStatus, getPage, getUnifiedReviewQueue,
  getWarmupPack, listPages, loadState, projectUnifiedReviewQueue, refreshSubjectMarkdown, resetSubjectForV3FreshStart, resolveConceptId, reviewItem, reviewMistake,
} from '../store.mjs';
import { exportStudyGuide } from '../exporter.mjs';

const today = '2026-12-04';
const slug = 'learning';
const edition = (home, tx) => commitStudioTransaction(home, slug, { today, ...tx });
function fixture(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'omni-v3-test-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  return home;
}
function graph() {
  return { draftId: 'graph', title: 'Goal', rootConceptId: 'root', commit: true,
    subQuestions: [{ id: 'q1', question: 'Why?' }, { id: 'q2', question: 'Under which conditions?' }],
    nodes: [
      { conceptId: 'root', name: 'Goal', role: 'root' },
      { conceptId: 'mid', name: 'Mechanism', role: 'intermediate', subQuestions: ['q1'] },
      { conceptId: 'second', name: 'Condition', role: 'intermediate', subQuestions: ['q2'] },
      { conceptId: 'base', name: 'Atomic premise', role: 'foundation', foundationReason: 'Directly assessable operation' },
    ], edges: [
      { id: 'rootmid', dependentId: 'root', prerequisiteId: 'mid', reason: 'Goal relies on the mechanism' },
      { id: 'rootsecond', dependentId: 'root', prerequisiteId: 'second', reason: 'Goal depends on conditions' },
      { id: 'midbase', dependentId: 'mid', prerequisiteId: 'base', reason: 'Mechanism uses the operation' },
      { id: 'secondbase', dependentId: 'second', prerequisiteId: 'base', reason: 'Condition uses the operation' },
    ] };
}
const lesson = (id, conceptId) => ({ id, conceptIds: [conceptId], title: 'Lesson ' + id, kind: 'whiteboard',
  whitebox: { premises: ['A known rule'], derivation: 'Derivation using a missing rule' }, microCheck: { prompt: 'Explain the rule.' },
  svg: '<svg viewBox="0 0 100 100"><text id="label" x="1" y="20">Diagram</text></svg>' });
const read = (home) => loadState(home, slug, today);
const dir = (home) => path.join(home, slug);
const snapshot = (home) => Object.fromEntries(fs.readdirSync(home, { recursive: true, withFileTypes: true }).filter((entry) => entry.isFile())
  .map((entry) => { const file = path.join(entry.parentPath ?? entry.path, entry.name); return [path.relative(home, file), fs.readFileSync(file).toString('base64')]; }));

test('staged graph, previous assessment, new page, margin note and cards commit at one revision with idempotent replay', (t) => {
  const home = fixture(t);
  const draft = graph();
  const batch = edition(home, { subjectInit: { title: 'Subject' }, graphDraft: { ...draft, commit: false, nodes: draft.nodes.slice(0, 2), edges: draft.edges.slice(0, 1) } });
  assert.equal(batch.revision, 1);
  assert.equal(read(home).activeGraphId, '');
  edition(home, { graphDraft: { ...draft, nodes: draft.nodes.slice(2), edges: draft.edges.slice(1) }, page: lesson('old', 'base') });
  const tx = { operationId: 'turn-3', expectedRevision: 2,
    previousMicroCheckUpdate: { pageId: 'old', status: 'passed', learnerAnswer: 'Rule reconstructed', attemptId: 'check-old' },
    page: { ...lesson('new', 'mid'), parentPageId: 'old' },
    marginNote: { targetPageId: 'new', term: 'Base', explanation: 'Use the verified operation', conceptId: 'base' },
    detailNote: { conceptId: 'mid', essence: 'Core', definition: 'Definition', derivation: 'Reason', boundary: 'Limits' },
    flashcards: [{ id: 'F004', conceptIds: ['mid'], front: 'What?', back: 'This.' }],
  };
  const result = edition(home, tx);
  const after = snapshot(home);
  assert.deepEqual(edition(home, tx), result);
  assert.deepEqual(snapshot(home), after);
  const state = read(home);
  assert.equal(state.revision, 3);
  assert.equal(state.activePageId, 'new');
  assert.equal(state.pageIndex.old.pageRevision, 3);
  assert.equal(state.pageIndex.new.pageRevision, 3);
  assert.equal(getPage(home, slug, 'old').microCheck.status, 'passed');
  assert.equal(getPage(home, slug, 'new').marginNotes[0].conceptId, 'base');
  assert.equal(state.learningRecords.base.mastery.verifiedLevel, 3);
  assert.equal(state.learningRecords.base.memory.reps, 1);
  assert.equal(computeConceptStatus('base', state, today).status, 'solid');
  assert.equal(computeConceptStatus('mid', state, '2026-12-08').status, 'unlearned');
  assert.equal(Object.getOwnPropertyDescriptor(JSON.parse(fs.readFileSync(path.join(dir(home), 'state.json'))), 'topics'), undefined);
});

test('preflight, conflicts and failed puts leave no content or state changes, while derived Markdown is retryable', (t) => {
  const home = fixture(t);
  assert.throws(() => edition(home, { subjectInit: {}, graphDraft: { ...graph(), edges: [] } }), /Unreachable|foundationReason/);
  assert.deepEqual(fs.readdirSync(home), []);
  edition(home, { subjectInit: {}, graphDraft: graph() });
  const before = snapshot(home);
  assert.throws(() => edition(home, { page: lesson('new', 'mid'), detailNote: { conceptId: 'mid', essence: 'Missing fields' } }), /Detail note/);
  assert.throws(() => edition(home, { expectedRevision: 0, page: lesson('new', 'mid') }), /Revision conflict/);
  assert.deepEqual(snapshot(home), before);
  fs.writeFileSync(path.join(dir(home), 'notes'), 'force a file preparation error');
  const blockedFiles = snapshot(home);
  assert.throws(() => edition(home, { page: lesson('new', 'mid'),
    detailNote: { conceptId: 'mid', essence: 'a', definition: 'b', derivation: 'c', boundary: 'd' } }), /ENOTDIR|ENOENT|EEXIST/);
  assert.deepEqual(snapshot(home), blockedFiles);
  assert.equal(fs.existsSync(path.join(dir(home), 'pages')), false);
  const stateName = path.join(dir(home), 'state.json');
  const rename = fs.renameSync;
  fs.renameSync = (source, target) => {
    if (target === stateName) throw Object.assign(new Error('Injected atomic rename failure'), { code: 'EIO' });
    return rename(source, target);
  };
  try { assert.throws(() => edition(home, { page: lesson('new', 'mid') }), /Injected atomic/); }
  finally { fs.renameSync = rename; }
  assert.deepEqual(snapshot(home), blockedFiles);
  fs.unlinkSync(path.join(dir(home), 'plan.md'));
  fs.mkdirSync(path.join(dir(home), 'plan.md'));
  assert.equal(edition(home, { page: lesson('new', 'mid') }).revision, 2);
  assert.ok(getPage(home, slug, 'new'));
  fs.rmdirSync(path.join(dir(home), 'plan.md'));
  assert.deepEqual(refreshSubjectMarkdown(home, slug, { today }), []);
  assert.match(fs.readFileSync(path.join(dir(home), 'plan.md'), 'utf8'), /2/);
});

test('independent writers serialize one revision and retry the winning operation id', async (t) => {
  const home = fixture(t);
  edition(home, { subjectInit: {}, graphDraft: graph() });
  const run = (operationId) => new Promise((resolve, reject) => {
    const script = `import {commitStudioTransaction} from ${JSON.stringify(new URL('../store.mjs', import.meta.url).href)};
      const [home, slug, operationId, today] = process.argv.slice(1);
      try { console.log(JSON.stringify(commitStudioTransaction(home, slug, {operationId, today, expectedRevision:1, subjectInit:{goal:operationId}}))); }
      catch (error) { console.error(error.message); process.exitCode=1; }`;
    const child = spawn(process.execPath, ['--input-type=module', '-e', script, home, slug, operationId, today]);
    let output = '', errors = '';
    child.stdout.on('data', (chunk) => { output += chunk; });
    child.stderr.on('data', (chunk) => { errors += chunk; });
    child.once('error', reject);
    child.once('close', (code) => resolve({ code, output, errors }));
  });
  const both = await Promise.all([run('writer-a'), run('writer-b')]);
  const winner = both.find(({ code }) => code === 0);
  assert.equal(both.filter(({ code }) => code === 0).length, 1);
  assert.match(both.find(({ code }) => code === 1).errors, /Revision conflict/);
  const operation = JSON.parse(winner.output);
  assert.equal(read(home).goal, operation.operationId);
  assert.deepEqual(JSON.parse((await run(operation.operationId)).output), operation);
  assert.equal(read(home).revision, 2);
});

test('required cycles, disconnected nodes, unaccounted questions, unsupported leaves, and bundled labels', (t) => {
  const home = fixture(t);
  const draft = graph();
  const cycle = { dependentId: 'base', prerequisiteId: 'root', reason: 'Circular', id: 'cycle' };
  assert.throws(() => edition(home, { subjectInit: {}, graphDraft: { ...draft, edges: [...draft.edges, cycle] } }),
    /root \(Goal\) -> mid \(Mechanism\) -> base \(Atomic premise\) -> root \(Goal\)/);
  assert.throws(() => edition(home, { subjectInit: {}, graphDraft: { ...draft, subQuestions: [...draft.subQuestions,
    { id: 'q3', question: 'Uncovered' }] } }), /Uncovered sub-question: q3/);
  assert.throws(() => edition(home, { subjectInit: {}, graphDraft: { ...draft, nodes: draft.nodes.map((n) => n.conceptId === 'base' ? { ...n, foundationReason: '' } : n) } }), /foundationReason/);
  draft.nodes[3].name = '定义、计算与比较';
  assert.match(edition(home, { subjectInit: {}, graphDraft: draft }).warnings.join('\n'), /Possible bundled concept base/);
});

test('discovery validates literal anchors, candidate decisions cannot introduce cycles, and plan order is enforced', (t) => {
  const home = fixture(t);
  edition(home, { subjectInit: {}, graphDraft: graph(), page: lesson('initial', 'mid') });
  const sourceAnchor = { pageId: 'initial', pageRevision: 1, quote: 'using a missing rule' };
  const discovery = { dependentId: 'mid', prerequisite: { conceptId: 'new-base', name: 'New rule', foundationReason: 'Elementary operation' },
    kind: 'required', reason: 'Required for the derivation', sourceAnchor };
  edition(home, { discoveredDependencies: [{ ...discovery, id: 'learned-prereq' }, { ...discovery, id: 'ungrounded', dependentId: 'base',
    prerequisite: { conceptId: 'root' }, sourceAnchor: { ...sourceAnchor, quote: 'invented quote' } }] });
  const state = read(home);
  assert.equal(state.dependencyGraphs.graph.edges.find((edge) => edge.id === 'learned-prereq').status, 'active');
  assert.equal(state.dependencyGraphs.graph.edges.find((edge) => edge.id === 'ungrounded').status, 'candidate');
  const decision = { graphId: 'graph', edgeId: 'ungrounded' };
  assert.throws(() => edition(home, { candidateDecision: { ...decision, decision: 'confirm' } }), /cycle/);
  const step = (conceptId) => ({ conceptId, action: 'learn', estMinutes: 3, why: 'Reason', passCriteria: 'Reconstruct', fallbackAction: 'Repeat' });
  const plan = { graphRevision: 2, stateRevision: 2, rationale: 'Sequence', steps: [step('mid'), step('base')] };
  assert.throws(() => edition(home, { studyPlan: plan }), /precedes required/);
  const saved = edition(home, { studyPlan: { ...plan, steps: ['base', 'new-base', 'mid', 'second', 'root'].map(step) } });
  assert.ok(saved.planId);
  edition(home, { candidateDecision: { ...decision, decision: 'reject' } });
  assert.equal(read(home).dependencyGraphs.graph.activePlan, null);
  assert.throws(() => edition(home, { studyPlan: plan }), /snapshot is stale/);
});

test('concept IDs are shared across graphs, confirmed aliases use NFC, and homonyms remain independent', (t) => {
  const home = fixture(t);
  edition(home, { subjectInit: {}, graphDraft: graph(), memoryUpdates: [{ conceptId: 'accent', name: 'Café', aliases: ['  Shared   Name '] }] });
  edition(home, { memoryUpdates: [{ name: 'Cafe\u0301', summary: 'Canonical' }, { name: 'Shared Name', learningObjective: 'Ask' }] });
  let state = read(home);
  assert.equal(resolveConceptId(state, 'Shared\tName'), 'accent');
  assert.equal(state.concepts.accent.name, 'Café');
  assert.equal(state.concepts.accent.learningObjective, 'Ask');
  edition(home, { memoryUpdates: [{ conceptId: 'other-accent', name: 'Café' }] });
  assert.equal(resolveConceptId(read(home), 'Café'), '');
  assert.throws(() => edition(home, { memoryUpdates: [{ name: 'Café' }] }), /Ambiguous concept name/);
  edition(home, { graphDraft: { ...graph(), draftId: 'other-graph' } });
  calibrateConcept(home, slug, 'base', 'solid', { today });
  state = read(home);
  assert.equal(state.dependencyGraphs.graph.nodes.base.conceptId, state.dependencyGraphs['other-graph'].nodes.base.conceptId);
  assert.equal(computeConceptStatus('base', state, today).status, 'solid');
});

test('BOM v1/v2 migration preserves history, page-linked aliases, real F003 lapse and never-reviewed F004', (t) => {
  const home = fixture(t);
  const target = dir(home);
  fs.mkdirSync(path.join(target, 'pages'), { recursive: true });
  const raw = { schemaVersion: 2, slug, topics: [
    { topic: '按比例分配社会总劳动时间', level: 2, pageIds: ['child'], prerequisites: ['其他'] }, { topic: '其他', level: 0 }],
  flashcards: [{ id: 'F003', topic: '按比例分配社会总劳动时间', reps: 0, lapses: 1, streak: 0, lastReviewedAt: today },
    { id: 'F004', topic: '其他', reps: 0, lapses: 0, nextReviewAt: today }], activePageId: 'p1' };
  const stateFile = path.join(target, 'state.json');
  const legacy = '\uFEFF' + JSON.stringify(raw);
  fs.writeFileSync(stateFile, legacy);
  fs.writeFileSync(path.join(target, 'pages', 'p1.json'), JSON.stringify({ id: 'p1', title: 'Parent', marginNotes: [{ term: '社会总劳动时间的按比例分配', expandedPageId: 'child' }] }));
  fs.writeFileSync(path.join(target, 'pages', 'child.json'), JSON.stringify({ id: 'child', topic: '按比例分配社会总劳动时间', title: 'Child' }));
  for (const version of [1, 2]) {
    fs.writeFileSync(stateFile, '\uFEFF' + JSON.stringify({ ...raw, schemaVersion: version }));
    const state = read(home);
    assert.equal(state.schemaVersion, 3);
    assert.equal(resolveConceptId(state, '社会总劳动时间的按比例分配'), state.flashcards[0].conceptIds[0]);
    assert.equal(computeConceptStatus(state.flashcards[0].conceptIds[0], state, today).status, 'review');
    assert.equal(computeConceptStatus(state.flashcards[1].conceptIds[0], state, today).status, 'unlearned');
    assert.deepEqual(state.legacyArchive.topics, raw.topics);
    assert.equal(listPages(home, slug).length, 2);
  }
  assert.equal(fs.readFileSync(stateFile, 'utf8'), legacy);
  edition(home, { subjectInit: { title: 'Migrated' } });
  assert.equal(JSON.parse(fs.readFileSync(stateFile, 'utf8')).schemaVersion, 3);
  fs.writeFileSync(stateFile, '{broken');
  assert.throws(() => edition(home, { subjectInit: {} }), /Corrupt JSON/);
  assert.equal(fs.readFileSync(stateFile, 'utf8'), '{broken');
});

test('four states prioritize calibration, verifiable recall and mistakes without faking card history', (t) => {
  const home = fixture(t);
  edition(home, { subjectInit: {}, graphDraft: graph(), flashcards: [{ id: 'F004', conceptId: 'base', front: 'q', back: 'a' }],
    memoryUpdates: [{ conceptId: 'mid', exposure: 'studied', level: 2, pendingVerification: true }] });
  const project = (id, date = today) => computeConceptStatus(id, read(home), date);
  assert.equal(project('base', '2026-12-10').status, 'unlearned');
  assert.equal(project('mid').status, 'shallow');
  assert.equal(project('mid').reasonCode, 'pending_verification');
  const cards = read(home).flashcards;
  calibrateConcept(home, slug, 'base', 'solid', { today });
  assert.equal(project('base').status, 'solid');
  assert.equal(project('base').reviewAfter, '2026-12-11');
  assert.equal(project('base', '2026-12-11').reasonCode, 'calibration_expired');
  assert.deepEqual(read(home).flashcards, cards);
  calibrateConcept(home, slug, 'base', 'review', { today });
  assert.equal(project('base').source, 'calibration');
  // Never synthesize fake concept-kind flashcards into warmup/review card queues; surface them cleanly under reviewConcepts.
  assert.equal(getWarmupPack(home, slug, today).items.some((item) => item.kind === 'concept'), false);
  assert.ok(getUnifiedReviewQueue(home, slug, { filter: 'due', today }).reviewConcepts.some((c) => c.conceptId === 'base'));
  // A malformed legacy flashcard missing back must NEVER enter the queue or suppress reviewConcepts!
  const malformedState = read(home);
  malformedState.flashcards.push({ id: 'F_BAD', conceptIds: ['base'], front: 'Only front', back: '', nextReviewAt: today, reps: 0, lapses: 0 });
  const badQueue = projectUnifiedReviewQueue(malformedState, { filter: 'due', today });
  assert.equal(badQueue.items.some((i) => i.itemId === 'F_BAD'), false);
  assert.ok(badQueue.reviewConcepts.some((c) => c.conceptId === 'base'));
  calibrateConcept(home, slug, 'base', 'unlearned', { today });
  assert.equal(project('base').effectiveLevel, 0);
  assert.equal(project('base').nextCheckAt, '');
  const later = '2026-12-05';
  reviewItem(home, slug, 'flashcard', 'F004', 'again', { today: later });
  assert.equal(project('base', later).status, 'review');
  assert.equal(project('base', later).hasRealRecall, true);
});

test('reviewMistake uses the previous interval and resolution and demo items are excluded from daily counts', (t) => {
  const home = fixture(t);
  const target = dir(home);
  fs.mkdirSync(target);
  const previous = { id: 'M001', topic: 'Premise', status: 'open', reviewCount: 4, stabilityDays: 10, difficulty: 2.2,
    lastReviewedAt: '2026-11-24', nextReviewAt: today, question: 'Real question', gap: 'Error', fix: 'Correction' };
  fs.writeFileSync(path.join(target, 'state.json'), JSON.stringify({ slug, topics: [{ topic: 'Premise', level: 2 }], mistakes: [previous,
    { ...previous, id: 'M002' }, { ...previous, id: 'M003', isDemo: true }] }));
  reviewMistake(home, slug, 'M001', 'good', { today });
  const reviewed = read(home).mistakes[0];
  assert.equal(reviewed.stabilityDays, applyForgettingCurve(previous, 'good', today).stabilityDays);
  assert.ok(reviewed.stabilityDays > applyForgettingCurve({ ...previous, lastReviewedAt: today }, 'good', today).stabilityDays);
  reviewMistake(home, slug, 'M002', 'resolved', { today });
  const queue = getUnifiedReviewQueue(home, slug, { filter: 'all', today });
  assert.equal(queue.completedToday, 1);
  assert.deepEqual(queue.items.map((item) => item.itemId), ['M001']);
  // Filtering by flashcard/mistake must preserve full bank total & per-kind counts (never regressing 全部题库 to 0)
  const flashOnly = getUnifiedReviewQueue(home, slug, { filter: 'flashcard', today });
  assert.equal(flashOnly.total, 1);
  assert.equal(flashOnly.filteredTotal, 0);
  assert.equal(flashOnly.flashcardCount, 0);
  assert.equal(flashOnly.mistakeCount, 1);
  assert.throws(() => reviewMistake(home, slug, 'M003', 'good', { today }), /not found/);
});

test('print export is revision-stamped, escaped and page-derived, and fresh-start clears only content collections', (t) => {
  const home = fixture(t);
  edition(home, { subjectInit: { title: '<script>escape</script>' }, graphDraft: graph(), page: lesson('old', 'base'),
    flashcards: [{ id: 'F004', conceptId: 'base', front: 'q', back: 'a' }], detailNote: { conceptId: 'base', essence: 'E', definition: 'D', derivation: 'D', boundary: 'B' } });
  const model = path.join(dir(home), 'models.json');
  fs.writeFileSync(model, 'old separate diagram archive');
  const before = read(home);
  const exported = exportStudyGuide(home, slug, { today });
  assert.equal(exported.revision, before.revision);
  assert.match(exported.html, /data-state-revision="1"/);
  assert.match(exported.html, /<svg[\s\S]+Diagram/);
  assert.doesNotMatch(exported.html, /<script>|old separate diagram archive/);
  assert.throws(() => assertValidSlug('../escape'), /Invalid/);
  assert.doesNotMatch(sanitizeSvg('<svg><script>x</script><text onclick="x()">keep</text></svg>'), /script|onclick/);
  const reset = resetSubjectForV3FreshStart(home, slug, { today });
  const after = read(home);
  assert.equal(reset.revision, before.revision + 1);
  assert.deepEqual(reset.warnings, []);
  for (const field of ['concepts', 'learningRecords', 'flashcards', 'mistakes']) assert.deepEqual(after[field], before[field]);
  assert.equal(after.activePageId, '');
  assert.deepEqual(after.dependencyGraphs, {});
  assert.deepEqual(listPages(home, slug), []);
  for (const target of ['models.json', 'pages', 'notes', 'exports']) assert.equal(fs.existsSync(path.join(dir(home), target)), false);
});
