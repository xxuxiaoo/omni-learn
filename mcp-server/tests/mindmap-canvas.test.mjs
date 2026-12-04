import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  computeCursorZoomTransform,
  computeFitTransform,
  parseSvgDimensions,
} from '../../ui/src/mindmap-canvas.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ENGINE_PATH = path.resolve(HERE, '../../ui/src/mindmap-canvas.js');

test('computeCursorZoomTransform keeps world point under cursor strictly invariant', () => {
  const start = { tx: 40, ty: -25, scale: 1.0 };
  const cursorX = 320;
  const cursorY = 190;
  const worldBeforeX = (cursorX - start.tx) / start.scale;
  const worldBeforeY = (cursorY - start.ty) / start.scale;

  const zoomedIn = computeCursorZoomTransform(start, { cursorX, cursorY, factor: 1.45 });
  const worldAfterX = (cursorX - zoomedIn.tx) / zoomedIn.scale;
  const worldAfterY = (cursorY - zoomedIn.ty) / zoomedIn.scale;

  assert.ok(Math.abs(worldAfterX - worldBeforeX) < 1e-6);
  assert.ok(Math.abs(worldAfterY - worldBeforeY) < 1e-6);

  // Scale clamping
  const clampedMax = computeCursorZoomTransform(zoomedIn, { cursorX, cursorY, factor: 10, maxScale: 2.5 });
  assert.equal(clampedMax.scale, 2.5);
  const clampedMin = computeCursorZoomTransform(zoomedIn, { cursorX, cursorY, factor: 0.01, minScale: 0.3 });
  assert.equal(clampedMin.scale, 0.3);
});

test('computeFitTransform centers oversized content within viewport bounds', () => {
  const fit = computeFitTransform({
    viewportWidth: 640,
    viewportHeight: 420,
    contentWidth: 1280,
    contentHeight: 800,
    padding: 28,
  });
  assert.ok(fit.scale > 0.3 && fit.scale < 0.6);
  assert.ok(fit.tx >= 27);
  assert.ok(fit.ty >= 27);
});

test('parseSvgDimensions reads viewBox cleanly and mindmap-canvas.js contains zero hardcoded Chinese UI copy', () => {
  const dims = parseSvgDimensions('<svg viewBox="0 0 1180 640"></svg>');
  assert.deepEqual(dims, { width: 1180, height: 640 });

  const source = fs.readFileSync(ENGINE_PATH, 'utf8');
  assert.equal(/[\u4e00-\u9fff]/.test(source), false, 'mindmap-canvas.js must contain zero hardcoded Chinese strings');
});
