/**
 * Backward-compatible Omni-Learn persistence engine (v1.1 hardened).
 * - Strips UTF-8 BOM cleanly and distinguishes ENOENT from corrupt/locked files (never overwrites corrupt state.json!).
 * - Retries brief Windows EPERM/EBUSY locks during atomic replace and cleans orphan .tmp files.
 * - Reuses registered noteFile per topic & avoids slug collisions (e.g., C++ vs C#).
 * - Preserves 100% compatibility with existing v1 study archives.
 */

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
  slugifyAscii,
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
  const elapsed = daysBetweenIso(refDate, d);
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
  fs.writeFileSync(tmp, content, 'utf8');
  const retryDelays = [40, 80, 160];
  try {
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
  try {
    raw = fs.readFileSync(filePath, 'utf8');
  } catch (err) {
    if (err && err.code === 'ENOENT') return null;
    throw new Error(`Failed to read ${filePath}: ${err.message}`);
  }
  try {
    return JSON.parse(stripBom(raw));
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

function normalizeState(state, slug) {
  const s = state && typeof state === 'object' ? { ...state } : {};
  s.schemaVersion = Number(s.schemaVersion || 1);
  s.slug = slug;
  s.title = String(s.title || slug);
  s.mode = String(s.mode || 'theory');
  s.goal = String(s.goal || '');
  s.deadline = String(s.deadline || '');
  s.sources = Array.isArray(s.sources) ? s.sources : [];
  s.outline = Array.isArray(s.outline)
    ? s.outline
        .map((entry) =>
          Array.isArray(entry)
            ? entry.map((x) => String(x || '').trim()).filter(Boolean)
            : typeof entry === 'string' && entry.trim()
              ? [entry.trim()]
              : []
        )
        .filter((arr) => arr.length > 0)
    : [];
  s.createdAt = String(s.createdAt || todayIso());
  s.updatedAt = String(s.updatedAt || todayIso());
  s.topics = Array.isArray(s.topics)
    ? s.topics
        .map((t) => {
          const pathArr = normalizePathSegments(t.path, t.module);
          return {
            module: String(t.module || pathArr[0] || '核心模块'),
            path: pathArr,
            topic: String(t.topic || '').trim(),
            level: Math.max(0, Math.min(5, Number(t.level ?? 0))),
            pendingVerification: Boolean(t.pendingVerification),
            reviewCount: Number(t.reviewCount ?? 0),
            lastReviewedAt: String(t.lastReviewedAt || ''),
            nextReviewAt: String(t.nextReviewAt || todayIso()),
            notes: String(t.notes || ''),
            source: String(t.source || ''),
            noteFile: t.noteFile ? String(t.noteFile) : '',
            prerequisites: Array.isArray(t.prerequisites) ? t.prerequisites.map(String).filter(Boolean) : [],
            evidence: Array.isArray(t.evidence) ? t.evidence : [],
            pageIds: Array.isArray(t.pageIds) ? t.pageIds.map(String).filter(Boolean) : [],
          };
        })
        .filter((t) => t.topic)
    : [];
  s.flashcards = Array.isArray(s.flashcards)
    ? s.flashcards
        .map((c) => ({
          id: String(c.id || ''),
          topic: String(c.topic || ''),
          front: String(c.front || '').trim(),
          back: String(c.back || '').trim(),
          source: String(c.source || ''),
          stabilityDays: Math.max(0.5, Number(c.stabilityDays ?? 1)),
          difficulty: Math.max(1.3, Math.min(3.0, Number(c.difficulty ?? 2.0))),
          reps: Number(c.reps ?? 0),
          lapses: Number(c.lapses ?? 0),
          streak: Number(c.streak ?? 0),
          createdAt: String(c.createdAt || todayIso()),
          lastReviewedAt: String(c.lastReviewedAt || ''),
          nextReviewAt: String(c.nextReviewAt || todayIso()),
        }))
        .filter((c) => c.front && c.back)
    : [];
  s.mistakes = Array.isArray(s.mistakes)
    ? s.mistakes.map((m) => ({
        id: String(m.id || ''),
        topic: String(m.topic || ''),
        kind: String(m.kind || 'concept'),
        question: String(m.question || ''),
        gap: String(m.gap || ''),
        fix: String(m.fix || ''),
        source: String(m.source || ''),
        status: m.status === 'resolved' ? 'resolved' : 'open',
        isDemo: Boolean(m.isDemo),
        reviewCount: Number(m.reviewCount ?? 0),
        stabilityDays: Math.max(0.5, Number(m.stabilityDays ?? 1)),
        difficulty: Math.max(1.3, Math.min(3.0, Number(m.difficulty ?? 2.0))),
        reps: Number(m.reps ?? m.reviewCount ?? 0),
        lapses: Number(m.lapses ?? 0),
        streak: Number(m.streak ?? 0),
        createdAt: String(m.createdAt || todayIso()),
        nextReviewAt: String(m.nextReviewAt || todayIso()),
        lastReviewedAt: String(m.lastReviewedAt || ''),
        resolvedAt: String(m.resolvedAt || ''),
        resolutionNote: String(m.resolutionNote || ''),
      }))
    : [];
  s.logs = Array.isArray(s.logs) ? s.logs : [];
  s.traceStack = Array.isArray(s.traceStack) ? s.traceStack : [];
  s.activePageId = String(s.activePageId || '');
  return s;
}

export function loadState(home, slug) {
  const dir = subjectDir(home, slug);
  const statePath = path.join(dir, 'state.json');
  const raw = readJsonStrict(statePath);
  if (raw === null) return null;
  return normalizeState(raw, assertValidSlug(slug));
}

export function initSubject(
  home,
  { slug, title, mode = 'theory', goal = '', deadline = '', sources = [], outline = [], today }
) {
  const clean = assertValidSlug(slug);
  const dir = subjectDir(home, clean);
  fs.mkdirSync(dir, { recursive: true });
  const existing = loadState(home, clean);
  if (existing) {
    if (title) existing.title = String(title);
    if (goal) existing.goal = String(goal);
    if (mode) existing.mode = String(mode);
    if (deadline) existing.deadline = String(deadline);
    if (Array.isArray(outline) && outline.length) existing.outline = outline;
    saveState(home, clean, existing, today);
    return existing;
  }
  const d = todayIso(today);
  const state = normalizeState(
    {
      schemaVersion: 2,
      slug: clean,
      title: title || clean,
      mode,
      goal,
      deadline,
      sources,
      outline,
      createdAt: d,
      updatedAt: d,
      topics: [],
      flashcards: [],
      mistakes: [],
      logs: [{ date: d, summary: `Initialized subject '${title || clean}' (${mode}).` }],
      traceStack: [],
      activePageId: '',
    },
    clean
  );
  saveState(home, clean, state, d);
  return state;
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

export function saveState(home, slug, state, today) {
  const clean = assertValidSlug(slug);
  const dir = subjectDir(home, clean);
  fs.mkdirSync(dir, { recursive: true });
  const d = todayIso(today);
  const normalized = normalizeState({ ...state, updatedAt: d }, clean);
  writeFileAtomic(path.join(dir, 'state.json'), `${JSON.stringify(normalized, null, 2)}\n`);
  // Regenerate derived Markdown views; surface error cleanly if locked after retries
  writeFileAtomic(path.join(dir, '00-map.md'), renderMapMd(normalized));
  writeFileAtomic(path.join(dir, '01-plan.md'), renderPlanMd(normalized, d));
  writeFileAtomic(path.join(dir, '02-mistakes.md'), renderMistakesMd(normalized));
  return normalized;
}

export function upsertTopic(home, slug, input, today) {
  const state = loadState(home, slug);
  if (!state) throw new Error(`Subject not found: ${slug}`);
  const d = todayIso(today);
  const topicName = String(input.topic || '').trim();
  if (!topicName) throw new Error('topic is required');

  const level = Math.max(0, Math.min(5, Number(input.level ?? 0)));
  const interval = SRS_INTERVALS[level] ?? 1;
  const nextReviewAt = level === 0 ? d : addDaysIso(d, interval);

  let existing = state.topics.find((t) => t.topic === topicName);
  const requestedPath = parsePathSegments(input.path);
  const requestedModule = String(input.module || '').trim();
  const previousPath = existing?.path || [];
  const rawPath = requestedPath.length
    ? requestedPath
    : requestedModule ? [requestedModule, ...previousPath.slice(1)] : previousPath;
  const pathArr = reconcilePathToOutline(rawPath, requestedModule || existing?.module, state.outline);
  const evidenceEntry = input.evidence
    ? {
        date: d,
        kind: String(input.evidence.kind || 'lesson'),
        note: String(input.evidence.note || ''),
        pageId: String(input.evidence.pageId || ''),
      }
    : null;

  if (existing) {
    existing.path = pathArr;
    existing.module = pathArr[0];
    existing.level = level;
    if (level > 0) {
      existing.reviewCount = Number(existing.reviewCount || 0) + 1;
      existing.lastReviewedAt = d;
    }
    existing.nextReviewAt = nextReviewAt;
    if (input.notes) existing.notes = normalizeEscapedNewlines(String(input.notes));
    if (input.source) existing.source = String(input.source);
    if (input.noteFile) existing.noteFile = String(input.noteFile);
    if (Array.isArray(input.prerequisites) && input.prerequisites.length) {
      const merged = new Set([...(existing.prerequisites || []), ...input.prerequisites.map(String).filter(Boolean)]);
      existing.prerequisites = [...merged];
    }
    if (input.pageId && !existing.pageIds.includes(input.pageId)) {
      existing.pageIds.push(String(input.pageId));
    }
    if (evidenceEntry) {
      existing.evidence = [...(existing.evidence || []), evidenceEntry].slice(-20);
    }
    state.logs.push({
      date: d,
      summary: `Topic updated: [${existing.module}] ${topicName} -> ${level}/5 (next ${nextReviewAt})`,
    });
  } else {
    existing = {
      module: pathArr[0],
      path: pathArr,
      topic: topicName,
      level,
      reviewCount: level > 0 ? 1 : 0,
      lastReviewedAt: level > 0 ? d : '',
      nextReviewAt,
      notes: normalizeEscapedNewlines(String(input.notes || '')),
      source: String(input.source || ''),
      noteFile: String(input.noteFile || ''),
      prerequisites: Array.isArray(input.prerequisites) ? input.prerequisites.map(String).filter(Boolean) : [],
      evidence: evidenceEntry ? [evidenceEntry] : [],
      pageIds: input.pageId ? [String(input.pageId)] : [],
    };
    state.topics.push(existing);
    state.logs.push({
      date: d,
      summary: `Topic added: [${existing.module}] ${topicName} -> ${level}/5 (next ${nextReviewAt})`,
    });
  }
  return { state: saveState(home, slug, state, d), topic: existing };
}

function resolveUniqueNoteRelPath(state, dir, topicName, explicitSlug) {
  const existingTopic = state.topics.find((t) => t.topic === topicName);
  const occupiedByOther = (rel) =>
    state.topics.some((t) => t.topic !== topicName && String(t.noteFile || '').replace(/\\/g, '/') === rel);

  if (explicitSlug) {
    const clean = assertValidSlug(explicitSlug, 'noteSlug');
    const rel = `notes/${clean}.md`;
    if (occupiedByOther(rel)) {
      throw new Error(`noteSlug "${clean}" is already assigned to another topic`);
    }
    return rel;
  }

  // Reuse existing topic's noteFile if already registered
  if (existingTopic?.noteFile && !occupiedByOther(existingTopic.noteFile.replace(/\\/g, '/'))) {
    return existingTopic.noteFile.replace(/\\/g, '/');
  }

  const base = slugifyAscii(topicName, 'note');
  let candidateSlug = base;
  let rel = `notes/${candidateSlug}.md`;
  const topicHash = crypto.createHash('sha1').update(topicName).digest('hex').slice(0, 6);

  if (occupiedByOther(rel) || fs.existsSync(assertInside(dir, path.join(dir, rel)))) {
    candidateSlug = `${base.slice(0, 40)}-${topicHash}`;
    rel = `notes/${candidateSlug}.md`;
    let n = 2;
    while (occupiedByOther(rel)) {
      candidateSlug = `${base.slice(0, 36)}-${topicHash}-${n}`;
      rel = `notes/${candidateSlug}.md`;
      n += 1;
    }
  }
  return rel;
}

export function saveDetailNote(home, slug, input, today) {
  const state = loadState(home, slug);
  if (!state) throw new Error(`Subject not found: ${slug}`);
  const d = todayIso(today);
  const topicName = String(input.topic || '').trim();
  if (!topicName) throw new Error('topic is required for saveDetailNote');

  const dir = subjectDir(home, slug);
  const relPath = resolveUniqueNoteRelPath(state, dir, topicName, input.noteSlug);
  const absPath = assertInside(dir, path.join(dir, relPath));

  const md = [
    `# 细节卡片：${topicName}`,
    '',
    `- **所属科目**：${state.title} (\`${state.slug}\`)`,
    `- **更新日期**：\`${d}\``,
    `- **原著 / 源码出处**：${input.source || '（待补充）'}`,
    '',
    '## 一句话本质',
    '',
    normalizeEscapedNewlines(input.essence || '（待补充）'),
    '',
    '## 精确术语与公式定义',
    '',
    normalizeEscapedNewlines(input.definition || '（待补充）'),
    '',
    '## 关键推导与运作机制',
    '',
    normalizeEscapedNewlines(input.derivation || '（待补充）'),
    '',
    '## 易混边界与反例',
    '',
    normalizeEscapedNewlines(input.boundary || '（待补充）'),
    '',
  ].join('\n');

  writeFileAtomic(absPath, md);

  const existing = state.topics.find((t) => t.topic === topicName);
  if (existing) {
    existing.noteFile = relPath;
    if (input.source && !existing.source) existing.source = String(input.source);
  } else {
    const pathArr = reconcilePathToOutline(null, input.module, state.outline);
    state.topics.push({
      module: pathArr[0],
      path: pathArr,
      topic: topicName,
      level: 2,
      reviewCount: 1,
      lastReviewedAt: d,
      nextReviewAt: addDaysIso(d, 2),
      notes: String(input.essence || ''),
      source: String(input.source || ''),
      noteFile: relPath,
      prerequisites: [],
      evidence: [{ date: d, kind: 'note', note: `沉淀细节卡片 ${relPath}`, pageId: '' }],
      pageIds: [],
    });
  }
  state.logs.push({ date: d, summary: `Saved detail note card '${relPath}' for '${topicName}'` });
  saveState(home, slug, state, d);
  return { relPath, absPath, content: md };
}

export function listDetailNotes(home, slug) {
  const dir = subjectDir(home, slug);
  const notesDir = path.join(dir, 'notes');
  if (!fs.existsSync(notesDir)) return [];
  return fs
    .readdirSync(notesDir)
    .filter((f) => f.endsWith('.md'))
    .sort()
    .map((file) => {
      const abs = assertInside(notesDir, path.join(notesDir, file));
      const content = stripBom(fs.readFileSync(abs, 'utf8'));
      const titleMatch = content.match(/^#\s+细节卡片：(.+)$/m);
      return {
        file: `notes/${file}`,
        slug: file.replace(/\.md$/, ''),
        topic: titleMatch ? titleMatch[1].trim() : file.replace(/\.md$/, ''),
        content,
      };
    });
}

export function upsertFlashcard(home, slug, input, today) {
  const state = loadState(home, slug);
  if (!state) throw new Error(`Subject not found: ${slug}`);
  const d = todayIso(today);
  const front = normalizeEscapedNewlines(String(input.front || '')).trim();
  const back = normalizeEscapedNewlines(String(input.back || '')).trim();
  if (!front || !back) throw new Error('Flashcard front and back are required');
  const topic = String(input.topic || '通用知识点').trim();

  let existing = state.flashcards.find((c) => (input.id && c.id === input.id) || (c.topic === topic && c.front === front));
  if (existing) {
    existing.back = back;
    if (input.source) existing.source = String(input.source);
  } else {
    const nextNum =
      state.flashcards.reduce((max, c) => {
        const m = String(c.id || '').match(/^F(\d+)$/);
        return m ? Math.max(max, Number(m[1])) : max;
      }, 0) + 1;
    existing = {
      id: `F${String(nextNum).padStart(3, '0')}`,
      topic,
      front,
      back,
      source: String(input.source || ''),
      stabilityDays: 1,
      difficulty: 2.0,
      reps: 0,
      lapses: 0,
      streak: 0,
      createdAt: d,
      lastReviewedAt: '',
      nextReviewAt: input.dueToday ? d : addDaysIso(d, 1),
    };
    state.flashcards.push(existing);
  }
  return { state: saveState(home, slug, state, d), card: existing };
}

export function reviewFlashcard(home, slug, cardId, { outcome = 'good', today } = {}) {
  const state = loadState(home, slug);
  if (!state) throw new Error(`Subject not found: ${slug}`);
  const d = todayIso(today);
  const card = state.flashcards.find((c) => c.id === cardId);
  if (!card) throw new Error(`Flashcard not found: ${cardId}`);

  const next = applyForgettingCurve(card, outcome === 'again' ? 'again' : 'good', d);
  Object.assign(card, next);
  state.logs.push({
    date: d,
    summary: `Reviewed flashcard ${card.id} (${outcome} -> S=${card.stabilityDays}d, next ${card.nextReviewAt})`,
  });
  return { state: saveState(home, slug, state, d), card };
}

export function addMistake(home, slug, input, today) {
  const state = loadState(home, slug);
  if (!state) throw new Error(`Subject not found: ${slug}`);
  const d = todayIso(today);
  const nextNum =
    state.mistakes.reduce((max, m) => {
      const match = String(m.id || '').match(/^M(\d+)$/);
      return match ? Math.max(max, Number(match[1])) : max;
    }, 0) + 1;
  const id = `M${String(nextNum).padStart(3, '0')}`;
  const mistake = {
    id,
    topic: String(input.topic || '未分类'),
    kind: KIND_LABELS[input.kind] ? input.kind : 'concept',
    question: normalizeEscapedNewlines(String(input.question || '')).trim(),
    gap: normalizeEscapedNewlines(String(input.gap || '')).trim(),
    fix: normalizeEscapedNewlines(String(input.fix || '')).trim(),
    source: String(input.source || ''),
    status: 'open',
    isDemo: Boolean(input.isDemo),
    reviewCount: 0,
    stabilityDays: 1,
    difficulty: 2.2,
    reps: 0,
    lapses: 0,
    streak: 0,
    createdAt: d,
    nextReviewAt: addDaysIso(d, 1),
    lastReviewedAt: '',
    resolvedAt: '',
    resolutionNote: '',
  };
  state.mistakes.push(mistake);
  if (!mistake.isDemo) {
    state.logs.push({ date: d, summary: `Logged mistake ${id} [${mistake.kind}] on '${mistake.topic}'` });
  }
  return { state: saveState(home, slug, state, d), mistake };
}

export function reviewMistake(home, slug, mistakeId, { outcome = 'again', note = '', today } = {}) {
  const state = loadState(home, slug);
  if (!state) throw new Error(`Subject not found: ${slug}`);
  const d = todayIso(today);
  const m = state.mistakes.find((x) => x.id === mistakeId);
  if (!m) throw new Error(`Mistake not found: ${mistakeId}`);

  m.reviewCount = Number(m.reviewCount || 0) + 1;
  m.lastReviewedAt = d;
  if (outcome === 'resolved') {
    m.status = 'resolved';
    m.resolvedAt = d;
    m.resolutionNote = String(note || m.fix);
    state.logs.push({ date: d, summary: `Resolved mistake ${m.id} on '${m.topic}'` });
  } else {
    const next = applyForgettingCurve(m, outcome === 'good' ? 'good' : 'again', d);
    Object.assign(m, next);
    if (outcome === 'good' && m.streak >= 3) {
      m.status = 'resolved';
      m.resolvedAt = d;
      m.resolutionNote = String(note || '连续 3 轮记牢自动攻克');
      state.logs.push({ date: d, summary: `Auto-resolved mistake ${m.id} after 3-streak mastery` });
    } else {
      m.status = 'open';
      state.logs.push({
        date: d,
        summary: `Reviewed mistake ${m.id} (${outcome} -> S=${m.stabilityDays}d, next ${m.nextReviewAt})`,
      });
    }
  }
  return { state: saveState(home, slug, state, d), mistake: m };
}

// ---------- Pages ----------

function pagesDir(home, slug) {
  const dir = subjectDir(home, slug);
  return assertInside(dir, path.join(dir, 'pages'));
}

export function generateId(prefix = 'p') {
  return `${prefix}_${Date.now().toString(36)}_${crypto.randomBytes(3).toString('hex')}`;
}

export function savePage(home, slug, input, today) {
  const state = loadState(home, slug) || initSubject(home, { slug, today });
  const d = todayIso(today);
  const id = input.id ? assertValidId(input.id, 'pageId') : generateId('pg');
  const pDir = pagesDir(home, slug);
  const filePath = assertInside(pDir, path.join(pDir, `${id}.json`));
  const existing = readJsonTolerant(filePath);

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
        .slice(0, 6)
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
    createdAt: existing?.createdAt || new Date().toISOString(),
    createdDate: existing?.createdDate || d,
    updatedAt: new Date().toISOString(),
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
      ? input.blackboxTerms.slice(0, 5)
      : existing?.blackboxTerms || [],
    nextRecommendation:
      input.nextRecommendation !== undefined ? input.nextRecommendation : existing?.nextRecommendation || null,
    marginNotes: Array.isArray(existing?.marginNotes) ? existing.marginNotes : [],
  };

  writeFileAtomic(filePath, `${JSON.stringify(page, null, 2)}\n`);

  // Auto-collect diagrams into the review library (zero manual bookmarking required!)
  const autoSvg = page.retell?.correctedSvg || page.svg || '';
  if (autoSvg) {
    saveMentalModel(
      home,
      slug,
      {
        title: page.retell?.modelName || page.title,
        topic: page.topic || page.title,
        summary: page.retell?.verdict || page.summary || '',
        svg: autoSvg,
        sourcePageId: page.id,
      },
      d
    );
  }

  state.activePageId = id;
  if (normalizedStack.length) {
    state.traceStack = normalizedStack;
  }
  state.logs.push({ date: d, summary: `Published ${page.kind} page '${page.title}' (${id})` });
  saveState(home, slug, state, d);
  return page;
}

export function getPage(home, slug, pageId) {
  const id = assertValidId(pageId, 'pageId');
  const filePath = assertInside(pagesDir(home, slug), path.join(pagesDir(home, slug), `${id}.json`));
  return readJsonTolerant(filePath, null);
}

export function listPages(home, slug) {
  const dir = pagesDir(home, slug);
  if (!fs.existsSync(dir)) return [];
  const pages = [];
  for (const file of fs.readdirSync(dir)) {
    if (!file.endsWith('.json')) continue;
    const p = readJsonTolerant(path.join(dir, file));
    if (p && p.id) {
      pages.push({
        id: p.id,
        title: p.title,
        topic: p.topic || p.title,
        kind: p.kind,
        parentPageId: p.parentPageId || '',
        colorTag: p.colorTag || 'none',
        createdAt: p.createdAt,
        createdDate: p.createdDate || String(p.createdAt || '').slice(0, 10),
        updatedAt: p.updatedAt,
        marginNoteCount: Array.isArray(p.marginNotes) ? p.marginNotes.length : 0,
        stackDepth: Array.isArray(p.stack) ? p.stack.length : 0,
        hasSvg: Boolean(p.svg || p.retell?.correctedSvg),
      });
    }
  }
  pages.sort((a, b) => String(a.createdAt || '').localeCompare(String(b.createdAt || '')));
  return pages;
}

export function addMarginNote(home, slug, targetPageId, noteInput, today) {
  const page = getPage(home, slug, targetPageId);
  if (!page) throw new Error(`Target page not found: ${targetPageId}`);
  const note = {
    id: noteInput.id ? assertValidId(noteInput.id, 'noteId') : generateId('mn'),
    anchorText: String(noteInput.anchorText || noteInput.term || '').trim(),
    anchorBlockId: String(noteInput.anchorBlockId || '').trim(),
    anchorOccurrence: Number.isInteger(noteInput.anchorOccurrence) && noteInput.anchorOccurrence >= 0
      ? noteInput.anchorOccurrence
      : 0,
    term: String(noteInput.term || noteInput.anchorText || '').trim(),
    question: normalizeEscapedNewlines(String(noteInput.question || '')).trim(),
    explanation: normalizeEscapedNewlines(String(noteInput.explanation || '')).trim(),
    prereqs: Array.isArray(noteInput.prereqs) ? noteInput.prereqs.map(String) : [],
    miniSvg: sanitizeSvg(noteInput.miniSvg || ''),
    createdAt: new Date().toISOString(),
    expandedPageId: '',
  };
  page.marginNotes = [...(page.marginNotes || []), note];
  page.updatedAt = new Date().toISOString();
  const filePath = assertInside(pagesDir(home, slug), path.join(pagesDir(home, slug), `${page.id}.json`));
  writeFileAtomic(filePath, `${JSON.stringify(page, null, 2)}\n`);

  const state = loadState(home, slug);
  if (state) {
    state.logs.push({
      date: todayIso(today),
      summary: `Added margin note '${note.term || note.anchorText.slice(0, 24)}' on page '${page.title}'`,
    });
    saveState(home, slug, state, today);
  }
  return { page, note };
}

export function expandMarginNoteToPage(home, slug, targetPageId, noteId, today) {
  const parent = getPage(home, slug, targetPageId);
  if (!parent) throw new Error(`Parent page not found: ${targetPageId}`);
  const note = (parent.marginNotes || []).find((n) => n.id === noteId);
  if (!note) throw new Error(`Margin note not found: ${noteId}`);

  if (note.expandedPageId) {
    const existingChild = getPage(home, slug, note.expandedPageId);
    if (existingChild) return { page: existingChild, parentPage: parent };
  }

  const baseStack =
    Array.isArray(parent.stack) && parent.stack.length
      ? parent.stack.map((s, idx, arr) => ({
          ...s,
          pageId: s.pageId || (idx === arr.length - 1 ? parent.id : ''),
        }))
      : [{ topic: parent.topic || parent.title, level: '主线', pageId: parent.id }];

  const childStack = [
    ...baseStack,
    { topic: note.term || note.anchorText || '深挖前置', level: `L-${baseStack.length}`, pageId: '' },
  ];

  const child = savePage(
    home,
    slug,
    {
      title: `深挖：${note.term || note.anchorText.slice(0, 24)}`,
      topic: note.term || note.anchorText,
      kind: 'whiteboard',
      parentPageId: parent.id,
      anchor: { pageId: parent.id, noteId: note.id, text: note.anchorText },
      stack: childStack,
      summary: note.explanation,
      whitebox: {
        premises: note.prereqs || [],
        derivation: note.explanation,
        counterExample: note.question ? `回应追问：${note.question}` : '',
      },
      svg: note.miniSvg || '',
      blackboxTerms: (note.prereqs || []).slice(0, 3).map((p) => ({
        term: p,
        brief: '点击可继续白盒下钻这个更底层前置',
      })),
    },
    today
  );

  note.expandedPageId = child.id;
  parent.updatedAt = new Date().toISOString();
  writeFileAtomic(
    assertInside(pagesDir(home, slug), path.join(pagesDir(home, slug), `${parent.id}.json`)),
    `${JSON.stringify(parent, null, 2)}\n`
  );

  return { page: child, parentPage: parent };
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

export function updatePageMicroCheck(
  home,
  slug,
  pageId,
  { status = 'passed', learnerAnswer, feedback } = {},
  today
) {
  const page = getPage(home, slug, pageId);
  if (!page) throw new Error(`Page not found: ${pageId}`);
  const d = todayIso(today);
  const cleanStatus = ['pending', 'passed', 'deferred'].includes(status) ? status : 'passed';
  const prev = page.microCheck || {
    mode: 'explain',
    prompt: '',
    contextText: '',
    hint: '',
    rubric: '',
    status: 'pending',
    learnerAnswer: '',
    feedback: '',
    completedAt: '',
  };
  page.microCheck = {
    ...prev,
    status: cleanStatus,
    learnerAnswer:
      learnerAnswer !== undefined ? normalizeEscapedNewlines(String(learnerAnswer || '')).trim() : prev.learnerAnswer,
    feedback: feedback !== undefined ? normalizeEscapedNewlines(String(feedback || '')).trim() : prev.feedback,
    completedAt: cleanStatus === 'pending' ? '' : new Date().toISOString(),
  };
  page.updatedAt = new Date().toISOString();
  writeFileAtomic(
    assertInside(pagesDir(home, slug), path.join(pagesDir(home, slug), `${page.id}.json`)),
    `${JSON.stringify(page, null, 2)}\n`
  );

  const state = loadState(home, slug);
  if (state && page.topic) {
    const cleanTopic = page.topic.trim().toLowerCase();
    const matched = state.topics.find((t) => t.topic.toLowerCase() === cleanTopic);
    if (matched) {
      if (cleanStatus === 'deferred') {
        matched.pendingVerification = true;
      } else if (cleanStatus === 'passed') {
        matched.pendingVerification = false;
      }
      state.logs.push({
        date: d,
        summary: `Micro-check on '${page.topic}' marked ${cleanStatus}`,
      });
      saveState(home, slug, state, d);
    }
  }
  return page;
}

export function getWarmupPack(home, slug, { currentTopic = '', maxCards = 3, today } = {}) {
  const d = todayIso(today);
  const limit = Math.max(1, Math.min(6, Number(maxCards) || 3));
  const dailyGoal = 3;
  const state = slug ? loadState(home, slug) : null;
  if (!state) {
    return { cards: [], totalDue: 0, dailyGoal, reviewedToday: 0, dailyCompleted: false };
  }

  const allFlashcards = Array.isArray(state.flashcards) ? state.flashcards : [];
  const allOpenMistakes = (state.mistakes || []).filter((m) => m.status === 'open' && !m.isDemo);

  const reviewedToday =
    allFlashcards.filter((c) => c.lastReviewedAt === d).length +
    (state.mistakes || []).filter((m) => !m.isDemo && m.lastReviewedAt === d).length;

  const currentTopicObj = currentTopic
    ? (state.topics || []).find((t) => t.topic.toLowerCase() === String(currentTopic).trim().toLowerCase())
    : null;
  const relatedNames = new Set();
  if (currentTopic) relatedNames.add(String(currentTopic).trim().toLowerCase());
  if (currentTopicObj) {
    for (const pr of currentTopicObj.prerequisites || []) relatedNames.add(String(pr).trim().toLowerCase());
    const topBranch = currentTopicObj.path?.[0] || currentTopicObj.module || '';
    if (topBranch) {
      for (const t of state.topics || []) {
        if ((t.path?.[0] || t.module) === topBranch) relatedNames.add(t.topic.toLowerCase());
      }
    }
  }

  const isRelated = (topicName) => {
    const clean = String(topicName || '').trim().toLowerCase();
    if (!clean || !relatedNames.size) return false;
    if (relatedNames.has(clean)) return true;
    for (const r of relatedNames) {
      if (clean.includes(r) || r.includes(clean)) return true;
    }
    return false;
  };

  const dueFlashcards = allFlashcards
    .filter((c) => !c.nextReviewAt || c.nextReviewAt <= d)
    .map((c) => ({
      kind: 'flashcard',
      id: c.id,
      topic: c.topic,
      front: c.front,
      back: c.back,
      source: c.source || '',
      retrievability: computeRetrievability(c, d),
      nextReviewAt: c.nextReviewAt || d,
      stabilityDays: Number(c.stabilityDays || 1),
      relatedToCurrent: isRelated(c.topic),
    }))
    .sort((a, b) => a.retrievability - b.retrievability);

  const dueMistakes = allOpenMistakes
    .filter((m) => !m.nextReviewAt || m.nextReviewAt <= d)
    .map((m) => ({
      kind: 'mistake',
      id: m.id,
      topic: m.topic,
      front: m.question || `请复盘「${m.topic}」里的关键机制与易错点`,
      back: m.fix,
      gap: m.gap,
      source: m.source || '',
      retrievability: computeRetrievability(m, d),
      nextReviewAt: m.nextReviewAt || d,
      stabilityDays: Number(m.stabilityDays || 1),
      relatedToCurrent: isRelated(m.topic),
    }))
    .sort((a, b) => a.retrievability - b.retrievability);

  const totalDue = dueFlashcards.length + dueMistakes.length;
  const picked = [];
  const used = new Set();

  const tryPick = (item) => {
    if (!item || picked.length >= limit) return false;
    const key = `${item.kind}:${item.id}`;
    if (used.has(key)) return false;
    used.add(key);
    picked.push(item);
    return true;
  };

  // Priority 1: up to 1-2 due flashcards related to current topic/branch (interleaving!)
  const relCards = dueFlashcards.filter((c) => c.relatedToCurrent);
  for (const c of relCards.slice(0, Math.min(2, limit))) tryPick(c);

  // Priority 2: 1 most-urgent real mistake card
  if (dueMistakes.length > 0 && picked.length < limit) {
    const relMistake = dueMistakes.find((m) => m.relatedToCurrent) || dueMistakes[0];
    tryPick(relMistake);
  }

  // Priority 3: fill remaining slots by lowest retrievability (most urgent to reinforce)
  const rest = [...dueFlashcards, ...dueMistakes].sort((a, b) => a.retrievability - b.retrievability);
  for (const item of rest) {
    if (picked.length >= limit) break;
    tryPick(item);
  }

  return {
    cards: picked,
    totalDue,
    dailyGoal,
    reviewedToday,
    dailyCompleted: reviewedToday >= dailyGoal,
  };
}

let inMemoryRevCounter = 0;

export function bumpWorkspaceRevision() {
  inMemoryRevCounter += 1;
  return inMemoryRevCounter;
}

/**
 * Ultra-lightweight (<3ms, <300 bytes, 0 LLM tokens) disk + memory sync fingerprint
 * so already-open Aux Pane refreshes immediately whenever open_studio writes new pages or notes.
 */
export function getWorkspaceRevision(home, requestedSlug, today) {
  const d = todayIso(today);
  const subjects = listSubjects(home, d);
  const activeSlug =
    (requestedSlug && SLUG_RE.test(requestedSlug) && subjects.some((s) => s.slug === requestedSlug)
      ? requestedSlug
      : '') || (subjects[0]?.slug ?? '');

  if (!activeSlug) {
    return {
      revision: `empty-${inMemoryRevCounter}`,
      activeSlug: '',
      activePageId: '',
      activePageTitle: '',
      activePageKind: '',
      pageCount: 0,
      latestNoteId: '',
      latestNotePageId: '',
      latestNoteCount: 0,
      updatedAt: '',
    };
  }

  const dir = subjectDir(home, activeSlug);
  const statePath = path.join(dir, 'state.json');
  let stateMtime = 0;
  try {
    stateMtime = Math.round(fs.statSync(statePath).mtimeMs);
  } catch {
    stateMtime = 0;
  }

  const state = loadState(home, activeSlug);
  const pDir = pagesDir(home, activeSlug);
  let pageCount = 0;
  let maxPageMtime = 0;
  let latestUpdatedPageId = '';
  if (fs.existsSync(pDir)) {
    for (const file of fs.readdirSync(pDir)) {
      if (!file.endsWith('.json')) continue;
      pageCount += 1;
      try {
        const mt = Math.round(fs.statSync(path.join(pDir, file)).mtimeMs);
        if (mt >= maxPageMtime) {
          maxPageMtime = mt;
          latestUpdatedPageId = file.slice(0, -5);
        }
      } catch {
        // ignore transient file stat error
      }
    }
  }

  const activePageId = state?.activePageId || latestUpdatedPageId || '';
  const activePage = activePageId ? getPage(home, activeSlug, activePageId) : null;
  const inspectedPage =
    latestUpdatedPageId && latestUpdatedPageId !== activePageId
      ? getPage(home, activeSlug, latestUpdatedPageId)
      : activePage;

  const notesArr = Array.isArray(inspectedPage?.marginNotes) ? inspectedPage.marginNotes : [];
  const latestNote = notesArr.length ? notesArr[notesArr.length - 1] : null;
  const microStatus = activePage?.microCheck?.status || '';
  const fingerprint = `${activeSlug}|${stateMtime}|${pageCount}|${maxPageMtime}|${activePageId}|${latestNote?.id || ''}|${notesArr.length}|${microStatus}|${inMemoryRevCounter}`;

  return {
    revision: fingerprint,
    activeSlug,
    activePageId,
    activePageTitle: activePage?.title || '',
    activePageKind: activePage?.kind || '',
    pageCount,
    latestNoteId: latestNote?.id || '',
    latestNotePageId: latestNote ? inspectedPage?.id || '' : '',
    latestNoteCount: notesArr.length,
    updatedAt: activePage?.updatedAt || state?.updatedAt || '',
  };
}

export function setPageColorTag(home, slug, pageId, colorTag) {
  const allowed = new Set(['none', 'red', 'yellow', 'green', 'blue']);
  const cleanTag = allowed.has(colorTag) ? colorTag : 'none';
  const page = getPage(home, slug, pageId);
  if (!page) throw new Error(`Page not found: ${pageId}`);
  page.colorTag = cleanTag;
  page.updatedAt = new Date().toISOString();
  writeFileAtomic(
    assertInside(pagesDir(home, slug), path.join(pagesDir(home, slug), `${page.id}.json`)),
    `${JSON.stringify(page, null, 2)}\n`
  );
  return page;
}

// ---------- Mental Models Gallery ----------

export function listModels(home, slug) {
  const file = assertInside(subjectDir(home, slug), path.join(subjectDir(home, slug), 'models.json'));
  const data = readJsonTolerant(file, []);
  const saved = Array.isArray(data) ? [...data] : [];
  const seenPages = new Set(saved.map((m) => m.sourcePageId).filter(Boolean));
  // Seamlessly include diagrams from existing visual pages (even created before v1.2 auto-collect)
  const pageRefs = listPages(home, slug);
  for (let i = pageRefs.length - 1; i >= 0; i--) {
    const ref = pageRefs[i];
    if (!ref.hasSvg || seenPages.has(ref.id)) continue;
    const p = getPage(home, slug, ref.id);
    const svg = p?.retell?.correctedSvg || p?.svg || '';
    if (!svg) continue;
    seenPages.add(ref.id);
    saved.push({
      id: `auto_${ref.id}`,
      slug,
      title: p.retell?.modelName || p.title,
      topic: p.topic || p.title,
      summary: p.retell?.verdict || p.summary || '',
      svg,
      sourcePageId: p.id,
      tags: [],
      createdAt: p.createdDate || String(p.createdAt || '').slice(0, 10),
    });
  }
  return saved;
}

export function listAllModels(home, today) {
  const subjects = listSubjects(home, today);
  const all = [];
  for (const s of subjects) {
    for (const m of listModels(home, s.slug)) {
      all.push({ ...m, subjectTitle: s.title });
    }
  }
  return all;
}

export function saveMentalModel(home, slug, input, today) {
  const dir = subjectDir(home, slug);
  const file = assertInside(dir, path.join(dir, 'models.json'));
  const models = listModels(home, slug);
  const id = input.id ? assertValidId(input.id, 'modelId') : generateId('mm');
  const svg = sanitizeSvg(input.svg || '');
  const entry = {
    id,
    slug,
    title: String(input.title || '思维模型').trim(),
    topic: String(input.topic || input.title || '').trim(),
    summary: String(input.summary || '').trim(),
    svg,
    sourcePageId: String(input.sourcePageId || ''),
    tags: Array.isArray(input.tags) ? input.tags.map(String).slice(0, 6) : [],
    createdAt: todayIso(today),
  };
  const idx = models.findIndex((m) => m.id === id || (entry.sourcePageId && m.sourcePageId === entry.sourcePageId));
  if (idx >= 0) models[idx] = { ...models[idx], ...entry, id: models[idx].id };
  else models.unshift(entry);
  writeFileAtomic(file, `${JSON.stringify(models, null, 2)}\n`);

  if (entry.sourcePageId) {
    const page = getPage(home, slug, entry.sourcePageId);
    if (page && page.retell) {
      page.retell.savedModelId = idx >= 0 ? models[idx].id : id;
      writeFileAtomic(
        assertInside(pagesDir(home, slug), path.join(pagesDir(home, slug), `${page.id}.json`)),
        `${JSON.stringify(page, null, 2)}\n`
      );
    }
  }
  return idx >= 0 ? models[idx] : entry;
}

export function readProfile(home, slug) {
  const dir = subjectDir(home, slug);
  const p = path.join(dir, 'profile.md');
  if (!fs.existsSync(p)) return '';
  return stripBom(fs.readFileSync(p, 'utf8'));
}

export function listSubjects(home, today) {
  const d = todayIso(today);
  if (!fs.existsSync(home)) return [];
  const entries = fs.readdirSync(home, { withFileTypes: true });
  const results = [];
  for (const ent of entries) {
    if (!ent.isDirectory() || ent.name.startsWith('.') || !SLUG_RE.test(ent.name)) continue;
    let state = null;
    try {
      state = loadState(home, ent.name);
    } catch {
      continue;
    }
    if (!state) continue;
    const topics = state.topics || [];
    const avg = topics.length ? Number((topics.reduce((a, b) => a + b.level, 0) / topics.length).toFixed(2)) : 0;
    const dueCount = topics.filter((t) => t.level === 0 || (t.nextReviewAt && t.nextReviewAt <= d)).length;
    const openMistakes = (state.mistakes || []).filter((m) => m.status === 'open' && !m.isDemo).length;
    const pages = listPages(home, ent.name);
    const models = listModels(home, ent.name);
    results.push({
      slug: state.slug,
      title: state.title,
      mode: state.mode,
      goal: state.goal,
      updatedAt: state.updatedAt,
      topicCount: topics.length,
      avgMastery: avg,
      dueCount,
      openMistakes,
      pageCount: pages.length,
      modelCount: models.length,
      hasProfile: fs.existsSync(path.join(home, ent.name, 'profile.md')),
    });
  }
  results.sort((a, b) => String(b.updatedAt || '').localeCompare(String(a.updatedAt || '')));
  return results;
}

/**
 * Returns a clean workspace snapshot WITHOUT duplicating heavy cross-subject SVG models
 * (models gallery is fetched on demand via app_list_models, staying far below 1 MiB!).
 */
export function getFullWorkspaceSnapshot(home, requestedSlug, today, { includeModels = false } = {}) {
  const d = todayIso(today);
  const subjects = listSubjects(home, d);
  let activeSlug = '';
  if (requestedSlug && SLUG_RE.test(requestedSlug) && subjects.some((s) => s.slug === requestedSlug)) {
    activeSlug = requestedSlug;
  } else if (subjects.length > 0) {
    activeSlug = subjects[0].slug;
  }

  if (!activeSlug) {
    return {
      home,
      today: d,
      subjects: [],
      activeSlug: '',
      subject: null,
      pages: [],
      activePage: null,
      modelsCount: 0,
      models: [],
      detailNotes: [],
      hasProfile: false,
    };
  }

  const state = loadState(home, activeSlug);
  const pages = listPages(home, activeSlug);
  const activePageId =
    (state.activePageId && pages.some((p) => p.id === state.activePageId) ? state.activePageId : '') ||
    (pages.length ? pages[pages.length - 1].id : '');
  const rawActivePage = activePageId ? getPage(home, activeSlug, activePageId) : null;
  const activePage = rawActivePage ? hydrateRoadmapPage(rawActivePage, state) : null;
  const models = includeModels ? listModels(home, activeSlug) : [];
  const modelsCount = listModels(home, activeSlug).length;
  const detailNotes = listDetailNotes(home, activeSlug);
  const warmupPack = getWarmupPack(home, activeSlug, {
    currentTopic: activePage?.topic || '',
    maxCards: 3,
    today: d,
  });
  const rev = getWorkspaceRevision(home, activeSlug, d);

  return {
    home,
    today: d,
    revision: rev.revision,
    subjects,
    activeSlug,
    subject: state,
    pages,
    activePage,
    warmupPack,
    modelsCount,
    models,
    detailNotes,
    hasProfile: fs.existsSync(path.join(home, activeSlug, 'profile.md')),
  };
}
