import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { parseHTML } from 'linkedom';
import { computeDagLayout, wrapLabelBalanced } from '../dag-layout.mjs';
import { migrateStateToV3 } from '../store.mjs';
import { mountDagCanvas } from '../../ui/src/dag-canvas.js';

const today = '2026-12-04';
function sample(count) {
  const ids = Array.from({ length: count }, (_, index) => `n${index}`);
  const state = migrateStateToV3({ slug: `layout-${count}`, topics: ids.map((name) => ({ topic: name, level: 0 })) });
  const records = Object.values(state.learningRecords);
  state.concepts = Object.fromEntries(ids.map((id, index) => [id, { id, name: index % 3 ? `Concept ${index}` : `前置条件与推导步骤 ${index}` }]));
  state.learningRecords = Object.fromEntries(ids.map((id, index) => [id, records[index]]));
  const nodes = Object.fromEntries(ids.map((id, index) => [id, { conceptId: id, role: index ? 'foundation' : 'root' }]));
  const edge = (from, to) => ({ id: `e${from}_${to}`, dependentId: ids[from], prerequisiteId: ids[to], kind: 'required', status: 'active' });
  const edges = [];
  for (let index = 1; index < count; index++) {
    const layerStart = 1 + Math.floor((index - 1) / 6) * 6;
    if (layerStart === 1) edges.push(edge(0, index));
    else {
      const offset = (index - 1) % 6;
      edges.push(edge(layerStart - 6 + offset, index), edge(layerStart - 6 + (offset + 1) % 6, index));
    }
  }
  if (count > 9) edges.push(edge(0, count - 1));
  return { state, graph: { id: 'graph', graphRevision: 1, rootConceptId: 'n0', nodes, edges } };
}

function samplePathPoints(d) {
  const pts = [];
  const tokens = String(d || '').match(/[MLCQ]|-?\d+(?:\.\d+)?/g) || [];
  let i = 0, cx = 0, cy = 0;
  while (i < tokens.length) {
    const cmd = tokens[i++];
    if (cmd === 'M') { cx = +tokens[i++]; cy = +tokens[i++]; pts.push({ x: cx, y: cy }); }
    else if (cmd === 'L') {
      const nx = +tokens[i++], ny = +tokens[i++];
      for (let s = 1; s <= 24; s++) pts.push({ x: cx + (nx - cx) * s / 24, y: cy + (ny - cy) * s / 24 });
      cx = nx; cy = ny;
    } else if (cmd === 'Q') {
      const qx = +tokens[i++], qy = +tokens[i++], nx = +tokens[i++], ny = +tokens[i++];
      for (let s = 1; s <= 16; s++) {
        const t = s / 16, u = 1 - t;
        pts.push({ x: u * u * cx + 2 * u * t * qx + t * t * nx, y: u * u * cy + 2 * u * t * qy + t * t * ny });
      }
      cx = nx; cy = ny;
    } else if (cmd === 'C') {
      const x1 = +tokens[i++], y1 = +tokens[i++], x2 = +tokens[i++], y2 = +tokens[i++], nx = +tokens[i++], ny = +tokens[i++];
      for (let s = 1; s <= 80; s++) {
        const t = s / 80, u = 1 - t;
        pts.push({
          x: u * u * u * cx + 3 * u * u * t * x1 + 3 * u * t * t * x2 + t * t * t * nx,
          y: u * u * u * cy + 3 * u * u * t * y1 + 3 * u * t * t * y2 + t * t * t * ny,
        });
      }
      cx = nx; cy = ny;
    }
  }
  return pts;
}

function assertZeroThirdPartyCollisions(layout, label) {
  for (const edge of layout.edges) {
    for (const pt of samplePathPoints(edge.pathD)) {
      for (const node of layout.nodes) {
        if (node.conceptId === edge.dependentId || node.conceptId === edge.prerequisiteId) continue;
        assert.ok(
          !(pt.x > node.x + 1 && pt.x < node.x + node.width - 1 && pt.y > node.y + 1 && pt.y < node.y + node.height - 1),
          `${label}: edge ${edge.id} collided with third-party card ${node.conceptId} at (${pt.x.toFixed(1)}, ${pt.y.toFixed(1)})`
        );
      }
    }
  }
}

for (const count of [50, 120]) test(`ELK ${count}-node shared DAG uses 0-collision Bezier/corridor routing, preserves all cross edges, and reuses LRU geometry`, { timeout: 15000 }, async (t) => {
  const { graph, state } = sample(count);
  const layout = await computeDagLayout(graph, state, { today });
  const cached = await computeDagLayout(graph, state, { today });
  assert.equal(layout.meta.engine, 'elkjs-layered-bezier');
  assert.equal(layout.meta.nodeCount, count);
  assert.equal(layout.meta.edgeCount, graph.edges.length);
  assert.equal(layout.meta.cacheHit, false);
  assert.equal(cached.meta.cacheHit, true);
  assert.deepEqual(cached.edges, layout.edges);
  assert.ok(cached.meta.layoutMs < layout.meta.layoutMs);
  assert.ok(layout.meta.layoutMs < 10000);
  const y = Object.fromEntries(layout.nodes.map(({ conceptId, y }) => [conceptId, y]));
  assert.ok(layout.edges.every((edge) => y[edge.dependentId] < y[edge.prerequisiteId]));
  assert.ok(layout.adjacency.dependentsById.n9.length > 1);
  assert.equal(layout.edges.find(({ id }) => id === `e0_${count - 1}`).tier, 'cross');
  for (const edge of layout.edges) {
    assert.match(edge.pathD, /^M\s+[-0-9.]+\s+[-0-9.]+\s+[CL]\s+/);
  }
  assertZeroThirdPartyCollisions(layout, `${count}-DOWN`);
  const rightLayout = await computeDagLayout(graph, state, { today, direction: 'RIGHT' });
  const rx = Object.fromEntries(rightLayout.nodes.map(({ conceptId, x }) => [conceptId, x]));
  assert.ok(rightLayout.edges.every((edge) => rx[edge.dependentId] < rx[edge.prerequisiteId]));
  assertZeroThirdPartyCollisions(rightLayout, `${count}-RIGHT`);
  const chainLayout = await computeDagLayout(graph, state, { today, scope: 'focus_chain', focusConceptId: 'n9' });
  assert.ok(chainLayout.nodes.some((n) => n.conceptId === 'n0') && chainLayout.nodes.some((n) => n.conceptId === 'n9'));
  assert.ok(chainLayout.nodes.length <= count);
  assertZeroThirdPartyCollisions(chainLayout, `${count}-CHAIN`);
  state.learningRecords.n1.calibration = { status: 'solid', setAt: `${today}T00:00:00Z`, reviewAfter: '2026-12-11' };
  const freshStatus = await computeDagLayout(graph, state, { today });
  assert.equal(freshStatus.meta.cacheHit, true);
  assert.equal(freshStatus.nodes.find((node) => node.conceptId === 'n1').status, 'solid');
  t.diagnostic(`${count} nodes / ${graph.edges.length} edges: cold ${layout.meta.layoutMs.toFixed(2)} ms, cache ${cached.meta.layoutMs.toFixed(2)} ms`);
});

test('candidate edges stay out of official adjacency, hideSolid annotates existing direct edges without duplicate bridges, and kinsoku holds', async () => {
  const { graph, state } = sample(4);
  // Build root(n0) -> n1 -> n2 AND direct n0 -> n2 plus backward candidate n2 -> n0
  graph.edges = [
    { id: 'e01', dependentId: 'n0', prerequisiteId: 'n1', kind: 'required', status: 'active' },
    { id: 'e12', dependentId: 'n1', prerequisiteId: 'n2', kind: 'required', status: 'active' },
    { id: 'e02', dependentId: 'n0', prerequisiteId: 'n2', kind: 'required', status: 'active' },
    { id: 'e23', dependentId: 'n2', prerequisiteId: 'n3', kind: 'required', status: 'active' },
    { id: 'cand_back', dependentId: 'n2', prerequisiteId: 'n0', kind: 'candidate', status: 'candidate' },
  ];
  state.learningRecords.n1.calibration = { status: 'solid', setAt: today, reviewAfter: '2026-12-11' };
  const layout = await computeDagLayout(graph, state, { today, hideSolid: true });
  assert.equal(layout.adjacency.prereqsById.n2.includes('n0'), false, 'Backward candidate must NOT enter official adjacency');
  const direct = layout.edges.filter((e) => e.dependentId === 'n0' && e.prerequisiteId === 'n2');
  assert.equal(direct.length, 1, 'hideSolid must annotate existing direct edge instead of duplicating it');
  assert.equal(direct[0].tier, 'primary');
  assert.equal(direct[0].bridgedSolidCount, 1);
  assertZeroThirdPartyCollisions(layout, 'candidate-and-bridge');

  const { document } = parseHTML('<main id="m"></main>');
  const host = document.querySelector('main');
  host.clientWidth = 600; host.clientHeight = 400;
  const canvas = mountDagCanvas(host, layout, { animate: false });
  canvas.setSpotlight('n2', { mode: 'neighbors' });
  const candPath = host.querySelector('[data-edge-id="cand_back"] path');
  assert.equal(candPath.classList.contains('is-prereq-edge'), false);
  assert.equal(candPath.classList.contains('is-dep-edge'), false);
  assert.equal(candPath.classList.contains('is-cand-focus'), true);
  canvas.destroy();

  const wrapped = wrapLabelBalanced('一二三四五六七八九十一二三四五六七八九十，一二三四五六七八九十一二三四五六七八九十一', 21, 3);
  assert.ok(wrapped.every((line) => !/^[：:、，,；;）)】。！？]/.test(line)), `Kinsoku violated: ${JSON.stringify(wrapped)}`);
});

test('local selection tracks one-hop and plan neighbors, while full scope annotates bridged solid nodes', async () => {
  const { graph, state } = sample(20);
  for (const id of ['n1', 'n7']) state.learningRecords[id].calibration = { status: 'solid', setAt: today, reviewAfter: '2026-12-11' };
  graph.activePlan = { steps: [{ stepNo: 1, conceptId: 'n18' }, { stepNo: 2, conceptId: 'n7' }, { stepNo: 3, conceptId: 'n16' }] };
  const layout = await computeDagLayout(graph, state, { today, scope: 'local', focusConceptId: 'n7' });
  const visible = new Set(layout.nodes.map((node) => node.conceptId));
  assert.deepEqual(visible, new Set(['n7', ...layout.adjacency.prereqsById.n7, ...layout.adjacency.dependentsById.n7, 'n18', 'n16']));
  assert.ok(layout.nodes.every((node) => node.fontSize >= 14));
  const collapsed = await computeDagLayout(graph, state, { today, hideSolid: true });
  assert.ok(collapsed.nodes.some((node) => node.conceptId === 'n0'));
  assert.ok(collapsed.nodes.every((node) => !['n1', 'n7'].includes(node.conceptId)));
  assert.ok(collapsed.edges.some((edge) => edge.bridgedSolidCount === 2 && edge.bridgedConceptIds.includes('n7') && edge.labelPoint));
});

test('DAG canvas keeps SVG and keyed DOM identity through status, spotlight, badge and geometry changes', async () => {
  assert.doesNotMatch(fs.readFileSync(new URL('../../ui/src/dag-canvas.js', import.meta.url), 'utf8'), /\p{Script=Han}/u);
  const { graph, state } = sample(10);
  state.learningRecords.n1.calibration = { status: 'solid', setAt: today, reviewAfter: '2026-12-11' };
  const layout = await computeDagLayout(graph, state, { today, hideSolid: true });
  const { document, window } = parseHTML('<main id="mount"></main>');
  const host = document.querySelector('main');
  host.clientWidth = 420;
  host.clientHeight = 440;
  const clicked = [];
  const canvas = mountDagCanvas(host, layout, { animate: false, formatBridgeLabel: (count) => `+${count}`, onNodeClick: (id) => clicked.push(id) });
  const root = host.querySelector('[data-concept-id="n0"]');
  const svg = host.firstChild;
  const label = root.querySelector('tspan');
  const path = host.querySelector('path');
  assert.equal(host.querySelector('.dag-bridge-label').textContent, '+1');
  canvas.updateNodeStatuses({ n0: { status: 'shallow' } });
  canvas.setPlanSteps(new Map([['n0', 2]]));
  canvas.setSpotlight('n0', { mode: 'neighbors' });
  assert.equal(root.getAttribute('data-status'), 'shallow');
  assert.equal(root.querySelector('.dag-plan-badge text').textContent, '2');
  assert.ok(root.classList.contains('is-focus'));
  assert.ok(host.querySelector('.is-dimmed'));
  root.dispatchEvent(new window.Event('click', { bubbles: true }));
  assert.deepEqual(clicked, ['n0']);
  assert.equal(canvas.focusNode('n0', { targetScale: 1.5 }), true);
  assert.equal(canvas.getNodeRect('n0').left + canvas.getNodeRect('n0').width / 2, 210);
  assert.equal(canvas.getNodeRect('ghost'), null);
  const old = canvas.getTransform();
  const wheel = new window.Event('wheel', { bubbles: true, cancelable: true });
  Object.assign(wheel, { clientX: 150, clientY: 200, deltaY: -120, deltaMode: 0 });
  svg.dispatchEvent(wheel);
  const next = canvas.getTransform();
  assert.ok(next.scale > old.scale);
  assert.ok(Math.abs(old.vx + 150 / old.scale - next.vx - 150 / next.scale) < 1e-9);
  assert.ok(Math.abs(old.vy + 200 / old.scale - next.vy - 200 / next.scale) < 1e-9);
  canvas.zoomBy(100);
  assert.equal(canvas.getTransform().scale, 4);
  canvas.zoomBy(0.0001);
  assert.equal(canvas.getTransform().scale, 0.25);
  const transform = canvas.getTransform();
  canvas.setLayout({ ...layout, nodes: layout.nodes.map((node) => ({ ...node, x: node.x + 5 })) }, { preserveViewport: true });
  assert.equal(host.firstChild, svg);
  assert.equal(host.querySelector('[data-concept-id="n0"]'), root);
  assert.equal(host.querySelector('path'), path);
  assert.equal(root.querySelector('tspan'), label);
  assert.deepEqual(canvas.getTransform(), transform);
  // Global Ctrl+F search highlight persistence across layout updates
  canvas.setSearchMatches(['n0', 'n2'], 'n2');
  assert.ok(host.querySelector('[data-concept-id="n0"]').classList.contains('is-search-hit'));
  assert.ok(host.querySelector('[data-concept-id="n2"]').classList.contains('is-search-hit'));
  assert.ok(host.querySelector('[data-concept-id="n2"]').classList.contains('is-search-current'));
  assert.ok(!host.querySelector('[data-concept-id="n0"]').classList.contains('is-search-current'));
  canvas.setLayout({ ...layout, nodes: layout.nodes.map((node) => ({ ...node, x: node.x + 8 })) }, { preserveViewport: true });
  assert.ok(host.querySelector('[data-concept-id="n2"]').classList.contains('is-search-current'));
  canvas.setSearchMatches([], '');
  assert.ok(!host.querySelector('[data-concept-id="n2"]').classList.contains('is-search-hit'));
  canvas.destroy();
  assert.equal(host.firstChild, null);
});
