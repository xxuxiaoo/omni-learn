const SVG = 'http://www.w3.org/2000/svg';
const MIN_SCALE = 0.25;
const MAX_SCALE = 4;
const LOCAL_READABLE_SCALE = 14 / 15;
const STATUSES = new Set(['unlearned', 'shallow', 'review', 'solid']);
const clamp = (value, min = MIN_SCALE, max = MAX_SCALE) => Math.max(min, Math.min(max, value));
const lookup = (map, id) => map instanceof Map ? map.get(id) : Object.hasOwn(map || {}, id) ? map[id] : undefined;

function attributes(element, entries) {
  for (const [key, value] of Object.entries(entries)) element.setAttribute(key, String(value));
}

function centered(x, y, scale, { width, height }) {
  const vw = width / scale, vh = height / scale;
  return { vx: x - vw / 2, vy: y - vh / 2, vw, vh, scale };
}

function edgePathData(edge) {
  if (edge.pathD) return edge.pathD;
  return (edge.sections || [])
    .map((points) => {
      if (points.length === 4) {
        const [p0, c1, c2, p3] = points;
        return `M ${p0.x} ${p0.y} C ${c1.x} ${c1.y}, ${c2.x} ${c2.y}, ${p3.x} ${p3.y}`;
      }
      return points.map(({ x, y }, index) => `${index ? 'L' : 'M'}${x} ${y}`).join(' ');
    })
    .join(' ');
}

export function mountDagCanvas(container, layout, options = {}) {
  const doc = container.ownerDocument;
  const win = doc.defaultView;
  const make = (tag, attrs = {}) => {
    const element = doc.createElementNS(SVG, tag);
    attributes(element, attrs);
    return element;
  };
  const minScale = Number.isFinite(options.minScale) && options.minScale > 0 ? options.minScale : MIN_SCALE;
  const maxScale = Number.isFinite(options.maxScale) && options.maxScale > minScale ? options.maxScale : MAX_SCALE;
  const clampScale = (value, min = minScale, max = maxScale) => clamp(value, min, max);
  const uid = `dag_${Math.random().toString(36).slice(2, 8)}`;

  const svg = make('svg', {
    class: 'dag-canvas', width: '100%', height: '100%', preserveAspectRatio: 'xMidYMid meet',
    ...(options.ariaLabel ? { 'aria-label': options.ariaLabel } : {}),
  });
  Object.assign(svg.style, { display: 'block', userSelect: 'none', touchAction: 'none', cursor: 'grab' });

  const defs = make('defs');

  // Subtle architectural dot grid pattern
  const gridPattern = make('pattern', {
    id: `${uid}_grid`, width: '24', height: '24', patternUnits: 'userSpaceOnUse',
  });
  gridPattern.append(make('circle', { cx: '1.5', cy: '1.5', r: '1.2', class: 'dag-grid-dot' }));
  defs.append(gridPattern);

  // Soft card shadow filter
  const shadow = make('filter', {
    id: `${uid}_shadow`, x: '-12%', y: '-12%', width: '124%', height: '132%',
  });
  shadow.append(make('feDropShadow', {
    dx: '0', dy: '2', stdDeviation: '3.5', 'flood-color': '#0f172a', 'flood-opacity': '0.09',
  }));
  defs.append(shadow);

  // Root hero gradient
  const rootGrad = make('linearGradient', { id: `${uid}_root_grad`, x1: '0%', y1: '0%', x2: '100%', y2: '100%' });
  rootGrad.append(
    make('stop', { offset: '0%', 'stop-color': 'var(--dag-root-bg-1, #1d4ed8)' }),
    make('stop', { offset: '100%', 'stop-color': 'var(--dag-root-bg-2, #4338ca)' })
  );
  defs.append(rootGrad);

  // Crisp directional arrowheads for resting, prerequisite, dependent, and candidate states
  const addMarker = (suffix, size, colorExpr) => {
    const marker = make('marker', {
      id: `${uid}_arrow_${suffix}`, viewBox: '0 0 10 10', refX: '8.5', refY: '5',
      markerWidth: String(size), markerHeight: String(size), orient: 'auto-start-reverse', markerUnits: 'userSpaceOnUse',
    });
    marker.append(make('path', { d: 'M 1 1.8 L 8.6 5 L 1 8.2 z', fill: colorExpr }));
    defs.append(marker);
  };
  addMarker('muted', 6, 'var(--dag-edge, #94a3b8)');
  addMarker('cross', 5.5, 'var(--dag-edge-cross, #94a3b8)');
  addMarker('prereq', 8, 'var(--dag-edge-prereq, #2563eb)');
  addMarker('dep', 8, 'var(--dag-edge-dep, #7c3aed)');
  addMarker('cand', 7, 'var(--dag-edge-candidate, #d97706)');

  const bgLayer = make('g', { class: 'dag-bg-layer' });
  const bgRect = make('rect', { x: '-4000', y: '-4000', width: '12000', height: '12000', fill: `url(#${uid}_grid)`, 'pointer-events': 'none' });
  bgLayer.append(bgRect);

  const edgeLayer = make('g', { class: 'dag-edges', fill: 'none' });
  const nodeLayer = make('g', { class: 'dag-nodes' });
  svg.append(defs, bgLayer, edgeLayer, nodeLayer);
  container.append(svg);

  // Optional interactive SVG Minimap
  let mmSvg = null, mmNodesLayer = null, mmViewportRect = null, mmDrag = null;
  const mmNodes = new Map();
  if (options.minimapContainer) {
    mmSvg = make('svg', { class: 'dag-minimap-svg', width: '100%', height: '100%', preserveAspectRatio: 'xMidYMid meet' });
    mmNodesLayer = make('g', { class: 'dag-mm-nodes' });
    mmViewportRect = make('rect', { class: 'dag-mm-viewport', rx: '4', ry: '4' });
    mmSvg.append(mmNodesLayer, mmViewportRect);
    options.minimapContainer.innerHTML = '';
    options.minimapContainer.append(mmSvg);
  }

  const nodes = new Map();
  const edges = new Map();
  const cleanup = [];
  const motion = win?.matchMedia?.('(prefers-reduced-motion: reduce)');
  let currentLayout, size, camera, lockedSpotlight = null, hoverConceptId = '', drag = null, suppressedUntil = 0, frame;
  let searchMatchSet = new Set(), searchCurrentId = '';
  let destroyed = false;

  function measure() {
    const rect = svg.getBoundingClientRect();
    return {
      width: rect.width || container.clientWidth || 420,
      height: rect.height || container.clientHeight || 480,
      left: rect.left || 0,
      top: rect.top || 0,
    };
  }

  function updateMinimapViewport() {
    if (!mmViewportRect || !camera || !currentLayout) return;
    attributes(mmViewportRect, {
      x: camera.vx, y: camera.vy, width: Math.max(10, camera.vw), height: Math.max(10, camera.vh),
    });
  }

  function syncMinimapNodes() {
    if (!mmSvg || !mmNodesLayer || !currentLayout) return;
    const { bounds, nodes: layoutNodes } = currentLayout;
    const pad = Math.max(40, Math.min(bounds.width, bounds.height) * 0.04);
    mmSvg.setAttribute('viewBox', `${bounds.x - pad} ${bounds.y - pad} ${bounds.width + pad * 2} ${bounds.height + pad * 2}`);
    const alive = new Set(layoutNodes.map((n) => n.conceptId));
    for (const [id, rect] of mmNodes) {
      if (!alive.has(id)) { rect.remove(); mmNodes.delete(id); }
    }
    for (const node of layoutNodes) {
      let rect = mmNodes.get(node.conceptId);
      if (!rect) {
        rect = make('rect', { class: 'dag-mm-node', 'data-concept-id': node.conceptId, rx: '6', ry: '6' });
        mmNodesLayer.append(rect);
        mmNodes.set(node.conceptId, rect);
      }
      attributes(rect, {
        x: node.x, y: node.y, width: node.width, height: node.height,
        'data-status': STATUSES.has(node.status) ? node.status : 'unlearned',
        'data-role': node.role || 'intermediate',
      });
    }
    updateMinimapViewport();
  }

  function draw(transform) {
    camera = transform;
    svg.setAttribute('viewBox', `${camera.vx} ${camera.vy} ${camera.vw} ${camera.vh}`);
    svg.classList.toggle('is-zoom-far', camera.scale < 0.36);
    svg.classList.toggle('is-zoom-mid', camera.scale >= 0.36 && camera.scale < 0.56);
    updateMinimapViewport();
    options.onViewportChange?.(camera);
  }

  function cancelMotion() {
    if (frame != null) win.cancelAnimationFrame(frame);
    frame = undefined;
  }

  function animateTo(target) {
    cancelMotion();
    if (motion?.matches || options.animate === false || !win?.requestAnimationFrame || !camera) {
      draw(target);
      return;
    }
    const start = camera;
    let started;
    function step(now) {
      started ??= now;
      const t = Math.min(1, (now - started) / 180);
      const frac = 1 - (1 - t) ** 3;
      const mix = (a, b) => a + (b - a) * frac;
      draw(centered(
        mix(start.vx + start.vw / 2, target.vx + target.vw / 2),
        mix(start.vy + start.vh / 2, target.vy + target.vh / 2),
        mix(start.scale, target.scale),
        size
      ));
      frame = t < 1 ? win.requestAnimationFrame(step) : undefined;
    }
    frame = win.requestAnimationFrame(step);
  }

  function fitToViewport({ animate = false } = {}) {
    cancelMotion();
    size = measure();
    const { bounds, scope, focusConceptId } = currentLayout;
    const isNarrow = size.width <= 600;
    const padX = isNarrow ? 28 : 56;
    const padY = isNarrow ? 76 : 64;
    const scale = clampScale(
      Math.min((size.width - padX) / Math.max(1, bounds.width), (size.height - padY) / Math.max(1, bounds.height)),
      scope === 'local' ? LOCAL_READABLE_SCALE : minScale,
      1.18
    );
    const focus = scope === 'local' && (bounds.width * scale > size.width || bounds.height * scale > size.height)
      ? nodes.get(focusConceptId)?.data
      : null;
    // Slight upward framing bias so bottom HUD dock never obscures the bottom-most card.
    const yHudShift = (isNarrow ? 26 : 16) / scale;
    const target = focus
      ? centered(focus.x + focus.width / 2, focus.y + focus.height / 2 + yHudShift, scale, size)
      : centered(bounds.x + bounds.width / 2, bounds.y + bounds.height / 2 + yHudShift, scale, size);
    if (animate) animateTo(target);
    else draw(target);
  }

  function frameInitialView() {
    cancelMotion();
    size = measure();
    const { bounds, scope, direction = 'DOWN', nodes: layoutNodes, focusConceptId } = currentLayout;
    const useReadableHero = options.initialReadableZoom !== false && scope !== 'local' && layoutNodes.length > 24 && size.width >= 620;
    if (!useReadableHero) {
      fitToViewport();
      return;
    }
    const focusNodeData = nodes.get(focusConceptId)?.data || layoutNodes.find((n) => n.role === 'root') || layoutNodes[0];
    if (!focusNodeData) {
      fitToViewport();
      return;
    }
    if (direction === 'RIGHT') {
      const targetScale = clampScale(Math.min((size.height - 96) / Math.max(1, bounds.height), 0.78), 0.56, 0.82);
      const vw = size.width / targetScale, vh = size.height / targetScale;
      const vx = focusNodeData.role === 'root'
        ? Math.max(bounds.x - 40, focusNodeData.x - 64)
        : focusNodeData.x + focusNodeData.width / 2 - vw / 2;
      const vy = focusNodeData.role === 'root'
        ? bounds.y + bounds.height / 2 - vh / 2
        : focusNodeData.y + focusNodeData.height / 2 - vh / 2;
      draw({ vx, vy, vw, vh, scale: targetScale });
    } else {
      const targetScale = clampScale(Math.min((size.width - 72) / Math.min(bounds.width, 1780), 0.76), 0.56, 0.8);
      const vw = size.width / targetScale, vh = size.height / targetScale;
      const focusCx = focusNodeData.x + focusNodeData.width / 2;
      const vx = focusCx - vw / 2;
      const vy = focusNodeData.role === 'root'
        ? Math.max(bounds.y - 48, focusNodeData.y - 72)
        : focusNodeData.y + focusNodeData.height / 2 - vh * 0.42;
      draw({ vx, vy, vw, vh, scale: targetScale });
    }
  }

  function resize() {
    if (destroyed) return;
    const next = measure();
    if (!size) { size = next; return; }
    if (next.width === size.width && next.height === size.height) { size = next; return; }
    cancelMotion();
    size = next;
    if (camera) draw(centered(camera.vx + camera.vw / 2, camera.vy + camera.vh / 2, camera.scale, size));
  }

  function walk(start, map, depth) {
    const visited = new Set();
    const queue = (map[start] || []).map((id) => ({ id, hops: 1 }));
    while (queue.length) {
      const { id, hops } = queue.shift();
      if (visited.has(id) || hops > depth) continue;
      visited.add(id);
      if (hops < depth) for (const next of map[id] || []) queue.push({ id: next, hops: hops + 1 });
    }
    return visited;
  }

  function applySpotlight() {
    const activeSpot = lockedSpotlight || (hoverConceptId ? { conceptId: hoverConceptId, mode: 'neighbors', planStepIds: [], isHover: true } : null);
    const mode = activeSpot?.mode || 'none';
    const focus = activeSpot?.conceptId;
    const hasFocus = Boolean(focus && mode !== 'none' && nodes.has(focus));
    const depth = mode === 'chain' ? Infinity : 1;
    const prereqs = hasFocus ? walk(focus, currentLayout.adjacency.prereqsById, depth) : new Set();
    const dependents = hasFocus ? walk(focus, currentLayout.adjacency.dependentsById, depth) : new Set();
    const directPrereqs = hasFocus ? new Set(currentLayout.adjacency.prereqsById[focus] || []) : new Set();
    const directDeps = hasFocus ? new Set(currentLayout.adjacency.dependentsById[focus] || []) : new Set();
    const plan = new Set(activeSpot?.planStepIds || []);
    const related = new Set(hasFocus ? [focus, ...prereqs, ...dependents, ...plan] : []);

    svg.classList.toggle('has-spotlight', hasFocus);

    for (const [id, entry] of nodes) {
      const isFocus = hasFocus && id === focus;
      const isDirectPre = hasFocus && directPrereqs.has(id);
      const isDirectDep = hasFocus && directDeps.has(id);
      const isPre = hasFocus && prereqs.has(id);
      const isDep = hasFocus && dependents.has(id);
      const isNeighbor = isDirectPre || isDirectDep || isPre || isDep;
      entry.group.classList.toggle('is-focus', isFocus);
      entry.group.classList.toggle('is-neighbor', isNeighbor);
      entry.group.classList.toggle('is-prereq-node', isPre);
      entry.group.classList.toggle('is-dep-node', isDep);
      entry.group.classList.toggle('is-dimmed', hasFocus && !related.has(id));
    }

    const downReach = new Set(hasFocus ? [focus, ...prereqs] : []);
    const upReach = new Set(hasFocus ? [focus, ...dependents] : []);
    const promoted = [];

    for (const entry of edges.values()) {
      const { dependentId, prerequisiteId, tier, status } = entry.data;
      const isCandidate = status === 'candidate';
      const isDirectPreEdge = hasFocus && !isCandidate && dependentId === focus;
      const isDirectDepEdge = hasFocus && !isCandidate && prerequisiteId === focus;
      const isChainPreEdge = hasFocus && !isCandidate && mode === 'chain' && downReach.has(dependentId) && downReach.has(prerequisiteId);
      const isChainDepEdge = hasFocus && !isCandidate && mode === 'chain' && upReach.has(dependentId) && upReach.has(prerequisiteId);
      const isPreEdge = isDirectPreEdge || isChainPreEdge;
      const isDepEdge = !isPreEdge && (isDirectDepEdge || isChainDepEdge);
      const isCandFocus = hasFocus && isCandidate && (dependentId === focus || prerequisiteId === focus);
      const isDirect = isDirectPreEdge || isDirectDepEdge;
      const activeEdge = isPreEdge || isDepEdge || isCandFocus;

      entry.group.classList.toggle('is-dimmed', hasFocus && !activeEdge);
      entry.group.classList.toggle('is-active-edge', activeEdge);
      entry.path.classList.toggle('is-neighbor', activeEdge);
      entry.path.classList.toggle('is-prereq-edge', isPreEdge);
      entry.path.classList.toggle('is-dep-edge', isDepEdge);
      entry.path.classList.toggle('is-cand-focus', isCandFocus);
      entry.path.classList.toggle('is-direct-edge', isDirect);

      let markerKey = isCandidate ? 'cand' : tier === 'cross' ? 'cross' : 'muted';
      if (isPreEdge) markerKey = 'prereq';
      else if (isDepEdge) markerKey = 'dep';
      else if (isCandFocus) markerKey = 'cand';
      entry.path.setAttribute('marker-end', `url(#${uid}_arrow_${markerKey})`);

      if (activeEdge) promoted.push(entry.group);
    }

    // Raise highlighted edges above dimmed background edges without recreating any DOM nodes.
    for (const grp of promoted) edgeLayer.append(grp);
  }

  function updateNodeMetaText(entry) {
    if (!entry.metaText) return;
    const node = entry.data;
    const formatted = options.formatNodeMeta
      ? options.formatNodeMeta(node)
      : `${node.prereqCount ?? 0} / ${node.dependentCount ?? 0}`;
    entry.metaText.textContent = String(formatted || '');
  }

  function syncEdge(edge) {
    let entry = edges.get(edge.id);
    if (!entry) {
      const group = make('g', { class: 'dag-edge-group', 'data-edge-id': edge.id });
      const path = make('path', { class: 'dag-edge', 'stroke-linecap': 'round', 'stroke-linejoin': 'round' });
      group.append(path);
      edgeLayer.append(group);
      entry = { group, path, label: null, data: edge };
      edges.set(edge.id, entry);
    }
    entry.data = edge;
    const markerKey = edge.status === 'candidate' ? 'cand' : edge.tier === 'cross' ? 'cross' : 'muted';
    attributes(entry.group, {
      'data-tier': edge.tier || 'primary',
      'data-span': edge.layerSpan || 1,
      'data-dependent-id': edge.dependentId,
      'data-prerequisite-id': edge.prerequisiteId,
    });
    attributes(entry.path, {
      d: edgePathData(edge),
      'data-edge-kind': edge.kind,
      'data-edge-status': edge.status,
      'data-tier': edge.tier || 'primary',
      'marker-end': `url(#${uid}_arrow_${markerKey})`,
    });
    if (edge.status === 'candidate') entry.path.setAttribute('stroke-dasharray', '6 4');
    else if (edge.tier === 'cross') entry.path.setAttribute('stroke-dasharray', '4 4');
    else if (edge.kind === 'supporting') entry.path.setAttribute('stroke-dasharray', '3 3');
    else entry.path.removeAttribute('stroke-dasharray');

    if (edge.bridgedSolidCount && edge.labelPoint) {
      if (!entry.label) {
        entry.label = make('text', {
          class: 'dag-bridge-label', 'text-anchor': 'middle', 'dominant-baseline': 'central',
          'font-size': '11.5', fill: 'var(--ol-text, #111827)', stroke: 'var(--dag-bridge-halo, #ffffff)',
          'stroke-width': '4', 'paint-order': 'stroke',
        });
        entry.group.append(entry.label);
      }
      attributes(entry.label, { x: edge.labelPoint.x, y: edge.labelPoint.y });
      entry.label.textContent = options.formatBridgeLabel ? options.formatBridgeLabel(edge.bridgedSolidCount, edge) : String(edge.bridgedSolidCount);
    } else if (entry.label) {
      entry.label.remove();
      entry.label = null;
    }
  }

  function syncNode(node) {
    let entry = nodes.get(node.conceptId);
    if (!entry) {
      const group = make('g', { class: 'dag-node', 'data-concept-id': node.conceptId, tabindex: '0', role: 'button' });
      const box = make('rect', { class: 'dag-node-box', rx: '12', ry: '12', filter: `url(#${uid}_shadow)` });
      const statusBar = make('rect', { class: 'dag-status-bar', rx: '2', ry: '2' });
      const label = make('text', { class: 'dag-node-label' });
      const metaGroup = make('g', { class: 'dag-node-meta' });
      const metaDot = make('circle', { class: 'dag-meta-dot', r: '3.2' });
      const metaText = make('text', { class: 'dag-meta-text', 'font-size': '11' });
      metaGroup.append(metaDot, metaText);
      group.append(box, statusBar, label, metaGroup);
      nodeLayer.append(group);
      entry = { group, box, statusBar, label, metaGroup, metaDot, metaText, badge: null, badgeText: null, data: node };
      nodes.set(node.conceptId, entry);
    }
    entry.data = node;
    const isRoot = node.role === 'root';
    attributes(entry.group, {
      transform: `translate(${node.x} ${node.y})`,
      'data-status': STATUSES.has(node.status) ? node.status : 'unlearned',
      'data-role': node.role || 'intermediate',
      'data-provisional': String(Boolean(node.provisional)),
      'aria-label': node.label,
    });
    attributes(entry.box, {
      width: node.width, height: node.height,
      ...(isRoot ? { fill: `url(#${uid}_root_grad)` } : {}),
    });
    if (!isRoot) entry.box.removeAttribute('fill');

    attributes(entry.statusBar, {
      x: '6', y: '10', width: '4', height: Math.max(12, node.height - 20),
    });

    const lineHeight = isRoot ? 22 : 20;
    const titleAreaH = node.height - 24;
    const startY = Math.max(21, (titleAreaH - (node.lines.length - 1) * lineHeight) / 2 + 6);
    attributes(entry.label, {
      'font-size': node.fontSize,
      'font-weight': isRoot ? '700' : '600',
      'text-anchor': isRoot ? 'middle' : 'start',
    });
    const textX = isRoot ? node.width / 2 : 18;
    const existing = [...entry.label.childNodes];
    node.lines.forEach((line, index) => {
      const span = existing[index] || make('tspan');
      if (!existing[index]) entry.label.append(span);
      attributes(span, { x: textX, y: startY + index * lineHeight });
      span.textContent = line;
    });
    for (let index = node.lines.length; index < existing.length; index++) existing[index].remove();

    const metaY = node.height - 11;
    if (isRoot) {
      entry.metaDot.setAttribute('opacity', '0');
      attributes(entry.metaText, { x: node.width / 2, y: metaY, 'text-anchor': 'middle' });
    } else {
      entry.metaDot.setAttribute('opacity', '1');
      attributes(entry.metaDot, { cx: '21', cy: metaY - 3.5 });
      attributes(entry.metaText, { x: '29', y: metaY, 'text-anchor': 'start' });
    }
    updateNodeMetaText(entry);
    syncBadge(entry, node.planStepNo);
  }

  function syncBadge(entry, stepNo) {
    const valid = Number.isInteger(stepNo) && stepNo > 0;
    if (!valid) {
      entry.badge?.remove();
      entry.badge = null;
      entry.badgeText = null;
      return;
    }
    if (!entry.badge) {
      entry.badge = make('g', { class: 'dag-plan-badge' });
      entry.badge.append(make('circle', { r: '12', fill: 'var(--dag-badge-fill, #2563eb)', stroke: 'var(--ol-bg, #ffffff)', 'stroke-width': '2' }));
      entry.badgeText = make('text', {
        'text-anchor': 'middle', 'dominant-baseline': 'central', 'font-size': '11', 'font-weight': '700', fill: 'var(--dag-badge-text, #ffffff)',
      });
      entry.badge.append(entry.badgeText);
      entry.group.append(entry.badge);
    }
    entry.badge.setAttribute('transform', `translate(${entry.data.width - 8} 4)`);
    entry.badgeText.textContent = String(stepNo);
  }

  function setLayout(nextLayout, { preserveViewport = false } = {}) {
    currentLayout = nextLayout;
    const { bounds } = nextLayout;
    attributes(bgRect, {
      x: bounds.x - 4000, y: bounds.y - 4000, width: bounds.width + 8000, height: bounds.height + 8000,
    });
    const nextEdges = new Set(nextLayout.edges.map((edge) => edge.id));
    for (const [id, entry] of edges) if (!nextEdges.has(id)) { entry.group.remove(); edges.delete(id); }
    for (const edge of nextLayout.edges) syncEdge(edge);
    const nextNodes = new Set(nextLayout.nodes.map((node) => node.conceptId));
    for (const [id, entry] of nodes) if (!nextNodes.has(id)) { entry.group.remove(); nodes.delete(id); }
    for (const node of nextLayout.nodes) syncNode(node);
    if (!preserveViewport || !camera) frameInitialView();
    else { size = measure(); draw(camera); }
    syncMinimapNodes();
    applySpotlight();
    applySearchHighlights();
  }

  function applySearchHighlights() {
    for (const [id, entry] of nodes) {
      entry.group.classList.toggle('is-search-hit', searchMatchSet.has(id));
      entry.group.classList.toggle('is-search-current', Boolean(searchCurrentId && id === searchCurrentId));
    }
  }

  function setSearchMatches(matchIds = [], currentId = '') {
    searchMatchSet = new Set(Array.isArray(matchIds) ? matchIds : []);
    searchCurrentId = String(currentId || '');
    applySearchHighlights();
  }

  function updateNodeStatuses(statuses = {}) {
    for (const [id, entry] of nodes) {
      const raw = lookup(statuses, id);
      const status = typeof raw === 'string' ? raw : raw?.status;
      if (STATUSES.has(status)) {
        entry.data.status = status;
        entry.group.setAttribute('data-status', status);
        updateNodeMetaText(entry);
        const mmRect = mmNodes.get(id);
        if (mmRect) mmRect.setAttribute('data-status', status);
      }
    }
  }

  function setSpotlight(conceptId, spotOptions = {}) {
    if (!conceptId || spotOptions.mode === 'none') {
      lockedSpotlight = null;
    } else {
      lockedSpotlight = { conceptId, mode: spotOptions.mode || 'neighbors', planStepIds: spotOptions.planStepIds || [] };
    }
    applySpotlight();
  }

  function setPlanSteps(stepMap = {}) {
    for (const [id, entry] of nodes) {
      const value = lookup(stepMap, id);
      entry.data.planStepNo = value || null;
      syncBadge(entry, value);
    }
  }

  function focusNode(id, { targetScale, offsetX = 0, offsetY = 0 } = {}) {
    const node = nodes.get(id)?.data;
    if (!node) return false;
    resize();
    const scale = clampScale(targetScale ?? Math.max(camera.scale, 0.92));
    const worldCx = node.x + node.width / 2 - offsetX / scale;
    const worldCy = node.y + node.height / 2 - offsetY / scale;
    const target = centered(worldCx, worldCy, scale, size);
    animateTo(target);
    return true;
  }

  function setCameraCenter(cx, cy, scale) {
    cancelMotion();
    size = measure();
    const safeScale = clampScale(Number.isFinite(scale) ? scale : camera?.scale || 1);
    draw(centered(cx, cy, safeScale, size));
  }

  function zoom(factor, x, y) {
    if (!Number.isFinite(factor) || factor <= 0) return;
    cancelMotion();
    const scale = clampScale(camera.scale * factor);
    const vw = size.width / scale, vh = size.height / scale;
    draw({ vx: camera.vx + x / size.width * (camera.vw - vw), vy: camera.vy + y / size.height * (camera.vh - vh), vw, vh, scale });
  }

  function getNodeRect(id) {
    const node = nodes.get(id)?.data;
    if (!node) return null;
    const { left, top } = measure();
    const x = left + (node.x - camera.vx) * camera.scale, y = top + (node.y - camera.vy) * camera.scale;
    const width = node.width * camera.scale, height = node.height * camera.scale;
    return { x, y, left: x, top: y, right: x + width, bottom: y + height, width, height };
  }

  const listen = (el, event, handler, config) => {
    el.addEventListener(event, handler, config);
    cleanup.push(() => el.removeEventListener(event, handler, config));
  };
  const targetNode = (event) => event.target.closest?.('[data-concept-id]');

  listen(svg, 'wheel', (event) => {
    event.preventDefault();
    resize();
    const unit = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? size.height : 1;
    zoom(Math.exp(-event.deltaY * unit * 0.0015), event.clientX - size.left, event.clientY - size.top);
  }, { passive: false });

  listen(svg, 'pointerdown', (event) => {
    if (event.button !== 0 || drag) return;
    cancelMotion();
    if (targetNode(event)) targetNode(event).focus?.({ preventScroll: true });
    event.preventDefault();
    drag = { id: event.pointerId, x: event.clientX, y: event.clientY, camera, moved: false };
  });

  listen(svg, 'pointermove', (event) => {
    if (drag && drag.id === event.pointerId) {
      const dx = event.clientX - drag.x, dy = event.clientY - drag.y;
      if (!drag.moved && Math.hypot(dx, dy) < 5) return;
      if (!drag.moved) svg.setPointerCapture?.(event.pointerId);
      drag.moved = true;
      svg.style.cursor = 'grabbing';
      draw({ ...drag.camera, vx: drag.camera.vx - dx / drag.camera.scale, vy: drag.camera.vy - dy / drag.camera.scale });
      return;
    }
    // Live zero-click hover lineage preview!
    const hovered = targetNode(event)?.getAttribute('data-concept-id') || '';
    if (hovered !== hoverConceptId) {
      hoverConceptId = hovered;
      if (!lockedSpotlight) applySpotlight();
      options.onNodeHover?.(hoverConceptId);
    }
  });

  function finishDrag(event) {
    if (!drag || drag.id !== event.pointerId) return;
    if (drag.moved) suppressedUntil = Date.now() + 80;
    drag = null;
    svg.style.cursor = 'grab';
    if (svg.hasPointerCapture?.(event.pointerId)) svg.releasePointerCapture(event.pointerId);
  }
  listen(svg, 'pointerup', finishDrag);
  listen(svg, 'pointercancel', finishDrag);
  listen(svg, 'lostpointercapture', finishDrag);
  listen(svg, 'pointerleave', (event) => {
    if (drag && !drag.moved) finishDrag(event);
    if (hoverConceptId) {
      hoverConceptId = '';
      if (!lockedSpotlight) applySpotlight();
      options.onNodeHover?.('');
    }
  });

  function activate(event) {
    const id = targetNode(event)?.getAttribute('data-concept-id');
    if (id && Date.now() >= suppressedUntil) options.onNodeClick?.(id, getNodeRect(id), event);
  }
  listen(svg, 'click', activate);
  listen(svg, 'keydown', (event) => {
    if (targetNode(event) && ['Enter', ' '].includes(event.key)) { event.preventDefault(); activate(event); }
  });
  listen(svg, 'dblclick', (event) => { if (!targetNode(event) && Date.now() >= suppressedUntil) fitToViewport({ animate: true }); });

  // Interactive Minimap click & drag navigation (strictly clamped to graph bounds + grab-offset preserved)
  if (mmSvg) {
    let mmGrabOffset = { dx: 0, dy: 0 };
    const eventToMinimapWorld = (event) => {
      const rect = mmSvg.getBoundingClientRect();
      if (!rect.width || !rect.height) return null;
      const vb = (mmSvg.getAttribute('viewBox') || '0 0 1 1').split(/\s+/).map(Number);
      const [vx0, vy0, vw0, vh0] = vb;
      const scaleFit = Math.min(rect.width / vw0, rect.height / vh0);
      const ox = (rect.width - vw0 * scaleFit) / 2;
      const oy = (rect.height - vh0 * scaleFit) / 2;
      return {
        x: vx0 + (event.clientX - rect.left - ox) / scaleFit,
        y: vy0 + (event.clientY - rect.top - oy) / scaleFit,
      };
    };
    const clampToBounds = (wx, wy) => {
      const b = currentLayout.bounds;
      return {
        x: Math.max(b.x, Math.min(b.x + b.width, wx)),
        y: Math.max(b.y, Math.min(b.y + b.height, wy)),
      };
    };
    listen(mmSvg, 'pointerdown', (event) => {
      if (event.button !== 0 || !currentLayout || !camera) return;
      const pt = eventToMinimapWorld(event);
      if (!pt) return;
      const b = currentLayout.bounds;
      // Ignore stray clicks deep inside empty letterbox padding outside graph bounds
      const margin = Math.max(48, Math.min(b.width, b.height) * 0.08);
      if (pt.x < b.x - margin || pt.x > b.x + b.width + margin || pt.y < b.y - margin || pt.y > b.y + b.height + margin) {
        return;
      }
      event.preventDefault();
      event.stopPropagation();
      mmDrag = event.pointerId;
      mmSvg.setPointerCapture?.(event.pointerId);
      const insideViewport = pt.x >= camera.vx && pt.x <= camera.vx + camera.vw && pt.y >= camera.vy && pt.y <= camera.vy + camera.vh;
      if (insideViewport) {
        mmGrabOffset = { dx: (camera.vx + camera.vw / 2) - pt.x, dy: (camera.vy + camera.vh / 2) - pt.y };
      } else {
        mmGrabOffset = { dx: 0, dy: 0 };
        const clamped = clampToBounds(pt.x, pt.y);
        cancelMotion();
        size = measure();
        draw(centered(clamped.x, clamped.y, camera.scale, size));
      }
    });
    listen(mmSvg, 'pointermove', (event) => {
      if (mmDrag !== event.pointerId || !currentLayout || !camera) return;
      const pt = eventToMinimapWorld(event);
      if (!pt) return;
      const clamped = clampToBounds(pt.x + mmGrabOffset.dx, pt.y + mmGrabOffset.dy);
      cancelMotion();
      size = measure();
      draw(centered(clamped.x, clamped.y, camera.scale, size));
    });
    const endMmDrag = (event) => {
      if (mmDrag !== event.pointerId) return;
      mmDrag = null;
      mmGrabOffset = { dx: 0, dy: 0 };
      if (mmSvg.hasPointerCapture?.(event.pointerId)) mmSvg.releasePointerCapture(event.pointerId);
    };
    listen(mmSvg, 'pointerup', endMmDrag);
    listen(mmSvg, 'pointercancel', endMmDrag);
  }

  setLayout(layout);
  const observer = win?.ResizeObserver ? new win.ResizeObserver(resize) : null;
  observer?.observe(container);

  return {
    setLayout,
    updateNodeStatuses,
    setSpotlight,
    setPlanSteps,
    setSearchMatches,
    focusNode,
    setCameraCenter,
    getNodeRect,
    fitToViewport,
    zoomBy(factor) { resize(); zoom(factor, size.width / 2, size.height / 2); },
    getTransform() { return { ...camera }; },
    destroy() {
      if (destroyed) return;
      destroyed = true;
      cancelMotion();
      observer?.disconnect();
      cleanup.forEach((stop) => stop());
      nodes.clear();
      edges.clear();
      mmNodes.clear();
      svg.remove();
      mmSvg?.remove();
    },
  };
}
