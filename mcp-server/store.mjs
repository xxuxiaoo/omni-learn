/* Local learning archive and v3 transaction boundary. */

import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import {
  SLUG_RE,
  assertValidSlug,
  assertValidId,
  assertInside,
  sanitizeSvg,
} from './sanitize.mjs';

export const SRS_INTERVALS = { 0: 0, 1: 1, 2: 2, 3: 3, 4: 7, 5: 14 };
export const LEVEL_LABELS = {
  0: '还没学',
  1: '刚接触',
  2: '有印象',
  3: '讲得清',
  4: '问不倒',
  5: '会迁移',
};
export const KIND_LABELS = {
  concept: '概念模糊',
  boundary: '易混边界',
  derivation: '推导断层',
  practice: '实战/变式',
  defense: '答辩追问',
};

/**
 * Normalizes double-escaped literal "\n" sequences (often produced by LLMs inside JSON args)
 * into real newlines while leaving inline/fenced code spans untouched.
 */
export function normalizeEscapedNewlines(input) {
  if (typeof input !== 'string') return '';
  if (!input.includes('\\n') && !input.includes('\r')) return input;
  const parts = input.split(/(```[\s\S]*?```|`[^`\n]*`)/g);
  return parts
    .map((seg, idx) => {
      if (idx % 2 === 1) return seg; // keep code spans untouched
      return seg.replace(/\r\n/g, '\n').replace(/\\r\\n/g, '\n').replace(/\\n/g, '\n');
    })
    .join('');
}

export function resolveHome(explicitHome) {
  const raw = explicitHome || process.env.OMNI_LEARN_HOME || path.join(os.homedir(), '.omni-learn');
  return path.resolve(raw);
}

export function todayIso(override) {
  if (override && /^\d{4}-\d{2}-\d{2}$/.test(String(override))) return String(override);
  const now = new Date();
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, '0');
  const d = String(now.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

export function addDaysIso(dateStr, days) {
  const [y, m, d] = todayIso(dateStr).split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d + Number(days || 0)));
  return dt.toISOString().slice(0, 10);
}

export function daysBetweenIso(fromDate, toDate) {
  if (!fromDate) return 0;
  const [y1, m1, d1] = todayIso(fromDate).split('-').map(Number);
  const [y2, m2, d2] = todayIso(toDate).split('-').map(Number);
  const ms = Date.UTC(y2, m2 - 1, d2) - Date.UTC(y1, m1 - 1, d1);
  return Math.max(0, Math.round(ms / 86400000));
}

export function computeRetrievability(card, today) {
  const d = todayIso(today);
  const s = Math.max(0.5, Number(card?.stabilityDays ?? 1));
  const refDate = card?.lastReviewedAt || card?.createdAt || d;
  const elapsed = daysBetweenIso(String(refDate).slice(0, 10), d);
  return Math.exp(-elapsed / s);
}

/**
 * Unbounded dynamic forgetting curve (FSRS-inspired continuous Stability S + Difficulty D).
 * Never caps at 14 days: repeated successful recalls push intervals smoothly to 2 -> 5 -> 12 -> 28 -> 65 -> 150 -> 340 -> 730 days.
 */
export function applyForgettingCurve(card, outcome, today) {
  const d = todayIso(today);
  const prevS = Math.max(0.5, Number(card.stabilityDays ?? 1));
  const prevD = Math.max(1.3, Math.min(3.0, Number(card.difficulty ?? 2.0)));
  const prevReps = Number(card.reps ?? card.reviewCount ?? 0);
  const prevLapses = Number(card.lapses ?? 0);
  const prevStreak = Number(card.streak ?? 0);
  const R = computeRetrievability({ ...card, stabilityDays: prevS }, d);

  if (outcome === 'good') {
    let nextS;
    if (prevReps === 0) {
      nextS = 2.0;
    } else {
      const baseGrowth = 3.4 - 0.55 * prevD; // 1.75..2.685
      const spacingBonus = 1 + 0.35 * (1 - R); // overdue recall strengthens memory more!
      const growth = Math.max(1.75, Math.min(2.85, baseGrowth * spacingBonus));
      nextS = Math.min(730, Math.max(prevS + 1, Math.round(prevS * growth * 10) / 10));
    }
    const nextD = Math.max(1.3, Math.min(3.0, Math.round((prevD - 0.08) * 100) / 100));
    const intervalDays = Math.max(1, Math.round(nextS));
    return {
      stabilityDays: nextS,
      difficulty: nextD,
      reps: prevReps + 1,
      lapses: prevLapses,
      streak: prevStreak + 1,
      lastReviewedAt: d,
      nextReviewAt: addDaysIso(d, intervalDays),
    };
  }

  // 'again' (forgot): Orbit-style gentle step-back instead of punitive reset to 1 day
  const nextD = Math.max(1.3, Math.min(3.0, Math.round((prevD + 0.18) * 100) / 100));
  const nextS =
    prevReps >= 2 ? Math.max(2, Math.round(prevS * 0.35 * 10) / 10) : 1;
  const nextInterval =
    prevReps >= 2 ? Math.max(1, Math.min(3, Math.round(nextS * 0.35))) : 1;
  return {
    stabilityDays: nextS,
    difficulty: nextD,
    reps: prevReps,
    lapses: prevLapses + 1,
    streak: 0,
    lastReviewedAt: d,
    nextReviewAt: addDaysIso(d, nextInterval),
  };
}

function sleepSync(ms) {
  const sab = new SharedArrayBuffer(4);
  const view = new Int32Array(sab);
  Atomics.wait(view, 0, 0, ms);
}

export function writeFileAtomic(filePath, content) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  const retryDelays = [40, 80, 160];
  try {
    fs.writeFileSync(tmp, content, { encoding: 'utf8', flag: 'wx', flush: true });
    for (let attempt = 0; attempt <= retryDelays.length; attempt++) {
      try {
        fs.renameSync(tmp, filePath);
        return;
      } catch (err) {
        const retryable = err && (err.code === 'EPERM' || err.code === 'EBUSY' || err.code === 'EACCES');
        if (!retryable || attempt === retryDelays.length) {
          throw err;
        }
        sleepSync(retryDelays[attempt]);
      }
    }
  } catch (err) {
    try {
      if (fs.existsSync(tmp)) fs.unlinkSync(tmp);
    } catch {
      // best-effort temp cleanup
    }
    throw err;
  }
}

function stripBom(text) {
  return typeof text === 'string' && text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
}

/**
 * Strictly reads JSON: returns null ONLY when file does not exist (ENOENT).
 * Throws an actionable error on unreadable/locked or malformed JSON so callers
 * NEVER silently overwrite an existing subject archive!
 */
function readJsonStrict(filePath) {
  let raw;
  for (let attempt = 0; ; attempt++) {
    try {
      raw = fs.readFileSync(filePath, 'utf8');
      break;
    } catch (err) {
      if (err.code === 'ENOENT') return null;
      if (attempt === 3 || !['EPERM', 'EBUSY', 'EACCES'].includes(err.code)) throw new Error(`Failed to read ${filePath}: ${err.message}`);
      sleepSync(40 * 2 ** attempt);
    }
  }
  try {
    const parsed = JSON.parse(stripBom(raw));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('Expected a JSON object');
    return parsed;
  } catch (err) {
    throw new Error(`Corrupt JSON in ${filePath} (file preserved, refusing overwrite): ${err.message}`);
  }
}

function readJsonTolerant(filePath, fallback = null) {
  try {
    const res = readJsonStrict(filePath);
    return res === null ? fallback : res;
  } catch {
    return fallback;
  }
}

export function subjectDir(home, slug) {
  const clean = assertValidSlug(slug, 'subject slug');
  return assertInside(home, path.join(home, clean));
}

function parsePathSegments(rawPath) {
  if (Array.isArray(rawPath)) {
    return rawPath.map((x) => String(x || '').trim()).filter(Boolean);
  }
  if (typeof rawPath === 'string') {
    return rawPath
      .split(/\s*(?:\/|>|›)\s*/)
      .map((x) => x.trim())
      .filter(Boolean);
  }
  return [];
}

export function normalizePathSegments(rawPath, fallbackModule) {
  const segs = parsePathSegments(rawPath);
  if (segs.length) return segs;
  const mod = String(fallbackModule || '核心模块').trim();
  return [mod || '核心模块'];
}

export const LEGACY_MODULE_PREFIX = /^模块[一二三四五六七八九十百\d]+[：:、\s-]+/;

export function getOutlineTopBranches(outline) {
  const tops = new Set();
  for (const entry of Array.isArray(outline) ? outline : []) {
    const top = typeof entry === 'string' ? entry.trim() : parsePathSegments(entry)[0];
    if (top) tops.add(top);
  }
  return [...tops];
}

export function reconcilePathToOutline(rawPath, fallbackModule, outline) {
  let segs = parsePathSegments(rawPath);
  if (!segs.length) {
    segs = Array.isArray(fallbackModule)
      ? normalizePathSegments(fallbackModule)
      : normalizePathSegments(null, fallbackModule);
  }
  const cleaned = segs[0].replace(LEGACY_MODULE_PREFIX, '').trim() || '核心模块';
  const core = cleaned.replace(/[（(][^）)]*[）)]\s*$/g, '').trim();
  const topOutlines = getOutlineTopBranches(outline);

  if (topOutlines.includes(cleaned)) {
    segs[0] = cleaned;
  } else if (topOutlines.includes(core)) {
    segs[0] = core;
  } else {
    let longestPrefix = 1;
    let matched = '';
    for (const top of topOutlines) {
      const prefixLength = Math.min(core.length, top.length);
      if (prefixLength < 2 || prefixLength < longestPrefix) continue;
      if (!core.startsWith(top) && !top.startsWith(core)) continue;
      matched = prefixLength === longestPrefix ? '' : top;
      longestPrefix = prefixLength;
    }
    segs[0] = matched || cleaned;
  }
  return segs;
}

function escapeMdCell(v) {
  return String(v ?? '').replace(/\|/g, '\\|').replace(/\r?\n/g, ' ').trim();
}

export function renderMapMd(state) {
  const topics = state.topics || [];
  const avg = topics.length ? (topics.reduce((a, b) => a + b.level, 0) / topics.length).toFixed(2) : '0.00';
  const lines = [
    `# 知识地图：${state.title}`,
    '',
    `- **科目代号**：\`${state.slug}\` | **模式**：\`${state.mode}\``,
    `- **学习目标**：${state.goal || '（未设置）'}`,
    `- **知识点数**：${topics.length} | **平均掌握度**：${avg} / 5.00 | **最近更新**：${state.updatedAt}`,
    '',
  ];
  const byMod = new Map();
  for (const t of topics) {
    const mod = t.module || '核心模块';
    if (!byMod.has(mod)) byMod.set(mod, []);
    byMod.get(mod).push(t);
  }
  if (byMod.size === 0) {
    lines.push('暂无知识点记录。');
  } else {
    for (const [mod, items] of byMod.entries()) {
      lines.push(`## ${mod}`, '');
      lines.push('| 知识点 | 掌握度 | 复习次数 | 上次复习 | 下次复习 | 关键要点 | 细节卡片 |');
      lines.push('| --- | --- | --- | --- | --- | --- | --- |');
      for (const t of items) {
        const cardLink = t.noteFile ? `[查看](./${t.noteFile.replace(/\\/g, '/')})` : '-';
        lines.push(
          `| ${escapeMdCell(t.topic)} | \`${t.level}/5\` ${LEVEL_LABELS[t.level] || ''} | ${t.reviewCount} | ${t.lastReviewedAt || '-'} | ${t.nextReviewAt || '-'} | ${escapeMdCell(t.notes || '-')} | ${cardLink} |`
        );
      }
      lines.push('');
    }
  }
  return `${lines.join('\n').trim()}\n`;
}

export function renderPlanMd(state, today) {
  const d = todayIso(today);
  const dueTopics = (state.topics || []).filter((t) => t.level === 0 || (t.nextReviewAt && t.nextReviewAt <= d));
  const openMistakes = (state.mistakes || []).filter((m) => m.status === 'open' && !m.isDemo);
  const upcoming = (state.topics || []).filter((t) => t.level > 0 && t.nextReviewAt && t.nextReviewAt > d);

  const lines = [
    `# 学习计划与复习队列：${state.title}`,
    '',
    `- **目标**：${state.goal || '（未设置）'}`,
    `- **目标截止日**：${state.deadline || '（未设置）'}`,
    `- **快照基准日**：${d}`,
    '',
    `## 今日优先队列（到期复习 + 待补前置，共 ${dueTopics.length} 项）`,
    '',
  ];
  if (!dueTopics.length) {
    lines.push('- 今日暂无到期知识点，可推进新模块或抽查开放错题。');
  } else {
    for (const t of dueTopics) {
      lines.push(`- [\`${t.level}/5\` ${LEVEL_LABELS[t.level] || ''}] **${t.topic}**（${t.module}）— 到期日 \`${t.nextReviewAt || d}\``);
    }
  }
  lines.push('', `## 未攻克卡点 / 防雷点（${openMistakes.length} 项）`, '');
  if (!openMistakes.length) {
    lines.push('- 当前无未解决错题。');
  } else {
    for (const m of openMistakes) {
      lines.push(`- **${m.id}** [${KIND_LABELS[m.kind] || m.kind}] ${m.topic}：${m.gap}`);
    }
  }
  lines.push('', '## 后续排期', '');
  if (!upcoming.length) {
    lines.push('- 暂无后续排期。');
  } else {
    for (const t of upcoming.sort((a, b) => a.nextReviewAt.localeCompare(b.nextReviewAt))) {
      lines.push(`- \`${t.nextReviewAt}\` · **${t.topic}**（当前 \`${t.level}/5\`）`);
    }
  }
  lines.push('', '## 最近学习记录', '');
  for (const log of (state.logs || []).slice(-12).reverse()) {
    lines.push(`- \`${log.date}\` ${log.summary}`);
  }
  return `${lines.join('\n').trim()}\n`;
}

export function renderMistakesMd(state) {
  const realMistakes = (state.mistakes || []).filter((m) => !m.isDemo);
  const open = realMistakes.filter((m) => m.status === 'open');
  const resolved = realMistakes.filter((m) => m.status === 'resolved');
  const lines = [
    `# 错题与答辩防雷手册：${state.title}`,
    '',
    `- **未解决**：${open.length} | **已攻克**：${resolved.length} | **总计**：${realMistakes.length}`,
    '',
    '## 未解决卡点（优先抽查）',
    '',
  ];
  if (!open.length) {
    lines.push('- 暂无未解决卡点。', '');
  } else {
    for (const m of open) {
      lines.push(`### ${m.id} · [${KIND_LABELS[m.kind] || m.kind}] ${m.topic}`);
      lines.push(`- **登记日**：\`${m.createdAt}\` | **来源**：\`${m.source || '未标注'}\``);
      lines.push(`- **卡壳/错因**：${m.gap}`);
      lines.push(`- **精炼纠偏 / 30 秒标准表述**：${m.fix}`);
      lines.push('');
    }
  }
  lines.push('## 已攻克记录', '');
  if (!resolved.length) {
    lines.push('- 暂无已攻克记录。');
  } else {
    for (const m of resolved) {
      lines.push(`- **${m.id}**（${m.resolvedAt || m.createdAt} 攻克）${m.topic}：${m.resolutionNote || m.fix}`);
    }
  }
  return `${lines.join('\n').trim()}\n`;
}

function pagesDir(home, slug) {
  const dir = subjectDir(home, slug);
  return assertInside(dir, path.join(dir, 'pages'));
}

export function generateId(prefix = 'p') {
  return `${prefix}_${Date.now().toString(36)}_${crypto.randomBytes(3).toString('hex')}`;
}

function buildPage(slug, input, d, id, existing, timestamp) {
  const sanitizedSvg = input.svg !== undefined ? sanitizeSvg(input.svg) : existing?.svg || '';
  const retellObj =
    input.retell && typeof input.retell === 'object'
      ? {
          learnerText: normalizeEscapedNewlines(String(input.retell.learnerText || '')),
          verdict: normalizeEscapedNewlines(String(input.retell.verdict || '')),
          learnerSvg: sanitizeSvg(input.retell.learnerSvg || ''),
          correctedSvg: sanitizeSvg(input.retell.correctedSvg || ''),
          modelName: String(input.retell.modelName || input.title || ''),
          gaps: Array.isArray(input.retell.gaps) ? input.retell.gaps.map((g) => normalizeEscapedNewlines(String(g))) : [],
          savedModelId: existing?.retell?.savedModelId || '',
        }
      : existing?.retell || null;

  const whiteboxObj =
    input.whitebox !== undefined
      ? input.whitebox && typeof input.whitebox === 'object'
        ? {
            premises: Array.isArray(input.whitebox.premises)
              ? input.whitebox.premises.map((p) => normalizeEscapedNewlines(String(p)))
              : [],
            derivation: normalizeEscapedNewlines(String(input.whitebox.derivation || '')),
            counterExample: normalizeEscapedNewlines(String(input.whitebox.counterExample || '')),
            source: String(input.whitebox.source || ''),
          }
        : null
      : existing?.whitebox || null;

  const readingBlocksNorm = Array.isArray(input.readingBlocks)
    ? input.readingBlocks.map((b) => ({
        ...b,
        text: normalizeEscapedNewlines(String(b.text || '')),
      }))
    : existing?.readingBlocks || [];

  const quizObj =
    input.quiz !== undefined
      ? input.quiz && typeof input.quiz === 'object'
        ? {
            ...input.quiz,
            intro: normalizeEscapedNewlines(String(input.quiz.intro || '')),
            items: Array.isArray(input.quiz.items)
              ? input.quiz.items.map((it) => ({
                  ...it,
                  prompt: normalizeEscapedNewlines(String(it.prompt || '')),
                  hint: it.hint ? normalizeEscapedNewlines(String(it.hint)) : '',
                  rubric: it.rubric ? normalizeEscapedNewlines(String(it.rubric)) : '',
                }))
              : [],
          }
        : null
      : existing?.quiz || null;

  const defenseObj =
    input.defense !== undefined
      ? input.defense && typeof input.defense === 'object'
        ? {
            ...input.defense,
            committeeQuestion: normalizeEscapedNewlines(String(input.defense.committeeQuestion || '')),
            whyAsked: normalizeEscapedNewlines(String(input.defense.whyAsked || '')),
            standard30sScript: normalizeEscapedNewlines(String(input.defense.standard30sScript || '')),
          }
        : null
      : existing?.defense || null;

  const parentPageId =
    input.parentPageId !== undefined ? String(input.parentPageId || '') : existing?.parentPageId || '';

  // Normalize stack so parent and self always carry reliable pageId links for instant local pop-back!
  const rawStack = Array.isArray(input.stack) ? input.stack : existing?.stack || [];
  const normalizedStack = rawStack.map((item, idx) => {
    const out = {
      topic: String(item.topic || ''),
      level: item.level ? String(item.level) : '',
      pageId: item.pageId ? String(item.pageId) : '',
    };
    if (idx === rawStack.length - 1 && !out.pageId) out.pageId = id;
    if (idx === rawStack.length - 2 && !out.pageId && parentPageId) out.pageId = parentPageId;
    return out;
  });

  const prereqTermsNorm = Array.isArray(input.prereqTerms)
    ? input.prereqTerms
        .map((pt) => ({
          term: String(pt?.term || '').trim(),
          brief: normalizeEscapedNewlines(String(pt?.brief || '')).trim(),
        }))
        .filter((pt) => pt.term && pt.brief)
    : existing?.prereqTerms || [];

  const contrastTableObj =
    input.contrastTable !== undefined
      ? input.contrastTable &&
        typeof input.contrastTable === 'object' &&
        Array.isArray(input.contrastTable.columns) &&
        Array.isArray(input.contrastTable.rows) &&
        input.contrastTable.columns.length >= 2 &&
        input.contrastTable.rows.length >= 1
        ? {
            title: String(input.contrastTable.title || '易混概念对照').trim(),
            columns: input.contrastTable.columns.map((c) => normalizeEscapedNewlines(String(c || '')).trim()),
            rows: input.contrastTable.rows.map((r) =>
              Array.isArray(r) ? r.map((cell) => normalizeEscapedNewlines(String(cell || '')).trim()) : []
            ),
          }
        : null
      : existing?.contrastTable || null;

  const roadmapObj =
    input.roadmap !== undefined
      ? input.roadmap && typeof input.roadmap === 'object' && Array.isArray(input.roadmap.steps)
        ? {
            goal: normalizeEscapedNewlines(String(input.roadmap.goal || input.title || '')).trim(),
            intro: normalizeEscapedNewlines(String(input.roadmap.intro || '')).trim(),
            steps: input.roadmap.steps
              .map((st, idx) => ({
                index: Number.isInteger(st?.index) ? st.index : idx + 1,
                topic: String(st?.topic || '').trim(),
                summary: normalizeEscapedNewlines(String(st?.summary || '')).trim(),
                whyNeeded: normalizeEscapedNewlines(String(st?.whyNeeded || '')).trim(),
              }))
              .filter((st) => st.topic),
          }
        : null
      : existing?.roadmap || null;

  const microCheckObj =
    input.microCheck !== undefined
      ? input.microCheck && typeof input.microCheck === 'object' && String(input.microCheck.prompt || '').trim()
        ? {
            mode: ['explain', 'spot_error', 'variant'].includes(input.microCheck.mode)
              ? input.microCheck.mode
              : 'explain',
            prompt: normalizeEscapedNewlines(String(input.microCheck.prompt || '')).trim(),
            contextText: normalizeEscapedNewlines(String(input.microCheck.contextText || '')).trim(),
            hint: normalizeEscapedNewlines(String(input.microCheck.hint || '')).trim(),
            rubric: normalizeEscapedNewlines(String(input.microCheck.rubric || '')).trim(),
            status: ['pending', 'passed', 'deferred'].includes(input.microCheck.status)
              ? input.microCheck.status
              : existing?.microCheck?.status || 'pending',
            learnerAnswer:
              input.microCheck.learnerAnswer !== undefined
                ? normalizeEscapedNewlines(String(input.microCheck.learnerAnswer || '')).trim()
                : existing?.microCheck?.learnerAnswer || '',
            feedback:
              input.microCheck.feedback !== undefined
                ? normalizeEscapedNewlines(String(input.microCheck.feedback || '')).trim()
                : existing?.microCheck?.feedback || '',
            completedAt:
              input.microCheck.completedAt !== undefined
                ? String(input.microCheck.completedAt || '')
                : existing?.microCheck?.completedAt || '',
          }
        : null
      : existing?.microCheck || null;

  const page = {
    id,
    slug,
    title: String(input.title || existing?.title || '未命名学习页').trim(),
    topic: String(input.topic || existing?.topic || input.title || '').trim(),
    kind: ['whiteboard', 'reading', 'retell_diff', 'quiz', 'defense', 'roadmap'].includes(input.kind)
      ? input.kind
      : existing?.kind || 'whiteboard',
    createdAt: existing?.createdAt || timestamp,
    createdDate: existing?.createdDate || d,
    updatedAt: timestamp,
    parentPageId,
    anchor: input.anchor !== undefined ? input.anchor : existing?.anchor || null,
    colorTag: input.colorTag !== undefined ? String(input.colorTag || 'none') : existing?.colorTag || 'none',
    stack: normalizedStack,
    summary: input.summary !== undefined ? normalizeEscapedNewlines(String(input.summary || '')) : existing?.summary || '',
    prereqTerms: prereqTermsNorm,
    whitebox: whiteboxObj,
    contrastTable: contrastTableObj,
    roadmap: roadmapObj,
    microCheck: microCheckObj,
    svg: sanitizedSvg,
    steps: Array.isArray(input.steps)
      ? input.steps.map((s) => ({ ...s, say: normalizeEscapedNewlines(String(s.say || '')) }))
      : existing?.steps || [],
    readingBlocks: readingBlocksNorm,
    readingMeta: input.readingMeta !== undefined ? input.readingMeta : existing?.readingMeta || null,
    retell: retellObj,
    quiz: quizObj,
    defense: defenseObj,
    blackboxTerms: Array.isArray(input.blackboxTerms)
      ? input.blackboxTerms
      : existing?.blackboxTerms || [],
    nextRecommendation:
      input.nextRecommendation !== undefined ? input.nextRecommendation : existing?.nextRecommendation || null,
    marginNotes: Array.isArray(existing?.marginNotes) ? existing.marginNotes : [],
  };

  return page;
}

export function hydrateRoadmapPage(page, state) {
  if (!page || !page.roadmap || !Array.isArray(page.roadmap.steps) || !state) return page;
  const topics = Array.isArray(state.topics) ? state.topics : [];
  const findLevel = (topicName) => {
    const clean = String(topicName || '').trim().toLowerCase();
    if (!clean) return { level: 0, pendingVerification: false };
    const exact = topics.find((t) => t.topic.toLowerCase() === clean);
    if (exact) return { level: exact.level, pendingVerification: Boolean(exact.pendingVerification) };
    const fuzzy = topics.find((t) => t.topic.toLowerCase().includes(clean) || clean.includes(t.topic.toLowerCase()));
    if (fuzzy) return { level: fuzzy.level, pendingVerification: Boolean(fuzzy.pendingVerification) };
    return { level: 0, pendingVerification: false };
  };
  return {
    ...page,
    roadmap: {
      ...page.roadmap,
      steps: page.roadmap.steps.map((st, idx) => {
        const info = findLevel(st.topic);
        return {
          ...st,
          index: Number.isInteger(st.index) ? st.index : idx + 1,
          level: info.level,
          mastered: info.level >= 3 && !info.pendingVerification,
          pendingVerification: info.pendingVerification,
        };
      }),
    },
  };
}

export function readProfile(home, slug) {
  const dir = subjectDir(home, slug);
  const p = path.join(dir, 'profile.md');
  if (!fs.existsSync(p)) return '';
  return stripBom(fs.readFileSync(p, 'utf8'));
}


const STATUSES = new Set(['unlearned', 'shallow', 'review', 'solid']);
const PAGE_KINDS = new Set(['whiteboard', 'reading', 'retell_diff', 'quiz', 'defense']);
const SCHEDULER = 'omni-exponential-v1';
const legacyPageInput = Symbol('Legacy browser fixture page');
const text = (value) => String(value ?? '').trim();
const values = (record) => Object.values(record || {});
const unique = (items) => [...new Set(items)];
const dictionary = () => Object.create(null);
const requiredEdge = (edge) => edge.kind === 'required' && edge.status === 'active';
const activeEdge = (edge) => edge.kind !== 'candidate' && edge.status === 'active';
const hash = (value) => crypto.createHash('sha256').update(JSON.stringify(value)).digest('hex');
const nameKey = (name) => text(name).normalize('NFC').replace(/\s+/gu, ' ');
const day = (value) => text(value).slice(0, 10);

function validatedDate(value, label) {
  const date = text(value);
  const parsed = new Date(`${date}T00:00:00Z`);
  if (!Number.isFinite(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== date) {
    throw new Error(`${label} must be a valid YYYY-MM-DD date`);
  }
  return date;
}

function recordKey(value, label) {
  const id = assertValidId(value, label);
  if (Object.hasOwn(Object.prototype, id) || id === 'prototype') throw new Error(`Reserved ${label}: ${id}`);
  return id;
}

function newLearningRecord() {
  return {
    exposure: { firstSeenAt: '', lastStudiedAt: '', pageIds: [], quickExplainCount: 0 },
    mastery: { level: 0, verifiedLevel: 0, pendingVerification: false, pendingReason: '', attempts: [] },
    calibration: null,
    memory: { lastRecallAt: '', nextCheckAt: '', stabilityDays: 1, difficulty: 2, reps: 0, lapses: 0, streak: 0, schedulerVersion: SCHEDULER },
  };
}

function newState(slug, init, today) {
  return {
    schemaVersion: 3, revision: 0, slug, title: text(init.title) || slug,
    mode: init.mode || 'theory', goal: init.goal || '', deadline: init.deadline || '',
    outline: init.outline || [], sources: init.sources || [], createdAt: today, updatedAt: today,
    concepts: dictionary(), conceptRedirects: dictionary(), learningRecords: dictionary(),
    dependencyGraphs: dictionary(), activeGraphId: '', activePageId: '', traceStack: [],
    pageIndex: dictionary(), noteIndex: dictionary(), flashcards: [], mistakes: [],
    reviewEvents: [], logs: [], operations: dictionary(),
  };
}

export function canonicalConceptId(state, id) {
  const seen = new Set();
  while (Object.hasOwn(state.conceptRedirects || {}, id)) {
    if (seen.has(id)) throw new Error(`Concept redirect cycle: ${[...seen, id].join(' -> ')}`);
    seen.add(id);
    id = state.conceptRedirects[id];
  }
  return Object.hasOwn(state.concepts || {}, id) ? id : '';
}

function matchingConcepts(state, name) {
  const key = nameKey(name);
  return key ? values(state.concepts).filter((concept) =>
    nameKey(concept.name) === key || concept.aliases.some((alias) => nameKey(alias) === key)) : [];
}

export function resolveConceptId(state, name) {
  const matches = matchingConcepts(state, name);
  return matches.length === 1 ? matches[0].id : '';
}

function putConcept(state, input, today) {
  const name = nameKey(input.name ?? input.topic);
  const explicit = input.id || input.conceptId;
  if (!name && !explicit) throw new Error('Concept name or conceptId is required');
  const matches = matchingConcepts(state, name);
  if (!explicit && matches.length > 1) throw new Error(`Ambiguous concept name: ${name}. Supply conceptId.`);
  const id = explicit ? canonicalConceptId(state, explicit) || recordKey(explicit, 'conceptId')
    : matches[0]?.id || generateId('c');
  const old = state.concepts[id];
  if (!old && !name) throw new Error(`Unknown concept: ${id}`);
  const canonicalName = old && (!explicit || !name || old.aliases.includes(name)) ? old.name : name;
  const concept = {
    id, name: canonicalName,
    aliases: unique([...(old?.aliases || []), ...(input.aliases || []), ...(old && name && name !== old.name ? [old.name] : [])]
      .map(nameKey).filter((alias) => alias && alias !== canonicalName)),
    categories: input.categories ?? old?.categories ?? [],
    summary: text(input.summary ?? input.notes ?? old?.summary),
    learningObjective: text(input.learningObjective ?? old?.learningObjective),
    source: text(input.source ?? old?.source), createdAt: old?.createdAt || today, updatedAt: today,
  };
  state.concepts[id] = concept;
  state.learningRecords[id] ??= newLearningRecord();
  return id;
}

function readLegacyPages(dir) {
  const folder = path.join(dir, 'pages');
  if (!fs.existsSync(folder)) return [];
  return fs.readdirSync(folder, { withFileTypes: true }).filter((file) => file.isFile() && file.name.endsWith('.json') && !file.name.endsWith('.v3.json'))
    .map((file) => ({ file: `pages/${file.name}`, page: readJsonTolerant(path.join(folder, file.name)) }))
    .filter(({ page }) => page?.id && /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,79}$/.test(page.id));
}

export function migrateStateToV3(rawState, { home, slug = rawState?.slug, today } = {}) {
  const clean = assertValidSlug(slug);
  if (!rawState || typeof rawState !== 'object' || Array.isArray(rawState)) throw new Error('Invalid study archive');
  const version = Number(rawState.schemaVersion || 1);
  if (version === 3) {
    for (const field of ['concepts', 'learningRecords', 'dependencyGraphs', 'pageIndex', 'operations']) {
      const value = rawState[field];
      if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(`Corrupt v3 archive: ${field}`);
    }
    if (!Number.isSafeInteger(rawState.revision) || rawState.revision < 0) throw new Error('Corrupt v3 archive: revision');
    return { ...rawState, slug: clean };
  }
  if (version !== 1 && version !== 2) throw new Error(`Unsupported archive schemaVersion: ${version}`);
  const date = todayIso(today);
  const state = newState(clean, rawState, date);
  state.createdAt = rawState.createdAt || date;
  state.updatedAt = rawState.updatedAt || state.createdAt;
  state.legacyArchive = structuredClone(rawState);
  state.traceStack = rawState.traceStack || [];
  state.activePageId = rawState.activePageId || '';
  state.logs = [...(rawState.logs || [])];
  const legacyByName = new Map();
  for (const old of rawState.topics || []) {
    if (!nameKey(old.topic)) continue;
    const id = `c_${hash([clean, old.topic, old.path || old.module, state.legacyTopicIds?.length || 0]).slice(0, 20)}`;
    (state.legacyTopicIds ??= []).push(id);
    putConcept(state, { ...old, id, name: old.topic, categories: [normalizePathSegments(old.path, old.module)] }, old.lastReviewedAt || state.createdAt);
    const ids = legacyByName.get(nameKey(old.topic)) || [];
    ids.push(id);
    legacyByName.set(nameKey(old.topic), ids);
    const record = state.learningRecords[id];
    const level = Math.max(0, Math.min(5, Number(old.level) || 0));
    record.mastery.level = level;
    const assessed = (old.evidence || []).some((item) => ['retell', 'quiz', 'assessment', 'transfer', 'defense'].includes(item.kind) &&
      !item.isDemo && !item.assisted && item.status !== 'failed');
    record.mastery.verifiedLevel = assessed && !old.pendingVerification ? level : 0;
    record.mastery.pendingVerification = Boolean(old.pendingVerification);
    record.mastery.pendingReason = old.pendingVerification ? 'legacy_deferred' : '';
    record.mastery.attempts = (old.evidence || []).map((event) => ({ ...event, legacy: true }));
    record.exposure.pageIds = unique(old.pageIds || []);
    if (level > 0) {
      record.exposure.firstSeenAt = old.evidence?.[0]?.date || old.lastReviewedAt || state.createdAt;
      record.exposure.lastStudiedAt = old.lastReviewedAt || record.exposure.firstSeenAt;
    }
    // Legacy topic reviewCount also counted authoring. Keep it in legacyArchive.
    if (record.mastery.verifiedLevel >= 3 && old.lastReviewedAt) {
      record.memory.lastRecallAt = old.lastReviewedAt;
      record.memory.nextCheckAt = old.nextReviewAt || '';
      record.memory.schedulerVersion = 'legacy-topic';
    }
    if (old.noteFile && home) state.noteIndex[id] = { file: old.noteFile, conceptId: id };
  }
  const association = (item) => {
    const ids = (item.conceptIds || []).filter((id) => Object.hasOwn(state.concepts, id));
    if (ids.length) return ids;
    const label = nameKey(item.topic);
    if (!label) return [];
    const matches = matchingConcepts(state, label);
    if (matches.length) return matches.length === 1 ? [matches[0].id] : [];
    const id = `c_${hash([clean, label, 'item']).slice(0, 20)}`;
    return [putConcept(state, { id, name: label }, state.createdAt)];
  };
  if (home) {
    const pages = readLegacyPages(subjectDir(home, clean));
    const byId = new Map(pages.map(({ page }) => [page.id, page]));
    for (const { page, file } of pages) {
      const explicit = legacyByName.get(nameKey(page.topic));
      const linked = values(state.concepts).filter((c) => state.learningRecords[c.id].exposure.pageIds.includes(page.id));
      const ids = explicit?.length === 1 ? explicit : linked.length === 1 && !explicit ? [linked[0].id] : [];
      state.pageIndex[recordKey(page.id, 'pageId')] = { ...pageRef(page), conceptIds: ids, file };
    }
    for (const { page } of pages) {
      for (const note of page.marginNotes || []) {
        const child = byId.get(note.expandedPageId);
        const ids = child && state.pageIndex[child.id]?.conceptIds;
        const alias = nameKey(note.term);
        if (ids?.length !== 1 || !alias) continue;
        const concept = state.concepts[ids[0]];
        if (alias !== concept.name && !matchingConcepts(state, alias).length) concept.aliases.push(alias);
      }
      // A selected glossary term and the canonical term on its saved explanation are linked evidence.
      for (const note of page.marginNotes || []) {
        const id = resolveConceptId(state, note.term);
        const alias = nameKey(note.anchorText);
        if (id && alias && page.prereqTerms?.some((entry) => nameKey(entry.term) === alias) &&
            !matchingConcepts(state, alias).length) state.concepts[id].aliases.push(alias);
      }
    }
  }
  state.flashcards = (rawState.flashcards || []).map((card) => ({ ...card, conceptIds: association(card) }));
  state.mistakes = (rawState.mistakes || []).map((mistake) => ({ ...mistake, conceptIds: association(mistake) }));
  return state;
}

export function loadState(home, slug, today) {
  const raw = readJsonStrict(path.join(subjectDir(home, slug), 'state.json'));
  if (raw === null) return null;
  const state = migrateStateToV3(raw, { home, slug, today });
  Object.defineProperty(state, 'topics', { get: () => legacyTopics(state), enumerable: false });
  return state;
}

function pageRef(page) {
  return {
    id: page.id, title: page.title, topic: page.topic || page.title, kind: page.kind,
    conceptIds: page.conceptIds || [], graphId: page.graphId || '', parentPageId: page.parentPageId || '',
    colorTag: page.colorTag || 'none', createdAt: page.createdAt, updatedAt: page.updatedAt,
    createdDate: page.createdDate || day(page.createdAt), marginNoteCount: page.marginNotes?.length || 0,
    stackDepth: page.stack?.length || 0, hasSvg: Boolean(page.svg || page.retell?.correctedSvg),
  };
}

function readIndexedPage(dir, state, id) {
  const ref = state.pageIndex[recordKey(id, 'pageId')];
  if (!ref) return null;
  const page = readJsonStrict(assertInside(dir, path.join(dir, ref.file)));
  if (!page) throw new Error(`Missing committed page: ${id}`);
  return { ...page, conceptIds: ref.conceptIds, graphId: ref.graphId || page.graphId || '' };
}

export function getPage(home, slug, pageId, state = loadState(home, slug)) {
  return state ? readIndexedPage(subjectDir(home, slug), state, pageId) : null;
}

export function listPages(home, slug, state = loadState(home, slug)) {
  return values(state?.pageIndex).map(({ file, ...ref }) => ref)
    .sort((a, b) => text(a.createdAt).localeCompare(text(b.createdAt)) || a.id.localeCompare(b.id));
}

export function listDetailNotes(home, slug, state = loadState(home, slug)) {
  const dir = subjectDir(home, slug);
  return values(state?.noteIndex).flatMap((note) => {
    const file = assertInside(dir, path.join(dir, note.file));
    if (!fs.existsSync(file)) return [];
    return [{ ...note, slug: note.slug || path.basename(note.file, '.md'), topic: state.concepts[note.conceptId]?.name || '', content: stripBom(fs.readFileSync(file, 'utf8')) }];
  });
}

export function assertAcyclicRequiredEdges(nodes, edges) {
  const links = new Map(Object.keys(nodes).map((id) => [id, []]));
  for (const edge of edges.filter(requiredEdge)) {
    if (!links.has(edge.dependentId) || !links.has(edge.prerequisiteId)) throw new Error(`Dangling required edge: ${edge.id}`);
    links.get(edge.dependentId).push(edge.prerequisiteId);
  }
  const completed = new Set();
  const chain = [];
  const onChain = new Map();
  function visit(id) {
    if (onChain.has(id)) {
      const cycle = [...chain.slice(onChain.get(id)), id].map((key) => nodes[key]?.name ? `${key} (${nodes[key].name})` : key);
      throw new Error(`Required dependency cycle: ${cycle.join(' -> ')}`);
    }
    if (completed.has(id)) return;
    onChain.set(id, chain.length);
    chain.push(id);
    for (const next of links.get(id)) visit(next);
    chain.pop();
    onChain.delete(id);
    completed.add(id);
  }
  for (const id of links.keys()) visit(id);
}

export function validateDependencyGraph(graph, concepts, { complete = true } = {}) {
  const { nodes, edges, rootConceptId } = graph;
  const warnings = [];
  const questionIds = new Set((graph.subQuestions || []).map((question) => question.id));
  if (questionIds.size !== (graph.subQuestions || []).length) throw new Error('Duplicate sub-question ID');
  const carried = new Set();
  const edgeIds = new Set();
  const edgePairs = new Set();
  const adjacency = new Map();
  const necessary = new Set();
  if (complete && !Object.hasOwn(nodes, rootConceptId)) throw new Error(`Missing graph root: ${rootConceptId}`);
  for (const [id, node] of Object.entries(nodes)) {
    if (!Object.hasOwn(concepts, id) || node.conceptId !== id) throw new Error(`Unknown graph concept: ${id}`);
    if (!['root', 'intermediate', 'foundation'].includes(node.role)) throw new Error(`Invalid node role: ${id}`);
    if (node.role === 'root' && id !== rootConceptId || complete && id === rootConceptId && node.role !== 'root') {
      throw new Error(`Invalid root role: ${id}`);
    }
    for (const question of node.subQuestions || []) {
      if (complete && !questionIds.has(question)) throw new Error(`Unknown sub-question: ${question}`);
      carried.add(question);
    }
    const name = concepts[id].name;
    if (name.split(/、|；|或与|以及|(?<!参)与|及(?!时)/u).map(text).filter(Boolean).length > 2) {
      warnings.push(`Possible bundled concept ${id} (${name}). Split independently assessable mechanisms.`);
    }
    adjacency.set(id, []);
  }
  for (const question of questionIds) {
    if (complete && !carried.has(question)) throw new Error(`Uncovered sub-question: ${question}`);
  }
  for (const edge of edges) {
    if (edgeIds.has(edge.id)) throw new Error(`Duplicate edge ID: ${edge.id}`);
    edgeIds.add(edge.id);
    if (!adjacency.has(edge.dependentId) || !adjacency.has(edge.prerequisiteId)) throw new Error(`Dangling edge: ${edge.id}`);
    if (edge.dependentId === edge.prerequisiteId) throw new Error(`Self dependency: ${edge.dependentId} -> ${edge.prerequisiteId}`);
    if (!['required', 'supporting', 'candidate'].includes(edge.kind) ||
        !['active', 'candidate', 'rejected'].includes(edge.status) ||
        edge.status !== 'rejected' && (edge.status === 'candidate') !== (edge.kind === 'candidate')) {
      throw new Error(`Invalid dependency kind/status: ${edge.id}`);
    }
    if (edge.kind === 'required' && !text(edge.reason)) throw new Error(`Required edge reason is missing: ${edge.id}`);
    if (edge.status === 'rejected') continue;
    const pair = `${edge.dependentId}\0${edge.prerequisiteId}\0${edge.kind}`;
    if (edgePairs.has(pair)) throw new Error(`Duplicate dependency: ${edge.id}`);
    edgePairs.add(pair);
    if (activeEdge(edge)) adjacency.get(edge.dependentId).push(edge.prerequisiteId);
    if (requiredEdge(edge)) necessary.add(edge.dependentId);
  }
  assertAcyclicRequiredEdges(Object.fromEntries(Object.keys(nodes).map((id) => [id, concepts[id]])), edges);
  if (edges.some((edge) => activeEdge(edge) && edge.kind === 'supporting')) {
    assertAcyclicRequiredEdges(concepts, edges.filter(activeEdge).map((edge) => ({ ...edge, kind: 'required' })));
  }
  if (!complete) return warnings;
  const reachable = new Set();
  const pending = [rootConceptId];
  while (pending.length) {
    const id = pending.pop();
    if (reachable.has(id)) continue;
    reachable.add(id);
    pending.push(...adjacency.get(id));
  }
  // Candidate-only endpoints remain visible outside the published dependency closure.
  const candidateEndpoints = new Set(edges.filter((e) => e.status !== 'active').map((e) => e.prerequisiteId));
  for (const [id, node] of Object.entries(nodes)) {
    if (!reachable.has(id)) {
      if (node.provisional && candidateEndpoints.has(id)) continue;
      throw new Error(`Unreachable graph concept: ${id}`);
    }
    if (!necessary.has(id) && !text(node.foundationReason)) throw new Error(`Missing foundationReason for leaf ${id} (${concepts[id].name})`);
  }
  return warnings;
}

function recordsForConcept(state, id) {
  const linked = (item) => !item.isDemo && item.conceptIds?.some((key) => canonicalConceptId(state, key) === id);
  return {
    cards: state.flashcards.filter((item) => linked(item) && item.status !== 'resolved'),
    mistakes: state.mistakes.filter(linked),
  };
}

export function computeConceptStatus(conceptId, state, today) {
  const date = todayIso(today);
  const id = canonicalConceptId(state, conceptId);
  const record = state.learningRecords[id] || newLearningRecord();
  const { exposure, mastery, calibration, memory } = record;
  const { cards, mistakes } = recordsForConcept(state, id);
  const open = mistakes.filter((item) => item.status !== 'resolved');
  const recalled = cards.filter((card) => card.reps > 0 || card.lapses > 0);
  const failed = (item) => item.lastOutcome === 'again' || (!item.lastOutcome && item.lapses > 0 && !item.streak);
  const recallItems = [...recalled, ...open.filter((item) => item.reps > 0 || item.lapses > 0)];
  const checked = Boolean(memory.lastRecallAt || memory.reps > 0 || memory.lapses > 0 || recallItems.length);
  const failureDates = [memory.lastOutcome === 'again' && (memory.lastOutcomeAt || memory.lastRecallAt),
    ...recallItems.filter(failed).map((item) => item.lastOutcomeAt || item.lastReviewedAt),
    ...open.map((item) => item.createdTimestamp || item.createdAt)].filter(Boolean);
  const laterThanCalibration = (stamp) => stamp && (stamp.length === 10 ? stamp > day(calibration.setAt) : stamp > calibration.setAt);
  const expires = calibration?.reviewAfter || '';
  const effectiveCheck = memory.nextCheckAt || '';
  const dueCards = cards.filter((card) => card.nextReviewAt && card.nextReviewAt <= date);
  const base = {
    effectiveLevel: mastery.level, verifiedLevel: mastery.verifiedLevel,
    pendingVerification: mastery.pendingVerification, nextCheckAt: effectiveCheck, reviewAfter: expires,
    openMistakeCount: open.length, dueFlashcardCount: dueCards.length, hasRealRecall: checked,
    retrievability: null,
  };
  const probabilities = recalled.filter((item) => item.lastReviewedAt).map((item) => computeRetrievability(item, date));
  if (memory.lastRecallAt) probabilities.push(computeRetrievability({ ...memory, lastReviewedAt: day(memory.lastRecallAt) }, date));
  if (probabilities.length) base.retrievability = Math.min(...probabilities);
  const result = (status, reasonCode, source, reasonDetail = '') => ({ ...base, status, reasonCode, source, reasonDetail });
  const calibrationCurrent = calibration?.status === 'review' ? (!expires || expires >= date) : (!expires || expires > date);
  const laterSuccess = [memory.lastOutcome === 'good' && memory.lastRecallAt,
    ...recallItems.filter((item) => item.lastOutcome === 'good').map((item) => item.lastOutcomeAt)].filter(Boolean);
  if (calibration && day(calibration.setAt) <= date && calibrationCurrent && !failureDates.some(laterThanCalibration) &&
      (calibration.status === 'solid' || !laterSuccess.some(laterThanCalibration))) {
    return result(calibration.status, 'manual_calibration', 'calibration', calibration.note);
  }
  const hasAttempt = mastery.attempts.some((entry) => !entry.legacy || ['retell', 'quiz', 'assessment'].includes(entry.kind));
  const expiredSolid = calibration?.status === 'solid' && expires && expires <= date;
  const explicitReview = calibration?.status === 'review' && day(calibration.setAt) <= date && !laterSuccess.some(laterThanCalibration);
  if (!exposure.firstSeenAt && !checked && !hasAttempt && !mistakes.length && !expiredSolid && !explicitReview) {
    return result('unlearned', 'no_exposure', 'none');
  }
  if (open.length) return result('review', 'open_mistake', 'mistake', open.map((item) => item.id).join(', '));
  if (memory.lastOutcome === 'again' || recalled.some(failed)) return result('review', 'recall_failed', 'recall');
  if (expiredSolid && !laterSuccess.some(laterThanCalibration)) {
    return result('review', 'calibration_expired', 'calibration');
  }
  const recallDue = recalled.some((item) => item.nextReviewAt && item.nextReviewAt <= date);
  if (explicitReview) return result('review', 'manual_check_due', 'calibration', calibration.note);
  if ((checked && effectiveCheck && effectiveCheck <= date) || recallDue) {
    return result('review', 'check_due', 'recall');
  }
  if (mastery.verifiedLevel >= 3 && !mastery.pendingVerification && checked &&
      (effectiveCheck > date || recalled.some((item) => item.nextReviewAt > date))) return result('solid', 'verified_and_current', 'verified');
  return result('shallow', mastery.pendingVerification ? 'pending_verification' : 'insufficient_mastery', 'exposure', mastery.pendingReason);
}

export function dependencyAdjacency(graph, predicate = requiredEdge) {
  const prereqsById = Object.fromEntries(Object.keys(graph.nodes).map((id) => [id, []]));
  const dependentsById = Object.fromEntries(Object.keys(graph.nodes).map((id) => [id, []]));
  for (const edge of graph.edges.filter(predicate)) {
    const prereqs = prereqsById[edge.dependentId];
    if (prereqs.includes(edge.prerequisiteId)) continue;
    prereqs.push(edge.prerequisiteId);
    dependentsById[edge.prerequisiteId].push(edge.dependentId);
  }
  return { prereqsById, dependentsById };
}

function requireConcept(state, id) {
  const canonical = canonicalConceptId(state, id);
  if (!canonical) throw new Error(`Unknown conceptId: ${id}`);
  return canonical;
}

function associationIds(state, input) {
  const ids = input.conceptIds || (input.conceptId ? [input.conceptId] : []);
  if (ids.length) return unique(ids.map((id) => requireConcept(state, id)));
  if (!text(input.topic)) return [];
  const name = resolveConceptId(state, input.topic);
  if (!name) throw new Error(`Unknown or ambiguous topic: ${input.topic}. Supply conceptIds.`);
  return [name];
}

function graphNode(state, graph, input, date) {
  const id = input.conceptId && !input.name ? requireConcept(state, input.conceptId) : putConcept(state, input, date);
  const existing = graph.nodes[id];
  graph.nodes[id] = {
    ...existing,
    conceptId: id, role: input.role || existing?.role || 'intermediate',
    whyNeeded: text(input.whyNeeded ?? existing?.whyNeeded),
    foundationReason: text(input.foundationReason ?? existing?.foundationReason),
    subQuestions: unique(input.subQuestions ?? existing?.subQuestions ?? []),
  };
  return id;
}

function graphEdge(state, graph, input, timestamp) {
  const dependentId = requireConcept(state, input.dependentId);
  const prerequisiteId = requireConcept(state, input.prerequisiteId);
  const kind = input.kind || 'required';
  const explicit = input.id && recordKey(input.id, 'edgeId');
  const existing = graph.edges.find((edge) => explicit ? edge.id === explicit :
    edge.dependentId === dependentId && edge.prerequisiteId === prerequisiteId && edge.kind === kind);
  if (existing && (existing.dependentId !== dependentId || existing.prerequisiteId !== prerequisiteId)) {
    throw new Error(`Edge ID already identifies different endpoints: ${explicit}`);
  }
  const edge = {
    id: existing?.id || explicit || generateId('e'), dependentId, prerequisiteId, kind,
    status: input.status || existing?.status || (kind === 'candidate' ? 'candidate' : 'active'),
    reason: text(input.reason ?? existing?.reason), condition: text(input.condition ?? existing?.condition),
    sourceAnchor: input.sourceAnchor ?? existing?.sourceAnchor ?? null, createdAt: existing?.createdAt || timestamp,
  };
  if (existing) Object.assign(existing, edge);
  else graph.edges.push(edge);
  return edge;
}

function applyGraphDraft(state, input, date, timestamp, touched) {
  const graphId = recordKey(input.draftId || input.graphId || generateId('g'), 'graphId');
  const graph = state.dependencyGraphs[graphId] || {
    id: graphId, title: '', rootConceptId: '', scopeNote: '', status: 'draft', graphRevision: 0,
    subQuestions: [], nodes: dictionary(), edges: [], activePlan: null, createdAt: timestamp,
  };
  if (graph.status === 'published') throw new Error('Published graphs are updated via discoveredDependencies or candidate decisions');
  const oldRoot = graph.rootConceptId;
  graph.title = text(input.title ?? graph.title);
  graph.scopeNote = text(input.scopeNote ?? graph.scopeNote);
  for (const question of input.subQuestions || []) {
    const index = graph.subQuestions.findIndex((entry) => entry.id === question.id);
    if (index === -1) graph.subQuestions.push(question);
    else graph.subQuestions[index] = question;
  }
  for (const node of input.nodes || []) graphNode(state, graph, node, date);
  const root = input.rootConceptId || oldRoot || Object.keys(graph.nodes).find((id) => graph.nodes[id].role === 'root');
  if (root) graph.rootConceptId = canonicalConceptId(state, root) || recordKey(root, 'rootConceptId');
  for (const edge of input.edges || []) graphEdge(state, graph, edge, timestamp);
  state.dependencyGraphs[graphId] = graph;
  touched.add(graphId);
  if (input.commit) publishDraft(state, graphId, touched);
  return graphId;
}

function publishDraft(state, graphId, touched) {
  const graph = state.dependencyGraphs[recordKey(graphId, 'graphId')];
  if (graph?.status !== 'draft' && !(graph?.status === 'published' && touched.has(graphId))) throw new Error(`Draft graph not found: ${graphId}`);
  if (!graph.title) throw new Error('Graph title is required to publish');
  graph.status = 'published';
  state.activeGraphId = graph.id;
  touched.add(graphId);
}

function applyDiscoveries(state, discoveries, date, timestamp, touched) {
  for (const input of discoveries) {
    const graphId = recordKey(input.graphId || state.activeGraphId, 'graphId');
    const graph = state.dependencyGraphs[graphId];
    if (graph?.status !== 'published') throw new Error(`Published graph not found: ${graphId}`);
    const dependentId = requireConcept(state, input.dependentId);
    if (!Object.hasOwn(graph.nodes, dependentId)) throw new Error(`Unknown dependent in graph: ${dependentId}`);
    const grounded = input.grounded;
    const targetId = input.prerequisiteId || input.prerequisite?.conceptId;
    const existingTarget = targetId && canonicalConceptId(state, targetId);
    const namedTarget = input.prerequisite?.name && resolveConceptId(state, input.prerequisite.name);
    const oldNode = graph.nodes[existingTarget || namedTarget];
    const isNew = !oldNode || oldNode.provisional;
    const previousFoundation = oldNode?.foundationReason;
    const foundation = text(input.prerequisite?.foundationReason ?? previousFoundation);
    const requested = input.kind || 'candidate';
    const proven = grounded && text(input.reason) && (!isNew || foundation);
    const kind = requested !== 'candidate' && proven ? requested : 'candidate';
    const decided = graph.edges.find((edge) => edge.dependentId === dependentId && edge.prerequisiteId === (existingTarget || namedTarget) && edge.decision);
    if (decided) continue;
    const prerequisiteId = graphNode(state, graph, {
      ...input.prerequisite, conceptId: targetId,
      ...(isNew ? { role: 'foundation' } : {}),
    }, date);
    if (isNew && kind === 'candidate') graph.nodes[prerequisiteId].provisional = true;
    if (kind !== 'candidate') delete graph.nodes[prerequisiteId].provisional;
    if (kind !== 'candidate') {
      const pending = graph.edges.find((edge) => edge.dependentId === dependentId && edge.prerequisiteId === prerequisiteId && edge.status === 'candidate');
      const alreadyActive = graph.edges.some((edge) => edge.dependentId === dependentId && edge.prerequisiteId === prerequisiteId && edge.kind === kind && edge.status === 'active');
      if (pending && !alreadyActive) {
        graphEdge(state, graph, { ...input, id: pending.id, dependentId, prerequisiteId, kind, status: 'active' }, timestamp);
        touched.add(graphId);
        continue;
      }
    }
    graphEdge(state, graph, { ...input, dependentId, prerequisiteId, kind, status: kind === 'candidate' ? 'candidate' : 'active' }, timestamp);
    touched.add(graphId);
  }
}

function applyCandidateDecision(state, input, touched) {
  const graph = state.dependencyGraphs[recordKey(input.graphId, 'graphId')];
  const edge = graph?.edges.find((item) => item.id === input.edgeId && item.status === 'candidate');
  if (!edge) throw new Error(`Pending candidate edge not found: ${input.edgeId}`);
  if (!['confirm', 'reject'].includes(input.decision)) throw new Error('Invalid candidate decision');
  edge.decision = input.decision;
  if (input.decision === 'confirm') {
    edge.kind = input.kind || 'required';
    edge.status = 'active';
    edge.reason = text(input.reason || edge.reason);
    const node = graph.nodes[edge.prerequisiteId];
    if (input.foundationReason) node.foundationReason = text(input.foundationReason);
    delete node.provisional;
  } else edge.status = 'rejected';
  touched.add(graph.id);
}

const PLAN_ACTIONS = new Set(['learn', 'deep_dive', 'quick_explain', 'review', 'diagnose', 'revisit', 'assess']);

export function dependencyPlanningMetrics(graph, statuses) {
  const { prereqsById, dependentsById } = dependencyAdjacency(graph);
  const unsatisfiedById = dictionary();
  const loadById = dictionary();
  const outerFringe = [];
  const innerFringe = [];
  const blockers = [];
  const candidateOnly = (id) => graph.nodes[id].provisional;
  const isSolid = (id) => statuses[id]?.status === 'solid';
  function closure(links, start) {
    const seen = new Set();
    const pending = [...links[start]];
    while (pending.length) {
      const id = pending.pop();
      if (seen.has(id)) continue;
      seen.add(id);
      pending.push(...links[id]);
    }
    return [...seen];
  }
  for (const [id, prereqs] of Object.entries(prereqsById)) {
    if (candidateOnly(id)) continue;
    const missing = prereqs.filter((prereq) => !isSolid(prereq));
    const unready = closure(prereqsById, id).filter((prereq) => !isSolid(prereq));
    const estimatedLoad = missing.length * 2 + unready.length;
    unsatisfiedById[id] = missing;
    loadById[id] = { unmetRequiredCount: missing.length, directPrerequisiteCount: prereqs.length,
      unmetTransitiveCount: unready.length, score: estimatedLoad, heuristic: true };
    if (!isSolid(id) && !missing.length) outerFringe.push(id);
    if (isSolid(id)) {
      if (dependentsById[id].some((parent) => !isSolid(parent)) || !dependentsById[id].length) innerFringe.push(id);
    } else if (dependentsById[id].length) {
      blockers.push({ conceptId: id, directDependentCount: dependentsById[id].length,
        transitiveDependentCount: closure(dependentsById, id).length });
    }
  }
  blockers.sort((a, b) => b.directDependentCount - a.directDependentCount || b.transitiveDependentCount - a.transitiveDependentCount || a.conceptId.localeCompare(b.conceptId));
  return { outerFringe, innerFringe, blockers, unsatisfiedById, loadById };
}

function applyStudyPlan(state, input, date, timestamp, baseRevision) {
  const graph = state.dependencyGraphs[recordKey(input.graphId || state.activeGraphId, 'graphId')];
  if (graph?.status !== 'published') throw new Error('Study plan requires a published graph');
  if (input.graphRevision !== graph.graphRevision || input.stateRevision !== baseRevision) throw new Error('Study plan snapshot is stale');
  if (!Array.isArray(input.steps) || !input.steps.length) throw new Error('Study plan requires steps');
  const ready = new Set(Object.keys(graph.nodes).filter((id) => computeConceptStatus(id, state, date).status === 'solid'));
  const { prereqsById } = dependencyAdjacency(graph);
  let duration = 0;
  const steps = input.steps.map((step, index) => {
    const id = requireConcept(state, step.conceptId);
    if (!graph.nodes[id] || graph.nodes[id].provisional) throw new Error(`Plan step is outside the validated graph: ${id}`);
    if (step.stepNo != null && step.stepNo !== index + 1) throw new Error('Plan step numbers must be consecutive');
    if (!PLAN_ACTIONS.has(step.action) || !Number.isFinite(step.estMinutes) || step.estMinutes <= 0 ||
        !text(step.why) || !text(step.passCriteria) || !text(step.fallbackAction)) throw new Error(`Invalid plan step: ${id}`);
    const blocking = prereqsById[id].filter((prereq) => !ready.has(prereq));
    if (blocking.length && ['learn', 'deep_dive', 'assess', 'revisit'].includes(step.action)) {
      throw new Error(`Plan step ${id} precedes required prerequisites: ${blocking.join(', ')}`);
    }
    if (!blocking.length && ['learn', 'deep_dive', 'review', 'diagnose', 'assess'].includes(step.action)) ready.add(id);
    duration += step.estMinutes;
    return { ...step, stepNo: index + 1, conceptId: id };
  });
  if (input.availableMinutes != null && input.availableMinutes < duration) throw new Error('Study plan exceeds available minutes');
  if (!text(input.rationale)) throw new Error('Study plan requires a rationale');
  graph.activePlan = {
    planId: recordKey(input.planId || generateId('plan'), 'planId'), createdAt: timestamp,
    graphRevision: input.graphRevision, stateRevision: input.stateRevision, rationale: text(input.rationale), steps,
  };
  return graph.id;
}

function upsertCard(state, input, date) {
  const ids = associationIds(state, input);
  const front = normalizeEscapedNewlines(text(input.front));
  const back = normalizeEscapedNewlines(text(input.back));
  if (!front || !back || !ids.length) throw new Error('Flashcard requires front, back and conceptIds');
  const existing = state.flashcards.find((item) => input.id ? item.id === input.id :
    item.front === front && item.conceptIds?.length === ids.length && ids.every((id) => item.conceptIds.includes(id)));
  const card = {
    id: recordKey(input.id || generateId('f'), 'itemId'), createdAt: date, lastReviewedAt: '',
    nextReviewAt: input.dueToday ? date : addDaysIso(date, 1), stabilityDays: 1, difficulty: 2, reps: 0, lapses: 0, streak: 0,
    schedulerVersion: SCHEDULER, ...existing, conceptIds: ids, front, back,
    source: text(input.source ?? existing?.source), isDemo: input.isDemo ?? existing?.isDemo ?? false,
  };
  if (existing) Object.assign(existing, card);
  else state.flashcards.push(card);
  return card;
}

function putMistake(state, input, date, timestamp, page) {
  const ids = associationIds(state, input);
  if (!ids.length || !text(input.question) || !text(input.gap) || !text(input.fix)) {
    throw new Error('Mistake requires conceptIds, question, gap and fix');
  }
  let isDemo = Boolean(input.isDemo);
  if (input.quizPageId) {
    const item = page(input.quizPageId)?.quiz?.items[input.quizItemIndex];
    if (!item) throw new Error('Mistake references an unknown quiz item');
    isDemo ||= Boolean(item.isDemo);
  }
  const id = recordKey(input.id || generateId('m'), 'itemId');
  if (state.mistakes.some((item) => item.id === id)) throw new Error(`Mistake ID already exists: ${id}`);
  const mistake = {
    ...input, id, conceptIds: ids, kind: input.kind || 'concept', status: 'open', isDemo,
    createdAt: date, createdTimestamp: timestamp, lastReviewedAt: '', nextReviewAt: addDaysIso(date, 1),
    reviewCount: 0, stabilityDays: 1, difficulty: 2.2, reps: 0, lapses: 0, streak: 0, schedulerVersion: SCHEDULER,
  };
  state.mistakes.push(mistake);
  return mistake;
}

function applyReview(state, { itemId, kind, outcome, note }, date, timestamp) {
  if (!['flashcard', 'mistake', 'concept'].includes(kind) || !['good', 'again', 'resolved'].includes(outcome)) throw new Error('Invalid review operation');
  if (kind === 'concept') {
    if (outcome === 'resolved') throw new Error('Only mistakes can be resolved');
    const id = requireConcept(state, itemId);
    const memory = state.learningRecords[id].memory;
    const { lastReviewedAt, nextReviewAt, ...schedule } = applyForgettingCurve({
      ...memory, lastReviewedAt: day(memory.lastRecallAt),
    }, outcome, date);
    Object.assign(memory, schedule, { lastRecallAt: timestamp, nextCheckAt: nextReviewAt, lastOutcome: outcome, lastOutcomeAt: timestamp });
    state.reviewEvents.push({ kind, itemId: id, outcome, date, at: timestamp });
    return memory;
  }
  const item = (kind === 'flashcard' ? state.flashcards : state.mistakes).find((entry) => entry.id === itemId);
  if (!item || item.isDemo) throw new Error(`Review item not found: ${itemId}`);
  if (kind === 'mistake' && item.status === 'resolved') {
    if (outcome === 'resolved') return item;
    throw new Error(`Mistake is already resolved: ${itemId}`);
  }
  if (outcome === 'resolved') {
    if (kind !== 'mistake') throw new Error('Only mistakes can be resolved');
    Object.assign(item, { status: 'resolved', resolvedAt: date, resolutionNote: text(note || item.fix) });
    return item;
  }
  // The pre-review timestamp participates in the spacing bonus.
  const schedule = applyForgettingCurve(item, outcome, date);
  Object.assign(item, schedule, { lastOutcome: outcome, lastOutcomeAt: timestamp });
  if (kind === 'mistake') {
    item.reviewCount = Number(item.reviewCount || 0) + 1;
    item.successDays = outcome === 'good' ? unique([...(item.successDays || []), date]) : [];
    if (item.successDays.length >= 3) Object.assign(item, { status: 'resolved', resolvedAt: date, resolutionNote: text(note || item.fix) });
  }
  state.reviewEvents.push({ kind, itemId, outcome, date, at: timestamp });
  return item;
}

function applyCalibration(state, input, date, timestamp) {
  const id = requireConcept(state, input.conceptId);
  if (!STATUSES.has(input.status)) throw new Error('Invalid concept status');
  const record = state.learningRecords[id];
  const reviewAfter = input.reviewAfter ? validatedDate(input.reviewAfter, 'reviewAfter') :
    input.status === 'solid' ? addDaysIso(date, 7) : input.status === 'review' ? date : '';
  if (reviewAfter && reviewAfter < date) throw new Error('reviewAfter cannot be in the past');
  if (input.status === 'solid' && reviewAfter <= date) throw new Error('A solid calibration needs a future reviewAfter');
  record.calibration = { status: input.status, setAt: timestamp, reviewAfter, note: text(input.note) };
  if (input.status === 'unlearned') record.mastery.level = 0;
  if (input.status === 'shallow') record.mastery.level = Math.min(2, Math.max(1, record.mastery.level));
  if (input.status === 'solid') record.mastery.level = Math.max(3, record.mastery.level);
  if (input[legacyPageInput] !== undefined) record.mastery.level = input[legacyPageInput];
  record.memory.nextCheckAt = input.status === 'review' ? date : input.status === 'unlearned' ? '' : reviewAfter;
  return id;
}

function validatePage(page, existing) {
  if (!PAGE_KINDS.has(page.kind) || !text(page.title)) throw new Error(`Invalid page kind or title: ${page.kind}`);
  const hasTexts = (list, key) => Array.isArray(list) && list.length > 0 && list.every((entry) => text(entry[key]));
  if (page.kind === 'whiteboard' && (!page.whitebox?.premises?.length || !page.whitebox.premises.every(text) || !text(page.whitebox?.derivation))) {
    throw new Error('Whiteboard requires premises and derivation');
  }
  if (page.kind === 'reading' && (!text(page.readingMeta?.sourceTitle) || !hasTexts(page.readingBlocks, 'text'))) {
    throw new Error('Reading requires sourceTitle and non-empty reading blocks');
  }
  if (['whiteboard', 'reading'].includes(page.kind) && !text(page.microCheck?.prompt)) throw new Error('Lesson requires microCheck.prompt');
  if (page.microCheck?.status === 'passed' && existing?.microCheck?.status !== 'passed') {
    throw new Error('Submit assessment outcomes via previousMicroCheckUpdate');
  }
  if (page.kind === 'retell_diff' && ['learnerText', 'verdict', 'learnerSvg', 'correctedSvg', 'modelName'].some((field) => !text(page.retell?.[field]))) {
    throw new Error('Retell requires learnerText, verdict, both SVGs and modelName');
  }
  if (page.kind === 'quiz' && !hasTexts(page.quiz?.items, 'prompt')) throw new Error('Quiz requires non-empty items');
  if (page.kind === 'defense' && (!text(page.defense?.committeeQuestion) || !text(page.defense?.standard30sScript))) {
    throw new Error('Defense requires committeeQuestion and standard30sScript');
  }
}

function noteMarkdown(input, name, date) {
  return [
    `# 细节卡片：${name}`, `- 更新日期：${date}`, input.source && `- 出处：${input.source}`,
    `## 一句话本质\n\n${input.essence}`, `## 精确术语与定义\n\n${input.definition}`,
    `## 推导与机制\n\n${input.derivation}`, `## 边界与反例\n\n${input.boundary}`, '',
  ].filter(Boolean).join('\n\n') + '\n';
}

function setExposure(record, timestamp, pageId, quick = false) {
  record.exposure.firstSeenAt ||= timestamp;
  record.exposure.lastStudiedAt = timestamp;
  if (pageId) record.exposure.pageIds = unique([...record.exposure.pageIds, pageId]);
  if (quick) record.exposure.quickExplainCount++;
}

function applyMicroCheck(state, previous, input, date, timestamp) {
  if (!previous?.microCheck?.prompt) throw new Error(`Micro-check not found: ${input.pageId}`);
  if (!['pending', 'passed', 'deferred', 'failed'].includes(input.status)) throw new Error('Invalid micro-check status');
  const answer = text(input.learnerAnswer ?? previous.microCheck.learnerAnswer);
  const evaluated = ['passed', 'failed'].includes(input.status);
  if (evaluated && !answer) throw new Error('Micro-check assessment requires a learner answer');
  const page = { ...previous, updatedAt: timestamp, microCheck: {
    ...previous.microCheck, status: input.status, learnerAnswer: answer,
    feedback: text(input.feedback ?? previous.microCheck.feedback), completedAt: evaluated ? timestamp : '',
  } };
  for (const id of page.conceptIds || []) {
    const record = state.learningRecords[requireConcept(state, id)];
    if (input.status === 'deferred') {
      record.mastery.pendingVerification = true;
      record.mastery.pendingReason = 'micro_check_deferred';
    }
    if (!evaluated) continue;
    const outcome = input.status === 'passed' ? 'good' : 'again';
    const attemptId = input.attemptId || generateId('attempt');
    if (record.mastery.attempts.some((entry) => entry.attemptId === attemptId)) throw new Error(`Attempt already recorded: ${attemptId}`);
    setExposure(record, timestamp, page.id);
    record.mastery.attempts.push({ attemptId, pageId: page.id, kind: 'micro_check', status: input.status, at: timestamp, assisted: Boolean(input.assisted) });
    if (outcome === 'good' && !input.assisted) {
      const level = Math.min(page.microCheck.mode === 'explain' ? 3 : 4, input.level || 3);
      record.mastery.verifiedLevel = Math.max(record.mastery.verifiedLevel, level);
      record.mastery.level = Math.max(record.mastery.level, level);
      record.mastery.pendingVerification = false;
      record.mastery.pendingReason = '';
    } else if (outcome === 'again' || input.assisted) {
      record.mastery.pendingVerification = true;
      record.mastery.pendingReason = outcome === 'again' ? 'micro_check_failed' : 'assisted_assessment';
    }
    if (!input.assisted || outcome === 'again') applyReview(state, { kind: 'concept', itemId: id, outcome }, date, timestamp);
  }
  return page;
}

function applyMemoryUpdate(state, input, date, timestamp) {
  const id = putConcept(state, input.conceptId && !input.name ? { ...input, topic: undefined } : input, date);
  const record = state.learningRecords[id];
  if (input.exposure) setExposure(record, timestamp, input.pageId, input.exposure === 'quick_explain');
  if (input[legacyPageInput] && input.pageId) {
    record.mastery.attempts.push({ legacy: true, pageId: input.pageId, ...input[legacyPageInput] });
  }
  if (input.nextCheckAt != null) record.memory.nextCheckAt = input.nextCheckAt ? validatedDate(input.nextCheckAt, 'nextCheckAt') : '';
  if (input.pendingVerification !== undefined) {
    record.mastery.pendingVerification = input.pendingVerification;
    record.mastery.pendingReason = input.pendingVerification ? text(input.pendingReason) : '';
  }
  if (input.level != null) {
    if (!Number.isInteger(input.level) || input.level < 0 || input.level > 5) throw new Error('Invalid mastery level');
    if (input.level > 2 && input.level > record.mastery.verifiedLevel) throw new Error('Mastery level above 2 requires a verified assessment');
    record.mastery.level = input.level;
  }
  if (input.assessment) {
    const { attemptId, status, kind, level, assisted, evidence } = input.assessment;
    recordKey(attemptId, 'attemptId');
    if (!['passed', 'failed'].includes(status) || !text(evidence) || !['quiz', 'retell', 'defense', 'transfer'].includes(kind)) {
      throw new Error(`Invalid assessment: ${attemptId}`);
    }
    if (record.mastery.attempts.some((entry) => entry.attemptId === attemptId)) throw new Error(`Attempt already recorded: ${attemptId}`);
    setExposure(record, timestamp, input.pageId);
    record.mastery.attempts.push({ ...input.assessment, pageId: input.pageId || '', at: timestamp });
    if (status === 'passed' && !assisted) {
      const verified = Math.max(1, Math.min(kind === 'transfer' ? 5 : 4, level || 3));
      record.mastery.verifiedLevel = Math.max(record.mastery.verifiedLevel, verified);
      record.mastery.level = Math.max(record.mastery.level, verified);
      record.mastery.pendingVerification = false;
      record.mastery.pendingReason = '';
    } else {
      record.mastery.pendingVerification = true;
      record.mastery.pendingReason = status === 'failed' ? 'assessment_failed' : 'assisted_assessment';
    }
    if (!assisted || status === 'failed') applyReview(state, { kind: 'concept', itemId: id, outcome: status === 'failed' ? 'again' : 'good' }, date, timestamp);
  }
}

function withSubjectLock(home, slug, work) {
  const dir = subjectDir(home, slug);
  const existingHome = fs.existsSync(home);
  fs.mkdirSync(home, { recursive: true });
  const lock = `${dir}.write-lock`;
  let fd;
  for (let attempt = 0; fd === undefined; attempt++) {
    try {
      fd = fs.openSync(lock, 'wx');
    } catch (error) {
      if (error.code !== 'EEXIST' || attempt >= 7) throw error;
      sleepSync(25 * (attempt + 1));
    }
  }
  try {
    fs.writeFileSync(fd, `${process.pid}\n`);
    return work(dir);
  } finally {
    fs.closeSync(fd);
    fs.unlinkSync(lock);
    if (!existingHome) removeEmptyDirectory(home);
  }
}

function removeEmptyDirectory(dir) {
  try { fs.rmdirSync(dir); } catch (error) {
    if (!['ENOENT', 'ENOTEMPTY', 'EEXIST'].includes(error.code)) throw error;
  }
}

function writeTransaction(dir, state, files) {
  const prepared = [];
  const newDirectories = new Set();
  const serialized = JSON.stringify(state, null, 2) + '\n';
  try {
    for (const [relative, content] of files) {
      const file = assertInside(dir, path.join(dir, relative));
      const parent = path.dirname(file);
      for (let folder = parent; !fs.existsSync(folder); folder = path.dirname(folder)) newDirectories.add(folder);
      fs.mkdirSync(parent, { recursive: true });
      const fd = fs.openSync(file, 'wx');
      prepared.push(file);
      try {
        fs.writeFileSync(fd, content, 'utf8');
        fs.fsyncSync(fd);
      } finally { fs.closeSync(fd); }
    }
    if (!fs.existsSync(dir)) newDirectories.add(dir);
    writeFileAtomic(path.join(dir, 'state.json'), serialized);
  } catch (error) {
    for (const file of prepared) fs.rmSync(file, { force: true });
    for (const folder of [...newDirectories].sort((a, b) => b.length - a.length)) removeEmptyDirectory(folder);
    throw error;
  }
}

function refreshDerived(dir, state, date) {
  const labels = { unlearned: '未学', shallow: '需深化', review: '待复习', solid: '稳固' };
  const rows = values(state.concepts).map((concept) => [concept, computeConceptStatus(concept.id, state, date)]);
  const views = {
    'map.md': [`# ${state.title}`, '', `档案修订 ${state.revision}`, '', '| 概念 | 状态 | 检查日 |', '| --- | --- | --- |',
      ...rows.map(([c, s]) => `| ${escapeMdCell(c.name)} | ${labels[s.status]} | ${s.nextCheckAt || '—'} |`)],
    'plan.md': [`# ${state.title} · 学习与复习`, '', `档案修订 ${state.revision}`, '',
      ...rows.filter(([, s]) => s.status === 'review').map(([c]) => `- ${c.name}`), '',
      ...values(state.dependencyGraphs).filter((graph) => graph.activePlan).flatMap((graph) => [
        `## ${graph.title}`, ...graph.activePlan.steps.map((step) => `${step.stepNo}. ${state.concepts[step.conceptId]?.name} · ${step.action} · ${step.estMinutes} min`),
      ])],
    'mistakes.md': [`# ${state.title} · 错题`, '', `档案修订 ${state.revision}`, '',
      ...state.mistakes.filter((item) => !item.isDemo && item.status !== 'resolved').map((item) => `- ${item.question || item.topic || item.id} — ${item.gap}`)],
  };
  const failures = [];
  for (const [file, lines] of Object.entries(views)) {
    try { writeFileAtomic(path.join(dir, file), lines.join('\n') + '\n'); }
    catch (error) { failures.push(`${file}: ${error.code || error.message}`); }
  }
  return failures;
}

export function refreshSubjectMarkdown(home, slug, { today } = {}) {
  return withSubjectLock(home, slug, (dir) => {
    const state = loadState(home, slug, today);
    if (!state) throw new Error(`Subject not found: ${slug}`);
    return refreshDerived(dir, state, todayIso(today));
  });
}

function evidenceText(value) {
  if (typeof value === 'string') return value;
  if (Array.isArray(value)) return value.map(evidenceText).join('\n');
  if (value && typeof value === 'object') return Object.entries(value)
    .filter(([key]) => !['id', 'slug', 'svg', 'miniSvg', 'learnerSvg', 'correctedSvg'].includes(key))
    .map(([, entry]) => evidenceText(entry)).join('\n');
  return '';
}

export function commitStudioTransaction(home, slug, tx) {
  const clean = assertValidSlug(slug);
  const date = tx.today ? validatedDate(tx.today, 'today') : todayIso();
  const now = new Date().toISOString();
  return withSubjectLock(home, clean, (dir) => {
    const existing = loadState(home, clean, date);
    const operationId = tx.operationId == null ? '' : recordKey(tx.operationId, 'operationId');
    if (operationId && Object.hasOwn(existing?.operations || {}, operationId)) return existing.operations[operationId];
    const baseRevision = existing?.revision || 0;
    if (tx.expectedRevision != null && tx.expectedRevision !== baseRevision) {
      throw new Error(`Revision conflict: expected ${tx.expectedRevision}, current ${baseRevision}`);
    }
    if (!existing && !tx.subjectInit) throw new Error(`Subject not found: ${clean}. Supply subjectInit.`);
    const state = existing || newState(clean, tx.subjectInit, date);
    const timestamp = `${date}${now.slice(10)}`;
    const revision = baseRevision + 1;
    const touched = new Set();
    const stagedPages = new Map();
    const basePageIndex = { ...state.pageIndex };
    const files = new Map();
    const get = (id) => stagedPages.get(id) || readIndexedPage(dir, state, id);
    const lint = [];
    const milestones = { pageId: '', graphId: '', marginNoteId: '', conceptId: '', planId: '', itemId: '', noteFile: '' };
    const fileSuffix = `${revision}-${crypto.randomUUID()}.v3`;
    if (tx.subjectInit && existing) {
      for (const key of ['title', 'mode', 'goal', 'deadline', 'outline', 'sources']) {
        if (tx.subjectInit[key] !== undefined) state[key] = tx.subjectInit[key];
      }
    }
    for (const update of tx.memoryUpdates || []) if (update.name || update.topic) putConcept(state, update, date);
    if (tx.graphDraft) milestones.graphId = applyGraphDraft(state, tx.graphDraft, date, timestamp, touched);
    if (tx.commitGraph) {
      const graphId = tx.commitGraph.graphId;
      if (milestones.graphId && milestones.graphId !== graphId) throw new Error('graphDraft and commitGraph must target the same graph');
      publishDraft(state, graphId, touched);
      milestones.graphId = graphId;
    }
    if (tx.previousMicroCheckUpdate) {
      const update = tx.previousMicroCheckUpdate;
      const pageId = update.pageId || state.activePageId;
      stagedPages.set(pageId, applyMicroCheck(state, get(pageId), update, date, timestamp));
    }
    if (tx.page) {
      const input = tx.page;
      const old = input.id ? get(input.id) : null;
      if (!tx[legacyPageInput] && (!old || input.kind) && !PAGE_KINDS.has(input.kind)) throw new Error('Unsupported page kind');
      if (!old && !text(input.title)) throw new Error('Page title is required');
      const id = old?.id || recordKey(input.id || generateId('p'), 'pageId');
      const page = buildPage(clean, input, date, id, old, timestamp);
      page.conceptIds = input.conceptIds || input.conceptId || input.topic ? associationIds(state, input) : old?.conceptIds || [];
      if (!page.conceptIds.length) throw new Error('Page requires conceptIds');
      page.graphId = input.graphId ?? old?.graphId ?? state.activeGraphId;
      if (page.graphId && !Object.hasOwn(state.dependencyGraphs, page.graphId)) throw new Error(`Unknown page graph: ${page.graphId}`);
      if (page.parentPageId && (page.parentPageId === id || !get(page.parentPageId))) throw new Error(`Invalid parent page: ${page.parentPageId}`);
      if (!tx[legacyPageInput]) validatePage(page, old);
      else if (input.savedModelId && page.retell) page.retell = { ...page.retell, savedModelId: input.savedModelId };
      stagedPages.set(id, page);
      state.activePageId = id;
      state.traceStack = page.stack;
      for (const conceptId of page.conceptIds) {
        const record = state.learningRecords[conceptId];
        record.exposure.pageIds = unique([...record.exposure.pageIds, id]);
      }
      milestones.pageId = id;
    }
    if (tx.marginNote) {
      const { targetPageId, conceptId, term, explanation, anchorText, miniSvg, expandedPageId } = tx.marginNote;
      const old = get(targetPageId);
      if (!old || !text(term) || !text(explanation)) throw new Error('Margin note requires an existing target page, term and explanation');
      if (expandedPageId && !get(expandedPageId)) throw new Error(`Unknown expanded page: ${expandedPageId}`);
      const id = recordKey(tx.marginNote.id || generateId('n'), 'noteId');
      const note = { ...tx.marginNote, id, conceptId: conceptId ? requireConcept(state, conceptId) : resolveConceptId(state, term),
        term: text(term), explanation: normalizeEscapedNewlines(text(explanation)), anchorText: text(anchorText),
        miniSvg: sanitizeSvg(miniSvg || ''), expandedPageId: expandedPageId || '', pagination: tx.marginNote.pagination, createdAt: timestamp };
      const notes = [...(old.marginNotes || [])];
      const index = notes.findIndex((entry) => entry.id === id);
      if (index < 0) notes.push(note);
      else notes[index] = note;
      stagedPages.set(old.id, { ...old, updatedAt: timestamp, marginNotes: notes });
      milestones.marginNoteId = id;
    }
    for (const [id, page] of stagedPages) {
      page.pageRevision = revision;
      const file = `pages/${id}.${fileSuffix}.json`;
      state.pageIndex[id] = { ...pageRef(page), file, pageRevision: revision };
      files.set(file, JSON.stringify(page, null, 2) + '\n');
    }
    for (const update of tx.memoryUpdates || []) {
      if (update.pageId && !state.pageIndex[recordKey(update.pageId, 'pageId')]) throw new Error(`Unknown memory source page: ${update.pageId}`);
      applyMemoryUpdate(state, update, date, timestamp);
    }
    if (tx.discoveredDependencies?.length) {
      const discoveries = tx.discoveredDependencies.map((input) => {
        const anchor = input.sourceAnchor;
        const quote = text(anchor?.quote).replace(/\s+/gu, ' ');
        let page = anchor?.pageId ? get(anchor.pageId) : null;
        if (anchor?.pageId && !page) throw new Error(`Unknown discovery source page: ${anchor.pageId}`);
        if (anchor?.pageRevision != null && page?.pageRevision !== anchor.pageRevision) {
          const ref = basePageIndex[anchor.pageId];
          if (!ref || (ref.pageRevision || 0) !== anchor.pageRevision) throw new Error(`Stale discovery source page: ${anchor.pageId}`);
          // Read the immutable source visible at the start of this transaction.
          page = readJsonStrict(assertInside(dir, path.join(dir, ref.file)));
        }
        const targetGraph = input.graphId || state.activeGraphId;
        const source = anchor?.noteId ? page?.marginNotes?.find((note) => note.id === anchor.noteId) : page;
        const evidence = page && (!page.graphId || page.graphId === targetGraph) ? evidenceText(source).replace(/\s+/gu, ' ') : '';
        const matched = Boolean(quote && evidence.includes(quote));
        if (!matched && input.kind && input.kind !== 'candidate') lint.push(`Unverified discovery quote for ${input.dependentId}: stored as candidate.`);
        return { ...input, grounded: matched };
      });
      applyDiscoveries(state, discoveries, date, timestamp, touched);
    }
    if (tx.candidateDecision) applyCandidateDecision(state, tx.candidateDecision, touched);
    for (const graphId of touched) {
      const graph = state.dependencyGraphs[graphId];
      lint.push(...validateDependencyGraph(graph, state.concepts, { complete: graph.status === 'published' }));
      graph.graphRevision++;
      graph.updatedAt = timestamp;
      graph.activePlan = null;
      milestones.graphId ||= graphId;
      const pending = graph.edges.filter((edge) => edge.status === 'candidate').length;
      if (pending) lint.push(`${graphId}: ${pending} candidate dependencies awaiting confirmation.`);
    }
    for (const card of tx.flashcards || []) upsertCard(state, card, date);
    for (const mistake of tx.mistakes || []) putMistake(state, mistake, date, timestamp, get);
    for (const itemId of tx.resolveMistakeIds || []) applyReview(state, { itemId, kind: 'mistake', outcome: 'resolved' }, date, timestamp);
    if (tx.review) milestones.itemId = applyReview(state, tx.review, date, timestamp).id || tx.review.itemId;
    if (tx.calibration) milestones.conceptId = applyCalibration(state, tx.calibration, date, timestamp);
    if (tx.detailNote) {
      const note = tx.detailNote;
      const ids = associationIds(state, note);
      if (ids.length !== 1 || ['essence', 'definition', 'derivation', 'boundary'].some((key) => !text(note[key]))) {
        throw new Error('Detail note requires one conceptId, essence, definition, derivation and boundary');
      }
      const id = ids[0];
      const file = `notes/${id}.${fileSuffix}.md`;
      state.noteIndex[id] = { file, conceptId: id, updatedAt: timestamp };
      files.set(file, noteMarkdown(note, state.concepts[id].name, date));
      milestones.noteFile = file;
    }
    if (tx.studyPlan) {
      milestones.graphId = applyStudyPlan(state, tx.studyPlan, date, timestamp, baseRevision);
      milestones.planId = state.dependencyGraphs[milestones.graphId].activePlan.planId;
    }
    state.revision = revision;
    state.updatedAt = timestamp;
    const result = { slug: clean, schemaVersion: 3, revision, operationId, ...milestones,
      activePageId: state.activePageId, activeGraphId: state.activeGraphId, warnings: unique(lint) };
    if (operationId) state.operations[operationId] = result;
    writeTransaction(dir, state, files);
    try {
      const failures = refreshDerived(dir, state, date);
      if (failures.length) console.error(`Omni-Learn revision ${revision} committed; Markdown refresh failed: ${failures.join(', ')}`);
    } catch (error) {
      console.error(`Omni-Learn revision ${revision} committed; Markdown refresh failed: ${error.message}`);
    }
    return result;
  });
}

export function initSubject(home, input, today) {
  const date = today || input.today;
  commitStudioTransaction(home, input.slug, { subjectInit: input, today: date });
  return loadState(home, input.slug, date);
}

export function calibrateConcept(home, slug, conceptId, status, { reviewAfter, note, today, operationId, expectedRevision } = {}) {
  return commitStudioTransaction(home, slug, { calibration: { conceptId, status, reviewAfter, note }, today, operationId, expectedRevision });
}

export function reviewItem(home, slug, kind, itemId, outcome, options = {}) {
  return commitStudioTransaction(home, slug, { ...options, review: { kind, itemId, outcome, note: options.note } });
}

export function reviewMistake(home, slug, itemId, outcome, options) {
  if (typeof outcome === 'object') return reviewItem(home, slug, 'mistake', itemId, outcome.outcome, outcome);
  return reviewItem(home, slug, 'mistake', itemId, outcome, typeof options === 'string' ? { today: options } : options);
}

export function listSubjects(home, today) {
  if (!fs.existsSync(home)) return [];
  return fs.readdirSync(home, { withFileTypes: true }).filter((item) => item.isDirectory() && SLUG_RE.test(item.name))
    .flatMap(({ name: slug }) => {
      const state = loadState(home, slug, today);
      if (!state) return [];
      return [{ slug, title: state.title, mode: state.mode, goal: state.goal, deadline: state.deadline,
        updatedAt: state.updatedAt, revision: state.revision, conceptCount: Object.keys(state.concepts).length,
        graphCount: Object.keys(state.dependencyGraphs).length, pageCount: Object.keys(state.pageIndex).length,
        activeGraphId: state.activeGraphId, activePageId: state.activePageId }];
    }).sort((a, b) => text(b.updatedAt).localeCompare(text(a.updatedAt)) || a.slug.localeCompare(b.slug));
}

export function getWorkspaceRevision(home, slug, today) {
  const state = slug ? loadState(home, slug, today) : null;
  return { revision: state?.revision ?? 0, slug: slug || '', activePageId: state?.activePageId || '', activeGraphId: state?.activeGraphId || '' };
}

export function projectConceptStatuses(state, today) {
  return Object.fromEntries(Object.keys(state.concepts).map((id) => [id, computeConceptStatus(id, state, today)]));
}

export function projectUnifiedReviewQueue(state, { filter = 'due', today } = {}) {
  const date = todayIso(today);
  if (!['due', 'all', 'flashcard', 'mistake', 'concept'].includes(filter)) throw new Error(`Invalid review filter: ${filter}`);
  const statuses = projectConceptStatuses(state, date);
  const compare = (a, b) => Number(b.due) - Number(a.due) || b.urgency - a.urgency || a.dueAt.localeCompare(b.dueAt) || a.itemId.localeCompare(b.itemId);
  const entries = [
    ...state.flashcards.filter((item) => !item.isDemo && item.status !== 'resolved' && text(item.front) && text(item.back)).map((item) => ({ kind: 'flashcard', item })),
    ...state.mistakes.filter((item) => !item.isDemo && item.status !== 'resolved' && text(item.question || item.gap) && text(item.fix)).map((item) => ({ kind: 'mistake', item })),
  ].map(({ kind, item }) => {
    const ids = unique((item.conceptIds || []).map((id) => canonicalConceptId(state, id)).filter(Boolean));
    const dueAt = item.nextReviewAt || date;
    const hasRealRecall = item.reps > 0 || item.lapses > 0;
    return { kind, itemId: item.id, conceptIds: ids, item, dueAt, due: dueAt <= date,
      urgency: (kind === 'mistake' ? 30 : hasRealRecall ? 15 : 5) + Math.min(30, daysBetweenIso(dueAt, date)) +
        (ids.some((id) => statuses[id].status === 'review') ? 8 : 0),
      retrievability: hasRealRecall ? computeRetrievability(item, date) : null };
  });
  const reviewConcepts = [];
  for (const [id, status] of Object.entries(statuses)) {
    if (status.status !== 'review') continue;
    const hasDueCard = entries.some((entry) => entry.due && entry.conceptIds.includes(id));
    if (!hasDueCard) {
      reviewConcepts.push({
        conceptId: id,
        name: state.concepts[id]?.name || id,
        reasonCode: status.reasonCode,
        reasonDetail: status.reasonDetail,
        retrievability: status.retrievability,
      });
    }
  }
  const items = entries.filter((entry) => filter === 'all' || filter === 'due' && entry.due || entry.kind === filter).sort(compare);
  const completedToday = state.reviewEvents.filter((event) => event.date === date && ['good', 'again'].includes(event.outcome)).length;
  const flashcardEntries = entries.filter((entry) => entry.kind === 'flashcard');
  const mistakeEntries = entries.filter((entry) => entry.kind === 'mistake');
  return {
    date, filter,
    total: entries.length,
    filteredTotal: items.length,
    dueCount: entries.filter((entry) => entry.due).length,
    flashcardCount: flashcardEntries.length,
    flashcardDueCount: flashcardEntries.filter((entry) => entry.due).length,
    mistakeCount: mistakeEntries.length,
    mistakeDueCount: mistakeEntries.filter((entry) => entry.due).length,
    completedToday, items, reviewConcepts,
  };
}

export function getUnifiedReviewQueue(home, slug, options = {}) {
  const state = loadState(home, slug, options.today);
  if (!state) throw new Error(`Subject not found: ${slug}`);
  return projectUnifiedReviewQueue(state, options);
}

export function getWarmupPack(home, slug, today, state = loadState(home, slug, today)) {
  if (typeof today === 'object' && today) return legacyWarmup(home, slug, today, state);
  if (!state) return { date: todayIso(today), totalDue: 0, completedToday: 0, items: [] };
  const queue = projectUnifiedReviewQueue(state, { today });
  return { date: queue.date, totalDue: queue.dueCount, completedToday: queue.completedToday, items: queue.items.slice(0, 5) };
}

export function resetSubjectForV3FreshStart(home, slug, { today } = {}) {
  return withSubjectLock(home, slug, (dir) => {
    const state = loadState(home, slug, today);
    if (!state) throw new Error(`Subject not found: ${slug}`);
    const root = fs.realpathSync(home);
    const subject = fs.realpathSync(dir);
    if (path.relative(root, subject) !== assertValidSlug(slug)) throw new Error('Fresh start requires a directly contained subject directory');
    const targets = ['pages', 'exports', 'notes', 'models.json'].map((name) => assertInside(subject, path.join(subject, name)));
    for (const target of targets) {
      const stat = fs.lstatSync(target, { throwIfNoEntry: false });
      if (stat && (stat.isSymbolicLink() || fs.realpathSync(target) !== target)) throw new Error(`Refusing redirected reset target: ${target}`);
    }
    state.pageIndex = dictionary();
    state.noteIndex = dictionary();
    state.dependencyGraphs = dictionary();
    state.operations = dictionary();
    state.activePageId = '';
    state.activeGraphId = '';
    state.traceStack = [];
    state.revision++;
    const date = todayIso(today);
    state.updatedAt = date;
    // Commit the empty index first. Physical cleanup cannot leave dangling page references.
    writeTransaction(subject, state, new Map());
    const warnings = [];
    for (const target of targets) {
      try { fs.rmSync(target, { recursive: true, force: true }); }
      catch (error) { warnings.push(`${path.basename(target)}: ${error.code || error.message}`); }
    }
    return { slug, revision: state.revision, warnings: [...warnings, ...refreshDerived(subject, state, date)] };
  });
}

// Compatibility for the in-repo v2 browser harness. The MCP service uses the v3 projections.
function legacyTopics(state, today) {
  return values(state.concepts).filter((concept) => concept.categories.length).map((concept) => {
    const id = concept.id;
    const record = state.learningRecords[id];
    const status = computeConceptStatus(id, state, today);
    const path = normalizePathSegments(concept.categories[0], '');
    const citedPages = unique(record.mastery.attempts.map((attempt) => attempt.pageId).filter(Boolean));
    return { topic: concept.name, path, module: path[0] || '', level: status.effectiveLevel,
      pendingVerification: status.pendingVerification, notes: concept.summary, source: concept.source,
      lastReviewedAt: day(record.memory.lastRecallAt), nextReviewAt: status.nextCheckAt, pageIds: citedPages.length ? citedPages : record.exposure.pageIds,
      noteFile: state.noteIndex[id]?.file || '', evidence: record.mastery.attempts,
      prerequisites: values(state.dependencyGraphs).flatMap((graph) => graph.edges.filter((edge) => requiredEdge(edge) && edge.dependentId === id)
        .map((edge) => state.concepts[edge.prerequisiteId].name)) };
  });
}

function legacyWarmup(home, slug, { today, maxCards = 3 }, state) {
  const pack = getWarmupPack(home, slug, today, state);
  const cards = pack.items.filter((entry) => entry.kind !== 'concept').slice(0, maxCards).map(({ kind, item, conceptIds }) => ({
    ...item, kind, topic: item.topic || state.concepts[conceptIds[0]]?.name || '', front: item.front || item.question, back: item.back || item.fix,
  }));
  return { ...pack, cards, dailyGoal: 3, reviewedToday: pack.completedToday, dailyCompleted: pack.completedToday >= 3 };
}

export function getFullWorkspaceSnapshot(home, slug, today) {
  const subjects = listSubjects(home, today);
  const activeSlug = slug || subjects[0]?.slug || '';
  const state = activeSlug ? loadState(home, activeSlug, today) : null;
  const topicOf = (item) => item.topic || state?.concepts[item.conceptIds?.[0]]?.name || '';
  const subject = state ? { ...state, topics: state.topics,
    flashcards: state.flashcards.map((item) => ({ ...item, topic: topicOf(item) })),
    mistakes: state.mistakes.map((item) => ({ ...item, topic: topicOf(item) })) } : null;
  return { subjects, activeSlug, subject, revision: state?.revision || 0, today: todayIso(today),
    activePage: state?.activePageId ? hydrateRoadmapPage(getPage(home, activeSlug, state.activePageId, state), subject) : null,
    pages: state ? listPages(home, activeSlug, state) : [], detailNotes: state ? listDetailNotes(home, activeSlug, state) : [],
    models: state ? listAllModels(home, activeSlug) : [], warmupPack: legacyWarmup(home, activeSlug, { today }, state) };
}

export function bumpWorkspaceRevision() {
  // The transaction already persisted the revision.
}

export function upsertTopic(home, slug, input, today) {
  const current = loadState(home, slug);
  const priorId = resolveConceptId(current, input.topic);
  const conceptId = priorId || generateId('c');
  commitStudioTransaction(home, slug, { today, memoryUpdates: [{ ...input, categories: input.path || input.module ? [normalizePathSegments(input.path, input.module)] : undefined,
    conceptId, summary: input.notes, level: input.level <= 2 ? input.level : undefined, exposure: input.level > 0 ? 'studied' : undefined,
    [legacyPageInput]: input.evidence,
    assessment: input.level >= 3 && input.evidence?.kind === 'retell' ? { attemptId: generateId('attempt'), kind: 'retell', status: 'passed', level: input.level,
      evidence: input.evidence.note || 'Retell assessed in legacy harness' } : undefined, pageId: input.evidence?.pageId || undefined }],
    calibration: priorId && !input.evidence && input.level != null ? { conceptId, status: input.level >= 3 ? 'solid' : input.level ? 'shallow' : 'unlearned',
      [legacyPageInput]: input.level } : undefined });
  return loadState(home, slug).topics.find((item) => item.topic === input.topic);
}

export function savePage(home, slug, input, today) {
  const state = loadState(home, slug);
  const existing = input.id && getPage(home, slug, input.id, state);
  const topic = input.topic || existing?.topic || input.title;
  const conceptId = resolveConceptId(state, topic);
  const tx = { today, [legacyPageInput]: true, page: { ...input, topic },
    memoryUpdates: !conceptId && topic ? [{ name: topic }] : [] };
  const { pageId } = commitStudioTransaction(home, slug, tx);
  return getPage(home, slug, pageId);
}

export function addMarginNote(home, slug, pageId, input, today) {
  const { marginNoteId } = commitStudioTransaction(home, slug, { today, marginNote: { ...input, targetPageId: pageId } });
  return getPage(home, slug, pageId).marginNotes.find((note) => note.id === marginNoteId);
}

export function addMistake(home, slug, input, today) {
  const id = generateId('m');
  commitStudioTransaction(home, slug, { today, mistakes: [{ ...input, id, question: input.question || input.topic }] });
  const mistake = loadState(home, slug).mistakes.find((item) => item.id === id);
  return { id, mistake };
}

export function upsertFlashcard(home, slug, input, today) {
  return commitStudioTransaction(home, slug, { today, flashcards: [input] });
}

export function reviewFlashcard(home, slug, id, options) {
  return reviewItem(home, slug, 'flashcard', id, options.outcome, options);
}

export function saveDetailNote(home, slug, input, today) {
  return commitStudioTransaction(home, slug, { today, detailNote: input });
}

export function updatePageMicroCheck(home, slug, pageId, input, today) {
  commitStudioTransaction(home, slug, { today, previousMicroCheckUpdate: { ...input, pageId } });
  return getPage(home, slug, pageId);
}

export function setPageColorTag(home, slug, pageId, colorTag) {
  return savePage(home, slug, { id: pageId, colorTag });
}

export function expandMarginNoteToPage(home, slug, pageId, noteId, today) {
  const note = getPage(home, slug, pageId)?.marginNotes.find((item) => item.id === noteId);
  if (!note) throw new Error(`Margin note not found: ${noteId}`);
  if (note.expandedPageId) return { page: getPage(home, slug, note.expandedPageId) };
  const id = generateId('p');
  const { pageId: childId } = commitStudioTransaction(home, slug, { today, [legacyPageInput]: true,
    memoryUpdates: [{ name: note.term }], page: { id, title: note.term, topic: note.term, kind: 'whiteboard', parentPageId: pageId,
      summary: note.explanation, svg: note.miniSvg }, marginNote: { ...note, targetPageId: pageId, expandedPageId: id } });
  return { page: getPage(home, slug, childId) };
}

export function saveMentalModel(home, slug, { sourcePageId }, today) {
  const page = getPage(home, slug, sourcePageId);
  if (!page?.retell?.correctedSvg) throw new Error('Retell diagram is required');
  return savePage(home, slug, { id: sourcePageId, savedModelId: sourcePageId }, today).retell;
}

export function listAllModels(home, slug) {
  const subjects = slug ? [{ slug }] : listSubjects(home);
  return subjects.flatMap(({ slug }) => listPages(home, slug).filter(({ kind }) => kind === 'retell_diff').flatMap(({ id }) => {
    const page = getPage(home, slug, id);
    if (!page.retell?.savedModelId) return [];
    return [{ id, slug, sourcePageId: id, title: page.retell.modelName || page.title, topic: page.topic, svg: page.retell.correctedSvg, createdAt: page.updatedAt }];
  }));
}
