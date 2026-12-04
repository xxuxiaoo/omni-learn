/** Interactive mindmap camera in SVG user coordinates. */

export function clamp(value, min, max) {
  return Math.max(min, Math.min(max, value));
}

function parseSvgBounds(svgMarkup, fallbackWidth = 900, fallbackHeight = 520) {
  const tag = String(svgMarkup || '').match(/<svg\b(?:[^"'<>]|"[^"]*"|'[^']*')*>/i)?.[0] || '';
  const viewBox = tag.match(/\sviewBox\s*=\s*["']([^"']+)["']/i)?.[1];
  if (viewBox) {
    const values = viewBox.trim().split(/[\s,]+/).map(Number);
    const [x, y, width, height] = values;
    if (values.length === 4 && values.every(Number.isFinite) && width > 0 && height > 0) {
      return { x, y, width, height };
    }
  }
  const width = Number(tag.match(/\swidth\s*=\s*["']([\d.]+)(?:px)?["']/i)?.[1]);
  const height = Number(tag.match(/\sheight\s*=\s*["']([\d.]+)(?:px)?["']/i)?.[1]);
  return {
    x: 0,
    y: 0,
    width: width > 0 ? width : fallbackWidth,
    height: height > 0 ? height : fallbackHeight,
  };
}

export function parseSvgDimensions(svgMarkup, fallbackWidth = 900, fallbackHeight = 520) {
  const { width, height } = parseSvgBounds(svgMarkup, fallbackWidth, fallbackHeight);
  return { width, height };
}

// Legacy math helpers for callers storing a screen-space transform.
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

function centerCamera(cx, cy, scale, viewportWidth, viewportHeight) {
  const vw = viewportWidth / scale;
  const vh = viewportHeight / scale;
  return { vx: cx - vw / 2, vy: cy - vh / 2, vw, vh, scale };
}

export function computeViewBoxFit({
  viewportWidth,
  viewportHeight,
  contentWidth,
  contentHeight,
  padding = 32,
  minScale = 0.25,
  maxScale = 1.25,
}) {
  const scale = clamp(Math.min(
    (viewportWidth - 2 * padding) / contentWidth,
    (viewportHeight - 2 * padding) / contentHeight,
  ), minScale, maxScale);
  return centerCamera(contentWidth / 2, contentHeight / 2, scale, viewportWidth, viewportHeight);
}

export function computeViewBoxZoom(camera, {
  viewportWidth,
  viewportHeight,
  cursorX,
  cursorY,
  factor,
  minScale = 0.25,
  maxScale = 4,
}) {
  const scale = clamp((viewportWidth / camera.vw) * factor, minScale, maxScale);
  const vw = viewportWidth / scale;
  const vh = viewportHeight / scale;
  return {
    vx: camera.vx + (cursorX / viewportWidth) * (camera.vw - vw),
    vy: camera.vy + (cursorY / viewportHeight) * (camera.vh - vh),
    vw,
    vh,
    scale,
  };
}

const TOPIC_SELECTOR = '[data-mm-topic], [data-topic]';
const BRANCH_SELECTOR = '[data-mm-toggle], [data-toggle-branch]';
const HIGHLIGHT_CLASS = 'mm-node-highlight';
const DRAG_THRESHOLD = 5;
const CLICK_SUPPRESSION_MS = 80;

function topicName(node) {
  return node.getAttribute('data-mm-topic') || node.getAttribute('data-topic');
}

export function createMindmapCanvas(hostEl, options = {}) {
  const minScale = Number(options.minScale ?? 0.25);
  const maxScale = Number(options.maxScale ?? 4);
  const viewport = document.createElement('div');
  viewport.className = 'mm-canvas-viewport';
  Object.assign(viewport.style, {
    position: 'relative',
    width: '100%',
    height: '100%',
    overflow: 'hidden',
    userSelect: 'none',
    webkitUserSelect: 'none',
    touchAction: 'none',
    cursor: 'grab',
  });
  hostEl.innerHTML = '';
  hostEl.appendChild(viewport);

  let svg;
  let content;
  const topics = new Map();
  let size = measureViewport();
  let camera;
  let drag = null;
  let suppressClickUntil = -Infinity;
  let focusFrame = 0;
  let highlightTimer = 0;
  let highlighted = null;

  function measureViewport() {
    const { width, height, left, top } = viewport.getBoundingClientRect();
    return { width: width || hostEl.clientWidth || 720, height: height || hostEl.clientHeight || 480, left, top };
  }

  function syncViewportSize(rect = measureViewport()) {
    const resized = rect.width !== size.width || rect.height !== size.height;
    size = rect;
    if (resized) {
      camera = centerCamera(camera.vx + camera.vw / 2, camera.vy + camera.vh / 2, camera.scale, size.width, size.height);
    }
    return resized;
  }

  function applyCamera() {
    const { vx, vy, vw, vh, scale } = camera;
    svg?.setAttribute('viewBox', `${vx} ${vy} ${vw} ${vh}`);
    options.onZoomChange?.(Math.round(scale * 100));
    options.onViewportChange?.();
  }

  function injectSvg(svgMarkup, width, height) {
    content = parseSvgBounds(svgMarkup, Number(width) || 900, Number(height) || 520);
    viewport.innerHTML = svgMarkup || '';
    svg = viewport.querySelector('svg');
    topics.clear();
    if (!svg) return;

    Object.assign(svg.style, {
      width: '100%',
      height: '100%',
      maxWidth: 'none',
      display: 'block',
      userSelect: 'none',
      webkitUserSelect: 'none',
    });
    svg.setAttribute('preserveAspectRatio', 'xMidYMid meet');
    svg.setAttribute('draggable', 'false');

    const style = document.createElementNS('http://www.w3.org/2000/svg', 'style');
    style.textContent = '.mm-canvas-viewport .mm-node-highlight > rect:first-of-type { stroke: var(--ol-accent, #2563eb); stroke-width: 3; }';
    svg.appendChild(style);
    for (const node of svg.querySelectorAll(TOPIC_SELECTOR)) {
      const name = topicName(node);
      if (name && !topics.has(name)) topics.set(name, node);
    }
  }

  function cancelFocusAnimation() {
    if (focusFrame) window.cancelAnimationFrame(focusFrame);
    focusFrame = 0;
  }

  function clearHighlight() {
    window.clearTimeout(highlightTimer);
    highlighted?.classList.remove(HIGHLIGHT_CLASS);
    highlighted = null;
    highlightTimer = 0;
  }

  function fitToViewport() {
    cancelFocusAnimation();
    size = measureViewport();
    camera = computeViewBoxFit({
      viewportWidth: size.width,
      viewportHeight: size.height,
      contentWidth: content.width,
      contentHeight: content.height,
      minScale,
      maxScale: Math.min(maxScale, 1.25),
    });
    camera.vx += content.x;
    camera.vy += content.y;
    applyCamera();
  }

  function zoomBy(factor, anchorClient) {
    if (!Number.isFinite(factor) || factor <= 0) return;
    cancelFocusAnimation();
    syncViewportSize();
    camera = computeViewBoxZoom(camera, {
      viewportWidth: size.width,
      viewportHeight: size.height,
      cursorX: anchorClient ? anchorClient.x - size.left : size.width / 2,
      cursorY: anchorClient ? anchorClient.y - size.top : size.height / 2,
      factor,
      minScale,
      maxScale,
    });
    applyCamera();
  }

  function relativeRect(node) {
    const box = node.getBoundingClientRect();
    const origin = viewport.getBoundingClientRect();
    const left = box.left - origin.left;
    const top = box.top - origin.top;
    const { width, height } = box;
    return { left, top, right: left + width, bottom: top + height, width, height, cx: left + width / 2, cy: top + height / 2 };
  }

  function getTopicRect(topic) {
    const node = topics.get(topic);
    return node ? relativeRect(node) : null;
  }

  function focusTopic(topic, { targetScale = 1.15 } = {}) {
    const node = topics.get(topic);
    if (!node) return false;

    cancelFocusAnimation();
    clearHighlight();
    if (syncViewportSize()) applyCamera();
    const box = relativeRect(node);
    const cx = camera.vx + (box.cx / size.width) * camera.vw;
    const cy = camera.vy + (box.cy / size.height) * camera.vh;
    const scale = clamp(Number.isFinite(targetScale) ? targetScale : 1.15, minScale, maxScale);
    highlighted = node;
    node.classList.add(HIGHLIGHT_CLASS);
    highlightTimer = window.setTimeout(clearHighlight, 1000);

    if (window.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches || !window.requestAnimationFrame) {
      camera = centerCamera(cx, cy, scale, size.width, size.height);
      applyCamera();
      return true;
    }

    const startX = camera.vx + camera.vw / 2;
    const startY = camera.vy + camera.vh / 2;
    const startScale = camera.scale;
    const startTime = window.performance.now();
    function animate(time) {
      const progress = clamp((time - startTime) / 220, 0, 1);
      const eased = 1 - (1 - progress) ** 3;
      camera = centerCamera(
        startX + (cx - startX) * eased,
        startY + (cy - startY) * eased,
        startScale + (scale - startScale) * eased,
        size.width,
        size.height,
      );
      focusFrame = progress < 1 ? window.requestAnimationFrame(animate) : 0;
      applyCamera();
    }
    focusFrame = window.requestAnimationFrame(animate);
    return true;
  }

  function eventPointerId(event) {
    return event.type.startsWith('pointer') ? event.pointerId : null;
  }

  function onDown(event) {
    if (event.button !== 0) return;
    event.preventDefault();
    window.getSelection?.()?.removeAllRanges?.();
    if (drag) return;

    cancelFocusAnimation();
    suppressClickUntil = -Infinity;
    drag = { id: eventPointerId(event), x: event.clientX, y: event.clientY, moved: false };
  }

  function onMove(event) {
    if (!drag || drag.id !== eventPointerId(event)) return;
    const dx = event.clientX - drag.x;
    const dy = event.clientY - drag.y;
    if (!drag.moved && Math.hypot(dx, dy) < DRAG_THRESHOLD) return;

    event.preventDefault();
    viewport.style.cursor = 'grabbing';
    drag.moved = true;
    drag.x = event.clientX;
    drag.y = event.clientY;
    syncViewportSize();
    camera = {
      ...camera,
      vx: camera.vx - (dx / size.width) * camera.vw,
      vy: camera.vy - (dy / size.height) * camera.vh,
    };
    applyCamera();
  }

  function finishDrag() {
    if (drag?.moved) suppressClickUntil = window.performance.now() + CLICK_SUPPRESSION_MS;
    drag = null;
    viewport.style.cursor = 'grab';
  }

  function onUp(event) {
    if (drag && drag.id === eventPointerId(event) && (event.button === 0 || event.type === 'pointercancel')) {
      finishDrag();
    }
  }

  function onWheel(event) {
    event.preventDefault();
    event.stopPropagation();
    const delta = event.deltaY * (event.deltaMode === 1 ? 18 : event.deltaMode === 2 ? size.height : 1);
    const intensity = event.ctrlKey ? 0.0045 : 0.0018;
    zoomBy(clamp(Math.exp(-delta * intensity), 0.72, 1.38), { x: event.clientX, y: event.clientY });
  }

  function suppressDragClick(event) {
    if (window.performance.now() < suppressClickUntil) {
      suppressClickUntil = -Infinity;
      event.preventDefault();
      event.stopImmediatePropagation();
    }
  }

  function onClick(event) {
    const branch = event.target.closest?.(BRANCH_SELECTOR);
    if (branch) {
      event.stopPropagation();
      const id = branch.getAttribute('data-mm-toggle') || branch.getAttribute('data-toggle-branch');
      if (id) options.onToggleBranch?.(id);
      return;
    }
    const node = event.target.closest?.(TOPIC_SELECTOR);
    if (node) {
      event.stopPropagation();
      const name = topicName(node);
      if (name) options.onSelectTopic?.(name, relativeRect(node));
      return;
    }
    options.onBackgroundClick?.();
  }

  function onDblClick(event) {
    if (!event.target.closest?.(`${BRANCH_SELECTOR}, ${TOPIC_SELECTOR}`)) fitToViewport();
  }

  function onResize() {
    if (syncViewportSize()) applyCamera();
  }

  function onDragStart(event) {
    event.preventDefault();
  }

  injectSvg(options.svgMarkup, options.width, options.height);
  size = measureViewport();
  const initial = options.initialTransform;
  if (Number.isFinite(initial?.scale)) {
    const scale = clamp(initial.scale, minScale, maxScale);
    if ([initial.vx, initial.vy, initial.vw, initial.vh].every(Number.isFinite) && initial.vw > 0 && initial.vh > 0) {
      camera = centerCamera(initial.vx + initial.vw / 2, initial.vy + initial.vh / 2, scale, size.width, size.height);
    } else if (Number.isFinite(initial.tx) && Number.isFinite(initial.ty)) {
      camera = {
        vx: content.x - initial.tx / scale,
        vy: content.y - initial.ty / scale,
        vw: size.width / scale,
        vh: size.height / scale,
        scale,
      };
    }
  }
  if (camera) applyCamera();
  else fitToViewport();

  const listeners = [
    [viewport, 'pointerdown', onDown],
    [viewport, 'mousedown', onDown],
    [viewport, 'wheel', onWheel, { passive: false }],
    [viewport, 'click', suppressDragClick, { capture: true }],
    [viewport, 'click', onClick],
    [viewport, 'dblclick', onDblClick],
    [viewport, 'dragstart', onDragStart],
    [window, 'pointermove', onMove],
    [window, 'mousemove', onMove],
    [window, 'pointerup', onUp],
    [window, 'pointercancel', onUp, { capture: true }],
    [window, 'mouseup', onUp],
    [window, 'blur', finishDrag],
  ];
  const observer = typeof ResizeObserver === 'function' ? new ResizeObserver(onResize) : null;
  if (observer) observer.observe(viewport);
  else listeners.push([window, 'resize', onResize]);
  for (const [target, type, listener, config] of listeners) target.addEventListener(type, listener, config);

  return {
    updateSvg(svgMarkup, { width, height, preserveViewport = true } = {}) {
      cancelFocusAnimation();
      clearHighlight();
      injectSvg(svgMarkup, width, height);
      if (preserveViewport) {
        syncViewportSize();
        applyCamera();
      } else {
        fitToViewport();
      }
    },
    zoomBy,
    setScale(scale) {
      zoomBy(clamp(Number(scale) || 1, minScale, maxScale) / camera.scale);
    },
    fitToViewport,
    focusTopic,
    getTopicRect,
    getTransform: () => ({ ...camera }),
    getZoomPercent: () => Math.round(camera.scale * 100),
    destroy() {
      for (const [target, type, listener, config] of listeners) target.removeEventListener(type, listener, config);
      observer?.disconnect();
      finishDrag();
      cancelFocusAnimation();
      clearHighlight();
    },
  };
}
