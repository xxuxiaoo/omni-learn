/**
 * Infinite-canvas interactive engine for Omni-Learn hierarchical mindmaps.
 * Shared identically by both inline embedded view and true 100% viewport fullscreen mode.
 *
 * Guarantees:
 * - Zero accidental SVG text selection during drag (user-select: none + mousedown preventDefault).
 * - Smooth left-button pan anywhere on canvas with 5px drag threshold so drags never trigger node clicks.
 * - True cursor-anchored wheel zoom (0.30x - 2.50x) via GPU translate3d + scale.
 * - Automatic fit-to-viewport on initial mount and double-click on empty canvas.
 * - Viewport preservation across branch collapse/expand SVG redraws.
 */

export function clamp(value, min, max) {
  return Math.max(min, Math.min(max, value));
}

export function parseSvgDimensions(svgMarkup, fallbackWidth = 900, fallbackHeight = 520) {
  const raw = String(svgMarkup || '');
  const vbMatch = raw.match(/viewBox\s*=\s*["']\s*[-\d.]+\s+[-\d.]+\s+([\d.]+)\s+([\d.]+)\s*["']/i);
  if (vbMatch) {
    const w = Number(vbMatch[1]);
    const h = Number(vbMatch[2]);
    if (w > 0 && h > 0) return { width: w, height: h };
  }
  const wMatch = raw.match(/\bwidth\s*=\s*["']([\d.]+)/i);
  const hMatch = raw.match(/\bheight\s*=\s*["']([\d.]+)/i);
  return {
    width: wMatch && Number(wMatch[1]) > 0 ? Number(wMatch[1]) : fallbackWidth,
    height: hMatch && Number(hMatch[1]) > 0 ? Number(hMatch[1]) : fallbackHeight,
  };
}

/**
 * Pure math: computes new { tx, ty, scale } while keeping the logical point
 * under (cursorX, cursorY) strictly fixed.
 */
export function computeCursorZoomTransform(
  current,
  { cursorX, cursorY, factor, minScale = 0.3, maxScale = 2.5 }
) {
  const prevScale = Number(current?.scale) || 1;
  const prevTx = Number(current?.tx) || 0;
  const prevTy = Number(current?.ty) || 0;
  const nextScale = clamp(prevScale * factor, minScale, maxScale);
  const worldX = (cursorX - prevTx) / prevScale;
  const worldY = (cursorY - prevTy) / prevScale;
  return {
    scale: nextScale,
    tx: cursorX - worldX * nextScale,
    ty: cursorY - worldY * nextScale,
  };
}

/**
 * Pure math: computes centered fit-to-viewport transform with comfortable padding.
 */
export function computeFitTransform({
  viewportWidth,
  viewportHeight,
  contentWidth,
  contentHeight,
  padding = 28,
  minScale = 0.3,
  maxScale = 1.25,
}) {
  const vw = Math.max(120, Number(viewportWidth) || 720);
  const vh = Math.max(120, Number(viewportHeight) || 460);
  const cw = Math.max(80, Number(contentWidth) || 800);
  const ch = Math.max(80, Number(contentHeight) || 460);
  const availW = Math.max(60, vw - padding * 2);
  const availH = Math.max(60, vh - padding * 2);
  const scale = clamp(Math.min(availW / cw, availH / ch), minScale, maxScale);
  const tx = (vw - cw * scale) / 2;
  const ty = (vh - ch * scale) / 2;
  return { tx, ty, scale };
}

export function createMindmapCanvas(hostEl, options = {}) {
  const minScale = Number(options.minScale ?? 0.3);
  const maxScale = Number(options.maxScale ?? 2.5);
  const dragThresholdPx = 5;

  const viewport = document.createElement('div');
  viewport.className = 'mm-canvas-viewport';
  viewport.style.position = 'relative';
  viewport.style.width = '100%';
  viewport.style.height = '100%';
  viewport.style.overflow = 'hidden';
  viewport.style.userSelect = 'none';
  viewport.style.webkitUserSelect = 'none';
  viewport.style.touchAction = 'none';
  viewport.style.cursor = 'grab';

  const layer = document.createElement('div');
  layer.className = 'mm-canvas-layer';
  layer.style.position = 'absolute';
  layer.style.top = '0';
  layer.style.left = '0';
  layer.style.transformOrigin = '0 0';
  layer.style.willChange = 'transform';
  layer.style.userSelect = 'none';
  layer.style.webkitUserSelect = 'none';

  viewport.appendChild(layer);
  hostEl.innerHTML = '';
  hostEl.appendChild(viewport);

  let dims = parseSvgDimensions(options.svgMarkup, options.width || 900, options.height || 520);
  let transform = { tx: 24, ty: 24, scale: 1 };
  let isPointerDown = false;
  let isDragging = false;
  let startClientX = 0;
  let startClientY = 0;
  let startTx = 0;
  let startTy = 0;
  let suppressClickUntil = 0;

  function applyTransform() {
    layer.style.transform = `translate3d(${transform.tx.toFixed(2)}px, ${transform.ty.toFixed(2)}px, 0) scale(${transform.scale.toFixed(4)})`;
    options.onZoomChange?.(Math.round(transform.scale * 100));
  }

  function injectSvg(svgMarkup, explicitDims) {
    layer.innerHTML = svgMarkup || '';
    dims = {
      width: Number(explicitDims?.width) || parseSvgDimensions(svgMarkup).width,
      height: Number(explicitDims?.height) || parseSvgDimensions(svgMarkup).height,
    };
    const svgEl = layer.querySelector('svg');
    if (svgEl) {
      svgEl.style.width = `${dims.width}px`;
      svgEl.style.height = `${dims.height}px`;
      svgEl.style.maxWidth = 'none';
      svgEl.style.display = 'block';
      svgEl.style.userSelect = 'none';
      svgEl.style.webkitUserSelect = 'none';
      svgEl.setAttribute('draggable', 'false');
    }
  }

  function fitToViewport() {
    const rect = viewport.getBoundingClientRect();
    transform = computeFitTransform({
      viewportWidth: rect.width || hostEl.clientWidth || 720,
      viewportHeight: rect.height || hostEl.clientHeight || 480,
      contentWidth: dims.width,
      contentHeight: dims.height,
      padding: 28,
      minScale,
      maxScale: 1.2,
    });
    applyTransform();
  }

  function zoomBy(factor, anchorClient) {
    const rect = viewport.getBoundingClientRect();
    const cursorX = anchorClient ? anchorClient.x - rect.left : rect.width / 2;
    const cursorY = anchorClient ? anchorClient.y - rect.top : rect.height / 2;
    transform = computeCursorZoomTransform(transform, {
      cursorX,
      cursorY,
      factor,
      minScale,
      maxScale,
    });
    applyTransform();
  }

  function setScale(nextScale) {
    const clamped = clamp(Number(nextScale) || 1, minScale, maxScale);
    zoomBy(clamped / transform.scale);
  }

  function onMouseDown(e) {
    if (e.button !== 0) return;
    // Prevent native SVG text selection & image drag immediately
    e.preventDefault();
    try {
      window.getSelection?.()?.removeAllRanges?.();
    } catch {
      // ignore selection cleanup errors
    }
    isPointerDown = true;
    isDragging = false;
    startClientX = e.clientX;
    startClientY = e.clientY;
    startTx = transform.tx;
    startTy = transform.ty;
  }

  function onMouseMove(e) {
    if (!isPointerDown) return;
    const dx = e.clientX - startClientX;
    const dy = e.clientY - startClientY;
    if (!isDragging && Math.hypot(dx, dy) >= dragThresholdPx) {
      isDragging = true;
      viewport.style.cursor = 'grabbing';
    }
    if (isDragging) {
      e.preventDefault();
      transform = {
        ...transform,
        tx: startTx + dx,
        ty: startTy + dy,
      };
      applyTransform();
    }
  }

  function onMouseUp() {
    if (!isPointerDown) return;
    const wasDragging = isDragging;
    isPointerDown = false;
    isDragging = false;
    viewport.style.cursor = 'grab';
    if (wasDragging) {
      suppressClickUntil = Date.now() + 80;
    }
  }

  function onWheel(e) {
    e.preventDefault();
    e.stopPropagation();
    const delta = e.deltaMode === 1 ? e.deltaY * 18 : e.deltaY;
    const intensity = e.ctrlKey ? 0.0045 : 0.0018;
    const factor = Math.exp(-delta * intensity);
    zoomBy(clamp(factor, 0.72, 1.38), { x: e.clientX, y: e.clientY });
  }

  function onClick(e) {
    if (Date.now() < suppressClickUntil) {
      suppressClickUntil = 0;
      e.preventDefault();
      e.stopPropagation();
      return;
    }
    const toggleEl = e.target.closest?.('[data-mm-toggle], [data-toggle-branch]');
    if (toggleEl) {
      e.stopPropagation();
      const bid = toggleEl.getAttribute('data-mm-toggle') || toggleEl.getAttribute('data-toggle-branch');
      if (bid) options.onToggleBranch?.(bid);
      return;
    }
    const topicEl = e.target.closest?.('[data-mm-topic], [data-topic]');
    if (topicEl) {
      e.stopPropagation();
      const topic = topicEl.getAttribute('data-mm-topic') || topicEl.getAttribute('data-topic');
      if (topic) options.onSelectTopic?.(topic, topicEl.getBoundingClientRect());
      return;
    }
    options.onBackgroundClick?.();
  }

  function onDblClick(e) {
    if (e.target.closest?.('[data-mm-toggle], [data-toggle-branch], [data-mm-topic], [data-topic]')) return;
    fitToViewport();
  }

  function onDragStart(e) {
    e.preventDefault();
  }

  viewport.addEventListener('mousedown', onMouseDown);
  viewport.addEventListener('wheel', onWheel, { passive: false });
  viewport.addEventListener('click', onClick);
  viewport.addEventListener('dblclick', onDblClick);
  viewport.addEventListener('dragstart', onDragStart);
  window.addEventListener('mousemove', onMouseMove);
  window.addEventListener('mouseup', onMouseUp);

  injectSvg(options.svgMarkup, { width: options.width, height: options.height });
  if (
    options.initialTransform &&
    Number.isFinite(options.initialTransform.tx) &&
    Number.isFinite(options.initialTransform.ty) &&
    Number.isFinite(options.initialTransform.scale)
  ) {
    transform = {
      tx: options.initialTransform.tx,
      ty: options.initialTransform.ty,
      scale: clamp(options.initialTransform.scale, minScale, maxScale),
    };
    applyTransform();
  } else {
    fitToViewport();
  }

  return {
    updateSvg(svgMarkup, { width, height, preserveViewport = true } = {}) {
      injectSvg(svgMarkup, { width, height });
      if (preserveViewport) {
        applyTransform();
      } else {
        fitToViewport();
      }
    },
    zoomBy,
    setScale,
    fitToViewport,
    getTransform() {
      return { ...transform };
    },
    getZoomPercent() {
      return Math.round(transform.scale * 100);
    },
    destroy() {
      viewport.removeEventListener('mousedown', onMouseDown);
      viewport.removeEventListener('wheel', onWheel);
      viewport.removeEventListener('click', onClick);
      viewport.removeEventListener('dblclick', onDblClick);
      viewport.removeEventListener('dragstart', onDragStart);
      window.removeEventListener('mousemove', onMouseMove);
      window.removeEventListener('mouseup', onMouseUp);
    },
  };
}
