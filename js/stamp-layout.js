/**
 * Pure geometry helpers for draggable editor stamps.
 *
 * Stamp centres are stored normalised to the image (0..1 on both axes), so
 * the same position survives editor zoom, fit-to-window scaling and image
 * resizes. Rendering and final compositing both convert that centre back to
 * image pixels, which keeps preview, export, print, archive and clipboard
 * output in agreement.
 */
(function (global) {
  'use strict';

  function clamp01(value) {
    if (!Number.isFinite(value)) return 0.5;
    return Math.min(1, Math.max(0, value));
  }

  function clientToImage(clientX, clientY, rect, imageWidth, imageHeight) {
    return {
      x: ((clientX - rect.left) * imageWidth) / rect.width,
      y: ((clientY - rect.top) * imageHeight) / rect.height
    };
  }

  /**
   * Initial stacked centres for the preset position control. The first stamp
   * sits at the chosen corner/centre and later stamps stack away from the
   * nearest horizontal edge, matching the pre-drag editor behaviour.
   */
  function presetCenters(items, imageWidth, imageHeight, preset, scaleFactor) {
    const padX = Math.max(110, Math.round(imageWidth * 0.14 * scaleFactor));
    const padY = Math.max(70, Math.round(imageHeight * 0.09 * scaleFactor));
    const baseCx = preset.includes('left')
      ? padX
      : preset.includes('right')
        ? imageWidth - padX
        : imageWidth / 2;
    let currCy = preset.includes('top')
      ? padY
      : preset.includes('bottom')
        ? imageHeight - padY
        : imageHeight / 2;
    const stackDir = preset.includes('top') ? 1 : -1;

    return items.map((item) => {
      const center = {
        x: clamp01(baseCx / imageWidth),
        y: clamp01(currCy / imageHeight)
      };
      currCy += stackDir * (item.height + 18);
      return center;
    });
  }

  /**
   * Centre while dragging. grabOffset is (stamp centre - pointer) in image
   * pixels captured on pointerdown, so the stamp does not jump to centre
   * itself under the pointer. The centre is clamped to the image; the stamp
   * may still extend past an edge when deliberately placed there.
   */
  function dragCenter(pointer, grabOffset, imageWidth, imageHeight) {
    return {
      x: clamp01((pointer.x + grabOffset.x) / imageWidth),
      y: clamp01((pointer.y + grabOffset.y) / imageHeight)
    };
  }

  /**
   * Topmost stamp under a point. Bounds are centre-based and may be rotated
   * (the drawn stamps have a slight tilt), so the point is rotated back into
   * stamp-local coordinates before the rectangle test. Padding is in image
   * pixels and makes small stamps easier to grab by touch.
   */
  function hitTest(bounds, point, padding) {
    const pad = Math.max(0, padding || 0);
    for (let i = bounds.length - 1; i >= 0; i--) {
      const b = bounds[i];
      const dx = point.x - b.cx;
      const dy = point.y - b.cy;
      const angle = -(b.angle || 0);
      const localX = dx * Math.cos(angle) - dy * Math.sin(angle);
      const localY = dx * Math.sin(angle) + dy * Math.cos(angle);
      const inside = b.shape === 'circle'
        ? Math.hypot(localX, localY) <= b.width / 2 + pad
        : Math.abs(localX) <= b.width / 2 + pad && Math.abs(localY) <= b.height / 2 + pad;
      if (inside) {
        return b;
      }
    }
    return null;
  }

  /**
   * Word-cluster arc layout for circular Persian stamps.
   *
   * Items are whole words (never characters), so Persian letter joining
   * inside each word survives; each word is rotated tangentially. Reading
   * order is right-to-left on both arcs, as on real Iranian office stamps:
   * the first word sits on the right and later words progress leftwards.
   * On the top arc letter tops point radially outward; on the bottom arc
   * they point toward the centre, so the bottom line stays upright.
   *
   * items: [{ text, width }] measured at the desired font size.
   * Returns placements relative to the stamp centre plus the font scale
   * needed to fit maxSpan (1 when it already fits).
   */
  function arcTextLayout(items, radius, side, options = {}) {
    const gap = Math.max(0, options.gap || 0);
    const maxSpan = options.maxSpan || 2.6;
    const words = (items || []).filter((item) => item && item.text);
    if (!words.length || !(radius > 0)) {
      return { placements: [], span: 0, fontScale: 1 };
    }
    const rawSpan =
      words.reduce((sum, item) => sum + item.width / radius, 0) +
      (gap / radius) * Math.max(0, words.length - 1);
    const fontScale = rawSpan > maxSpan ? maxSpan / rawSpan : 1;
    const span = rawSpan * fontScale;
    const isTop = side !== 'bottom';
    const centreAngle = isTop ? -Math.PI / 2 : Math.PI / 2;
    // Right-to-left: start half a span to the right of the arc centre.
    // Top arc angles decrease leftwards; bottom arc angles increase.
    let cursor = isTop ? centreAngle + span / 2 : centreAngle - span / 2;
    const placements = words.map((item) => {
      const angularWidth = (item.width * fontScale) / radius;
      const angle = isTop ? cursor - angularWidth / 2 : cursor + angularWidth / 2;
      cursor += (isTop ? -1 : 1) * (angularWidth + (gap * fontScale) / radius);
      return {
        text: item.text,
        angle,
        rotation: isTop ? angle + Math.PI / 2 : angle - Math.PI / 2,
        x: Math.cos(angle) * radius,
        y: Math.sin(angle) * radius,
        width: item.width * fontScale
      };
    });
    return { placements, span, fontScale };
  }

  function splitArcWords(text) {
    return String(text || '').trim().split(/\s+/).filter(Boolean);
  }

  /**
   * Stamp footprint and base type size (v1.4.5 proportional model).
   *
   * The footprint is derived only from the canvas width and the stamp's
   * own scale factor, and the base font size is a fixed fraction of the
   * footprint — never an absolute pixel size. Resizing a stamp therefore
   * scales every line's font in exact proportion (the per-line size
   * percent is a multiplier on this base). The small pixel floors only
   * keep stamps usable on tiny images.
   */
  function stampFootprint(shape, aspect, scaleFactor, canvasWidth) {
    const scale = Number.isFinite(scaleFactor) && scaleFactor > 0 ? scaleFactor : 1;
    const cw = Math.max(1, canvasWidth || 1);
    if (shape === 'circle') {
      const diameter = Math.max(60, cw * 0.185 * scale);
      return { width: diameter, height: diameter, baseFontSize: diameter * 0.115 };
    }
    if (shape === 'square') {
      const side = Math.max(60, cw * 0.175 * scale);
      return { width: side, height: side, baseFontSize: side * 0.115 };
    }
    const safeAspect = Number.isFinite(aspect) && aspect > 0 ? aspect : 2;
    const width = Math.max(70, cw * 0.23 * scale);
    const height = width / safeAspect;
    return {
      width,
      height,
      baseFontSize: Math.min(width * 0.085, height * 0.2)
    };
  }

  /**
   * A stamp whose only text is the main line (plus the optional automatic
   * date) — e.g. «محرمانه», «پرداخت شد», «کپی برابر اصل است». Such stamps
   * centre their text and auto-fit it to the stamp instead of putting a
   * lone word on the top arc of an otherwise empty circle.
   */
  function isSingleLineStamp(lines) {
    const present = (lines || []).filter((line) => line && line.text && String(line.text).trim());
    return (
      present.some((line) => line.slot === 0) &&
      !present.some((line) => line.slot === 1 || line.slot === 2)
    );
  }

  /**
   * Auto-fit font size for a single-line stamp: grow (or shrink) the main
   * line so it fills a target fraction of the stamp, capped by height so
   * it never touches the frame. sizePercent scales the target, so the
   * per-line size control still matters; every term is a fraction of the
   * stamp's own dimensions, so the result is proportional to stamp size.
   * textWidth is the main line measured at fontSize.
   */
  function singleLineFontSize(options) {
    const { shape, width, height, textWidth, fontSize, sizePercent, hasDate } = options || {};
    if (!(width > 0) || !(height > 0) || !(textWidth > 0) || !(fontSize > 0)) {
      return fontSize;
    }
    const pct = (Number(sizePercent) || 100) / 100;
    let targetWidth;
    let maxFont;
    if (shape === 'circle') {
      targetWidth = Math.min(width * 0.84, width * 0.72 * pct);
      maxFont = Math.min(width * 0.42, width * (hasDate ? 0.27 : 0.32) * pct);
    } else if (shape === 'square') {
      targetWidth = Math.min(width * 0.88, width * 0.8 * pct);
      maxFont = Math.min(width * 0.44, width * (hasDate ? 0.3 : 0.36) * pct);
    } else {
      targetWidth = Math.min(width * 0.9, width * 0.84 * pct);
      maxFont = Math.min(height * 0.66, height * (hasDate ? 0.44 : 0.54) * pct);
    }
    return Math.min((fontSize * targetWidth) / textWidth, maxFont);
  }

  /**
   * Circular-stamp geometry following the classic scanned office stamp:
   * outer ring, arc text inside the ring band, and an inner circle in
   * the centre enclosing the middle content. arcRadius is where arc
   * letter centres sit; innerRadiusMax keeps the inner circle clear of
   * the arc letters; innerRadius adapts to the centre content between a
   * sample-like minimum and that maximum.
   */
  function circleStampGeometry(options) {
    const { diameter, baseFontSize, centreWidth, centreHeight } = options || {};
    const radius = Math.max(1, (diameter || 0) / 2);
    const base = Math.max(1, baseFontSize || radius * 0.23);
    const arcRadius = Math.max(10, radius - base * 0.78);
    const innerRadiusMax = Math.max(radius * 0.3, arcRadius - base * 0.95);
    const needed =
      Math.max(centreWidth || 0, centreHeight || 0) / 2 + base * 0.4;
    const innerRadius = Math.min(
      innerRadiusMax,
      Math.max(radius * 0.48, needed)
    );
    return { radius, arcRadius, innerRadius, innerRadiusMax };
  }

  /**
   * Scale (≤1) that shrinks centre lines to fit inside the inner circle:
   * width against its diameter, height against a safe chord band.
   */
  function centreFitScale(options) {
    const { innerRadiusMax, centreWidth, centreHeight } = options || {};
    if (!(innerRadiusMax > 0)) return 1;
    let fit = 1;
    if (centreWidth > 0) fit = Math.min(fit, (innerRadiusMax * 1.84) / centreWidth);
    if (centreHeight > 0) fit = Math.min(fit, (innerRadiusMax * 1.5) / centreHeight);
    return Math.max(0.3, Math.min(1, fit));
  }

  /**
   * Inner-circle radius for a single-line circular stamp: a circle in
   * the centre around the centred text, like the scanned sample, sized
   * to the text stack and kept inside the outer ring.
   */
  function singleLineInnerRadius(options) {
    const { diameter, stackWidth, stackHeight, baseFontSize } = options || {};
    const radius = Math.max(1, (diameter || 0) / 2);
    const needed =
      Math.max(stackWidth || 0, stackHeight || 0) / 2 + (baseFontSize || radius * 0.23) * 0.55;
    return Math.min(radius * 0.86, Math.max(radius * 0.42, needed));
  }

  global.StampLayout = {
    clamp01,
    clientToImage,
    presetCenters,
    dragCenter,
    hitTest,
    arcTextLayout,
    splitArcWords,
    stampFootprint,
    isSingleLineStamp,
    singleLineFontSize,
    circleStampGeometry,
    centreFitScale,
    singleLineInnerRadius
  };
})(typeof self !== 'undefined' ? self : globalThis);
