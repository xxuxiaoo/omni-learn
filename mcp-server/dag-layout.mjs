import { createHash } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import ELK from 'elkjs/lib/elk.bundled.js';
import { computeConceptStatus, dependencyAdjacency } from './store.mjs';

const elk = new ELK();
const ENGINE = 'elkjs-0.12.2-corridor-v3';
const cache = new Map();
const segmenter = new Intl.Segmenter(undefined, { granularity: 'grapheme' });
const active = (edge) => edge.status === 'active';
const NO_LINE_START = /^[：:、，,；;）)】。！？!?.,;)\]]$/u;

function graphemeUnits(segment) {
  if (/[^\x00-\x7F]/u.test(segment)) return 2;
  if (/[MW@%]/u.test(segment)) return 1.65;
  if (/\s/u.test(segment)) return 0.7;
  return 1.08;
}

function measureGraphemes(label) {
  const clean = String(label || '').replace(/\s+/gu, ' ').trim();
  const list = [];
  let total = 0;
  for (const { segment } of segmenter.segment(clean)) {
    const units = graphemeUnits(segment);
    total += units;
    list.push({ segment, units });
  }
  return { clean, list, total };
}

function breakPenalty(prevSeg, nextSeg) {
  if (NO_LINE_START.test(nextSeg)) return 1000;
  if (/[（(【]/u.test(nextSeg)) return -5.5;
  if (/[：:、，,；;）)】\s/·—-]/u.test(prevSeg)) return -4.0;
  if (/[A-Za-z0-9]/u.test(prevSeg) && /[A-Za-z0-9]/u.test(nextSeg)) return 4.5;
  return 0;
}

export function wrapLabelBalanced(label, maxUnitsPerLine, maxLines = 3) {
  const { clean, list, total } = measureGraphemes(label);
  if (!clean) return [''];
  if (total <= maxUnitsPerLine) return [clean];

  const desiredLines = Math.min(maxLines, Math.max(2, Math.ceil(total / maxUnitsPerLine)));
  const lines = [];
  let start = 0;

  for (let lineIdx = 0; lineIdx < desiredLines && start < list.length; lineIdx++) {
    const remainingLines = desiredLines - lineIdx;
    let remUnits = 0;
    for (let i = start; i < list.length; i++) remUnits += list[i].units;

    if (remainingLines === 1) {
      if (remUnits <= maxUnitsPerLine + 0.5) {
        lines.push(list.slice(start).map((g) => g.segment).join('').trim());
      } else {
        let acc = 0;
        let cut = start;
        while (cut < list.length && acc + list[cut].units <= maxUnitsPerLine - 1.8) {
          acc += list[cut].units;
          cut++;
        }
        lines.push(`${list.slice(start, Math.max(start + 1, cut)).map((g) => g.segment).join('').trimEnd()}…`);
      }
      start = list.length;
      break;
    }

    const ideal = remUnits / remainingLines;
    const minCutUnits = Math.max(4, ideal * 0.58);
    const maxCutUnits = Math.min(maxUnitsPerLine, Math.max(ideal * 1.28, remUnits - 4 * (remainingLines - 1)));
    let acc = 0;
    let bestCut = -1;
    let bestScore = Infinity;

    for (let i = start; i < list.length - 1; i++) {
      acc += list[i].units;
      if (acc > maxUnitsPerLine) break;
      if (NO_LINE_START.test(list[i + 1].segment)) continue; // Hard kinsoku rule: never start next line with punctuation
      if (acc < minCutUnits) continue;
      const tailUnits = remUnits - acc;
      if (tailUnits < 3.6 && remainingLines === 2) continue;
      const overflowPenalty = acc > maxCutUnits ? (acc - maxCutUnits) * 2.5 : 0;
      const score = Math.abs(acc - ideal) + breakPenalty(list[i].segment, list[i + 1].segment) + overflowPenalty;
      if (score < bestScore) {
        bestScore = score;
        bestCut = i + 1;
      }
    }

    if (bestCut <= start) {
      acc = 0;
      bestCut = start + 1;
      while (bestCut < list.length && acc + list[bestCut - 1].units <= maxUnitsPerLine) {
        acc += list[bestCut - 1].units;
        bestCut++;
      }
      if (bestCut > start + 1 && acc > maxUnitsPerLine) bestCut--;
      // Enforce kinsoku even on fallback cut: include trailing punctuation on current line or pull back 1 char
      while (bestCut < list.length && NO_LINE_START.test(list[bestCut].segment)) {
        if (bestCut > start + 1 && !NO_LINE_START.test(list[bestCut - 1].segment)) {
          bestCut--;
          break;
        }
        bestCut++;
      }
    }

    lines.push(list.slice(start, bestCut).map((g) => g.segment).join('').trim());
    start = bestCut;
  }

  return lines.filter(Boolean);
}

function collectChainSet(adjacency, focus) {
  const keep = new Set([focus]);
  const up = [focus];
  while (up.length) {
    const id = up.shift();
    for (const parentId of adjacency.dependentsById[id] || []) {
      if (!keep.has(parentId)) { keep.add(parentId); up.push(parentId); }
    }
  }
  const down = [focus];
  while (down.length) {
    const id = down.shift();
    for (const prereqId of adjacency.prereqsById[id] || []) {
      if (!keep.has(prereqId)) { keep.add(prereqId); down.push(prereqId); }
    }
  }
  return keep;
}

function projectGraph(graph, activeAdjacency, scope, focus, hidden) {
  let visibleSet;
  if (scope === 'local') {
    visibleSet = new Set([focus, ...(activeAdjacency.prereqsById[focus] || []), ...(activeAdjacency.dependentsById[focus] || [])]);
    const steps = graph.activePlan?.steps || [];
    for (const [index, step] of steps.entries()) {
      if (step.conceptId !== focus) continue;
      if (steps[index - 1]) visibleSet.add(steps[index - 1].conceptId);
      if (steps[index + 1]) visibleSet.add(steps[index + 1].conceptId);
    }
  } else if (scope === 'focus_chain') {
    visibleSet = collectChainSet(activeAdjacency, focus);
  } else {
    visibleSet = new Set(Object.keys(graph.nodes).filter((id) => !hidden.has(id)));
  }

  const ids = Object.keys(graph.nodes).filter((id) => visibleSet.has(id));
  const visible = new Set(ids);
  const baseEdges = graph.edges
    .filter((edge) => edge.status !== 'rejected' && visible.has(edge.dependentId) && visible.has(edge.prerequisiteId))
    .map((edge) => ({ ...edge }));

  if (scope !== 'full' || !hidden.size) return { ids, edges: baseEdges };

  const outgoing = Map.groupBy(graph.edges.filter(active), (edge) => edge.dependentId);
  const existingPair = new Map();
  for (const edge of baseEdges) {
    if (active(edge)) existingPair.set(`${edge.dependentId}::${edge.prerequisiteId}`, edge);
  }
  const bridges = new Map();
  for (const start of ids) {
    const walked = new Map();
    const queue = (outgoing.get(start) || []).filter((edge) => hidden.has(edge.prerequisiteId))
      .map((edge) => ({ id: edge.prerequisiteId, kind: edge.kind, via: [edge.prerequisiteId] }));
    for (let index = 0; index < queue.length; index++) {
      const { id, kind, via } = queue[index];
      const key = `${id}:${kind}`;
      const known = walked.get(key) || new Set();
      if (via.every((item) => known.has(item))) continue;
      via.forEach((item) => known.add(item));
      walked.set(key, known);
      for (const edge of outgoing.get(id) || []) {
        const to = edge.prerequisiteId;
        const nextKind = kind === 'required' && edge.kind === 'required' ? 'required' : 'supporting';
        if (hidden.has(to)) queue.push({ id: to, kind: nextKind, via: [...known, to] });
        else if (visible.has(to)) {
          const direct = existingPair.get(`${start}::${to}`);
          if (direct) {
            // Do NOT spawn a duplicate parallel bridge edge over an existing real direct edge; annotate the direct edge instead!
            const merged = new Set(direct.bridgedConceptIds || []);
            known.forEach((item) => merged.add(item));
            direct.bridgedConceptIds = [...merged].sort();
            direct.bridgedSolidCount = direct.bridgedConceptIds.length;
          } else {
            const bridgeId = `bridge:${start}:${to}:${nextKind}`;
            const bridge = bridges.get(bridgeId) || { id: bridgeId, dependentId: start, prerequisiteId: to, kind: nextKind, status: 'active', isBridge: true, via: new Set() };
            known.forEach((item) => bridge.via.add(item));
            bridges.set(bridgeId, bridge);
          }
        }
      }
    }
  }
  for (const { via, ...bridge } of bridges.values()) {
    baseEdges.push({ ...bridge, bridgedSolidCount: via.size, bridgedConceptIds: [...via].sort() });
  }
  return { ids, edges: baseEdges };
}

function classifyEdgeTiers(ids, activeEdges) {
  // Classify real active edges (ignoring synthetic bridge duplicates) into primary skeleton vs cross-layer direct edges.
  const out = new Map(ids.map((id) => [id, []]));
  for (const edge of activeEdges) out.get(edge.dependentId)?.push(edge);

  const hasIndirectPath = (start, target, skipId) => {
    const seen = new Set([start]);
    const queue = [start];
    while (queue.length) {
      const cur = queue.shift();
      for (const edge of out.get(cur) || []) {
        if (edge.id === skipId) continue;
        if (edge.prerequisiteId === target) return true;
        if (!seen.has(edge.prerequisiteId)) {
          seen.add(edge.prerequisiteId);
          queue.push(edge.prerequisiteId);
        }
      }
    }
    return false;
  };

  const tiers = new Map();
  const primaryEdges = [];
  for (const edge of activeEdges) {
    const isCross = hasIndirectPath(edge.dependentId, edge.prerequisiteId, edge.id);
    tiers.set(edge.id, isCross ? 'cross' : 'primary');
    if (!isCross) primaryEdges.push(edge);
  }
  return { tiers, primaryEdges };
}

function box(id, graph, state, activeAdjacency, local) {
  const label = state.concepts[id].name;
  const role = graph.nodes[id].role;
  const { total } = measureGraphemes(label);
  const width = role === 'root'
    ? (local ? 228 : 284)
    : local
      ? 194
      : total > 24 ? 236 : 216;
  const innerUnits = (width - 36) / 7.5;
  const lines = wrapLabelBalanced(label, innerUnits, role === 'root' ? 2 : 3);
  const lineH = role === 'root' ? 22 : 20;
  const height = role === 'root'
    ? Math.max(76, lines.length * lineH + 40)
    : Math.max(66, lines.length * lineH + 38);
  const prereqCount = (activeAdjacency.prereqsById[id] || []).length;
  const dependentCount = (activeAdjacency.dependentsById[id] || []).length;
  return {
    conceptId: id, label, role, provisional: Boolean(graph.nodes[id].provisional),
    width, height, fontSize: role === 'root' ? 16 : 14.5, lines, prereqCount, dependentCount,
  };
}

function distributePorts(count, spanStart, spanLength) {
  if (count <= 1) return [spanStart + spanLength / 2];
  const usable = spanLength * 0.64;
  const pad = (spanLength - usable) / 2;
  const step = usable / (count - 1);
  return Array.from({ length: count }, (_, idx) => spanStart + pad + idx * step);
}

function cubicPoint(p0, c1, c2, p3, t = 0.5) {
  const u = 1 - t;
  const tt = t * t, uu = u * u, uuu = uu * u, ttt = tt * t;
  return {
    x: uuu * p0.x + 3 * uu * t * c1.x + 3 * u * tt * c2.x + ttt * p3.x,
    y: uuu * p0.y + 3 * uu * t * c1.y + 3 * u * tt * c2.y + ttt * p3.y,
  };
}

function pointInsideAnyRect(x, y, rects, pad = 2) {
  for (const r of rects) {
    if (x > r.x - pad && x < r.x + r.width + pad && y > r.y - pad && y < r.y + r.height + pad) return true;
  }
  return false;
}

function cubicHitsRects(p0, c1, c2, p3, rects, samples = 96) {
  if (!rects.length) return false;
  for (let i = 1; i < samples; i++) {
    const pt = cubicPoint(p0, c1, c2, p3, i / samples);
    if (pointInsideAnyRect(pt.x, pt.y, rects, 2.5)) return true;
  }
  return false;
}

const fmtCoord = (n) => Math.round(n * 10) / 10;

function simplifyPolyline(pts) {
  const dedup = [];
  for (const p of pts) {
    const prev = dedup[dedup.length - 1];
    if (!prev || Math.hypot(p.x - prev.x, p.y - prev.y) > 0.5) dedup.push(p);
  }
  const clean = [];
  for (let i = 0; i < dedup.length; i++) {
    const p = dedup[i];
    if (clean.length >= 2) {
      const a = clean[clean.length - 2];
      const b = clean[clean.length - 1];
      const cross = (b.x - a.x) * (p.y - b.y) - (b.y - a.y) * (p.x - b.x);
      if (Math.abs(cross) < 0.5) {
        clean[clean.length - 1] = p;
        continue;
      }
    }
    clean.push(p);
  }
  return clean;
}

function polylineToRoundedPath(rawPts, maxRadius = 14) {
  const pts = simplifyPolyline(rawPts);
  if (pts.length < 2) return { pathD: '', points: pts, mid: pts[0] || { x: 0, y: 0 } };
  if (pts.length === 2) {
    const [a, b] = pts;
    return {
      pathD: `M ${fmtCoord(a.x)} ${fmtCoord(a.y)} L ${fmtCoord(b.x)} ${fmtCoord(b.y)}`,
      points: pts,
      mid: { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 },
    };
  }
  let d = `M ${fmtCoord(pts[0].x)} ${fmtCoord(pts[0].y)}`;
  for (let i = 1; i < pts.length - 1; i++) {
    const prev = pts[i - 1], cur = pts[i], next = pts[i + 1];
    const len1 = Math.hypot(cur.x - prev.x, cur.y - prev.y);
    const len2 = Math.hypot(next.x - cur.x, next.y - cur.y);
    const r = Math.min(maxRadius, len1 * 0.44, len2 * 0.44);
    if (r < 1) {
      d += ` L ${fmtCoord(cur.x)} ${fmtCoord(cur.y)}`;
      continue;
    }
    const p1x = cur.x - ((cur.x - prev.x) / len1) * r;
    const p1y = cur.y - ((cur.y - prev.y) / len1) * r;
    const p2x = cur.x + ((next.x - cur.x) / len2) * r;
    const p2y = cur.y + ((next.y - cur.y) / len2) * r;
    d += ` L ${fmtCoord(p1x)} ${fmtCoord(p1y)} Q ${fmtCoord(cur.x)} ${fmtCoord(cur.y)} ${fmtCoord(p2x)} ${fmtCoord(p2y)}`;
  }
  const last = pts[pts.length - 1];
  d += ` L ${fmtCoord(last.x)} ${fmtCoord(last.y)}`;

  // Compute exact geometric midpoint along the polyline
  const segLens = pts.slice(1).map((p, i) => Math.hypot(p.x - pts[i].x, p.y - pts[i].y));
  let rem = segLens.reduce((s, l) => s + l, 0) / 2;
  let mid = pts[0];
  for (let i = 0; i < segLens.length; i++) {
    if (rem <= segLens[i] && segLens[i] > 0) {
      const f = rem / segLens[i];
      mid = { x: pts[i].x + (pts[i + 1].x - pts[i].x) * f, y: pts[i].y + (pts[i + 1].y - pts[i].y) * f };
      break;
    }
    rem -= segLens[i];
  }
  return { pathD: d, points: pts, mid };
}

function buildBands(nodes, isRight) {
  // Cluster nodes strictly by overlapping primary-axis intervals so every band is a clean row (DOWN) or column (RIGHT).
  const sorted = [...nodes].sort((a, b) => (isRight ? a.x - b.x : a.y - b.y));
  const bands = [];
  for (const node of sorted) {
    const start = isRight ? node.x : node.y;
    const end = isRight ? node.x + node.width : node.y + node.height;
    const cur = bands[bands.length - 1];
    if (cur && start < cur.end - 4) {
      cur.nodes.push(node);
      cur.start = Math.min(cur.start, start);
      cur.end = Math.max(cur.end, end);
    } else {
      bands.push({ index: bands.length, start, end, nodes: [node] });
    }
  }

  let globalMinCross = Infinity, globalMaxCross = -Infinity;
  for (const n of nodes) {
    const cs = isRight ? n.y : n.x;
    const ce = isRight ? n.y + n.height : n.x + n.width;
    if (cs < globalMinCross) globalMinCross = cs;
    if (ce > globalMaxCross) globalMaxCross = ce;
  }
  if (!Number.isFinite(globalMinCross)) { globalMinCross = 0; globalMaxCross = 200; }

  const GAP_PAD = 7;
  for (const band of bands) {
    band.nodes.sort((a, b) => (isRight ? a.y - b.y : a.x - b.x));
    const gaps = [];
    const first = band.nodes[0];
    const firstStart = isRight ? first.y : first.x;
    gaps.push({
      id: `${band.index}:L`, isOuter: true, side: -1,
      min: globalMinCross - 240, max: firstStart - GAP_PAD,
      anchor: firstStart - 22, used: 0,
    });
    for (let i = 0; i < band.nodes.length - 1; i++) {
      const left = band.nodes[i], right = band.nodes[i + 1];
      const lo = (isRight ? left.y + left.height : left.x + left.width) + GAP_PAD;
      const hi = (isRight ? right.y : right.x) - GAP_PAD;
      if (hi >= lo) {
        gaps.push({
          id: `${band.index}:${i}`, isOuter: false, side: 0,
          min: lo, max: hi, anchor: (lo + hi) / 2, used: 0,
        });
      }
    }
    const last = band.nodes[band.nodes.length - 1];
    const lastEnd = isRight ? last.y + last.height : last.x + last.width;
    gaps.push({
      id: `${band.index}:R`, isOuter: true, side: 1,
      min: lastEnd + GAP_PAD, max: globalMaxCross + 240,
      anchor: lastEnd + 22, used: 0,
    });
    band.gaps = gaps;
  }

  return { bands, globalMinCross, globalMaxCross };
}

function allocateGapCoord(gap) {
  const k = gap.used++;
  if (gap.isOuter) {
    return gap.side < 0 ? gap.anchor - k * 8 : gap.anchor + k * 8;
  }
  const width = Math.max(0, gap.max - gap.min);
  if (width < 2) return (gap.min + gap.max) / 2;
  // Spread lanes smoothly around gap center, strictly inside [gap.min, gap.max]
  const offsetIndex = k === 0 ? 0 : (k % 2 === 1 ? Math.ceil(k / 2) : -Math.ceil(k / 2));
  const step = Math.min(7, width / 6);
  const candidate = gap.anchor + offsetIndex * step;
  return Math.max(gap.min + 1, Math.min(gap.max - 1, candidate));
}

function allocateChannelCoord(chStart, chEnd, usageMap, key) {
  const safeMin = chStart + 10;
  const safeMax = chEnd - 10;
  if (safeMax <= safeMin) return (chStart + chEnd) / 2;
  const k = usageMap.get(key) || 0;
  usageMap.set(key, k + 1);
  const center = (safeMin + safeMax) / 2;
  const offsetIndex = k === 0 ? 0 : (k % 2 === 1 ? Math.ceil(k / 2) : -Math.ceil(k / 2));
  const step = Math.min(7, (safeMax - safeMin) / 8);
  return Math.max(safeMin + 1, Math.min(safeMax - 1, center + offsetIndex * step));
}

function routeEdgeZeroCollision({ edge, start, end, from, to, bands, globalMinCross, globalMaxCross, isRight, allNodes, channelUsage }) {
  const obstacles = allNodes.filter((n) => n.conceptId !== edge.dependentId && n.conceptId !== edge.prerequisiteId);
  const rFrom = from.layerIndex;
  const rTo = to.layerIndex;
  const layerSpan = Math.max(1, rTo - rFrom);

  // 1) Backward or same-layer edge (e.g. a candidate cycle edge): route cleanly via outer side corridor!
  if (rTo <= rFrom) {
    const startCross = isRight ? start.y : start.x;
    const endCross = isRight ? end.y : end.x;
    const midCross = (startCross + endCross) / 2;
    const useLeft = Math.abs(midCross - globalMinCross) <= Math.abs(globalMaxCross - midCross);
    const outerKey = `outer:${useLeft ? 'L' : 'R'}`;
    const k = channelUsage.get(outerKey) || 0;
    channelUsage.set(outerKey, k + 1);
    const outerCross = useLeft ? globalMinCross - 36 - k * 10 : globalMaxCross + 36 + k * 10;
    const exitStub = isRight ? bands[rFrom].end + 18 : bands[rFrom].end + 18;
    const entryStub = isRight ? bands[rTo].start - 18 : bands[rTo].start - 18;
    const raw = !isRight
      ? [
          start,
          { x: start.x, y: exitStub },
          { x: outerCross, y: exitStub },
          { x: outerCross, y: entryStub },
          { x: end.x, y: entryStub },
          end,
        ]
      : [
          start,
          { x: exitStub, y: start.y },
          { x: exitStub, y: outerCross },
          { x: entryStub, y: outerCross },
          { x: entryStub, y: end.y },
          end,
        ];
    const { pathD, points, mid } = polylineToRoundedPath(raw, 14);
    return { pathD, sections: [points], labelPoint: edge.bridgedSolidCount ? mid : null, layerSpan };
  }

  // 2) Try silky smooth direct cubic Bezier S-curve first — accept ONLY if ZERO third-party card collisions!
  const primaryDelta = isRight ? end.x - start.x : end.y - start.y;
  const tension = Math.min(Math.max(40, primaryDelta * 0.48), Math.max(115, primaryDelta * 0.5));
  const c1 = !isRight ? { x: start.x, y: start.y + tension } : { x: start.x + tension, y: start.y };
  const c2 = !isRight ? { x: end.x, y: end.y - tension } : { x: end.x - tension, y: end.y };

  if (!cubicHitsRects(start, c1, c2, end, obstacles, 120)) {
    const pathD = `M ${fmtCoord(start.x)} ${fmtCoord(start.y)} C ${fmtCoord(c1.x)} ${fmtCoord(c1.y)}, ${fmtCoord(c2.x)} ${fmtCoord(c2.y)}, ${fmtCoord(end.x)} ${fmtCoord(end.y)}`;
    const mid = cubicPoint(start, c1, c2, end, 0.5);
    return { pathD, sections: [[start, c1, c2, end]], labelPoint: edge.bridgedSolidCount ? mid : null, layerSpan };
  }

  // 3) Guaranteed 0-collision smooth-rounded corridor routing through open inter-band channels & inter-card gaps!
  const makePt = (mainAxis, crossAxis) => (isRight ? { x: mainAxis, y: crossAxis } : { x: crossAxis, y: mainAxis });
  const startCross = isRight ? start.y : start.x;
  const endCross = isRight ? end.y : end.x;
  const rawPts = [start];

  if (rTo === rFrom + 1) {
    // Open channel strictly between band rFrom and band rTo (zero cards exist here!)
    const chanMain = allocateChannelCoord(bands[rFrom].end, bands[rTo].start, channelUsage, `ch:${rFrom}`);
    rawPts.push(makePt(chanMain, startCross), makePt(chanMain, endCross), end);
  } else {
    // Multi-band corridor: step through open vertical/horizontal gaps in every intermediate band m (rFrom < m < rTo)
    let curCross = startCross;
    let firstChanMain = allocateChannelCoord(bands[rFrom].end, bands[rFrom + 1].start, channelUsage, `ch:${rFrom}`);
    for (let m = rFrom + 1; m < rTo; m++) {
      const t = (m - rFrom) / (rTo - rFrom);
      const targetCross = startCross + (endCross - startCross) * t;
      // Pick the gap in band m minimizing movement from curCross and staying close to targetCross
      const bandGaps = bands[m].gaps;
      let bestGap = bandGaps[0];
      let bestCost = Infinity;
      for (const g of bandGaps) {
        const clampedPrev = Math.max(g.min, Math.min(g.max, curCross));
        const distFromCur = Math.abs(clampedPrev - curCross);
        const distFromTarget = Math.abs(g.anchor - targetCross);
        const outerBias = g.isOuter ? 28 : 0;
        const crowdBias = g.used * 6;
        const cost = distFromCur * 0.65 + distFromTarget * 0.55 + outerBias + crowdBias;
        if (cost < bestCost) {
          bestCost = cost;
          bestGap = g;
        }
      }
      const gapCross = allocateGapCoord(bestGap);
      const enterMain = m === rFrom + 1
        ? firstChanMain
        : allocateChannelCoord(bands[m - 1].end, bands[m].start, channelUsage, `ch:${m - 1}`);
      if (m === rFrom + 1) {
        rawPts.push(makePt(enterMain, startCross), makePt(enterMain, gapCross));
      } else if (Math.abs(gapCross - curCross) > 1) {
        rawPts.push(makePt(enterMain, curCross), makePt(enterMain, gapCross));
      }
      curCross = gapCross;
    }
    const lastChanMain = allocateChannelCoord(bands[rTo - 1].end, bands[rTo].start, channelUsage, `ch:${rTo - 1}`);
    rawPts.push(makePt(lastChanMain, curCross), makePt(lastChanMain, endCross), end);
  }

  const { pathD, points, mid } = polylineToRoundedPath(rawPts, 14);
  return { pathD, sections: [points], labelPoint: edge.bridgedSolidCount ? mid : null, layerSpan };
}

async function geometry(graph, state, projection, activeAdjacency, { local, direction }) {
  const boxes = projection.ids.map((id) => box(id, graph, state, activeAdjacency, local));
  const activeEdges = projection.edges.filter(active);
  const { tiers, primaryEdges } = classifyEdgeTiers(projection.ids, activeEdges);

  const layoutEdges = projection.ids.length > 18 && primaryEdges.length >= projection.ids.length - 1
    ? primaryEdges
    : activeEdges;

  const isRight = direction === 'RIGHT';
  const occupancy = await elk.layout({
    id: 'layout',
    layoutOptions: {
      'elk.algorithm': 'layered',
      'elk.direction': direction,
      'elk.edgeRouting': 'SPLINES',
      'elk.layered.layering.strategy': 'NETWORK_SIMPLEX',
      'elk.layered.crossingMinimization.strategy': 'LAYER_SWEEP',
      'elk.layered.thoroughness': projection.ids.length > 30 ? '40' : '25',
      'elk.layered.nodePlacement.strategy': 'NETWORK_SIMPLEX',
      'elk.spacing.nodeNode': local ? '28' : '40',
      'elk.layered.spacing.nodeNodeBetweenLayers': local ? '72' : isRight ? '104' : '94',
      'elk.padding': '[top=36,left=36,bottom=36,right=36]',
    },
    children: boxes.map(({ conceptId, width, height }) => ({ id: conceptId, width, height })),
    edges: layoutEdges.map((edge) => ({ id: edge.id, sources: [edge.dependentId], targets: [edge.prerequisiteId] })),
  });

  const positions = new Map(occupancy.children.map((child) => [child.id, child]));
  const nodes = boxes.map((node) => {
    const pos = positions.get(node.conceptId);
    return { ...node, x: pos.x, y: pos.y };
  });

  const { bands, globalMinCross, globalMaxCross } = buildBands(nodes, isRight);
  for (const band of bands) {
    for (const node of band.nodes) node.layerIndex = band.index;
  }

  // Distributed fan-out ports along every node's exit and entry edges, sorted by peer coordinate.
  const nodeMap = new Map(nodes.map((n) => [n.conceptId, n]));
  const outByNode = new Map(nodes.map((n) => [n.conceptId, []]));
  const inByNode = new Map(nodes.map((n) => [n.conceptId, []]));
  for (const edge of projection.edges) {
    outByNode.get(edge.dependentId)?.push(edge);
    inByNode.get(edge.prerequisiteId)?.push(edge);
  }

  const startPorts = new Map();
  const endPorts = new Map();
  for (const node of nodes) {
    const outs = outByNode.get(node.conceptId) || [];
    outs.sort((a, b) => {
      const na = nodeMap.get(a.prerequisiteId), nb = nodeMap.get(b.prerequisiteId);
      const ca = isRight ? na.y + na.height / 2 : na.x + na.width / 2;
      const cb = isRight ? nb.y + nb.height / 2 : nb.x + nb.width / 2;
      return ca - cb || a.id.localeCompare(b.id);
    });
    const outCoords = distributePorts(outs.length, isRight ? node.y : node.x, isRight ? node.height : node.width);
    outs.forEach((edge, i) => {
      startPorts.set(edge.id, isRight
        ? { x: node.x + node.width, y: outCoords[i] }
        : { x: outCoords[i], y: node.y + node.height });
    });

    const ins = inByNode.get(node.conceptId) || [];
    ins.sort((a, b) => {
      const na = nodeMap.get(a.dependentId), nb = nodeMap.get(b.dependentId);
      const ca = isRight ? na.y + na.height / 2 : na.x + na.width / 2;
      const cb = isRight ? nb.y + nb.height / 2 : nb.x + nb.width / 2;
      return ca - cb || a.id.localeCompare(b.id);
    });
    const inCoords = distributePorts(ins.length, isRight ? node.y : node.x, isRight ? node.height : node.width);
    ins.forEach((edge, i) => {
      endPorts.set(edge.id, isRight
        ? { x: node.x, y: inCoords[i] }
        : { x: inCoords[i], y: node.y });
    });
  }

  const channelUsage = new Map();
  // Route primary edges first so they claim the straightest inner channels, then cross & candidate edges cleanly take adjacent lanes.
  const orderedEdges = [...projection.edges].sort((a, b) => {
    const ta = a.status === 'candidate' ? 2 : tiers.get(a.id) === 'cross' ? 1 : 0;
    const tb = b.status === 'candidate' ? 2 : tiers.get(b.id) === 'cross' ? 1 : 0;
    return ta - tb || a.id.localeCompare(b.id);
  });

  const routedById = new Map();
  for (const edge of orderedEdges) {
    const from = nodeMap.get(edge.dependentId);
    const to = nodeMap.get(edge.prerequisiteId);
    const start = startPorts.get(edge.id);
    const end = endPorts.get(edge.id);
    const tier = edge.status === 'candidate' ? 'candidate' : (tiers.get(edge.id) || 'primary');
    const routed = routeEdgeZeroCollision({
      edge, start, end, from, to, bands, globalMinCross, globalMaxCross, isRight, allNodes: nodes, channelUsage,
    });
    const { id, dependentId, prerequisiteId, kind, status, bridgedSolidCount = 0, bridgedConceptIds = [] } = edge;
    routedById.set(id, {
      id, dependentId, prerequisiteId, kind, status, tier, layerSpan: routed.layerSpan,
      bridgedSolidCount, bridgedConceptIds, pathD: routed.pathD, sections: routed.sections, labelPoint: routed.labelPoint,
    });
  }
  const edges = projection.edges.map((e) => routedById.get(e.id));

  let minX = 0, minY = 0, maxX = occupancy.width, maxY = occupancy.height;
  for (const node of nodes) {
    if (node.x - 24 < minX) minX = node.x - 24;
    if (node.y - 24 < minY) minY = node.y - 24;
    if (node.x + node.width + 24 > maxX) maxX = node.x + node.width + 24;
    if (node.y + node.height + 24 > maxY) maxY = node.y + node.height + 24;
  }
  for (const edge of edges) {
    for (const pt of edge.sections?.[0] || []) {
      if (pt.x - 24 < minX) minX = pt.x - 24;
      if (pt.y - 24 < minY) minY = pt.y - 24;
      if (pt.x + 24 > maxX) maxX = pt.x + 24;
      if (pt.y + 24 > maxY) maxY = pt.y + 24;
    }
  }

  return {
    nodes,
    edges,
    bounds: { x: Math.floor(minX), y: Math.floor(minY), width: Math.ceil(maxX - minX), height: Math.ceil(maxY - minY) },
  };
}

export async function computeDagLayout(graph, state, { scope = 'full', direction = 'DOWN', focusConceptId = '', hideSolid = false, today } = {}) {
  if (!['full', 'local', 'focus_chain'].includes(scope)) throw new Error(`Invalid layout scope: ${scope}`);
  if (!['DOWN', 'RIGHT'].includes(direction)) throw new Error(`Invalid layout direction: ${direction}`);
  if (!graph.nodes[graph.rootConceptId]) throw new Error('Graph root is required for layout');
  const focus = focusConceptId || graph.activePlan?.steps[0]?.conceptId || graph.rootConceptId;
  if (!Object.hasOwn(graph.nodes, focus)) throw new Error(`Unknown graph focus: ${focus}`);
  const start = performance.now();
  // Official dependency topology excludes unconfirmed candidate edges (they are rendered separately in amber dashed style).
  const adjacency = dependencyAdjacency(graph, active);
  const statuses = Object.fromEntries(Object.keys(graph.nodes).map((id) => [id, computeConceptStatus(id, state, today).status]));
  const hidden = new Set(hideSolid && scope === 'full' ? Object.keys(statuses).filter((id) =>
    id !== graph.rootConceptId && statuses[id] === 'solid' && graph.edges.some((edge) => active(edge) && edge.dependentId === id)) : []);
  const digest = (data) => createHash('sha256').update(JSON.stringify(data)).digest('hex');
  const solidSetHash = digest([...hidden].sort());
  const shape = digest([graph.nodes, graph.edges.map(({ id, dependentId, prerequisiteId, kind, status }) =>
    [id, dependentId, prerequisiteId, kind, status]), Object.keys(graph.nodes).map((id) => state.concepts[id].name),
    scope === 'local' ? graph.activePlan?.steps.map((step) => step.conceptId) : null]);
  const key = JSON.stringify([state.slug, graph.id, graph.graphRevision, scope, direction, focus, hideSolid, solidSetHash, ENGINE, shape]);
  let pending = cache.get(key);
  const cacheHit = Boolean(pending);
  if (pending) cache.delete(key);
  else pending = geometry(graph, state, projectGraph(graph, adjacency, scope, focus, hidden), adjacency, { local: scope === 'local', direction });
  cache.set(key, pending);
  if (cache.size > 32) cache.delete(cache.keys().next().value);
  let result;
  try { result = structuredClone(await pending); }
  catch (error) { if (cache.get(key) === pending) cache.delete(key); throw error; }
  const planSteps = new Map();
  for (const step of graph.activePlan?.steps || []) if (!planSteps.has(step.conceptId)) planSteps.set(step.conceptId, step.stepNo);
  return {
    graphId: graph.id, graphRevision: graph.graphRevision, scope, direction, focusConceptId: focus, hideSolid,
    ...result,
    adjacency,
    nodes: result.nodes.map((node) => ({ ...node, status: statuses[node.conceptId], planStepNo: planSteps.get(node.conceptId) || null })),
    meta: { engine: 'elkjs-layered-bezier', layoutMs: performance.now() - start, cacheHit, nodeCount: result.nodes.length, edgeCount: result.edges.length },
  };
}
