/**
 * Pure security and sanitization utilities for Omni-Learn MCP App.
 * Zero external dependencies.
 */

import path from 'node:path';

export const SLUG_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;
export const ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,79}$/;

export function assertValidSlug(slug, label = 'slug') {
  const clean = String(slug ?? '').trim();
  if (!SLUG_RE.test(clean)) {
    throw new Error(`Invalid ${label}: "${clean}". Must match ${SLUG_RE}`);
  }
  return clean;
}

export function assertValidId(id, label = 'id') {
  const clean = String(id ?? '').trim();
  if (!ID_RE.test(clean)) {
    throw new Error(`Invalid ${label}: "${clean}". Must match ${ID_RE}`);
  }
  return clean;
}

export function assertInside(baseDir, targetPath) {
  const resolvedBase = path.resolve(baseDir);
  const resolvedTarget = path.resolve(targetPath);
  const rel = path.relative(resolvedBase, resolvedTarget);
  if (rel.startsWith('..') || path.isAbsolute(rel)) {
    throw new Error(`Path traversal rejected: ${targetPath}`);
  }
  return resolvedTarget;
}

export function escapeHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export function escapeAttr(value) {
  return escapeHtml(value).replace(/\n/g, ' ');
}

const ALLOWED_SVG_TAGS = new Set([
  'svg', 'g', 'defs', 'title', 'desc',
  'rect', 'circle', 'ellipse', 'line', 'polyline', 'polygon', 'path',
  'text', 'tspan',
  'marker', 'lineargradient', 'radialgradient', 'stop', 'clippath', 'pattern', 'mask',
]);

const FORBIDDEN_BLOCKS = [
  /<script\b[^>]*>[\s\S]*?<\/script>/gi,
  /<style\b[^>]*>[\s\S]*?<\/style>/gi,
  /<foreignObject\b[^>]*>[\s\S]*?<\/foreignObject>/gi,
  /<iframe\b[^>]*>[\s\S]*?<\/iframe>/gi,
  /<object\b[^>]*>[\s\S]*?<\/object>/gi,
  /<embed\b[^>]*\/?>/gi,
  /<image\b[^>]*\/?>/gi,
];

/**
 * Sanitizes an SVG string with a strict allowed-tag list + attribute filtering
 * while preserving vector primitives, data-step, data-say, data-term, and local #id refs.
 */
export function sanitizeSvg(raw) {
  let svg = String(raw ?? '').trim();
  if (!svg) return '';

  const startIdx = svg.search(/<svg\b/i);
  const endIdx = svg.toLowerCase().lastIndexOf('</svg>');
  if (startIdx < 0 || endIdx < 0 || endIdx < startIdx) {
    return '';
  }
  svg = svg.slice(startIdx, endIdx + 6);

  // Unwrap <a> while keeping inner vector/text content; drop forbidden blocks outright
  svg = svg.replace(/<a\b[^>]*>([\s\S]*?)<\/a>/gi, '$1');
  for (const re of FORBIDDEN_BLOCKS) {
    svg = svg.replace(re, '');
  }

  // Strip any unknown/non-allowlisted tags (both open & close tags, keeping inner text if benign)
  svg = svg.replace(/<\/?([a-zA-Z][a-zA-Z0-9:-]*)(\s[^>]*)?\/?>/g, (full, tagName) => {
    const lower = tagName.toLowerCase();
    if (!ALLOWED_SVG_TAGS.has(lower)) {
      return '';
    }
    return full;
  });

  // Strip inline event handlers (onclick=..., onload=..., etc.)
  svg = svg.replace(/\s+on[a-z]+\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi, '');

  // Allow only local #id in href / xlink:href
  svg = svg.replace(/\s+(?:xlink:)?href\s*=\s*(?:"([^"]*)"|'([^']*)')/gi, (m, d1, d2) => {
    const val = (d1 ?? d2 ?? '').trim();
    if (val.startsWith('#') && /^#[a-zA-Z0-9_-]+$/.test(val)) {
      return ` href="${val}"`;
    }
    return '';
  });

  // Filter style attributes: preserve local url(#id) / url('#id') / url("#id"), strip external URLs & CSS hacks
  svg = svg.replace(/\s+style\s*=\s*(?:"([^"]*)"|'([^']*)')/gi, (m, d1, d2) => {
    const val = d1 ?? d2 ?? '';
    if (/expression\s*\(|javascript:|behavior:|@import/i.test(val)) {
      return '';
    }
    const safeVal = val.replace(/url\(\s*(['"]?)(?!#)[^)]+\1\s*\)/gi, 'none');
    return ` style="${escapeAttr(safeVal)}"`;
  });

  return svg;
}

/**
 * Prefixes local id="..." / id='...' and url(#...) / url('#...') / href="#..." references
 * so side-by-side SVGs never collide on marker/gradient IDs.
 */
export function prefixSvgIds(svg, prefix) {
  const cleanPrefix = String(prefix || 'svg').replace(/[^a-zA-Z0-9_-]/g, '');
  if (!svg || !cleanPrefix) return svg;

  const ids = new Set();
  svg.replace(/\bid\s*=\s*(?:"([a-zA-Z0-9_-]+)"|'([a-zA-Z0-9_-]+)')/g, (_, d1, d2) => {
    ids.add(d1 || d2);
    return _;
  });
  if (ids.size === 0) return svg;

  let out = svg;
  for (const id of ids) {
    const next = `${cleanPrefix}_${id}`;
    const escaped = id.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    out = out.replace(new RegExp(`\\bid\\s*=\\s*(?:"${escaped}"|'${escaped}')`, 'g'), `id="${next}"`);
    out = out.replace(new RegExp(`url\\(\\s*['"]?#${escaped}['"]?\\s*\\)`, 'g'), `url(#${next})`);
    out = out.replace(new RegExp(`((?:xlink:)?href\\s*=\\s*)(?:"#${escaped}"|'#${escaped}')`, 'g'), `$1"#${next}"`);
  }
  return out;
}

export function slugifyAscii(text, fallback = 'item') {
  const ascii = String(text ?? '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48);
  return ascii || fallback;
}
