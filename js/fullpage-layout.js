/**
 * PishkhanSnap Pro — Full-page capture planning helpers.
 *
 * Pure geometry/decision logic shared by the content script and the Node
 * tests. The important job here is to make the slice plan explicit: which
 * scroller owns the page, where each slice is requested from, where it is
 * drawn in the stitched canvas, and when the 28,000px safety cap truncates.
 */
(function (root) {
  'use strict';

  const MAX_CANVAS_HEIGHT_PX = 28000;
  const MIN_CAPTURE_INTERVAL_MS = 550; // Chrome: ~2 captureVisibleTab/sec.

  function finitePositive(value, fallback) {
    const n = Number(value);
    return Number.isFinite(n) && n > 0 ? n : fallback;
  }

  /**
   * Decide whether the document itself scrolls or whether the page is an
   * app-shell whose main content lives in one dominant inner scroller.
   * A genuinely scrollable document always wins: "full page" means the
   * document. The inner container is only a fallback for pages where the
   * window cannot scroll at all (html/body overflow hidden + inner pane),
   * which previously produced a single viewport-only capture.
   */
  function chooseScroller(input) {
    const viewportWidth = finitePositive(input && input.viewportWidth, 0);
    const viewportHeight = finitePositive(input && input.viewportHeight, 0);
    const documentScrollHeight = finitePositive(input && input.documentScrollHeight, viewportHeight);
    const documentMaxScroll = Math.max(0, documentScrollHeight - viewportHeight);

    if (documentMaxScroll > 8) {
      return { kind: 'document', containerIndex: -1, documentMaxScroll };
    }

    const containers = Array.isArray(input && input.containers) ? input.containers : [];
    let bestIndex = -1;
    let bestScore = 0;
    containers.forEach((c, index) => {
      if (!c) return;
      const overflowY = String(c.overflowY || '');
      if (overflowY !== 'auto' && overflowY !== 'scroll' && overflowY !== 'overlay') return;
      const clientWidth = finitePositive(c.clientWidth, 0);
      const clientHeight = finitePositive(c.clientHeight, 0);
      const scrollHeight = finitePositive(c.scrollHeight, 0);
      const visibleWidth = finitePositive(c.visibleWidth, clientWidth);
      const visibleHeight = finitePositive(c.visibleHeight, clientHeight);
      const extra = scrollHeight - clientHeight;
      if (extra <= 12) return;
      // The fallback pane must dominate the viewport; a small sidebar or a
      // chat list must never be mistaken for the page.
      if (visibleWidth < viewportWidth * 0.55 || visibleHeight < viewportHeight * 0.55) return;
      const score = visibleWidth * visibleHeight * Math.min(extra, viewportHeight * 4);
      if (score > bestScore) {
        bestScore = score;
        bestIndex = index;
      }
    });

    if (bestIndex >= 0) {
      return { kind: 'container', containerIndex: bestIndex, documentMaxScroll };
    }
    return { kind: 'document', containerIndex: -1, documentMaxScroll };
  }

  /**
   * Build the slice plan for one full-height capture.
   * destY is where the slice belongs in the stitched image (CSS px);
   * requestedScrollY is where the scroller must be asked to go. They differ
   * on the final partial slice, where the browser clamps scrolling to
   * maxScrollY and the source crop starts part-way down the viewport image.
   */
  function planFullPageCapture(input) {
    const totalHeight = Math.max(1, Math.round(finitePositive(input && input.totalHeight, 1)));
    const viewportHeight = Math.max(1, Math.round(finitePositive(input && input.viewportHeight, 1)));
    const dpr = finitePositive(input && input.dpr, 1);
    const maxCanvasHeightPx = Math.max(
      1,
      Math.round(finitePositive(input && input.maxCanvasHeightPx, MAX_CANVAS_HEIGHT_PX))
    );

    const captureHeightCss = Math.min(totalHeight, Math.floor(maxCanvasHeightPx / dpr));
    const canvasHeightPx = Math.min(maxCanvasHeightPx, Math.round(captureHeightCss * dpr));
    const maxScrollY = Math.max(0, totalHeight - viewportHeight);
    const slices = [];

    for (let destY = 0; destY < captureHeightCss; destY += viewportHeight) {
      const heightCss = Math.min(viewportHeight, captureHeightCss - destY);
      slices.push({
        destY,
        requestedScrollY: Math.min(destY, maxScrollY),
        heightCss,
        destYPx: Math.round(destY * dpr),
        heightPx: Math.min(Math.round(heightCss * dpr), canvasHeightPx - Math.round(destY * dpr))
      });
    }

    return {
      totalHeight,
      viewportHeight,
      dpr,
      captureHeightCss,
      canvasHeightPx,
      maxScrollY,
      truncated: totalHeight > captureHeightCss,
      slices
    };
  }

  /**
   * Source rectangle inside one captured viewport image for a planned slice,
   * given where the scroller actually ended up. Returns null when the slice
   * cannot be drawn from this image at all (the old code silently skipped
   * those slices and shipped a blank/repeated image).
   */
  function sliceSourceRect(input) {
    const slice = input && input.slice;
    if (!slice) return null;
    const dpr = finitePositive(input.dpr, 1);
    const imageHeightPx = Math.round(finitePositive(input.imageHeightPx, 0));
    const canvasHeightPx = Math.round(finitePositive(input.canvasHeightPx, 0));
    const cropTopCss = Number(input.cropTopCss) || 0;
    const actualScrollY = Number(input.actualScrollY) || 0;

    const srcYCss = cropTopCss + (slice.destY - actualScrollY);
    const srcY = Math.round(srcYCss * dpr);
    const destY = Math.round(slice.destY * dpr);
    const wantedHeightPx = Math.round(slice.heightCss * dpr);
    const heightPx = Math.min(wantedHeightPx, imageHeightPx - srcY, canvasHeightPx - destY);

    if (srcY < 0 || srcY >= imageHeightPx || heightPx <= 0 || destY >= canvasHeightPx) {
      return null;
    }
    return { srcY, destY, heightPx };
  }

  function nextCaptureDelayMs(lastCaptureStartedAt, now, minIntervalMs) {
    const interval = finitePositive(minIntervalMs, MIN_CAPTURE_INTERVAL_MS);
    if (!lastCaptureStartedAt) return 0;
    return Math.max(0, interval - (now - lastCaptureStartedAt));
  }

  const api = {
    MAX_CANVAS_HEIGHT_PX,
    MIN_CAPTURE_INTERVAL_MS,
    chooseScroller,
    planFullPageCapture,
    sliceSourceRect,
    nextCaptureDelayMs
  };

  root.FullPageLayout = api;
  if (typeof module !== 'undefined' && module.exports) {
    module.exports = api;
  }
})(typeof self !== 'undefined' ? self : globalThis);
