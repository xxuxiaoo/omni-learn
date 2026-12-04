#!/usr/bin/env node
/**
 * Bundles ui/src/app.js + ui/src/style.css + @modelcontextprotocol/ext-apps
 * into one self-contained HTML document at ui/dist/app.html (0 external URLs,
 * fully compliant with Antigravity MCP App CSP default-src 'none').
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as esbuild from 'esbuild';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ENTRY_JS = path.join(HERE, 'src', 'app.js');
const STYLE_CSS = path.join(HERE, 'src', 'style.css');
const OUT_HTML = path.join(HERE, 'dist', 'app.html');

const bundled = await esbuild.build({
  entryPoints: [ENTRY_JS],
  bundle: true,
  write: false,
  format: 'iife',
  target: ['es2022'],
  minify: true,
  legalComments: 'none',
});

const jsCode = bundled.outputFiles[0].text.replace(/<\/script>/gi, '<\\/script>');
const cssCode = fs.readFileSync(STYLE_CSS, 'utf8').replace(/<\/style>/gi, '<\\/style>');

const html = `<!DOCTYPE html>
<html lang="zh-CN">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>Omni-Learn Studio</title>
  <style>${cssCode}</style>
</head>
<body>
  <div id="app"></div>
  <script>${jsCode}</script>
</body>
</html>
`;

fs.mkdirSync(path.dirname(OUT_HTML), { recursive: true });
fs.writeFileSync(OUT_HTML, html, 'utf8');
console.log(`Built ${OUT_HTML} (${Buffer.byteLength(html, 'utf8')} bytes)`);
