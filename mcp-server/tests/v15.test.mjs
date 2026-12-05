import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const date = '2026-12-04';
const slug = 'protocol';
const graphId = 'graph';
const serverPath = fileURLToPath(new URL('../server.mjs', import.meta.url));
const appTools = ['app_get_workspace', 'app_get_dag_layout', 'app_calibrate_concept', 'app_update_candidate_edge', 'app_create_plan_request',
  'app_review_item', 'app_update_micro_check', 'app_get_page', 'app_get_revision', 'app_export_guide'];

async function connect(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'omni-v3-stdio-'));
  const transport = new StdioClientTransport({ command: process.execPath, args: [serverPath], env: { ...process.env, OMNI_LEARN_HOME: home }, stderr: 'pipe' });
  const client = new Client({ name: 'omni-protocol-test', version: '1.0.0' });
  let stderr = '';
  transport.stderr.on('data', (buffer) => { stderr += buffer; });
  t.after(async () => { await client.close(); fs.rmSync(home, { recursive: true, force: true }); });
  await client.connect(transport);
  const call = (name, args = {}) => client.callTool({ name, arguments: args });
  async function ok(name, args) {
    const result = await call(name, args);
    assert.ok(!result.isError, `${name}: ${result.content[0]?.text}\n${stderr}`);
    return result.structuredContent;
  }
  return { home, client, call, ok };
}

function draft(size, long = false) {
  return { draftId: graphId, title: 'Shared prerequisites', rootConceptId: 'c0', commit: true,
    nodes: Array.from({ length: size }, (_, index) => ({ conceptId: `c${index}`, name: `Concept ${index}`,
      role: index === 0 ? 'root' : index > 2 ? 'foundation' : 'intermediate', foundationReason: 'Directly assessable',
      summary: long ? '可分别检查的知识前提'.repeat(index === 1 ? 3200 : 30) : undefined })),
    edges: Array.from({ length: size - 1 }, (_, index) => index + 1).flatMap((index) => {
      const edge = (from) => ({ id: `e${from}_${index}`, dependentId: `c${from}`, prerequisiteId: `c${index}`, reason: 'Required operation' });
      return index < 3 ? [edge(0)] : [edge(1), edge(2)];
    }) };
}

function lesson() {
  return { id: 'lesson', conceptId: 'c1', title: 'Concept 1 lesson', kind: 'whiteboard',
    whitebox: { premises: ['Known operation'], derivation: 'The missing premise applies here.' }, microCheck: { prompt: 'Explain it.' } };
}

test('MCP stdio v3 advertises the complete protocol and exercises every model and APP_ONLY endpoint', { timeout: 20000 }, async (t) => {
  const { client, home, call, ok } = await connect(t);
  assert.equal(client.getServerVersion().version, '3.0.0');
  const { tools } = await client.listTools();
  assert.deepEqual(tools.map((tool) => tool.name).sort(), [...appTools, 'open_studio', 'get_study_context', 'get_dependency_plan_context', 'load_source_doc'].sort());
  tools.filter(({ name }) => appTools.includes(name)).forEach((tool) => assert.deepEqual(tool._meta.ui.visibility, ['app']));
  assert.deepEqual(tools.find(({ name }) => name === 'open_studio')._meta['com.google.antigravity/ui'].entrypoints.map(({ type }) => type), ['aux_pane', 'global']);
  const { resources } = await client.listResources();
  assert.equal(resources[0].uri, 'ui://omni-learn/app.html');
  assert.match((await client.readResource({ uri: resources[0].uri })).contents[0].text, /Omni-Learn/);
  assert.equal((await ok('open_studio')).activeSlug, '');
  assert.equal((await ok('app_get_workspace')).subject, null);
  const tx = { slug, today: date, operationId: 'publish-1', expectedRevision: 0, subjectInit: { title: 'Protocol lesson' },
    graphDraft: draft(5), page: lesson(), flashcards: [{ id: 'f1', conceptId: 'c1', front: 'Ask', back: 'Answer' }],
    mistakes: [{ id: 'm1', conceptId: 'c2', question: 'Ask?', gap: 'Missed', fix: 'Apply' },
      { id: 'fake', conceptId: 'c2', question: 'Demo?', gap: 'Demo', fix: 'Demo', isDemo: true }] };
  const pub = await call('open_studio', tx);
  assert.ok(!pub.isError, pub.content[0].text);
  assert.ok(Buffer.byteLength(JSON.stringify(pub)) < 15 * 1024);
  assert.equal(pub.structuredContent.revision, 1);
  assert.deepEqual(await ok('open_studio', tx), pub.structuredContent);
  assert.equal((await ok('app_get_page', { slug, pageId: 'lesson' })).page.kind, 'whiteboard');
  assert.equal((await ok('app_get_revision', { slug })).revision, 1);
  assert.equal((await ok('app_get_workspace', { slug, today: date })).statuses.c2.status, 'review');
  assert.equal((await ok('get_study_context', { slug, today: date })).openMistakes.length, 1);
  assert.equal((await ok('app_get_dag_layout', { slug, scope: 'local', focusConceptId: 'c3' })).meta.nodeCount, 3);
  const candidate = await ok('open_studio', { slug, today: date, discoveredDependencies: [{ id: 'candidate', dependentId: 'c2',
    prerequisite: { conceptId: 'newfoundation', name: 'New premise', foundationReason: 'Assess directly' }, kind: 'required', reason: 'Shared step' }] });
  assert.equal(candidate.revision, 2);
  const confirmed = await ok('app_update_candidate_edge', { slug, graphId, edgeId: 'candidate', decision: 'confirm', expectedRevision: 2, today: date });
  assert.equal(confirmed.dependencyGraphs[0].candidateCount, 0);
  assert.equal(confirmed.revision, 3);
  const calibration = await ok('app_calibrate_concept', { slug, conceptId: 'c3', status: 'solid', today: date });
  assert.equal(calibration.statuses.c3.status, 'solid');
  assert.equal((await ok('app_review_item', { slug, kind: 'flashcard', itemId: 'f1', outcome: 'good', today: date })).reviewQueue.completedToday, 1);
  assert.equal((await ok('app_review_item', { slug, kind: 'mistake', itemId: 'm1', outcome: 'resolved', today: date })).reviewQueue.completedToday, 1);
  const checked = await ok('app_update_micro_check', { slug, pageId: 'lesson', status: 'passed', learnerAnswer: 'Rule explained', today: date });
  assert.equal(checked.activePage.microCheck.status, 'passed');
  assert.equal(checked.statuses.c1.status, 'solid');
  const req = await ok('app_create_plan_request', { slug, graphId, availableMinutes: 15, energyLevel: 'low', today: date });
  assert.match(req.trigger, new RegExp(req.requestId));
  const plan = { requestId: req.requestId, graphRevision: req.graphRevision, stateRevision: req.stateRevision,
    rationale: 'Learn what is open', steps: [{ conceptId: 'newfoundation', action: 'learn', estMinutes: 4, why: 'New premise', passCriteria: 'Explain', fallbackAction: 'Read again' }] };
  assert.ok((await ok('open_studio', { slug, studyPlan: plan })).planId);
  const stale = await call('open_studio', { slug, studyPlan: plan });
  assert.ok(stale.isError);
  assert.match(stale.content[0].text, /stale/);
  const exported = await ok('app_export_guide', { slug, today: date });
  assert.equal(exported.revision, (await ok('app_get_revision', { slug })).revision);
  assert.ok(fs.existsSync(exported.filePath));
  const source = path.join(home, 'source.md');
  fs.writeFileSync(source, '# Source material\n\nA primary-source passage.');
  assert.match((await ok('load_source_doc', { targetPath: source })).text, /primary-source/);
  const forbidden = await call('open_studio', { slug, page: { ...lesson(), kind: 'roadmap' } });
  assert.ok(forbidden.isError);
});

test('24 KiB serialized UTF-8 pagination preserves full topology, large rows and frozen constraints across mutations', { timeout: 20000 }, async (t) => {
  const { home, ok, call } = await connect(t);
  const graph = draft(75, true);
  const cards = graph.nodes.slice(0, 20).map(({ conceptId }) => ({ conceptId, id: 'f' + conceptId, front: 'Question ' + conceptId, back: 'Answer' }));
  await ok('open_studio', { slug, today: date, subjectInit: { title: 'Archive', goal: 'Explain the mechanism' }, graphDraft: graph, flashcards: cards,
    page: lesson(), marginNote: { targetPageId: 'lesson', term: 'Concept 1', anchorText: 'missing premise', explanation: 'A missing prerequisite' },
    memoryUpdates: graph.nodes.slice(1, 21).map(({ conceptId }) => ({ conceptId, level: 2, exposure: 'studied', pendingVerification: true })),
    mistakes: graph.nodes.slice(1, 21).map(({ conceptId }) => ({ conceptId, question: 'Question', gap: 'Missed', fix: 'Explain' })) });
  fs.writeFileSync(path.join(home, slug, 'profile.md'), '偏好'.repeat(9000));
  const study = await ok('get_study_context', { slug, today: date });
  assert.equal(study.openMistakes.length, 20);
  assert.equal(study.verificationDebt.length, 20);
  const frozen = await ok('app_create_plan_request', { slug, availableMinutes: 17, energyLevel: 'low', focusConceptId: 'c1', today: date });
  await ok('app_calibrate_concept', { slug, conceptId: 'c0', status: 'solid', today: date });
  fs.writeFileSync(path.join(home, slug, 'profile.md'), 'New profile');
  const collect = async (name, snapshot = frozen.requestId) => {
    let cursor;
    let total;
    const rows = [], fragments = new Map();
    do {
      const data = await call('get_dependency_plan_context', { slug, section: name, requestId: snapshot, cursor });
      assert.ok(!data.isError, data.content[0].text);
      assert.ok(Buffer.byteLength(JSON.stringify(data), 'utf8') <= 24 * 1024);
      const page = data.structuredContent;
      total = page.total;
      assert.equal(page.stateRevision, 1);
      assert.equal(page.availableMinutes, 17);
      for (const item of page.items) {
        if (item.type !== 'fragment') { rows.push(item); continue; }
        const data = (fragments.get(item.rowIndex) || '') + item.data;
        fragments.set(item.rowIndex, data);
        if (item.part === item.parts) rows.push(JSON.parse(data));
      }
      cursor = page.nextCursor || undefined;
    } while (cursor);
    assert.equal(rows.length, total);
    return rows;
  };
  const overview = await collect('overview');
  assert.equal(overview.find((row) => row.type === 'profile').value, '偏好'.repeat(9000));
  const topology = await collect('topology');
  assert.equal(topology.filter((row) => row.type === 'node').length, 75);
  assert.equal(topology.filter((row) => row.type === 'edge').length, graph.edges.length);
  assert.equal(topology.find((row) => row.value.conceptId === 'c1').value.concept.summary, graph.nodes[1].summary);
  const memory = await collect('memory');
  assert.equal(memory[0].value.status.status, 'unlearned');
  assert.equal(memory.filter((row) => row.type === 'flashcardMemory').length, 20);
  const history = await collect('history');
  assert.equal(history.find((row) => row.type === 'marginHotspot').value.term, 'Concept 1');
  const evidence = await collect('evidence');
  assert.equal(evidence.filter(({ type }) => type === 'verificationDebt').length, 20);
  assert.equal((await ok('get_dependency_plan_context', { slug, section: 'memory', today: date })).stateRevision, 2);
  assert.equal((await call('get_dependency_plan_context', { slug, requestId: frozen.requestId, energyLevel: 'high' })).isError, true);
});
