import path from 'node:path';
import { assertInside, escapeHtml as h, prefixSvgIds, sanitizeSvg } from './sanitize.mjs';
import { computeConceptStatus, getPage, listDetailNotes, listPages, loadState, subjectDir, todayIso, writeFileAtomic } from './store.mjs';

const labels = { unlearned: '未学', shallow: '需深化', review: '待复习', solid: '稳固' };
const list = (items) => `<ul>${items.map((item) => `<li>${item}</li>`).join('')}</ul>`;
const paragraph = (value) => value ? `<p>${h(value)}</p>` : '';

function diagrams(page, index) {
  return [page.svg, page.retell?.learnerSvg, page.retell?.correctedSvg, ...(page.marginNotes || []).map((note) => note.miniSvg)]
    .filter(Boolean).map((svg, diagram) => prefixSvgIds(sanitizeSvg(svg), `p${index}d${diagram}_`)).filter(Boolean).join('');
}

export function exportStudyGuide(home, slug, { layout = 'spacious', today } = {}) {
  const date = todayIso(today);
  const state = loadState(home, slug, date);
  if (!state) throw new Error(`Subject not found: ${slug}`);
  if (!['compact', 'spacious'].includes(layout)) throw new Error(`Unknown export layout: ${layout}`);
  const { revision } = state;
  const concepts = Object.values(state.concepts);
  const statusById = new Map(concepts.map(({ id }) => [id, computeConceptStatus(id, state, date)]));
  const name = (id) => h(state.concepts[id]?.name || id);
  const conceptRows = concepts.map((concept) => {
    const item = statusById.get(concept.id);
    return `<tr><th>${h(concept.name)}</th><td>${labels[item.status]}</td><td>${h(concept.summary)}</td><td>${h(item.nextCheckAt)}</td></tr>`;
  }).join('');
  const graphs = Object.values(state.dependencyGraphs).filter((graph) => graph.status === 'published').map((graph) => {
    const dependencies = graph.edges.filter((edge) => edge.status === 'active').map((edge) =>
      `${name(edge.dependentId)} → ${name(edge.prerequisiteId)} · ${edge.kind === 'required' ? '必需' : '辅助'}${edge.reason ? ` · ${h(edge.reason)}` : ''}${edge.condition ? ` · ${h(edge.condition)}` : ''}`);
    return `<article><h3>${h(graph.title)}</h3>${paragraph(graph.scopeNote)}<p>${name(graph.rootConceptId)} · 图修订 ${graph.graphRevision}</p>${list(dependencies)}</article>`;
  }).join('');
  const lessons = listPages(home, slug, state).map(({ id }, index) => {
    const page = getPage(home, slug, id, state);
    return `<article><h3>${h(page.title)}</h3>${paragraph(page.summary)}${diagrams(page, index)}
      ${list((page.whitebox?.premises || []).map(h))}${paragraph(page.whitebox?.derivation)}${paragraph(page.whitebox?.counterExample)}
      ${(page.readingBlocks || []).map((block) => paragraph(block.text)).join('')}
      ${paragraph(page.retell?.learnerText)}${paragraph(page.retell?.verdict)}${list((page.retell?.gaps || []).map(h))}
      ${list((page.quiz?.items || []).map((item) => h(item.prompt)))}${paragraph(page.defense?.committeeQuestion)}${paragraph(page.defense?.standard30sScript)}
      ${paragraph(page.microCheck?.prompt)}${list((page.marginNotes || []).map((note) => `${h(note.term)} · ${h(note.explanation)}`))}</article>`;
  }).join('');
  const notes = listDetailNotes(home, slug, state).map((note) => `<article><h3>${h(note.topic)}</h3><pre>${h(note.content)}</pre></article>`).join('');
  const mistakes = state.mistakes.filter((item) => !item.isDemo && item.status !== 'resolved').map((item) =>
    `<article><h3>${h(item.question || item.topic || item.id)}</h3>${paragraph(item.gap)}${paragraph(item.fix)}</article>`).join('');
  const previewFragment = `<main data-state-revision="${revision}"><h1>${h(state.title)}</h1><p>${date} · 档案快照修订 ${revision}</p>${paragraph(state.goal)}
    <section><h2>概念与复习状态</h2><table><thead><tr><th>概念</th><th>状态</th><th>概要</th><th>复查日</th></tr></thead><tbody>${conceptRows}</tbody></table></section>
    ${graphs ? `<section><h2>知识依赖</h2>${graphs}</section>` : ''}${lessons ? `<section><h2>课程与图解</h2>${lessons}</section>` : ''}
    ${notes ? `<section><h2>细节笔记</h2>${notes}</section>` : ''}${mistakes ? `<section><h2>开放错题</h2>${mistakes}</section>` : ''}</main>`;
  const html = `<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
  <title>${h(state.title)} · 学习手册</title><style>
  body{font:15px/1.55 system-ui,sans-serif;color:#17202a;margin:24px auto;max-width:1040px;padding:0 16px}
  section{margin:24px 0}article{break-inside:avoid;margin:0 0 1em}p,li,td,th,pre{white-space:pre-wrap;overflow-wrap:anywhere}
  table{border-collapse:collapse;width:100%}td,th{border:1px solid #aab3bd;padding:.4rem;text-align:left}svg{max-width:100%;height:auto}
  ${layout === 'compact' ? '@media (min-width:760px),print{section:has(article){columns:2;column-gap:2rem}h2{column-span:all}}' : ''}
  @media print{button{display:none}body{margin:0;max-width:none}}
  </style><body><button onclick="window.print()">打印 / 另存为 PDF</button>${previewFragment}</body></html>`;
  const relativePath = `exports/${slug}-${date}-r${revision}-${layout}.html`;
  const dir = subjectDir(home, slug);
  const filePath = assertInside(dir, path.join(dir, relativePath));
  writeFileAtomic(filePath, html);
  return { slug, revision, layout, date, filePath, relativePath, bytes: Buffer.byteLength(html, 'utf8'), html, previewFragment };
}
