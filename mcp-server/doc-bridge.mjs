/**
 * Safe bridge to skills/omni-learn/scripts/extract_doc.py for local document
 * reading (docx, pptx, pdf, markdown, source code directories).
 *
 * v1.1 hardening:
 * 1. Slices chunkOffset/chunkSize over the FULL extracted text (no premature 16k truncation!).
 * 2. Invokes extract_doc.py with --json to preserve warnings (corrupt docx/pdf never silently look empty!).
 * 3. Splits heading vs body by first line so PDF pages with `# Page 1\nbody` never swallow body into heading!
 */

import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PLUGIN_ROOT = path.resolve(HERE, '..');
const EXTRACT_SCRIPT = path.join(PLUGIN_ROOT, 'skills', 'omni-learn', 'scripts', 'extract_doc.py');

const PLAIN_TEXT_EXTS = new Set([
  '.md', '.txt', '.rst', '.csv', '.json', '.yaml', '.yml', '.toml', '.ini',
  '.py', '.js', '.mjs', '.cjs', '.ts', '.tsx', '.jsx', '.java', '.c', '.h',
  '.cpp', '.hpp', '.go', '.rs', '.cs', '.html', '.css', '.sql', '.sh', '.ps1',
]);

function execCandidate(bin, args, timeoutMs) {
  return new Promise((resolve, reject) => {
    execFile(
      bin,
      args,
      {
        encoding: 'utf8',
        timeout: timeoutMs,
        maxBuffer: 16 * 1024 * 1024,
        windowsHide: true,
        env: {
          ...process.env,
          PYTHONUTF8: '1',
          PYTHONIOENCODING: 'utf-8',
        },
      },
      (err, stdout, stderr) => {
        if (err) {
          const detail = [stderr, stdout, err.message].filter(Boolean).join(' | ').trim();
          reject(new Error(`extract_doc.py (${bin}) failed: ${detail}`));
          return;
        }
        resolve(String(stdout || ''));
      }
    );
  });
}

async function runPython(scriptArgs, timeoutMs = 25000) {
  const candidates = [];
  if (process.env.OMNI_LEARN_PYTHON) {
    candidates.push([process.env.OMNI_LEARN_PYTHON, scriptArgs]);
  }
  candidates.push(['python', scriptArgs]);
  candidates.push(['python3', scriptArgs]);
  if (process.platform === 'win32') {
    candidates.push(['py', ['-3', ...scriptArgs]]);
  }

  let lastErr = null;
  for (const [bin, args] of candidates) {
    try {
      return await execCandidate(bin, args, timeoutMs);
    } catch (err) {
      lastErr = err;
      if (!/ENOENT|not recognized|cannot find the file/i.test(err.message)) {
        throw err;
      }
    }
  }
  throw lastErr || new Error('No working Python interpreter found for extract_doc.py');
}

function readPlainTextDirect(targetPath, { outlineOnly }) {
  let text = fs.readFileSync(targetPath, 'utf8');
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
  const lines = text.split(/\r?\n/);
  const name = path.basename(targetPath);
  if (outlineOnly) {
    const headings = lines
      .map((ln, idx) => ({ ln: ln.trim(), lineNo: idx + 1 }))
      .filter((x) => /^#{1,6}\s+/.test(x.ln) || /^(?:export\s+)?(?:async\s+)?(?:function|class|def)\s+/.test(x.ln))
      .slice(0, 160)
      .map((x) => `- L${x.lineNo}: ${x.ln}`);
    return {
      text: [
        `# Outline: ${name}`,
        `Lines: ${lines.length} | Chars: ${text.length}`,
        '',
        ...(headings.length ? headings : ['(No markdown headings or top-level symbols detected; rerun with outlineOnly=false)']),
      ].join('\n'),
      warnings: [],
    };
  }
  return {
    text: `# File Content: ${name}\nLines: ${lines.length} | Chars: ${text.length}\n\n${text}`,
    warnings: [],
  };
}

function parseReadingBlocks(slice, startOffset) {
  return slice
    .split(/\r?\n[ \t]*\r?\n+/)
    .map((b) => b.trim())
    .filter(Boolean)
    .slice(0, 80)
    .map((rawBlock, idx) => {
      const lines = rawBlock.split(/\r?\n/);
      const first = lines[0].trim();
      if (/^#{1,6}\s+/.test(first)) {
        const heading = first.replace(/^#+\s*/, '').trim();
        const body = lines.slice(1).join('\n').trim();
        return {
          id: `blk_${startOffset}_${idx + 1}`,
          heading,
          text: body,
          isHeading: body.length === 0,
        };
      }
      return {
        id: `blk_${startOffset}_${idx + 1}`,
        heading: '',
        text: rawBlock,
        isHeading: false,
      };
    });
}

/**
 * Extracts full outline or accurately paginated reading blocks from a local file or directory.
 */
export async function loadSourceDocument({
  targetPath,
  outlineOnly = false,
  maxChars = 200000,
  chunkOffset = 0,
  chunkSize = 6000,
}) {
  const cleanTarget = String(targetPath || '').trim();
  if (!cleanTarget) throw new Error('targetPath is required');
  if (!fs.existsSync(cleanTarget)) {
    throw new Error(`Source path does not exist: ${cleanTarget}`);
  }

  const stat = fs.statSync(cleanTarget);
  const ext = path.extname(cleanTarget).toLowerCase();
  const extractCap = Math.max(20000, Math.min(400000, Number(maxChars) || 200000));

  let rawText = '';
  let warnings = [];

  if (stat.isFile() && PLAIN_TEXT_EXTS.has(ext)) {
    const res = readPlainTextDirect(cleanTarget, { outlineOnly });
    rawText = res.text;
    warnings = res.warnings;
  } else {
    if (!fs.existsSync(EXTRACT_SCRIPT)) {
      throw new Error(`Extractor script missing: ${EXTRACT_SCRIPT}`);
    }
    const args = [EXTRACT_SCRIPT, cleanTarget, '--max-chars', String(extractCap), '--json'];
    if (outlineOnly) args.push('--outline-only');
    const jsonOut = await runPython(args);
    let parsed = null;
    try {
      parsed = JSON.parse(jsonOut);
    } catch {
      rawText = jsonOut;
    }
    if (parsed && typeof parsed === 'object') {
      rawText = String(parsed.content || parsed.text || '');
      warnings = Array.isArray(parsed.warnings) ? parsed.warnings.map(String) : [];
      if (!rawText.trim() && warnings.length > 0) {
        throw new Error(`Document extraction failed (${path.basename(cleanTarget)}): ${warnings.join('; ')}`);
      }
    }
  }

  const start = Math.max(0, Number(chunkOffset) || 0);
  const size = Math.max(1000, Math.min(24000, Number(chunkSize) || 6000));
  const slice = rawText.slice(start, start + size);
  const blocks = parseReadingBlocks(slice, start);

  return {
    targetPath: path.resolve(cleanTarget),
    fileName: path.basename(cleanTarget),
    totalChars: rawText.length,
    chunkOffset: start,
    chunkSize: slice.length,
    hasMore: start + slice.length < rawText.length,
    nextOffset: start + slice.length < rawText.length ? start + slice.length : null,
    warnings,
    text: slice,
    blocks,
  };
}
