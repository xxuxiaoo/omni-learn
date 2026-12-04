import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  computeCursorZoomTransform,
  computeFitTransform,
  computeViewBoxFit,
  computeViewBoxZoom,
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

test('computeViewBoxFit centers the content and matches the viewport aspect ratio', () => {
  const cases = [
    { viewportWidth: 640.5, viewportHeight: 420.25, contentWidth: 1280, contentHeight: 800, scale: 356.25 / 800 },
    { viewportWidth: 640.5, viewportHeight: 460.25, contentWidth: 1280, contentHeight: 800, scale: 576.5 / 1280 },
    { viewportWidth: 360, viewportHeight: 760, contentWidth: 80, contentHeight: 120, scale: 1.25 },
    { viewportWidth: 320, viewportHeight: 460, contentWidth: 3200, contentHeight: 4500, scale: 0.25 },
  ];
  for (const { viewportWidth, viewportHeight, contentWidth, contentHeight, scale } of cases) {
    const fit = computeViewBoxFit({ viewportWidth, viewportHeight, contentWidth, contentHeight });
    assert.ok(Math.abs(fit.vw / fit.vh - viewportWidth / viewportHeight) < 1e-6);
    assert.ok(Math.abs(viewportWidth / fit.vw - fit.scale) < 1e-6);
    assert.ok(Math.abs(viewportHeight / fit.vh - fit.scale) < 1e-6);
    assert.ok(Math.abs(fit.vx + fit.vw / 2 - contentWidth / 2) < 1e-6);
    assert.ok(Math.abs(fit.vy + fit.vh / 2 - contentHeight / 2) < 1e-6);
    assert.ok(Math.abs(fit.scale - scale) < 1e-6);
  }
});

test('computeViewBoxZoom anchors the cursor throughout the 0.25x to 4x range', () => {
  const viewport = { viewportWidth: 811.5, viewportHeight: 517.25 };
  let camera = { vx: -83.15, vy: 29.75, vw: viewport.viewportWidth, vh: viewport.viewportHeight };
  for (const [factor, expectedScale, cursorX, cursorY] of [
    [0.01, 0.25, 17.75, 489.25],
    [3, 0.75, 560, 398],
    [2, 1.5, 230.5, 0],
    [100, 4, 0, 511],
    [3, 4, 811.5, 517.25],
    [0.25, 1, 405.75, 258.625],
    [0.1, 0.25, 738.5, 114.75],
    [0.01, 0.25, 0, 0],
  ]) {
    const ratioX = cursorX / viewport.viewportWidth;
    const ratioY = cursorY / viewport.viewportHeight;
    const worldX = camera.vx + ratioX * camera.vw;
    const worldY = camera.vy + ratioY * camera.vh;
    camera = computeViewBoxZoom(camera, { ...viewport, cursorX, cursorY, factor });
    assert.equal(camera.scale, expectedScale);
    assert.ok(Math.abs(camera.vx + ratioX * camera.vw - worldX) < 1e-6);
    assert.ok(Math.abs(camera.vy + ratioY * camera.vh - worldY) < 1e-6);
    assert.ok(Math.abs(camera.vw / camera.vh - viewport.viewportWidth / viewport.viewportHeight) < 1e-6);
  }
});

test('parseSvgDimensions reads viewBox cleanly and mindmap-canvas.js contains zero hardcoded Chinese UI copy', () => {
  const dims = parseSvgDimensions('<svg viewBox="0 0 1180 640"></svg>');
  assert.deepEqual(dims, { width: 1180, height: 640 });
  assert.deepEqual(parseSvgDimensions("<svg width='900' height='520' viewBox='-20, 40, 1.18e3, 640'></svg>"), dims);
  assert.deepEqual(parseSvgDimensions('<svg><rect width="10" height="10"/></svg>', 400, 250), { width: 400, height: 250 });

  const source = fs.readFileSync(ENGINE_PATH, 'utf8');
  assert.equal(/[\u4e00-\u9fff]/.test(source), false, 'mindmap-canvas.js must contain zero hardcoded Chinese strings');
  assert.equal(/\p{Script=Han}/u.test(source), false, 'mindmap-canvas.js must contain zero Han characters');
  assert.doesNotMatch(source, /translate3d|will-change|willChange|\bscale(?:3d|X|Y)?\s*\(/i);
  assert.match(source, /setAttribute\('viewBox',/);
});
