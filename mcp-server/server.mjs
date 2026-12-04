#!/usr/bin/env node
/**
 * Omni-Learn Antigravity MCP App Server (v1.1 hardened).
 *
 * Key architecture guarantees:
 * - Single unified `open_studio` tool declares `aux_pane` + `global` entrypoints so BOTH
 *   zero-arg opening AND every teaching publish turn route into the EXACT same already-open side pane!
 * - `open_studio` returns a tiny (<15 KB) pointer payload in `structuredContent` (never hits 1 MiB trajectory cap);
 *   the UI fetches current workspace/page/models on demand via 0-token APP_ONLY tools.
 * - Pre-validates every field in a publish payload before touching disk (zero half-turn commits).
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { assertValidId, assertValidSlug } from './sanitize.mjs';
import {
  LEGACY_MODULE_PREFIX,
  addMarginNote,
  addMistake,
  bumpWorkspaceRevision,
  expandMarginNoteToPage,
  getFullWorkspaceSnapshot,
  getOutlineTopBranches,
  getPage,
  getWarmupPack,
  getWorkspaceRevision,
  hydrateRoadmapPage,
  initSubject,
  listAllModels,
  listDetailNotes,
  listModels,
  listSubjects,
  loadState,
  normalizeEscapedNewlines,
  normalizePathSegments,
  readProfile,
  reconcilePathToOutline,
  resolveHome,
  reviewFlashcard,
  reviewMistake,
  saveDetailNote,
  saveMentalModel,
  savePage,
  setPageColorTag,
  todayIso,
  updatePageMicroCheck,
  upsertFlashcard,
  upsertTopic,
} from './store.mjs';
import { buildSummaryMapSvg } from './summary-map.mjs';
import { exportStudyGuide } from './exporter.mjs';
import { loadSourceDocument } from './doc-bridge.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PLUGIN_ROOT = path.resolve(HERE, '..');
export const APP_URI = 'ui://omni-learn/app.html';
export const APP_MIME = 'text/html;profile=mcp-app';

const PANE_META = {
  ui: { resourceUri: APP_URI },
  'com.google.antigravity/ui': {
    entrypoints: [
      { type: 'aux_pane', title: 'Omni-Learn' },
      { type: 'global', title: 'Omni-Learn' },
    ],
  },
};

const APP_ONLY_META = {
  ui: { visibility: ['app'] },
};

function readAppHtml(explicitPath) {
  const htmlPath =
    explicitPath ||
    process.env.OMNI_LEARN_APP_HTML ||
    path.join(PLUGIN_ROOT, 'ui', 'dist', 'app.html');
  if (!fs.existsSync(htmlPath)) {
    return `<!DOCTYPE html><html lang="zh-CN"><head><meta charset="utf-8"><title>Omni-Learn</title></head><body style="font-family:sans-serif;padding:24px"><h2>Omni-Learn UI 尚未构建</h2><p>请在插件目录运行 <code>npm run build:ui</code> 生成 <code>ui/dist/app.html</code>。</p></body></html>`;
  }
  return fs.readFileSync(htmlPath, 'utf8');
}

function compactWorkspacePayload(home, slug, { view = 'learn', today } = {}) {
  const snap = getFullWorkspaceSnapshot(home, slug, today, { includeModels: false });
  const detailNotes = (snap.detailNotes || []).map((n) => ({
    ...n,
    content: n.content.length > 8000 ? `${n.content.slice(0, 8000)}\n…` : n.content,
  }));
  return {
    view,
    ...snap,
    detailNotes,
  };
}

/**
 * Validates the entire publish payload up-front before writing ANY file to disk
 * so bad arguments fail cleanly with zero half-turn writes.
 */
function prevalidatePublishArgs(home, args) {
  const hasMutation = Boolean(
    args.subjectInit ||
      args.page ||
      args.marginNote ||
      (Array.isArray(args.memoryUpdates) && args.memoryUpdates.length) ||
      (Array.isArray(args.flashcards) && args.flashcards.length) ||
      args.detailNote ||
      (Array.isArray(args.mistakes) && args.mistakes.length) ||
      (Array.isArray(args.resolveMistakeIds) && args.resolveMistakeIds.length)
  );
  if (!hasMutation) return false;

  if (!args.slug) {
    throw new Error('slug is required when publishing teaching updates in open_studio');
  }
  assertValidSlug(args.slug, 'subject slug');

  if (args.page) {
    if (args.page.id) assertValidId(args.page.id, 'page.id');
    if (!String(args.page.title || '').trim()) {
      throw new Error('page.title must be non-empty');
    }
    if (args.page.parentPageId) assertValidId(args.page.parentPageId, 'page.parentPageId');
  }

  if (args.marginNote) {
    assertValidId(args.marginNote.targetPageId, 'marginNote.targetPageId');
    if (!String(args.marginNote.explanation || '').trim()) {
      throw new Error('marginNote.explanation must be non-empty');
    }
    const existingTarget = getPage(home, args.slug, args.marginNote.targetPageId);
    if (!existingTarget && (!args.page || args.page.id !== args.marginNote.targetPageId)) {
      throw new Error(`marginNote.targetPageId not found: ${args.marginNote.targetPageId}`);
    }
  }

  if (Array.isArray(args.memoryUpdates)) {
    for (const mu of args.memoryUpdates) {
      if (!String(mu.topic || '').trim()) {
        throw new Error('memoryUpdates[].topic must be non-empty');
      }
    }
  }

  if (args.detailNote) {
    if (!String(args.detailNote.topic || '').trim()) {
      throw new Error('detailNote.topic must be non-empty');
    }
    if (args.detailNote.noteSlug) {
      assertValidSlug(args.detailNote.noteSlug, 'detailNote.noteSlug');
    }
  }

  if (Array.isArray(args.flashcards)) {
    for (const fc of args.flashcards) {
      if (!String(fc.front || '').trim() || !String(fc.back || '').trim()) {
        throw new Error('flashcards[] requires non-empty front and back');
      }
    }
  }

  if (Array.isArray(args.mistakes)) {
    for (const mk of args.mistakes) {
      if (!String(mk.topic || '').trim() || !String(mk.gap || '').trim()) {
        throw new Error('mistakes[] requires non-empty topic and gap');
      }
    }
  }

  // Ensure existing state.json (if present) is readable and uncorrupted before mutating
  loadState(home, args.slug);
  return true;
}

const WORDING_RULES = [
  [/(冷酷引力|一刀劈清|劈开|外壳|铁笼|关进笼子|像冰块|拖着旧尾巴|拍脑袋|做梦！|红旗变色|拆笼)/gu,
    'Use literal terms and describe the mechanism directly.'],
  [/(供少涨|货多跌|0人手|3人月|靠砸价破产事后调工时)/gu,
    'Spell out the quantities, conditions, and causal relationship in full sentences.'],
  [/像[^，。；\n]{1,12}一样/gu, 'Use literal terms and describe the mechanism directly.'],
];

function lintWording(value, field, warnings) {
  if (typeof value === 'string') {
    const text = normalizeEscapedNewlines(value);
    for (const [pattern, suggestion] of WORDING_RULES) {
      const matches = new Set(Array.from(text.matchAll(pattern), ([match]) => match));
      for (const match of matches) warnings.push(`${field}: ${JSON.stringify(match)}. ${suggestion}`);
    }
  } else if (Array.isArray(value)) {
    value.forEach((entry, index) => lintWording(entry, `${field}[${index}]`, warnings));
  } else if (value && typeof value === 'object') {
    for (const [key, entry] of Object.entries(value)) lintWording(entry, `${field}.${key}`, warnings);
  }
}

export function lintStudioSubmission({
  profile = '', state = null, page = null, marginNote = null, memoryUpdates = [], isNewPage = true,
} = {}) {
  const warnings = [];
  if (/零比喻|严禁使用.*比喻/u.test(profile)) {
    const fields = {
      'page.summary': page?.summary,
      'page.whitebox': page?.whitebox,
      'page.svg': page?.svg,
      'page.steps': page?.steps,
      'marginNote.explanation': marginNote?.explanation,
      'marginNote.miniSvg': marginNote?.miniSvg,
    };
    for (const [field, value] of Object.entries(fields)) lintWording(value, field, warnings);
  }

  if (isNewPage && page?.kind === 'whiteboard' && !normalizeEscapedNewlines(page.microCheck?.prompt).trim()) {
    warnings.push('Missing page.microCheck (30s micro-output check required for whiteboard lessons)');
  }
  if (/^(现在顺了吗|看懂区别了吗|明白了吗|想一想|你觉得呢|是不是一模一样)/u.test(String(marginNote?.question || '').trimStart())) {
    warnings.push('marginNote.question appears to be an AI-generated rhetorical prompt; leave empty unless user explicitly typed a question');
  }

  for (const [index, update] of (Array.isArray(memoryUpdates) ? memoryUpdates : []).entries()) {
    const [rawTop] = normalizePathSegments(update?.path, update?.module);
    const prefix = rawTop.match(LEGACY_MODULE_PREFIX);
    if (prefix) {
      const [cleaned] = reconcilePathToOutline(update?.path, update?.module, state?.outline);
      warnings.push(`memoryUpdates[${index}]: Legacy module prefix ${JSON.stringify(prefix[0].trim())} auto-cleaned. Reuse ${JSON.stringify(cleaned)} in path[0].`);
    } else {
      const modulePrefix = String(update?.module || '').trim().match(LEGACY_MODULE_PREFIX);
      if (modulePrefix) {
        warnings.push(`memoryUpdates[${index}].module: Legacy module prefix ${JSON.stringify(modulePrefix[0].trim())} ignored because path[0] takes precedence. Omit module when path is supplied.`);
      }
    }
  }
  return warnings;
}

const STUDIO_INPUT_SCHEMA = {
  slug: z.string().optional().describe('科目代号（小写字母/数字/连字符，如 distributed-systems）；留空打开最近科目'),
  view: z.enum(['learn', 'map', 'review']).optional().describe('要切换到的视图：learn / map / review'),
  pageId: z.string().optional().describe('可选指定打开的历史学习页 ID'),
  subjectInit: z
    .object({
      title: z.string(),
      mode: z.enum(['theory', 'tech', 'defense', 'plan']).optional(),
      goal: z.string().optional(),
      deadline: z.string().optional(),
      outline: z.array(z.array(z.string())).optional().describe('学科多级骨架分支，如 [["马克思主义哲学"],["政治经济学"]]'),
    })
    .optional()
    .describe('科目不存在时自动初始化'),
  page: z
    .object({
      id: z.string().optional().describe('更新已有页面时传入；新建留空'),
      title: z.string(),
      topic: z.string().optional(),
      kind: z.enum(['whiteboard', 'reading', 'retell_diff', 'quiz', 'defense', 'roadmap']).default('whiteboard'),
      parentPageId: z.string().optional(),
      colorTag: z.enum(['none', 'red', 'yellow', 'green', 'blue']).optional(),
      stack: z
        .array(
          z.object({
            topic: z.string(),
            level: z.string().optional(),
            pageId: z.string().optional(),
          })
        )
        .optional()
        .describe('顶部栈式溯源面包屑，从主线到当前底层'),
      summary: z.string().optional().describe('1-2 句平实精准的核心结论（严禁比喻与爽文腔）'),
      prereqTerms: z
        .array(
          z.object({
            term: z.string(),
            brief: z.string().describe('用 1 句平实大白话交代该词在本节里的准确意思'),
          })
        )
        .max(6)
        .optional()
        .describe('本节首次用到且学习者尚未掌握的 1-3 个前置新词（先行训练，杜绝空降生词）'),
      whitebox: z
        .object({
          premises: z.array(z.string()).optional(),
          derivation: z.string().optional(),
          counterExample: z.string().optional(),
          source: z.string().optional(),
        })
        .optional()
        .describe('白盒说明书正文：前提事实 -> 逐步无跳步推导 -> 常见误解反驳 -> 原著/权威出处'),
      contrastTable: z
        .object({
          title: z.string().optional(),
          columns: z.array(z.string()).min(2),
          rows: z.array(z.array(z.string())).min(1),
        })
        .optional()
        .describe('易混概念/流派多维对照表，清晰区分相近概念的本质差异与判据'),
      roadmap: z
        .object({
          goal: z.string(),
          intro: z.string().optional(),
          steps: z
            .array(
              z.object({
                index: z.number().int().min(1).optional(),
                topic: z.string(),
                summary: z.string(),
                whyNeeded: z.string().optional(),
              })
            )
            .min(1),
        })
        .optional()
        .describe('kind="roadmap" 时填写：从最底层到最终问题的完整知识依赖阶梯，供学习者自选起点'),
      microCheck: z
        .object({
          mode: z.enum(['explain', 'spot_error', 'variant']).default('explain'),
          prompt: z.string().describe('30 秒微输出通关题干（要求 1-2 句话作答，低启动阻力）'),
          contextText: z.string().optional().describe('spot_error 模式下待挑错的一小段陈述'),
          hint: z.string().optional(),
          rubric: z.string().optional(),
          status: z.enum(['pending', 'passed', 'deferred']).optional(),
          learnerAnswer: z.string().optional(),
          feedback: z.string().optional(),
        })
        .optional()
        .describe('每课底部必带的 30 秒微输出通关关（防看懂即忘）'),
      svg: z
        .string()
        .optional()
        .describe('干净的语义 SVG（支持 data-step="1" 与 data-say="1" 话嵌图内；严禁 script/foreignObject）'),
      steps: z
        .array(
          z.object({
            say: z.string(),
            label: z.string().optional(),
          })
        )
        .optional(),
      readingMeta: z
        .object({
          sourceTitle: z.string(),
          sourcePath: z.string().optional(),
          citation: z.string().optional(),
        })
        .optional(),
      readingBlocks: z
        .array(
          z.object({
            id: z.string().optional(),
            heading: z.string().optional(),
            text: z.string(),
            citation: z.string().optional(),
          })
        )
        .optional(),
      retell: z
        .object({
          learnerText: z.string(),
          verdict: z.string(),
          learnerSvg: z.string(),
          correctedSvg: z.string(),
          modelName: z.string(),
          gaps: z.array(z.string()).optional(),
        })
        .optional()
        .describe('复述双图纠偏：左图按学习者口述画红标错+虚线漏框，右图画修正完整模型'),
      quiz: z
        .object({
          mode: z.enum(['devil_advocate', 'variant_ladder', 'mixed']).default('variant_ladder'),
          intro: z.string().optional(),
          items: z.array(
            z.object({
              id: z.string().optional(),
              tier: z.enum(['example', 'variant', 'transfer', 'devil']).default('example'),
              prompt: z.string(),
              hint: z.string().optional(),
              rubric: z.string().optional(),
              isDemo: z.boolean().optional(),
            })
          ),
        })
        .optional(),
      defense: z
        .object({
          round: z.number().optional(),
          committeeQuestion: z.string(),
          whyAsked: z.string().optional(),
          scorePoints: z.array(z.string()).optional(),
          standard30sScript: z.string().optional(),
        })
        .optional(),
      blackboxTerms: z
        .array(
          z.object({
            term: z.string(),
            brief: z.string().optional(),
            prereqOf: z.string().optional(),
          })
        )
        .max(5)
        .optional()
        .describe('本轮出现且掌握度 <3/5 的 1-3 个关键黑盒词'),
      nextRecommendation: z
        .object({
          kind: z.enum(['retell', 'drill', 'variant', 'prereq', 'continue']),
          label: z.string(),
          reason: z.string().optional().describe('极简说明为什么推荐这一步（≤18字）'),
          prompt: z.string(),
        })
        .optional()
        .describe('页底只推荐 1 颗最对症的下一步按钮'),
    })
    .optional(),
  marginNote: z
    .object({
      targetPageId: z.string(),
      anchorText: z.string(),
      anchorBlockId: z.string().optional(),
      anchorOccurrence: z.number().int().min(0).optional(),
      term: z.string().optional(),
      question: z
        .string()
        .optional()
        .describe('仅原样填写学习者自己输入的追问；若学习者未输入追问则必须留空，严禁 AI 编造反问'),
      explanation: z.string().describe('紧凑小卡片速解（100-180字，3-5句平实大白话讲透，遵守零比喻规范）'),
      prereqs: z.array(z.string()).optional(),
      miniSvg: z.string().optional().describe('可选 300px 宽微型示意图 SVG'),
    })
    .optional(),
  memoryUpdates: z
    .array(
      z.object({
        topic: z.string(),
        level: z.number().int().min(0).max(5),
        module: z.string().optional(),
        path: z
          .array(z.string())
          .optional()
          .describe('多级学科知识路径（支持 1-7+ 级），如 ["政治经济学", "商品与价值"]'),
        notes: z.string().optional(),
        source: z.string().optional(),
        prerequisites: z.array(z.string()).optional(),
        evidenceNote: z.string().optional(),
        evidenceKind: z.string().optional(),
      })
    )
    .optional(),
  flashcards: z
    .array(
      z.object({
        topic: z.string(),
        front: z.string().describe('正面：1 句具体提问（用于记忆曲线复习抽查）'),
        back: z.string().describe('背面：2-3 句直击要害的标准大白话答案'),
        source: z.string().optional(),
      })
    )
    .optional()
    .describe('学完知识点后自动沉淀 1-2 张标准问答复习闪卡（与错题闪卡分离）'),
  detailNote: z
    .object({
      topic: z.string(),
      noteSlug: z.string().optional(),
      module: z.string().optional(),
      essence: z.string(),
      definition: z.string(),
      derivation: z.string(),
      source: z.string().optional(),
      boundary: z.string(),
    })
    .optional(),
  mistakes: z
    .array(
      z.object({
        topic: z.string(),
        kind: z.enum(['concept', 'boundary', 'derivation', 'practice', 'defense']).default('concept'),
        question: z.string().optional().describe('原题或具体追问（必写，用于错题闪卡正面）'),
        gap: z.string().describe('学习者在做题/复述/追问中真正答错或卡壳的点（严禁记录“还没学/AI讲太快”）'),
        fix: z.string().describe('直击要害的标准答法（用于错题闪卡背面）'),
        source: z.string().optional(),
        isDemo: z.boolean().optional(),
        quizPageId: z.string().optional().describe('若来自某张测验页，传该页 ID 可自动校验 isDemo'),
        quizItemIndex: z.number().int().min(0).optional(),
      })
    )
    .optional(),
  resolveMistakeIds: z.array(z.string()).optional(),
  today: z.string().optional(),
};

export function createOmniLearnServer({ home: explicitHome, appHtmlPath } = {}) {
  const home = resolveHome(explicitHome);
  let revCounter = 0;

  const server = new McpServer(
    { name: 'omni-learn-studio', version: '1.5.0' },
    { capabilities: { tools: {}, resources: {} } }
  );

  // ---------- UI Resource ----------
  server.registerResource(
    'omni-learn-app',
    APP_URI,
    {
      title: 'Omni-Learn Studio UI',
      description: '3-view interactive learning studio (Learn / Map / Review)',
      mimeType: APP_MIME,
      _meta: { ui: { prefersBorder: false } },
    },
    async () => ({
      contents: [
        {
          uri: APP_URI,
          mimeType: APP_MIME,
          text: readAppHtml(appHtmlPath),
          _meta: { ui: { prefersBorder: false } },
        },
      ],
    })
  );

  // ---------- Model Tool 1: get_study_context ----------
  server.registerTool(
    'get_study_context',
    {
      title: '读取本地学习档案与科目设定档',
      description:
        '开课第一动作调用：一次性返回本地全部已建档科目、匹配科目的 profile.md、当前溯源栈、最近学习页 ID、已掌握与待补前置(level 0)、开放错题错因及细节卡索引。',
      inputSchema: {
        slug: z.string().optional().describe('可选科目代号（如 distributed-systems）；留空时返回全部科目及最近更新科目详情'),
        today: z.string().optional().describe('可选基准日期 YYYY-MM-DD'),
      },
    },
    async ({ slug, today } = {}) => {
      const d = todayIso(today);
      const subjects = listSubjects(home, d);
      const targetSlug = slug || (subjects[0]?.slug ?? '');
      let profile = '';
      let state = null;
      let dueTopics = [];
      let masteredTopics = [];
      let openMistakes = [];
      let recentPages = [];
      let notes = [];
      let warmupDue = [];
      let pendingVerifications = [];

      if (targetSlug) {
        state = loadState(home, targetSlug);
        if (state) {
          profile = readProfile(home, targetSlug);
          dueTopics = state.topics.filter((t) => t.level === 0 || (t.nextReviewAt && t.nextReviewAt <= d));
          masteredTopics = state.topics.filter((t) => t.level >= 3 && !t.pendingVerification);
          pendingVerifications = state.topics.filter((t) => t.pendingVerification).map((t) => t.topic);
          openMistakes = state.mistakes.filter((m) => m.status === 'open' && !m.isDemo);
          const snap = getFullWorkspaceSnapshot(home, targetSlug, d, { includeModels: false });
          recentPages = snap.pages.slice(-6);
          warmupDue = getWarmupPack(home, targetSlug, { maxCards: 2, today: d }).cards.map((c) => ({
            kind: c.kind,
            topic: c.topic,
            front: c.front,
            retrievability: Number(c.retrievability.toFixed(2)),
          }));
          notes = listDetailNotes(home, targetSlug).map((n) => ({
            slug: n.slug,
            topic: n.topic,
            file: n.file,
          }));
        }
      }

      const payload = {
        home,
        today: d,
        subjects,
        activeSlug: state ? state.slug : '',
        profile,
        subjectSummary: state
          ? {
              slug: state.slug,
              title: state.title,
              mode: state.mode,
              goal: state.goal,
              topicCount: state.topics.length,
              topics: state.topics,
              traceStack: state.traceStack,
              activePageId: state.activePageId,
            }
          : null,
        dueTopics,
        masteredTopics,
        pendingVerifications,
        warmupDue,
        openMistakes,
        recentPages,
        detailNotesIndex: notes,
      };

      // Put complete bounded learning context in text `content` (what the model actually reads!)
      const lines = [
        `Home: ${home} | Today: ${d} | Subjects: ${subjects.length}`,
        ...subjects.map(
          (s) =>
            `- ${s.slug} (${s.title}) | avg=${s.avgMastery}/5 | due=${s.dueCount} | mistakes=${s.openMistakes} | pages=${s.pageCount}${s.hasProfile ? ' | [has profile.md]' : ''}`
        ),
      ];
      if (state) {
        lines.push('', `Active subject: ${state.slug} (${state.title}) | goal: ${state.goal || '-'}`);
        if (state.outline?.length) {
          const topBranches = getOutlineTopBranches(state.outline);
          lines.push(`Canonical outline (MUST reuse these top-level branches in memoryUpdates[].path; NEVER invent "模块X：" prefixes): ${JSON.stringify(topBranches)}`);
        }
        if (state.traceStack?.length) {
          lines.push(
            `Trace stack: ${state.traceStack.map((x) => `${x.level ? `[${x.level}]` : ''}${x.topic}${x.pageId ? `(${x.pageId})` : ''}`).join(' > ')}`
          );
        }
        if (recentPages.length) {
          lines.push(
            `Recent pages: ${recentPages.map((p) => `${p.id}:${p.kind}:"${p.title}"`).join(' | ')}`
          );
        }
        if (masteredTopics.length) {
          lines.push(
            `Mastered (>=3/5, safe to treat as known): ${masteredTopics.slice(0, 15).map((t) => `${t.topic}[${t.level}/5]`).join(' ; ')}`
          );
        }
        if (dueTopics.length) {
          lines.push(
            `Due / Level-0 prereqs (${dueTopics.length}): ${dueTopics.slice(0, 15).map((t) => `${t.topic}[${t.level}/5]`).join(' ; ')}`
          );
        }
        if (pendingVerifications.length) {
          lines.push(`Pending verification (deferred micro-check): ${pendingVerifications.slice(0, 8).join(' ; ')}`);
        }
        if (warmupDue.length) {
          lines.push(
            `Interleaving warmup candidates (about to fade): ${warmupDue.map((w) => `${w.topic} (R=${w.retrievability})`).join(' ; ')}`
          );
        }
        if (openMistakes.length) {
          lines.push('Open mistakes:');
          for (const m of openMistakes.slice(0, 8)) {
            lines.push(`  - ${m.id} [${m.kind}] ${m.topic}: ${m.gap.slice(0, 120)}`);
          }
        }
        if (notes.length) {
          lines.push(`Detail note cards: ${notes.slice(0, 15).map((n) => `${n.file}(${n.topic})`).join(' ; ')}`);
        }
        if (profile) {
          lines.push('', '=== profile.md (MUST FOLLOW) ===', profile);
        }
      }

      return {
        content: [{ type: 'text', text: lines.join('\n') }],
        structuredContent: payload,
      };
    }
  );

  // ---------- Model Tool 2: Unified open_studio (aux_pane + global entrypoints AND atomic turn publisher!) ----------
  server.registerTool(
    'open_studio',
    {
      title: 'Omni-Learn',
      description:
        '统一打开并原子刷新右侧 Omni-Learn 工作台（唯一 aux_pane 入口）：零参数直接打开最近科目；传入 slug + page/marginNote/memoryUpdates/detailNote/mistakes 时在同一次调用里原子落盘并原地刷新已打开的右侧面板。',
      inputSchema: STUDIO_INPUT_SCHEMA,
      _meta: PANE_META,
    },
    async (args = {}) => {
      const d = todayIso(args.today);
      const isMutation = prevalidatePublishArgs(home, args);

      const actions = [];
      let focusPageId = args.pageId || '';
      let focusNoteId = '';
      let targetSlug = args.slug || '';
      let isNewPage = false;
      let submittedPage = args.page;

      if (isMutation) {
        targetSlug = args.slug;
        if (!loadState(home, targetSlug)) {
          initSubject(home, {
            slug: targetSlug,
            title: args.subjectInit?.title || targetSlug,
            mode: args.subjectInit?.mode || 'theory',
            goal: args.subjectInit?.goal || '',
            deadline: args.subjectInit?.deadline || '',
            outline: args.subjectInit?.outline || [],
            today: d,
          });
          actions.push(`init:${targetSlug}`);
        } else if (args.subjectInit?.outline?.length) {
          initSubject(home, { slug: targetSlug, outline: args.subjectInit.outline, today: d });
        }

        if (args.page) {
          isNewPage = !args.page.id || !getPage(home, targetSlug, args.page.id);
          const saved = savePage(home, targetSlug, args.page, d);
          submittedPage = { ...args.page, kind: saved.kind, microCheck: saved.microCheck };
          focusPageId = saved.id;
          actions.push(`page:${saved.kind}:${saved.id}`);
        }

        if (args.marginNote) {
          const { page, note } = addMarginNote(home, targetSlug, args.marginNote.targetPageId, args.marginNote, d);
          focusPageId = page.id;
          focusNoteId = note.id;
          actions.push(`marginNote:${note.id}@${page.id}`);
        }

        if (Array.isArray(args.memoryUpdates)) {
          for (const mu of args.memoryUpdates) {
            upsertTopic(
              home,
              targetSlug,
              {
                topic: mu.topic,
                level: mu.level,
                module: mu.module,
                path: mu.path,
                notes: mu.notes,
                source: mu.source,
                prerequisites: mu.prerequisites,
                pageId: focusPageId || undefined,
                evidence: mu.evidenceNote
                  ? { kind: mu.evidenceKind || 'lesson', note: mu.evidenceNote, pageId: focusPageId || '' }
                  : undefined,
              },
              d
            );
            actions.push(`topic:${mu.topic}=${mu.level}/5`);
          }
        }

        if (Array.isArray(args.flashcards)) {
          for (const fc of args.flashcards) {
            const { card } = upsertFlashcard(home, targetSlug, fc, d);
            actions.push(`flashcard:${card.id}`);
          }
        }

        if (args.detailNote) {
          const savedNote = saveDetailNote(home, targetSlug, args.detailNote, d);
          actions.push(`detailNote:${savedNote.relPath}`);
        }

        if (Array.isArray(args.mistakes)) {
          for (const mk of args.mistakes) {
            // Auto-verify isDemo against archived quiz item when quizPageId & quizItemIndex are given
            let isDemo = Boolean(mk.isDemo);
            if (!isDemo && mk.quizPageId && Number.isInteger(mk.quizItemIndex)) {
              const qp = getPage(home, targetSlug, mk.quizPageId);
              const qItem = qp?.quiz?.items?.[mk.quizItemIndex];
              if (qItem?.isDemo) isDemo = true;
            }
            const { mistake } = addMistake(home, targetSlug, { ...mk, isDemo }, d);
            actions.push(`mistake:${mistake.id}${mistake.isDemo ? '(demo)' : ''}`);
          }
        }

        if (Array.isArray(args.resolveMistakeIds)) {
          for (const mid of args.resolveMistakeIds) {
            try {
              reviewMistake(home, targetSlug, mid, { outcome: 'resolved', today: d });
              actions.push(`resolved:${mid}`);
            } catch {
              // ignore missing ID
            }
          }
        }
      }

      // Build lightweight (<15 KB) pointer payload so trajectory NEVER crosses 1 MiB cap!
      const subjects = listSubjects(home, d);
      const resolvedSlug =
        (targetSlug && subjects.some((s) => s.slug === targetSlug) ? targetSlug : '') ||
        (subjects[0]?.slug ?? '');
      const activeState = resolvedSlug ? loadState(home, resolvedSlug) : null;
      const resolvedPageId = focusPageId || activeState?.activePageId || '';
      const resolvedView = args.view || 'learn';
      if (isMutation) bumpWorkspaceRevision();
      revCounter += 1;
      const revInfo = getWorkspaceRevision(home, resolvedSlug, d);

      const pointerPayload = {
        pointerOnly: true,
        revision: revInfo.revision || `${Date.now()}-${revCounter}`,
        today: d,
        view: resolvedView,
        activeSlug: resolvedSlug,
        activePageId: resolvedPageId,
        focusNoteId,
        subjectTitle: activeState?.title || '',
        actions,
      };

      const msg = isMutation
        ? `已原子写入并原地刷新 Omni-Learn (${resolvedSlug}): ${actions.join(', ')}`
        : activeState
          ? `已打开 Omni-Learn 工作台：${activeState.title}（${activeState.topics.length} 知识点 · 视图=${resolvedView}）`
          : '已打开 Omni-Learn 工作台（当前尚无科目，开始第一课后自动建档）。';

      let profile = '';
      if (resolvedSlug && (args.page || args.marginNote)) {
        try {
          profile = readProfile(home, resolvedSlug);
        } catch {
          // An unavailable profile must not turn a successful publication into an error.
        }
      }
      const warnings = lintStudioSubmission({
        profile,
        state: activeState,
        page: submittedPage,
        marginNote: args.marginNote,
        memoryUpdates: args.memoryUpdates,
        isNewPage,
      });
      const text = warnings.length ? `${msg}\n\n[QUALITY-LINT WARNINGS]\n- ${warnings.join('\n- ')}` : msg;
      return {
        content: [{ type: 'text', text }],
        structuredContent: pointerPayload,
      };
    }
  );

  // ---------- Model Tool 3: load_source_doc ----------
  server.registerTool(
    'load_source_doc',
    {
      title: '读取本地原著、论文、PPT 或源码分块',
      description:
        '安全提取本地 .docx / .pptx / .pdf / .md / 代码目录的大纲或完整分页切片（支持超长文档翻页并透传提取警告），用于原件精读（Reading）与答辩压测。',
      inputSchema: {
        targetPath: z.string().describe('本地文件或目录绝对路径'),
        outlineOnly: z.boolean().optional().describe('为 true 时仅返回结构大纲'),
        chunkOffset: z.number().int().min(0).optional(),
        chunkSize: z.number().int().min(1000).max(24000).optional(),
      },
    },
    async (args) => {
      const result = await loadSourceDocument(args);
      const warnLine = result.warnings?.length ? `\nWarnings: ${result.warnings.join(' ; ')}` : '';
      return {
        content: [
          {
            type: 'text',
            text: `Loaded ${result.fileName} (${result.chunkOffset}..${result.chunkOffset + result.chunkSize} / ${result.totalChars} chars, hasMore=${result.hasMore}${result.nextOffset !== null ? `, nextOffset=${result.nextOffset}` : ''})${warnLine}\n\n${result.text}`,
          },
        ],
        structuredContent: result,
      };
    }
  );

  // ---------- APP_ONLY Tools (Hidden from model, 0 LLM tokens) ----------

  server.registerTool(
    'app_get_workspace',
    {
      title: 'Get workspace snapshot (lightweight, models fetched on demand)',
      inputSchema: {
        slug: z.string().optional(),
        view: z.enum(['learn', 'map', 'review']).optional(),
        pageId: z.string().optional(),
      },
      _meta: APP_ONLY_META,
    },
    async ({ slug, view = 'learn', pageId } = {}) => {
      const payload = compactWorkspacePayload(home, slug, { view });
      if (pageId && payload.activeSlug) {
        const chosen = getPage(home, payload.activeSlug, pageId);
        if (chosen) payload.activePage = hydrateRoadmapPage(chosen, payload.subject);
      }
      return {
        content: [{ type: 'text', text: 'ok' }],
        structuredContent: payload,
      };
    }
  );

  server.registerTool(
    'app_list_models',
    {
      title: 'Fetch mental models gallery on demand',
      inputSchema: {
        slug: z.string().optional(),
        allSubjects: z.boolean().optional(),
      },
      _meta: APP_ONLY_META,
    },
    async ({ slug, allSubjects = true } = {}) => {
      const models = allSubjects
        ? listAllModels(home)
        : slug
          ? listModels(home, slug)
          : [];
      return {
        content: [{ type: 'text', text: 'ok' }],
        structuredContent: { models },
      };
    }
  );

  server.registerTool(
    'app_get_page',
    {
      title: 'Get single study page',
      inputSchema: {
        slug: z.string(),
        pageId: z.string(),
      },
      _meta: APP_ONLY_META,
    },
    async ({ slug, pageId }) => {
      const page = getPage(home, slug, pageId);
      if (!page) throw new Error(`Page not found: ${pageId}`);
      const st = loadState(home, slug);
      return {
        content: [{ type: 'text', text: 'ok' }],
        structuredContent: { page: hydrateRoadmapPage(page, st) },
      };
    }
  );

  server.registerTool(
    'app_expand_note_to_page',
    {
      title: 'Expand margin note to standalone child page',
      inputSchema: {
        slug: z.string(),
        pageId: z.string(),
        noteId: z.string(),
      },
      _meta: APP_ONLY_META,
    },
    async ({ slug, pageId, noteId }) => {
      const { page } = expandMarginNoteToPage(home, slug, pageId, noteId);
      const payload = compactWorkspacePayload(home, slug, { view: 'learn' });
      payload.activePage = page;
      return {
        content: [{ type: 'text', text: `Expanded to ${page.id}` }],
        structuredContent: payload,
      };
    }
  );

  server.registerTool(
    'app_set_page_tag',
    {
      title: 'Set color tag on page',
      inputSchema: {
        slug: z.string(),
        pageId: z.string(),
        colorTag: z.enum(['none', 'red', 'yellow', 'green', 'blue']),
      },
      _meta: APP_ONLY_META,
    },
    async ({ slug, pageId, colorTag }) => {
      const page = setPageColorTag(home, slug, pageId, colorTag);
      const payload = compactWorkspacePayload(home, slug, { view: 'learn' });
      payload.activePage = page;
      return {
        content: [{ type: 'text', text: 'ok' }],
        structuredContent: payload,
      };
    }
  );

  server.registerTool(
    'app_save_mental_model',
    {
      title: 'Save mental model card to gallery',
      inputSchema: {
        slug: z.string(),
        title: z.string(),
        topic: z.string().optional(),
        summary: z.string().optional(),
        svg: z.string(),
        sourcePageId: z.string().optional(),
        tags: z.array(z.string()).optional(),
      },
      _meta: APP_ONLY_META,
    },
    async (args) => {
      const model = saveMentalModel(home, args.slug, args);
      const payload = compactWorkspacePayload(home, args.slug, { view: 'learn' });
      if (args.sourcePageId) {
        payload.activePage = getPage(home, args.slug, args.sourcePageId) || payload.activePage;
      }
      return {
        content: [{ type: 'text', text: `Saved model ${model.id}` }],
        structuredContent: { ...payload, savedModel: model },
      };
    }
  );

  server.registerTool(
    'app_update_topic_level',
    {
      title: 'Manually audit and adjust topic level in Memory Graph',
      inputSchema: {
        slug: z.string(),
        topic: z.string(),
        level: z.number().int().min(0).max(5),
        note: z.string().optional(),
      },
      _meta: APP_ONLY_META,
    },
    async ({ slug, topic, level, note }) => {
      upsertTopic(home, slug, {
        topic,
        level,
        evidence: { kind: 'manual_audit', note: note || `学习者手动校准掌握度为 ${level}/5` },
      });
      const payload = compactWorkspacePayload(home, slug, { view: 'map' });
      return {
        content: [{ type: 'text', text: 'ok' }],
        structuredContent: payload,
      };
    }
  );

  server.registerTool(
    'app_review_flashcard',
    {
      title: 'Record memory-curve review outcome for a review flashcard',
      inputSchema: {
        slug: z.string(),
        cardId: z.string(),
        outcome: z.enum(['again', 'good']),
      },
      _meta: APP_ONLY_META,
    },
    async ({ slug, cardId, outcome }) => {
      reviewFlashcard(home, slug, cardId, { outcome });
      const payload = compactWorkspacePayload(home, slug, { view: 'review' });
      return {
        content: [{ type: 'text', text: 'ok' }],
        structuredContent: payload,
      };
    }
  );

  server.registerTool(
    'app_review_mistake',
    {
      title: 'Record flashcard review outcome for mistake',
      inputSchema: {
        slug: z.string(),
        mistakeId: z.string(),
        outcome: z.enum(['again', 'good', 'resolved']),
        note: z.string().optional(),
      },
      _meta: APP_ONLY_META,
    },
    async ({ slug, mistakeId, outcome, note }) => {
      reviewMistake(home, slug, mistakeId, { outcome, note });
      const payload = compactWorkspacePayload(home, slug, { view: 'review' });
      return {
        content: [{ type: 'text', text: 'ok' }],
        structuredContent: payload,
      };
    }
  );

  server.registerTool(
    'app_get_summary_map',
    {
      title: 'Generate multi-level XMind-style hierarchical SVG mindmap',
      inputSchema: {
        slug: z.string(),
        scope: z.enum(['today', 'all']).optional(),
        collapsedIds: z.array(z.string()).optional(),
      },
      _meta: APP_ONLY_META,
    },
    async ({ slug, scope = 'all', collapsedIds = [] }) => {
      const state = loadState(home, slug);
      if (!state) throw new Error(`Subject not found: ${slug}`);
      const summary = buildSummaryMapSvg(state, { scope, collapsedIds });
      return {
        content: [{ type: 'text', text: 'ok' }],
        structuredContent: summary,
      };
    }
  );

  server.registerTool(
    'app_export_guide',
    {
      title: 'Export compact or spacious printable study guide HTML',
      inputSchema: {
        slug: z.string(),
        layout: z.enum(['compact', 'spacious']).default('spacious'),
      },
      _meta: APP_ONLY_META,
    },
    async ({ slug, layout }) => {
      const res = exportStudyGuide(home, slug, { layout });
      return {
        content: [{ type: 'text', text: `Exported ${res.relativePath}` }],
        structuredContent: {
          layout: res.layout,
          date: res.date,
          filePath: res.filePath,
          relativePath: res.relativePath,
          bytes: res.bytes,
          previewFragment: res.previewFragment,
        },
      };
    }
  );

  server.registerTool(
    'app_create_subject',
    {
      title: 'Create new subject directly from studio',
      inputSchema: {
        slug: z.string(),
        title: z.string(),
        mode: z.enum(['theory', 'tech', 'defense', 'plan']).default('theory'),
        goal: z.string().optional(),
      },
      _meta: APP_ONLY_META,
    },
    async ({ slug, title, mode, goal }) => {
      initSubject(home, { slug, title, mode, goal });
      bumpWorkspaceRevision();
      const payload = compactWorkspacePayload(home, slug, { view: 'learn' });
      return {
        content: [{ type: 'text', text: `Initialized ${slug}` }],
        structuredContent: payload,
      };
    }
  );

  server.registerTool(
    'app_check_revision',
    {
      title: 'Check lightweight local workspace revision for zero-token live sync',
      inputSchema: {
        slug: z.string().optional(),
      },
      _meta: APP_ONLY_META,
    },
    async ({ slug } = {}) => {
      const info = getWorkspaceRevision(home, slug);
      return {
        content: [{ type: 'text', text: 'ok' }],
        structuredContent: info,
      };
    }
  );

  server.registerTool(
    'app_get_warmup',
    {
      title: 'Fetch 2-3 low-friction pre-lesson warmup flashcards',
      inputSchema: {
        slug: z.string(),
        currentTopic: z.string().optional(),
        maxCards: z.number().int().min(1).max(6).optional(),
      },
      _meta: APP_ONLY_META,
    },
    async ({ slug, currentTopic = '', maxCards = 3 }) => {
      const pack = getWarmupPack(home, slug, { currentTopic, maxCards });
      return {
        content: [{ type: 'text', text: 'ok' }],
        structuredContent: pack,
      };
    }
  );

  server.registerTool(
    'app_update_micro_check',
    {
      title: 'Update inline 30-second micro-output check status on a study page',
      inputSchema: {
        slug: z.string(),
        pageId: z.string(),
        status: z.enum(['pending', 'passed', 'deferred']),
        learnerAnswer: z.string().optional(),
        feedback: z.string().optional(),
      },
      _meta: APP_ONLY_META,
    },
    async ({ slug, pageId, status, learnerAnswer, feedback }) => {
      const page = updatePageMicroCheck(home, slug, pageId, { status, learnerAnswer, feedback });
      bumpWorkspaceRevision();
      const payload = compactWorkspacePayload(home, slug, { view: 'learn' });
      payload.activePage = hydrateRoadmapPage(page, payload.subject);
      return {
        content: [{ type: 'text', text: 'ok' }],
        structuredContent: payload,
      };
    }
  );

  return server;
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const server = createOmniLearnServer();
  const transport = new StdioServerTransport();
  await server.connect(transport);
}
