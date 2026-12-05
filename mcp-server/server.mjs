#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { SLUG_RE, ID_RE } from './sanitize.mjs';
import {
  calibrateConcept, commitStudioTransaction, computeRetrievability, daysBetweenIso,
  dependencyPlanningMetrics, getPage, getWarmupPack, getWorkspaceRevision, listPages, listSubjects,
  loadState, projectConceptStatuses, projectUnifiedReviewQueue, readProfile, resolveHome, reviewItem, todayIso,
} from './store.mjs';
import { computeDagLayout } from './dag-layout.mjs';
import { exportStudyGuide } from './exporter.mjs';
import { loadSourceDocument } from './doc-bridge.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const APP_URI = 'ui://omni-learn/app.html';
export const APP_MIME = 'text/html;profile=mcp-app';
const APP = { ui: { visibility: ['app'] } };
const PANE = { ui: { resourceUri: APP_URI }, 'com.google.antigravity/ui': {
  entrypoints: [{ type: 'aux_pane', title: 'Omni-Learn' }, { type: 'global', title: 'Omni-Learn' }],
} };
const READ = { readOnlyHint: true, destructiveHint: false, openWorldHint: false };
const id = z.string().regex(ID_RE);
const slug = z.string().regex(SLUG_RE);
const date = z.string().regex(/^\d{4}-\d{2}-\d{2}$/u).refine((value) => {
  const parsed = new Date(`${value}T00:00:00Z`);
  return Number.isFinite(+parsed) && parsed.toISOString().slice(0, 10) === value;
});
const nonempty = z.string().trim().min(1);
const text = z.string().optional();
const minutes = z.number().int().positive();
const revision = z.number().int().nonnegative();
const controls = { today: date.optional(), operationId: id.optional(), expectedRevision: revision.optional() };
const status = z.enum(['unlearned', 'shallow', 'review', 'solid']);
const section = z.enum(['overview', 'topology', 'memory', 'history', 'evidence']);
const energy = z.enum(['low', 'medium', 'high']);
const view = z.enum(['learn', 'map', 'review']);
const filters = z.enum(['due', 'all', 'flashcard', 'mistake', 'concept']);
const association = { conceptIds: z.array(id).min(1).optional(), conceptId: id.optional(), topic: text };
const identity = { conceptId: id.optional(), name: nonempty.optional(), aliases: z.array(nonempty).optional(),
  categories: z.array(z.union([nonempty, z.array(nonempty)])).optional(), summary: text, learningObjective: text, source: text };
const node = z.object({ ...identity, role: z.enum(['root', 'intermediate', 'foundation']).optional(),
  whyNeeded: text, foundationReason: text, subQuestions: z.array(id).optional() });
const anchor = z.object({ pageId: id.optional(), pageRevision: revision.optional(), noteId: id.optional(), quote: text, source: text });
const edgeKind = z.enum(['required', 'supporting', 'candidate']);
const edgeFields = { id: id.optional(), dependentId: id, kind: edgeKind.optional(), reason: text, condition: text, sourceAnchor: anchor.optional() };
const graphDraft = z.object({ draftId: id.optional(), graphId: id.optional(), title: text, rootConceptId: id.optional(),
  scopeNote: text, subQuestions: z.array(z.object({ id, question: nonempty })).optional(), nodes: z.array(node).optional(),
  edges: z.array(z.object({ ...edgeFields, prerequisiteId: id, status: z.enum(['active', 'candidate', 'rejected']).optional() })).optional(),
  commit: z.boolean().optional() });
const discovery = z.object({ ...edgeFields, graphId: id.optional(), prerequisiteId: id.optional(), prerequisite: node.optional() });
const microUpdate = { status: z.enum(['pending', 'passed', 'deferred', 'failed']), learnerAnswer: text, feedback: text,
  attemptId: id.optional(), assisted: z.boolean().optional(), level: z.number().int().min(1).max(4).optional() };
const page = z.object({ ...association, id: id.optional(), title: nonempty.optional(), kind: z.enum(['whiteboard', 'reading', 'retell_diff', 'quiz', 'defense']).optional(),
  graphId: z.union([id, z.literal('')]).optional(), parentPageId: z.union([id, z.literal('')]).optional(),
  summary: text, svg: text, colorTag: text, anchor: z.unknown().optional(),
  stack: z.array(z.object({ topic: nonempty, level: text, pageId: text })).optional(),
  prereqTerms: z.array(z.object({ term: nonempty, brief: nonempty })).optional(),
  steps: z.array(z.object({ say: nonempty }).passthrough()).optional(),
  whitebox: z.object({ premises: z.array(nonempty), derivation: nonempty, counterExample: text, source: text }).optional(),
  readingMeta: z.object({ sourceTitle: nonempty }).passthrough().optional(),
  readingBlocks: z.array(z.object({ text: nonempty }).passthrough()).optional(),
  retell: z.object({ learnerText: nonempty, verdict: nonempty, learnerSvg: nonempty, correctedSvg: nonempty,
    modelName: nonempty, gaps: z.array(z.string()).optional() }).optional(),
  quiz: z.object({ intro: text, items: z.array(z.object({ prompt: nonempty, hint: text, rubric: text, isDemo: z.boolean().optional() }).passthrough()) }).passthrough().optional(),
  defense: z.object({ committeeQuestion: nonempty, whyAsked: text, standard30sScript: text }).passthrough().optional(),
  microCheck: z.object({ mode: z.enum(['explain', 'spot_error', 'variant']).optional(), prompt: nonempty, contextText: text, hint: text, rubric: text }).optional(),
  contrastTable: z.object({ title: text, columns: z.array(z.string()), rows: z.array(z.array(z.string())) }).optional(),
  blackboxTerms: z.array(z.unknown()).optional(), nextRecommendation: z.unknown().optional(),
});
const outline = z.array(z.unknown());
const subjectInit = z.object({ title: nonempty.optional(), mode: z.enum(['theory', 'tech_practice', 'project_defense']).optional(),
  goal: text, deadline: text, outline: outline.optional(), sources: z.array(z.unknown()).optional() });
const assessment = z.object({ attemptId: id, status: z.enum(['passed', 'failed']), kind: z.enum(['quiz', 'retell', 'defense', 'transfer']),
  evidence: nonempty, level: z.number().int().min(1).max(5).optional(), assisted: z.boolean().optional() });
const memoryUpdate = z.object({ ...identity, topic: text, exposure: z.enum(['studied', 'quick_explain']).optional(), pageId: id.optional(),
  level: z.number().int().min(0).max(5).optional(), pendingVerification: z.boolean().optional(), pendingReason: text,
  nextCheckAt: z.union([date, z.literal('')]).optional(), assessment: assessment.optional() });
const studyPlan = z.object({ graphId: id.optional(), requestId: id.optional(), planId: id.optional(), graphRevision: revision, stateRevision: revision,
  availableMinutes: minutes.optional(), rationale: nonempty, steps: z.array(z.object({ stepNo: z.number().int().positive().optional(),
    conceptId: id, action: z.enum(['learn', 'deep_dive', 'quick_explain', 'review', 'diagnose', 'revisit', 'assess']),
    estMinutes: minutes, why: nonempty, passCriteria: nonempty, fallbackAction: nonempty })).min(1) });
const transaction = {
  subjectInit: subjectInit.optional(), graphDraft: graphDraft.optional(), commitGraph: z.object({ graphId: id }).optional(),
  discoveredDependencies: z.array(discovery).optional(),
  previousMicroCheckUpdate: z.object({ pageId: id.optional(), ...microUpdate }).optional(), page: page.optional(),
  marginNote: z.object({ id: id.optional(), targetPageId: id, conceptId: id.optional(), term: nonempty,
    explanation: nonempty, anchorText: text, miniSvg: text, expandedPageId: id.optional(), pagination: z.unknown().optional() }).optional(),
  studyPlan: studyPlan.optional(), memoryUpdates: z.array(memoryUpdate).optional(),
  flashcards: z.array(z.object({ ...association, id: id.optional(), front: nonempty, back: nonempty, source: text, isDemo: z.boolean().optional(), dueToday: z.boolean().optional() })).optional(),
  mistakes: z.array(z.object({ ...association, id: id.optional(), question: nonempty, gap: nonempty, fix: nonempty, kind: text,
    quizPageId: id.optional(), quizItemIndex: revision.optional(), isDemo: z.boolean().optional() })).optional(),
  resolveMistakeIds: z.array(id).optional(),
  detailNote: z.object({ ...association, essence: nonempty, definition: nonempty, derivation: nonempty, boundary: nonempty, source: text }).optional(),
};

const result = (structuredContent, message = 'OK') => ({ content: [{ type: 'text', text: message }], structuredContent });
const bytes = (value) => Buffer.byteLength(JSON.stringify(value), 'utf8');
const statusesCount = (ids, statuses) => {
  const counts = { unlearned: 0, shallow: 0, review: 0, solid: 0 };
  for (const conceptId of ids) counts[statuses[conceptId].status]++;
  return counts;
};
const graphRef = ({ id, title, rootConceptId, scopeNote, status, graphRevision, updatedAt, nodes, edges, activePlan }, statuses) => ({
  id, title, rootConceptId, scopeNote, status, graphRevision, updatedAt, nodeIds: Object.keys(nodes), nodeCount: Object.keys(nodes).length, edgeCount: edges.length,
  candidateCount: edges.filter((edge) => edge.status === 'candidate').length,
  candidates: edges.filter((edge) => edge.status === 'candidate'), counts: statusesCount(Object.keys(nodes), statuses), activePlan,
});
const openMistakes = (state) => state.mistakes.filter((item) => !item.isDemo && item.status !== 'resolved');
const debt = (state) => Object.entries(state.learningRecords).filter(([, item]) => item.mastery.pendingVerification)
  .map(([conceptId, item]) => ({ conceptId, name: state.concepts[conceptId].name, pendingReason: item.mastery.pendingReason,
    level: item.mastery.level, verifiedLevel: item.mastery.verifiedLevel, lastStudiedAt: item.exposure.lastStudiedAt }));
const metadata = ({ slug, title, mode, goal, deadline, createdAt, updatedAt, activeGraphId, activePageId, traceStack, sources }) =>
  ({ slug, title, mode, goal, deadline, createdAt, updatedAt, activeGraphId, activePageId, traceStack, sources });

function workspace(home, { slug: requested, today, view = 'learn', reviewFilter = 'due' }) {
  const d = todayIso(today);
  const subjects = listSubjects(home, d);
  const selected = requested || subjects[0]?.slug;
  const state = selected && loadState(home, selected, d);
  if (!state) return { schemaVersion: 3, today: d, view, subjects, subject: null, revision: 0, concepts: {}, learningRecords: {}, statuses: {},
    conceptRedirects: {}, dependencyGraphs: [], pages: [], activePage: null, reviewQueue: null, warmupPack: getWarmupPack(home, selected, d, null) };
  const statuses = projectConceptStatuses(state, d);
  return { schemaVersion: 3, today: d, view, subjects, subject: metadata(state), revision: state.revision,
    concepts: state.concepts, conceptRedirects: state.conceptRedirects, statuses,
    learningRecords: Object.fromEntries(Object.entries(state.learningRecords).map(([key, entry]) => {
      const { attempts, ...mastery } = entry.mastery;
      return [key, { ...entry, mastery: { ...mastery, attemptCount: attempts.length } }];
    })),
    dependencyGraphs: Object.values(state.dependencyGraphs).map((graph) => graphRef(graph, statuses)), pages: listPages(home, selected, state),
    activePage: state.activePageId ? getPage(home, selected, state.activePageId, state) : null,
    reviewQueue: projectUnifiedReviewQueue(state, { filter: reviewFilter, today: d }), warmupPack: getWarmupPack(home, selected, d, state),
  };
}

const PAGE_BYTES = 24 * 1024;
const TTL_MS = 30 * 60 * 1000;
const HISTORY_LIMIT = 40;
const paired = (data) => Object.entries(data).map(([type, value]) => ({ type, value }));

function cardEvidence(item, today) {
  const recalled = item.reps > 0 || item.lapses > 0;
  return { id: item.id, conceptIds: item.conceptIds, stabilityDays: item.stabilityDays ?? null, difficulty: item.difficulty ?? null,
    reps: item.reps ?? 0, lapses: item.lapses ?? 0, streak: item.streak ?? 0, lastReviewedAt: item.lastReviewedAt || '',
    nextReviewAt: item.nextReviewAt || '', lastOutcome: item.lastOutcome || '', schedulerVersion: item.schedulerVersion || '',
    R: recalled ? computeRetrievability(item, today) : null,
    dueInDays: item.nextReviewAt ? daysBetweenIso(today, item.nextReviewAt) - daysBetweenIso(item.nextReviewAt, today) : null };
}

function planSections(home, state, graph, options) {
  const { today } = options;
  const slug = state.slug;
  const statuses = projectConceptStatuses(state, today);
  const pages = listPages(home, slug, state).sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)) || b.id.localeCompare(a.id));
  const linked = (item) => item.conceptIds?.some((conceptId) => Object.hasOwn(graph.nodes, conceptId));
  const metrics = dependencyPlanningMetrics(graph, statuses);
  const recent = pages.slice(0, HISTORY_LIMIT);
  const hotspotMap = new Map();
  for (const ref of recent) {
    if (!ref.marginNoteCount) continue;
    for (const note of getPage(home, slug, ref.id, state)?.marginNotes || []) {
      const key = note.conceptId || note.term;
      const hotspot = hotspotMap.get(key) || { conceptId: note.conceptId || '', term: note.term, count: 0, anchors: [] };
      hotspot.count++;
      hotspot.anchors.push({ pageId: ref.id, noteId: note.id, anchorText: note.anchorText, createdAt: note.createdAt });
      hotspotMap.set(key, hotspot);
    }
  }
  const hotspots = [...hotspotMap.values()].sort((a, b) => b.count - a.count);
  const { candidates, activePlan, ...overview } = graphRef(graph, statuses);
  return {
    overview: paired({ subject: metadata(state), constraints: options, profile: readProfile(home, slug), graph: { ...overview, subQuestions: graph.subQuestions },
      activePlan, outerFringe: metrics.outerFringe, innerFringe: metrics.innerFringe, blockers: metrics.blockers,
      historyCoverage: { limit: HISTORY_LIMIT, totalPages: pages.length, includedPages: recent.length, totalReviewEvents: state.reviewEvents.length },
      scheduling: { statusDate: today, loadIsHeuristic: true } }),
    topology: [
      ...Object.values(graph.nodes).map((entry) => ({ type: 'node', value: { ...entry, concept: state.concepts[entry.conceptId],
        unmetRequired: metrics.unsatisfiedById[entry.conceptId] || [], estimatedLoad: metrics.loadById[entry.conceptId] || null } })),
      ...graph.edges.map((value) => ({ type: 'edge', value })),
    ],
    memory: [
      ...Object.keys(graph.nodes).map((conceptId) => ({ type: 'conceptMemory', value: { conceptId, status: statuses[conceptId],
        ...state.learningRecords[conceptId], mastery: { ...state.learningRecords[conceptId].mastery,
          attempts: undefined, attemptCount: state.learningRecords[conceptId].mastery.attempts.length } } })),
      ...state.flashcards.filter((item) => !item.isDemo && linked(item)).map((item) => ({ type: 'flashcardMemory', value: cardEvidence(item, today) })),
      ...openMistakes(state).filter(linked).map((item) => ({ type: 'mistakeMemory', value: cardEvidence(item, today) })),
    ],
    history: [
      ...paired({ activePage: pages.find((item) => item.id === state.activePageId) || null, traceStack: state.traceStack }),
      ...recent.map((value) => ({ type: 'page', value })),
      ...state.reviewEvents.slice(-HISTORY_LIMIT).reverse().map((value) => ({ type: 'reviewEvent', value })),
      ...hotspots.map((value) => ({ type: 'marginHotspot', value })),
    ],
    evidence: [
      ...openMistakes(state).map(({ id, conceptIds, question, gap, fix, kind, createdAt, quizPageId, quizItemIndex }) =>
        ({ type: 'openMistake', value: { id, conceptIds, question, gap, fix, kind, createdAt, quizPageId, quizItemIndex } })),
      ...debt(state).map((value) => ({ type: 'verificationDebt', value })),
      ...Object.keys(graph.nodes).flatMap((conceptId) => {
        const attempts = state.learningRecords[conceptId].mastery.attempts;
        return attempts.slice(-5).map((attempt) => ({ type: 'assessment', value: { conceptId, ...attempt } }));
      }),
    ],
  };
}

function splitLargeRows(rows) {
  return rows.flatMap((row, rowIndex) => {
    const serialized = JSON.stringify(row);
    if (bytes(row) < 16 * 1024) return [row];
    const parts = [];
    let part = '', size = 0;
    for (const character of serialized) {
      const width = Buffer.byteLength(JSON.stringify(character), 'utf8') - 2;
      if (size + width > 12 * 1024) {
        parts.push(part);
        part = '';
        size = 0;
      }
      part += character;
      size += width;
    }
    parts.push(part);
    return parts.map((data, index) => ({ type: 'fragment', rowIndex, part: index + 1, parts: parts.length, encoding: 'json', data }));
  });
}

function pageOf(snapshot, name, start) {
  const rows = snapshot.sections[name];
  const message = 'Read structuredContent for the frozen study-planning context.';
  const cursor = (offset) => `${snapshot.requestId}.${name}.${offset}`;
  if (start > rows.length) throw new Error('Cursor is outside the section');
  const page = { ...snapshot.pointer, section: name, total: snapshot.totals[name], totalRows: rows.length,
    offset: start, nextCursor: null, items: [] };
  for (let index = start; index < rows.length; index++) {
    page.items.push(rows[index]);
    page.nextCursor = index + 1 < rows.length ? cursor(index + 1) : null;
    if (bytes(result(page, message)) > PAGE_BYTES) {
      page.items.pop();
      page.nextCursor = cursor(index);
      break;
    }
  }
  if (!page.items.length && start < rows.length) throw new Error('Context row exceeds the page budget');
  return result(page, message);
}

const wording = /冷酷引力|一刀劈清|铁笼|像[^，。；\n]{1,12}一样|像冰块/gu;
export function lintStudioSubmission(submission) {
  const warnings = new Set();
  function visit(value, field) {
    if (typeof value === 'string') for (const match of value.matchAll(wording)) warnings.add(`${field}: “${match[0]}”疑似比喻，请直接解释机制。`);
    else if (Array.isArray(value)) value.forEach((entry, index) => visit(entry, `${field}[${index}]`));
    else if (value && typeof value === 'object') for (const [key, entry] of Object.entries(value)) visit(entry, field ? `${field}.${key}` : key);
  }
  visit(submission, '');
  return [...warnings];
}

function shortMessage(base, warnings, pointer) {
  let message = base;
  for (const warning of warnings) {
    const next = `${message}\n- ${warning.slice(0, 600)}`;
    if (bytes(result(pointer, next)) > 14 * 1024) return `${message}\n其余告警已省略。`;
    message = next;
  }
  return message;
}

export function createOmniLearnServer({ home: explicitHome, appHtmlPath } = {}) {
  const home = resolveHome(explicitHome);
  const server = new McpServer({ name: 'omni-learn-studio', version: '3.0.0' });
  const snapshots = new Map();
  const register = (name, description, inputSchema, handler, { read = false, meta } = {}) =>
    server.registerTool(name, { description, inputSchema, ...(read ? { annotations: READ } : {}), _meta: meta }, handler);
  const app = (name, description, input, handler, read = false) => register(name, description, input, handler, { read, meta: APP });
  const requireState = (key, today) => {
    const state = loadState(home, key, today);
    if (!state) throw new Error(`Subject not found: ${key}`);
    return state;
  };
  const requireGraph = (state, graphId, published = true) => {
    const graph = state.dependencyGraphs[graphId || state.activeGraphId];
    if (!graph || published && graph.status !== 'published') throw new Error(`Graph not found: ${graphId || state.activeGraphId || '(active)'}`);
    return graph;
  };
  function freeze(input) {
    const today = todayIso(input.today);
    const state = requireState(input.slug, today);
    const graph = requireGraph(state, input.graphId);
    const focusConceptId = input.focusConceptId || graph.activePlan?.steps[0]?.conceptId || graph.rootConceptId;
    if (!Object.hasOwn(graph.nodes, focusConceptId)) throw new Error(`Unknown graph focus: ${focusConceptId}`);
    const options = { today, focusConceptId, availableMinutes: input.availableMinutes ?? null, energyLevel: input.energyLevel ?? null,
      goal: input.goal || state.goal || graph.title };
    const requestId = randomUUID();
    const expires = Date.now() + TTL_MS;
    const pointer = { requestId, slug: state.slug, graphId: graph.id, graphRevision: graph.graphRevision, stateRevision: state.revision,
      today, focusConceptId, availableMinutes: options.availableMinutes, energyLevel: options.energyLevel, expiresAt: new Date(expires).toISOString() };
    const sections = planSections(home, state, graph, options);
    const totals = Object.fromEntries(Object.entries(sections).map(([name, rows]) => [name, rows.length]));
    for (const [name, rows] of Object.entries(sections)) sections[name] = splitLargeRows(rows);
    const snapshot = { requestId, pointer, totals, sections, expires };
    for (const [key, item] of snapshots) if (item.expires <= Date.now()) snapshots.delete(key);
    snapshots.set(requestId, snapshot);
    if (snapshots.size > 24) snapshots.delete(snapshots.keys().next().value);
    return snapshot;
  }
  function frozen(requestId, input) {
    const snapshot = snapshots.get(requestId);
    if (!snapshot || snapshot.expires <= Date.now()) throw new Error('Planning snapshot expired or unavailable. Create a new request.');
    for (const key of ['slug', 'graphId', 'today', 'availableMinutes', 'energyLevel']) {
      if (input[key] != null && snapshot.pointer[key] !== input[key]) throw new Error(`Planning snapshot ${key} mismatch`);
    }
    return snapshot;
  }
  server.registerResource('omni-learn-app', APP_URI, { title: 'Omni-Learn Studio', mimeType: APP_MIME, _meta: { ui: { prefersBorder: false } } },
    async () => {
      const file = appHtmlPath || process.env.OMNI_LEARN_APP_HTML || path.join(ROOT, 'ui', 'dist', 'app.html');
      return { contents: [{ uri: APP_URI, mimeType: APP_MIME, text: fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '<!doctype html><title>Omni-Learn</title>',
        _meta: { ui: { prefersBorder: false } } }] };
    });
  register('get_study_context', '读取科目、profile.md、活跃依赖图预览、可学前沿、错题、验证欠账和课程序列。',
    { slug: slug.optional(), today: date.optional() }, ({ slug: requested, today }) => {
      const d = todayIso(today);
      const subjects = listSubjects(home, d);
      const key = requested || subjects[0]?.slug;
      const state = key && loadState(home, key, d);
      const base = { today: d, subjects, slug: key || '', profile: '', subject: null, activeGraph: null, counts: null,
        outerFringe: [], openMistakes: [], verificationDebt: [], recentPages: [], warmupPack: null, revision: 0 };
      if (!state) return result(base, '暂无匹配科目。');
      const statuses = projectConceptStatuses(state, d);
      const graph = state.dependencyGraphs[state.activeGraphId];
      return result({ ...base, profile: readProfile(home, key), subject: metadata(state), revision: state.revision,
        activeGraph: graph ? graphRef(graph, statuses) : null, counts: statusesCount(Object.keys(state.concepts), statuses),
        outerFringe: graph ? dependencyPlanningMetrics(graph, statuses).outerFringe : [], openMistakes: openMistakes(state),
        verificationDebt: debt(state), recentPages: listPages(home, key, state).reverse(), warmupPack: getWarmupPack(home, key, d, state) },
      `已读取 ${state.slug} 修订 ${state.revision}。档案与课程索引在 structuredContent。`);
    }, { read: true });
  register('get_dependency_plan_context', '冻结并分页读取选定图的 overview、topology、memory、history、evidence。后续请求携带 requestId 或 nextCursor。',
    { slug, graphId: id.optional(), requestId: id.optional(), section: section.optional(), cursor: z.string().max(150).optional(),
      availableMinutes: minutes.optional(), energyLevel: energy.optional(), today: date.optional() }, (input) => {
      const match = input.cursor?.match(/^([A-Za-z0-9_-]+)\.(overview|topology|memory|history|evidence)\.(\d+)$/u);
      if (input.cursor && !match) throw new Error('Invalid planning cursor');
      if (match && (input.requestId && match[1] !== input.requestId || input.section && match[2] !== input.section)) throw new Error('Cursor belongs to a different snapshot or section');
      const req = input.requestId || match?.[1];
      const snapshot = req ? frozen(req, input) : freeze(input);
      return pageOf(snapshot, input.section || match?.[2] || 'overview', Number(match?.[3] || 0));
    }, { read: true });
  register('open_studio', '打开 Omni-Learn。发布时在单事务传入图草稿、课程或学习证据。先完整提交依赖图再开始教学。',
    z.object({ slug: slug.optional(), view: view.optional(), focusPageId: id.optional(), ...controls, ...transaction }).strict(), (args) => {
      const { slug: key, view: explicitView, focusPageId, ...tx } = args;
      const d = todayIso(tx.today);
      const mutates = Object.keys(transaction).some((field) => Array.isArray(tx[field]) ? tx[field].length : tx[field] != null);
      if (mutates && !key) throw new Error('slug is required for mutations');
      let committed;
      if (mutates) {
        const previous = tx.operationId && loadState(home, key, d)?.operations;
        if (previous && Object.hasOwn(previous, tx.operationId)) committed = previous[tx.operationId];
        else {
          if (tx.studyPlan?.requestId) {
            const { pointer } = frozen(tx.studyPlan.requestId, { slug: key, graphId: tx.studyPlan.graphId, today: tx.today });
            if (tx.studyPlan.graphRevision !== pointer.graphRevision || tx.studyPlan.stateRevision !== pointer.stateRevision) throw new Error('Plan does not match planning snapshot');
            tx.today = pointer.today;
            tx.studyPlan = { ...tx.studyPlan, graphId: pointer.graphId, availableMinutes: pointer.availableMinutes ?? tx.studyPlan.availableMinutes };
          }
          committed = commitStudioTransaction(home, key, tx);
        }
      }
      const target = key || listSubjects(home, d)[0]?.slug || '';
      const current = mutates ? committed : getWorkspaceRevision(home, target, d);
      const resolvedPageId = focusPageId || current.activePageId;
      const selectedView = explicitView
        || ((tx.graphDraft || tx.commitGraph || tx.studyPlan) && !tx.page ? 'map' : '')
        || (current.activeGraphId && !resolvedPageId ? 'map' : 'learn');
      const pointer = { pointerOnly: true, schemaVersion: 3, revision: current.revision, today: todayIso(tx.today), view: selectedView,
        activeSlug: target, activeGraphId: current.activeGraphId, activePageId: resolvedPageId,
        graphId: committed?.graphId || '', pageId: committed?.pageId || '', focusNoteId: committed?.marginNoteId || '',
        planId: committed?.planId || '', operationId: committed?.operationId || '' };
      const warnings = [...(committed?.warnings || []), ...lintStudioSubmission(tx)];
      return result(pointer, shortMessage(mutates ? `已提交 ${target} 修订 ${current.revision}。` : '已打开 Omni-Learn。', warnings, pointer));
    }, { meta: PANE });
  register('load_source_doc', '读取本地原件或源码目录的结构或分页切片。', {
    targetPath: nonempty, outlineOnly: z.boolean().optional(), chunkOffset: revision.optional(), chunkSize: z.number().int().min(1000).max(24000).optional(),
  }, async (args) => {
    const data = await loadSourceDocument(args);
    return result(data, `Loaded ${data.fileName} (${data.chunkOffset}/${data.totalChars})\n\n${data.text}`);
  }, { read: true });

  const wsInput = { slug: slug.optional(), today: date.optional(), view: view.optional(), reviewFilter: filters.optional() };
  const refresh = (args, mutation) => result({ ...workspace(home, args), mutation });
  app('app_get_workspace', 'Read a v3 workspace snapshot.', wsInput, (args) => result(workspace(home, args)), true);
  app('app_get_dag_layout', 'Read server DAG geometry.', { slug, graphId: id.optional(), today: date.optional(),
    scope: z.enum(['full', 'local', 'focus_chain']).optional(), direction: z.enum(['DOWN', 'RIGHT']).optional(),
    focusConceptId: id.optional(), hideSolid: z.boolean().optional() }, async (args) => {
    const state = requireState(args.slug, args.today);
    return result(await computeDagLayout(requireGraph(state, args.graphId, false), state, args));
  }, true);
  app('app_calibrate_concept', 'Apply a manual concept status.', { slug, conceptId: id, status, note: text, reviewAfter: date.optional(), ...controls },
    (args) => refresh({ ...args, view: 'map' }, calibrateConcept(home, args.slug, args.conceptId, args.status, args)));
  app('app_update_candidate_edge', 'Confirm or reject a proposed dependency.', { slug, graphId: id, edgeId: id,
    decision: z.enum(['confirm', 'reject']), kind: z.enum(['required', 'supporting']).optional(), reason: text, foundationReason: text, ...controls },
  ({ slug: key, operationId, expectedRevision, today, ...candidateDecision }) => refresh({ slug: key, today, view: 'map' },
    commitStudioTransaction(home, key, { today, operationId, expectedRevision, candidateDecision })));
  app('app_create_plan_request', 'Freeze graph and planning constraints.', { slug, graphId: id.optional(), focusConceptId: id.optional(),
    goal: text, availableMinutes: minutes, energyLevel: energy, today: date.optional() }, (args) => {
    const { pointer } = freeze(args);
    return result({ ...pointer, trigger: `请读取 ${pointer.slug} 的学习计划快照 ${pointer.requestId}，并生成学习计划。` });
  }, true);
  app('app_review_item', 'Review a concept, flashcard or mistake.', { slug, kind: z.enum(['concept', 'flashcard', 'mistake']), itemId: id,
    outcome: z.enum(['good', 'again', 'resolved']), note: text, ...controls },
  (args) => refresh({ ...args, view: 'review' }, reviewItem(home, args.slug, args.kind, args.itemId, args.outcome, args)));
  app('app_update_micro_check', 'Record a micro-check response and evidence.', { slug, pageId: id, ...microUpdate, ...controls },
    ({ slug: key, operationId, expectedRevision, today, ...previousMicroCheckUpdate }) => refresh({ slug: key, today },
      commitStudioTransaction(home, key, { operationId, expectedRevision, today, previousMicroCheckUpdate })));
  app('app_get_page', 'Read a committed learning page.', { slug, pageId: id }, ({ slug, pageId }) => {
    const state = requireState(slug);
    const page = getPage(home, slug, pageId, state);
    if (!page) throw new Error(`Page not found: ${pageId}`);
    return result({ slug, revision: state.revision, page });
  }, true);
  app('app_get_revision', 'Read the current active pointers and revision.', { slug: slug.optional(), today: date.optional() },
    ({ slug, today }) => result(getWorkspaceRevision(home, slug || listSubjects(home, today)[0]?.slug, today)), true);
  app('app_export_guide', 'Export an HTML guide pinned to a state revision.', { slug, layout: z.enum(['compact', 'spacious']).optional(), today: date.optional() },
    (args) => result(exportStudyGuide(home, args.slug, args)));
  return server;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await createOmniLearnServer().connect(new StdioServerTransport());
}
