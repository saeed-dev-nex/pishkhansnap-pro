/**
 * PishkhanSnap Pro 1.4 — document imaging engine.
 *
 * The previous "magic colour" was a hard white threshold plus a global
 * contrast stretch. That posterised paper, clipped coloured stamps and
 * amplified every colour cast. This engine instead estimates the paper
 * illumination on a coarse grid (from the bright pixels of each cell, so
 * text does not drag the estimate down), divides the shading out with a
 * capped gain, white-balances gently toward the measured paper colour,
 * adds local contrast from a smoothed local-mean map, and only then applies
 * a soft tone curve that protects saturated ink. Clean B/W uses a Sauvola
 * adaptive threshold with soft (anti-aliased) output instead of a fixed
 * global cut. Everything is local Canvas/typed-array work: no network, no
 * remote code, no dependency.
 */
(function (global) {
  'use strict';

  const clamp = (v, lo, hi) => (v < lo ? lo : v > hi ? hi : v);
  const clamp255 = (v) => (v < 0 ? 0 : v > 255 ? 255 : v);
  const lerp = (a, b, t) => a + (b - a) * t;
  const luminance = (r, g, b) => 0.2126 * r + 0.7152 * g + 0.0722 * b;

  function makeCanvas(w, h) {
    const c = document.createElement('canvas');
    c.width = Math.max(1, Math.round(w));
    c.height = Math.max(1, Math.round(h));
    return c;
  }

  function cloneCanvas(src) {
    const out = makeCanvas(src.width, src.height);
    out.getContext('2d').drawImage(src, 0, 0);
    return out;
  }

  /**
   * High-quality resize: halve repeatedly before the final step so large
   * reductions do not alias text into mush (a single drawImage from
   * 4000px to 900px is what made previews/exports look soft).
   */
  function resizeCanvas(src, targetW, targetH, background) {
    targetW = Math.max(1, Math.round(targetW));
    targetH = Math.max(1, Math.round(targetH));
    let current = src;
    while (current.width > targetW * 2 && current.height > targetH * 2) {
      const step = makeCanvas(Math.max(targetW, Math.floor(current.width / 2)), Math.max(targetH, Math.floor(current.height / 2)));
      const sctx = step.getContext('2d');
      sctx.imageSmoothingEnabled = true;
      sctx.imageSmoothingQuality = 'high';
      sctx.drawImage(current, 0, 0, step.width, step.height);
      current = step;
    }
    const out = makeCanvas(targetW, targetH);
    const ctx = out.getContext('2d');
    if (background) {
      ctx.fillStyle = background;
      ctx.fillRect(0, 0, targetW, targetH);
    }
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(current, 0, 0, targetW, targetH);
    return out;
  }

  function resizeToFit(src, maxW, maxH, background) {
    const scale = Math.min(1, maxW / src.width, maxH / src.height);
    if (scale >= 0.999) return background ? flattenCanvas(src, background) : cloneCanvas(src);
    return resizeCanvas(src, src.width * scale, src.height * scale, background);
  }

  function flattenCanvas(src, background = '#ffffff') {
    const out = makeCanvas(src.width, src.height);
    const ctx = out.getContext('2d');
    ctx.fillStyle = background;
    ctx.fillRect(0, 0, out.width, out.height);
    ctx.drawImage(src, 0, 0);
    return out;
  }

  function getPixels(canvas) {
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    return { ctx, img: ctx.getImageData(0, 0, canvas.width, canvas.height) };
  }

  /* ------------------------------------------------------------------ */
  /* Scanned stamp extraction                                            */
  /* ------------------------------------------------------------------ */
  function extractTransparentStamp(imgElement, whiteThreshold = 205) {
    const maxDim = 900;
    const scale = Math.min(1, maxDim / Math.max(imgElement.width, imgElement.height));
    const w = Math.max(1, Math.round(imgElement.width * scale));
    const h = Math.max(1, Math.round(imgElement.height * scale));
    const src = makeCanvas(w, h);
    const sctx = src.getContext('2d', { willReadFrequently: true });
    sctx.fillStyle = '#ffffff';
    sctx.fillRect(0, 0, w, h);
    sctx.imageSmoothingQuality = 'high';
    sctx.drawImage(imgElement, 0, 0, w, h);
    const { ctx, img } = getPixels(src);
    const d = img.data;

    // Paper colour from the border, not an assumed pure white: a stamp
    // photographed under warm light sits on cream paper, and a fixed
    // threshold leaves a cream halo around every letter.
    let pr = 0, pg = 0, pb = 0, pn = 0;
    const borderStep = Math.max(1, Math.floor(Math.min(w, h) / 60));
    for (let x = 0; x < w; x += borderStep) {
      for (const y of [0, h - 1]) {
        const i = (y * w + x) * 4;
        pr += d[i]; pg += d[i + 1]; pb += d[i + 2]; pn++;
      }
    }
    for (let y = 0; y < h; y += borderStep) {
      for (const x of [0, w - 1]) {
        const i = (y * w + x) * 4;
        pr += d[i]; pg += d[i + 1]; pb += d[i + 2]; pn++;
      }
    }
    pr /= pn; pg /= pn; pb /= pn;
    const paperLum = Math.max(120, luminance(pr, pg, pb));
    const hard = Math.max(whiteThreshold, paperLum - 14);
    const soft = hard - 46;

    let minX = w, minY = h, maxX = -1, maxY = -1;
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const i = (y * w + x) * 4;
        const r = d[i], g = d[i + 1], b = d[i + 2];
        const lum = luminance(r, g, b);
        const sat = Math.max(r, g, b) - Math.min(r, g, b);
        const dist = Math.hypot(r - pr, g - pg, b - pb);
        let alpha;
        if (lum >= hard && sat < 40 && dist < 42) alpha = 0;
        else if (lum > soft && sat < 46) alpha = Math.round(255 * clamp((hard - lum) / (hard - soft), 0, 1));
        else alpha = 255;
        if (alpha > 0 && alpha < 255) {
          const t = alpha / 255;
          d[i] = clamp255((r - pr * (1 - t)) / t);
          d[i + 1] = clamp255((g - pg * (1 - t)) / t);
          d[i + 2] = clamp255((b - pb * (1 - t)) / t);
        }
        d[i + 3] = alpha;
        if (alpha > 18) {
          if (x < minX) minX = x;
          if (x > maxX) maxX = x;
          if (y < minY) minY = y;
          if (y > maxY) maxY = y;
        }
      }
    }
    ctx.putImageData(img, 0, 0);
    if (maxX > minX + 8 && maxY > minY + 8) {
      const pad = 5;
      const cx = Math.max(0, minX - pad);
      const cy = Math.max(0, minY - pad);
      const cw = Math.min(w - cx, maxX - minX + pad * 2 + 1);
      const ch = Math.min(h - cy, maxY - minY + pad * 2 + 1);
      const out = makeCanvas(cw, ch);
      out.getContext('2d').drawImage(src, cx, cy, cw, ch, 0, 0, cw, ch);
      return out.toDataURL('image/png');
    }
    return src.toDataURL('image/png');
  }

  /* ------------------------------------------------------------------ */
  /* Illumination / local-statistics grids                               */
  /* ------------------------------------------------------------------ */
  function buildIlluminationGrid(d, w, h) {
    const cell = clamp(Math.round(Math.min(w, h) / 15), 30, 110);
    const cols = Math.max(2, Math.ceil(w / cell));
    const rows = Math.max(2, Math.ceil(h / cell));
    const grid = new Float32Array(cols * rows * 3);
    const sampleStep = Math.max(1, Math.floor(cell / 26));

    for (let gy = 0; gy < rows; gy++) {
      for (let gx = 0; gx < cols; gx++) {
        const x0 = gx * cell, y0 = gy * cell;
        const x1 = Math.min(w, x0 + cell), y1 = Math.min(h, y0 + cell);
        const samples = [];
        for (let y = y0; y < y1; y += sampleStep) {
          for (let x = x0; x < x1; x += sampleStep) {
            const i = (y * w + x) * 4;
            samples.push([luminance(d[i], d[i + 1], d[i + 2]), d[i], d[i + 1], d[i + 2]]);
          }
        }
        samples.sort((a, b) => b[0] - a[0]);
        const take = Math.max(4, Math.floor(samples.length * 0.16));
        let r = 0, g = 0, b = 0;
        for (let s = 0; s < take; s++) {
          r += samples[s][1]; g += samples[s][2]; b += samples[s][3];
        }
        const gi = (gy * cols + gx) * 3;
        grid[gi] = r / take;
        grid[gi + 1] = g / take;
        grid[gi + 2] = b / take;
      }
    }
    smoothGrid(grid, cols, rows, 3, 2);
    return { grid, cols, rows, cell };
  }

  function smoothGrid(grid, cols, rows, channels, passes) {
    for (let pass = 0; pass < passes; pass++) {
      const src = Float32Array.from(grid);
      for (let y = 0; y < rows; y++) {
        for (let x = 0; x < cols; x++) {
          for (let ch = 0; ch < channels; ch++) {
            let sum = 0, n = 0;
            for (let dy = -1; dy <= 1; dy++) {
              for (let dx = -1; dx <= 1; dx++) {
                const nx = clamp(x + dx, 0, cols - 1);
                const ny = clamp(y + dy, 0, rows - 1);
                sum += src[(ny * cols + nx) * channels + ch];
                n++;
              }
            }
            grid[(y * cols + x) * channels + ch] = sum / n;
          }
        }
      }
    }
  }

  function sampleGrid(gridInfo, channels, x, y, w, h, out) {
    const { grid, cols, rows } = gridInfo;
    const fx = clamp((x / Math.max(1, w - 1)) * (cols - 1), 0, cols - 1);
    const fy = clamp((y / Math.max(1, h - 1)) * (rows - 1), 0, rows - 1);
    const x0 = Math.floor(fx), y0 = Math.floor(fy);
    const x1 = Math.min(cols - 1, x0 + 1), y1 = Math.min(rows - 1, y0 + 1);
    const tx = fx - x0, ty = fy - y0;
    for (let ch = 0; ch < channels; ch++) {
      const a = grid[(y0 * cols + x0) * channels + ch];
      const b = grid[(y0 * cols + x1) * channels + ch];
      const c = grid[(y1 * cols + x0) * channels + ch];
      const e = grid[(y1 * cols + x1) * channels + ch];
      out[ch] = lerp(lerp(a, b, tx), lerp(c, e, tx), ty);
    }
    return out;
  }

  function buildLuminanceStats(d, w, h) {
    const cell = clamp(Math.round(Math.min(w, h) / 22), 22, 72);
    const cols = Math.max(2, Math.ceil(w / cell));
    const rows = Math.max(2, Math.ceil(h / cell));
    const sum = new Float64Array(cols * rows);
    const sumSq = new Float64Array(cols * rows);
    const count = new Float64Array(cols * rows);
    for (let y = 0; y < h; y++) {
      const gy = Math.min(rows - 1, Math.floor(y / cell));
      for (let x = 0; x < w; x++) {
        const i = (y * w + x) * 4;
        const lum = luminance(d[i], d[i + 1], d[i + 2]);
        const gi = gy * cols + Math.min(cols - 1, Math.floor(x / cell));
        sum[gi] += lum;
        sumSq[gi] += lum * lum;
        count[gi]++;
      }
    }
    const grid = new Float32Array(cols * rows * 2);
    for (let i = 0; i < cols * rows; i++) {
      const mean = sum[i] / Math.max(1, count[i]);
      const variance = Math.max(0, sumSq[i] / Math.max(1, count[i]) - mean * mean);
      grid[i * 2] = mean;
      grid[i * 2 + 1] = Math.sqrt(variance);
    }
    smoothGrid(grid, cols, rows, 2, 2);
    return { grid, cols, rows, cell };
  }

  function luminancePercentiles(d, w, h) {
    const hist = new Float64Array(256);
    const step = Math.max(1, Math.floor((w * h) / 220000));
    let total = 0;
    for (let p = 0; p < w * h; p += step) {
      const i = p * 4;
      hist[Math.round(clamp(luminance(d[i], d[i + 1], d[i + 2]), 0, 255))]++;
      total++;
    }
    const at = (q) => {
      let acc = 0;
      for (let v = 0; v < 256; v++) {
        acc += hist[v];
        if (acc >= total * q) return v;
      }
      return 255;
    };
    return { p005: at(0.005), p02: at(0.02), p50: at(0.5), p90: at(0.9), p99: at(0.99), p995: at(0.995) };
  }

  /* ------------------------------------------------------------------ */
  /* Enhancement pipeline                                                */
  /* ------------------------------------------------------------------ */
  const PRESET_DEFAULTS = {
    original: { shadow: 0, saturation: 0, sharpness: 0, denoise: 0, local: 0 },
    magic_color: { shadow: 78, saturation: 10, sharpness: 42, denoise: 22, local: 0.34 },
    photo: { shadow: 34, saturation: 16, sharpness: 34, denoise: 18, local: 0.22 },
    clean_bw: { shadow: 82, saturation: 0, sharpness: 36, denoise: 16, local: 0.18 },
    crisp_gray: { shadow: 72, saturation: 0, sharpness: 48, denoise: 18, local: 0.4 }
  };

  function softToneCurve(lum, black, white, strength) {
    const x = clamp((lum - black) / Math.max(40, white - black), 0, 1);
    // Gentle S-curve with a soft highlight shoulder: paper goes clean
    // without the hard clip that used to erase light print and stamp edges.
    const s = x * x * (3 - 2 * x);
    const y = lerp(x, s, strength);
    return Math.pow(y, 0.94) * 255;
  }

  function processDocumentScan(srcCanvas, opts = {}) {
    const preset = PRESET_DEFAULTS[opts.preset] ? opts.preset : 'original';
    const defaults = PRESET_DEFAULTS[preset];
    const shadowStrength = clamp(
      opts.shadowStrength !== undefined ? opts.shadowStrength : opts.removeShadow ? Math.max(defaults.shadow, 70) : defaults.shadow,
      0, 100
    ) / 100;
    const brightness = clamp(opts.brightness || 0, -80, 80);
    const contrast = clamp(opts.contrast || 0, -60, 90);
    const saturation = clamp(opts.saturation !== undefined ? opts.saturation : defaults.saturation, -100, 100);
    const sharpness = clamp(opts.sharpness !== undefined ? opts.sharpness : defaults.sharpness, 0, 100);
    const denoise = clamp(opts.denoise !== undefined ? opts.denoise : defaults.denoise, 0, 100);

    const w = srcCanvas.width;
    const h = srcCanvas.height;
    const out = flattenCanvas(srcCanvas, '#ffffff');
    const { ctx, img } = getPixels(out);
    const d = img.data;

    const stats = luminancePercentiles(d, w, h);
    const illum = shadowStrength > 0.01 ? buildIlluminationGrid(d, w, h) : null;
    const localStats = defaults.local > 0 || preset === 'clean_bw' ? buildLuminanceStats(d, w, h) : null;

    // Global paper colour (median-ish of the illumination grid) drives a
    // gentle white balance; capped so a blue form does not turn orange.
    let paper = [255, 255, 255];
    if (illum) {
      const channels = [[], [], []];
      for (let i = 0; i < illum.grid.length; i += 3) {
        channels[0].push(illum.grid[i]);
        channels[1].push(illum.grid[i + 1]);
        channels[2].push(illum.grid[i + 2]);
      }
      paper = channels.map((values) => {
        values.sort((a, b) => a - b);
        return values[Math.floor(values.length * 0.72)] || 255;
      });
    }
    const paperLum = Math.max(90, luminance(paper[0], paper[1], paper[2]));
    const wbGain = paper.map((c) => clamp(Math.pow(paperLum / Math.max(60, c), 0.42 * shadowStrength), 0.86, 1.16));

    const blackPoint = preset === 'photo' ? Math.min(14, stats.p005) : clamp(stats.p02 * 0.55, 0, 26);
    const whitePoint = preset === 'magic_color' || preset === 'crisp_gray'
      ? clamp(Math.max(stats.p90, 205), 205, 252)
      : clamp(Math.max(stats.p99, 232), 232, 255);
    const contrastFactor = (259 * (contrast + 255)) / (255 * (259 - contrast));
    const illumSample = [0, 0, 0];
    const statSample = [0, 0];

    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const i = (y * w + x) * 4;
        let r = d[i], g = d[i + 1], b = d[i + 2];

        if (illum) {
          sampleGrid(illum, 3, x, y, w, h, illumSample);
          const illumLum = Math.max(42, luminance(illumSample[0], illumSample[1], illumSample[2]));
          // Divide out shading, but cap the gain: uncapped division is
          // what blew shadows up into coloured noise in the old engine.
          const gain = clamp(Math.pow(252 / illumLum, shadowStrength * 1.04), 0.8, 1.64);
          r *= gain * wbGain[0];
          g *= gain * wbGain[1];
          b *= gain * wbGain[2];
        }

        let lum = luminance(r, g, b);
        const chroma = Math.max(r, g, b) - Math.min(r, g, b);

        if (localStats && defaults.local > 0 && preset !== 'clean_bw') {
          sampleGrid(localStats, 2, x, y, w, h, statSample);
          const detail = lum - statSample[0];
          const protect = 1 - Math.abs(clamp(lum, 0, 255) - 128) / 210;
          const boost = detail * defaults.local * clamp(protect, 0.25, 1);
          r += boost; g += boost; b += boost;
          lum = luminance(r, g, b);
        }

        if (preset === 'magic_color' || preset === 'photo') {
          const strength = preset === 'magic_color' ? 0.52 : 0.3;
          let target = softToneCurve(lum, blackPoint, whitePoint, strength);
          // Saturated ink (stamps, logos, photos) keeps its own brightness:
          // only near-neutral paper is pushed toward clean white.
          const inkProtection = clamp(chroma / 90, 0, 1) * 0.72;
          target = lerp(target, clamp(lum, 0, 255), inkProtection);
          const ratio = lum > 1 ? target / lum : 1;
          r *= ratio; g *= ratio; b *= ratio;
        } else if (preset === 'crisp_gray') {
          const target = softToneCurve(lum, blackPoint, whitePoint, 0.58);
          r = g = b = target;
        } else if (preset === 'clean_bw') {
          sampleGrid(localStats, 2, x, y, w, h, statSample);
          const mean = statSample[0];
          const std = statSample[1];
          // Sauvola: threshold follows local paper brightness and texture,
          // so a shadowed corner and a bright centre both separate text
          // from paper. Soft sigmoid keeps letter edges anti-aliased.
          const threshold = mean * (1 + 0.17 * (std / 128 - 1));
          let v = 255 / (1 + Math.exp((threshold - lum) / 11));
          v = clamp((v - 18) * (255 / 219), 0, 255);
          r = g = b = v;
        }

        if (saturation !== 0 && preset !== 'clean_bw' && preset !== 'crisp_gray') {
          const grey = luminance(r, g, b);
          const protect = 1 - Math.abs(clamp(grey, 0, 255) - 128) / 190;
          const factor = 1 + (saturation / 100) * clamp(protect, 0.2, 1);
          r = grey + (r - grey) * factor;
          g = grey + (g - grey) * factor;
          b = grey + (b - grey) * factor;
        }

        if (brightness !== 0 || contrast !== 0) {
          r = contrastFactor * (r + brightness - 128) + 128;
          g = contrastFactor * (g + brightness - 128) + 128;
          b = contrastFactor * (b + brightness - 128) + 128;
        }

        d[i] = clamp255(r);
        d[i + 1] = clamp255(g);
        d[i + 2] = clamp255(b);
        d[i + 3] = 255;
      }
    }

    if (denoise > 0) edgePreservingDenoise(d, w, h, denoise / 100);
    if (sharpness > 0) unsharpMask(d, w, h, sharpness / 100);

    ctx.putImageData(img, 0, 0);
    return out;
  }

  /** Bilateral-flavoured 3x3 denoise: smooths paper grain, keeps strokes. */
  function edgePreservingDenoise(d, w, h, amount) {
    const src = new Uint8ClampedArray(d);
    const sigma = 26;
    for (let y = 1; y < h - 1; y++) {
      for (let x = 1; x < w - 1; x++) {
        const idx = (y * w + x) * 4;
        const centre = luminance(src[idx], src[idx + 1], src[idx + 2]);
        let wr = 0, wg = 0, wb = 0, wsum = 0;
        for (let dy = -1; dy <= 1; dy++) {
          for (let dx = -1; dx <= 1; dx++) {
            const j = ((y + dy) * w + (x + dx)) * 4;
            const lum = luminance(src[j], src[j + 1], src[j + 2]);
            const diff = lum - centre;
            const weight = Math.exp(-(diff * diff) / (2 * sigma * sigma)) * (dx === 0 && dy === 0 ? 2.2 : 1);
            wr += src[j] * weight;
            wg += src[j + 1] * weight;
            wb += src[j + 2] * weight;
            wsum += weight;
          }
        }
        const blend = amount * 0.72;
        d[idx] = clamp255(lerp(src[idx], wr / wsum, blend));
        d[idx + 1] = clamp255(lerp(src[idx + 1], wg / wsum, blend));
        d[idx + 2] = clamp255(lerp(src[idx + 2], wb / wsum, blend));
      }
    }
  }

  /** Gaussian unsharp mask with a noise threshold, tuned for print text. */
  function unsharpMask(d, w, h, amount) {
    const src = new Uint8ClampedArray(d);
    const gain = amount * 1.55;
    for (let y = 1; y < h - 1; y++) {
      for (let x = 1; x < w - 1; x++) {
        const idx = (y * w + x) * 4;
        for (let ch = 0; ch < 3; ch++) {
          const blur = (
            src[idx - w * 4 - 4 + ch] + 2 * src[idx - w * 4 + ch] + src[idx - w * 4 + 4 + ch] +
            2 * src[idx - 4 + ch] + 4 * src[idx + ch] + 2 * src[idx + 4 + ch] +
            src[idx + w * 4 - 4 + ch] + 2 * src[idx + w * 4 + ch] + src[idx + w * 4 + 4 + ch]
          ) / 16;
          const detail = src[idx + ch] - blur;
          const gated = Math.abs(detail) < 2 ? detail * 0.35 : detail;
          d[idx + ch] = clamp255(src[idx + ch] + gated * gain);
        }
      }
    }
  }

  /* ------------------------------------------------------------------ */
  /* Document detection, auto-crop, deskew, perspective                  */
  /* ------------------------------------------------------------------ */
  function median(values) {
    if (!values.length) return 0;
    const sorted = [...values].sort((a, b) => a - b);
    return sorted[Math.floor(sorted.length / 2)];
  }

  function convexHull(points) {
    if (points.length < 3) return points;
    const pts = [...points].sort((a, b) => a.x - b.x || a.y - b.y);
    const cross = (o, a, b) => (a.x - o.x) * (b.y - o.y) - (a.y - o.y) * (b.x - o.x);
    const lower = [];
    for (const p of pts) {
      while (lower.length >= 2 && cross(lower[lower.length - 2], lower[lower.length - 1], p) <= 0) lower.pop();
      lower.push(p);
    }
    const upper = [];
    for (let i = pts.length - 1; i >= 0; i--) {
      const p = pts[i];
      while (upper.length >= 2 && cross(upper[upper.length - 2], upper[upper.length - 1], p) <= 0) upper.pop();
      upper.push(p);
    }
    lower.pop();
    upper.pop();
    return lower.concat(upper);
  }

  function polygonArea(points) {
    let area = 0;
    for (let i = 0; i < points.length; i++) {
      const a = points[i];
      const b = points[(i + 1) % points.length];
      area += a.x * b.y - b.x * a.y;
    }
    return Math.abs(area / 2);
  }

  /**
   * Detect the document/content region.
   * - A photographed page on a table: foreground (far from the border
   *   colour) covers most of the frame -> quadrilateral from the convex
   *   hull extremes, suitable for perspective correction.
   * - A screenshot: foreground is only the text/controls -> content
   *   bounding box from row/column density, suitable for margin trim.
   * Returns normalized (0..1) corners [TL,TR,BR,BL], bbox and confidence.
   */
  function detectDocument(srcCanvas) {
    const small = resizeToFit(flattenCanvas(srcCanvas), 900, 900);
    const w = small.width;
    const h = small.height;
    const { img } = getPixels(small);
    const d = img.data;

    const borderR = [], borderG = [], borderB = [];
    const step = Math.max(1, Math.floor(Math.min(w, h) / 90));
    for (let x = 0; x < w; x += step) {
      for (const y of [0, 1, h - 2, h - 1]) {
        const i = (clamp(y, 0, h - 1) * w + x) * 4;
        borderR.push(d[i]); borderG.push(d[i + 1]); borderB.push(d[i + 2]);
      }
    }
    for (let y = 0; y < h; y += step) {
      for (const x of [0, 1, w - 2, w - 1]) {
        const i = (y * w + clamp(x, 0, w - 1)) * 4;
        borderR.push(d[i]); borderG.push(d[i + 1]); borderB.push(d[i + 2]);
      }
    }
    const bg = [median(borderR), median(borderG), median(borderB)];
    const deviations = borderR.map((r, i) => Math.hypot(r - bg[0], borderG[i] - bg[1], borderB[i] - bg[2]));
    const bgSpread = median(deviations);
    const threshold = clamp(15 + bgSpread * 2.2, 15, 92);

    const mask = new Uint8Array(w * h);
    const rowCount = new Float64Array(h);
    const colCount = new Float64Array(w);
    let fg = 0;
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const i = (y * w + x) * 4;
        const dist = Math.hypot(d[i] - bg[0], d[i + 1] - bg[1], d[i + 2] - bg[2]);
        if (dist > threshold) {
          mask[y * w + x] = 1;
          rowCount[y]++;
          colCount[x]++;
          fg++;
        }
      }
    }
    const coverage = fg / (w * h);
    if (fg < 40) {
      return {
        kind: 'none', confidence: 0, coverage,
        bbox: { x: 0, y: 0, width: 1, height: 1 },
        corners: [{ x: 0, y: 0 }, { x: 1, y: 0 }, { x: 1, y: 1 }, { x: 0, y: 1 }]
      };
    }

    // Density-based bbox: ignore stray noise rows/columns at the edges.
    const findRange = (counts, size, crossSize) => {
      const minDensity = Math.max(1.5, crossSize * 0.004);
      let start = 0, end = size - 1;
      while (start < size && counts[start] < minDensity) start++;
      while (end > start && counts[end] < minDensity) end--;
      return [start, end];
    };
    const [top, bottom] = findRange(rowCount, h, w);
    const [left, right] = findRange(colCount, w, h);
    const bbox = {
      x: left / w,
      y: top / h,
      width: Math.max(0.01, (right - left + 1) / w),
      height: Math.max(0.01, (bottom - top + 1) / h)
    };

    let corners = [
      { x: bbox.x, y: bbox.y },
      { x: bbox.x + bbox.width, y: bbox.y },
      { x: bbox.x + bbox.width, y: bbox.y + bbox.height },
      { x: bbox.x, y: bbox.y + bbox.height }
    ];
    let kind = 'content';
    let confidence = clamp(0.45 + coverage, 0, 0.82);

    if (coverage > 0.2) {
      const points = [];
      const pStep = Math.max(1, Math.floor(Math.sqrt((w * h) / 26000)));
      for (let y = 0; y < h; y += pStep) {
        for (let x = 0; x < w; x += pStep) {
          if (mask[y * w + x]) points.push({ x: x / w, y: y / h });
        }
      }
      const hull = convexHull(points);
      if (hull.length >= 4) {
        const extreme = (score) => hull.reduce((best, p) => (score(p) > score(best) ? p : best), hull[0]);
        const quad = [
          extreme((p) => -(p.x + p.y)),
          extreme((p) => p.x - p.y),
          extreme((p) => p.x + p.y),
          extreme((p) => -(p.x - p.y))
        ];
        const area = polygonArea(quad);
        const distinct = new Set(quad.map((p) => `${p.x.toFixed(3)},${p.y.toFixed(3)}`)).size;
        if (distinct === 4 && area > 0.14 && area < 0.995) {
          corners = quad;
          kind = 'document';
          confidence = clamp(0.55 + Math.min(0.35, coverage * 0.4) + (bgSpread < 18 ? 0.08 : 0), 0, 0.96);
        }
      }
    }

    return { kind, confidence, coverage, bbox, corners };
  }

  function autoCropMargins(srcCanvas, paddingRatio = 0.012) {
    const detection = detectDocument(srcCanvas);
    const { bbox } = detection;
    if (bbox.width < 0.24 || bbox.height < 0.14) return srcCanvas;
    const padX = paddingRatio;
    const padY = paddingRatio * (srcCanvas.width / Math.max(1, srcCanvas.height));
    const x = clamp(bbox.x - padX, 0, 1);
    const y = clamp(bbox.y - padY, 0, 1);
    const right = clamp(bbox.x + bbox.width + padX, 0, 1);
    const bottom = clamp(bbox.y + bbox.height + padY, 0, 1);
    if (right - x > 0.985 && bottom - y > 0.985) return srcCanvas;
    const sx = Math.round(x * srcCanvas.width);
    const sy = Math.round(y * srcCanvas.height);
    const sw = Math.max(20, Math.round((right - x) * srcCanvas.width));
    const sh = Math.max(20, Math.round((bottom - y) * srcCanvas.height));
    const out = makeCanvas(sw, sh);
    out.getContext('2d').drawImage(srcCanvas, sx, sy, sw, sh, 0, 0, sw, sh);
    return out;
  }

  function otsuThreshold(hist, total) {
    let sum = 0;
    for (let i = 0; i < 256; i++) sum += i * hist[i];
    let sumB = 0, weightB = 0, best = 0, threshold = 160;
    for (let i = 0; i < 256; i++) {
      weightB += hist[i];
      if (!weightB) continue;
      const weightF = total - weightB;
      if (!weightF) break;
      sumB += i * hist[i];
      const meanB = sumB / weightB;
      const meanF = (sum - sumB) / weightF;
      const between = weightB * weightF * (meanB - meanF) * (meanB - meanF);
      if (between > best) {
        best = between;
        threshold = i;
      }
    }
    return threshold;
  }

  /**
   * Estimate the rotation that straightens text lines, by maximising the
   * variance of the horizontal projection profile. Returns degrees to
   * rotate by (canvas convention, positive = clockwise).
   */
  function estimateDeskewAngle(srcCanvas, maxAngle = 9) {
    const small = resizeToFit(flattenCanvas(srcCanvas), 820, 820);
    const w = small.width;
    const h = small.height;
    const { img } = getPixels(small);
    const d = img.data;
    const hist = new Float64Array(256);
    const lums = new Float32Array(w * h);
    for (let p = 0; p < w * h; p++) {
      const i = p * 4;
      const lum = luminance(d[i], d[i + 1], d[i + 2]);
      lums[p] = lum;
      hist[Math.round(clamp(lum, 0, 255))]++;
    }
    const threshold = Math.min(205, otsuThreshold(hist, w * h) + 18);
    const points = [];
    const step = Math.max(1, Math.floor(Math.sqrt((w * h) / 34000)));
    for (let y = 0; y < h; y += step) {
      for (let x = 0; x < w; x += step) {
        if (lums[y * w + x] < threshold) points.push([x - w / 2, y - h / 2]);
      }
    }
    if (points.length < 220) return 0;

    const score = (angleDeg) => {
      const rad = (angleDeg * Math.PI) / 180;
      const sin = Math.sin(rad);
      const cos = Math.cos(rad);
      const bins = new Map();
      for (const [x, y] of points) {
        const projected = Math.round((y * cos - x * sin) / 2);
        bins.set(projected, (bins.get(projected) || 0) + 1);
      }
      let total = 0;
      for (const count of bins.values()) total += count * count;
      return total;
    };

    let bestAngle = 0;
    let bestScore = -1;
    for (let a = -maxAngle; a <= maxAngle; a += 0.5) {
      const s = score(a);
      if (s > bestScore) { bestScore = s; bestAngle = a; }
    }
    for (let a = bestAngle - 0.6; a <= bestAngle + 0.6; a += 0.1) {
      const s = score(a);
      if (s > bestScore) { bestScore = s; bestAngle = a; }
    }
    // Projection peaks at the text-line tilt; rotating by its negative
    // straightens the page.
    return Math.round(-bestAngle * 10) / 10;
  }

  function applyDeskewAngle(srcCanvas, angleDeg) {
    if (!angleDeg || Math.abs(angleDeg) < 0.05) return cloneCanvas(srcCanvas);
    const rad = (angleDeg * Math.PI) / 180;
    const w = srcCanvas.width;
    const h = srcCanvas.height;
    const cos = Math.abs(Math.cos(rad));
    const sin = Math.abs(Math.sin(rad));
    // Expand the canvas: the old version rotated inside the same frame
    // and silently clipped the document corners.
    const outW = Math.ceil(w * cos + h * sin);
    const outH = Math.ceil(w * sin + h * cos);
    const out = makeCanvas(outW, outH);
    const ctx = out.getContext('2d');
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, outW, outH);
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';
    ctx.translate(outW / 2, outH / 2);
    ctx.rotate(rad);
    ctx.drawImage(srcCanvas, -w / 2, -h / 2);
    return out;
  }

  function solveLinearSystem(A, b) {
    const n = b.length;
    for (let i = 0; i < n; i++) {
      let maxRow = i;
      for (let k = i + 1; k < n; k++) {
        if (Math.abs(A[k][i]) > Math.abs(A[maxRow][i])) maxRow = k;
      }
      [A[i], A[maxRow]] = [A[maxRow], A[i]];
      [b[i], b[maxRow]] = [b[maxRow], b[i]];
      const pivot = A[i][i] || 1e-12;
      for (let k = i + 1; k < n; k++) {
        const factor = A[k][i] / pivot;
        b[k] -= factor * b[i];
        for (let j = i; j < n; j++) A[k][j] -= factor * A[i][j];
      }
    }
    const x = new Array(n).fill(0);
    for (let i = n - 1; i >= 0; i--) {
      let sum = b[i];
      for (let j = i + 1; j < n; j++) sum -= A[i][j] * x[j];
      x[i] = sum / (A[i][i] || 1e-12);
    }
    return x;
  }

  function catmullRom(p0, p1, p2, p3, t) {
    const t2 = t * t;
    const t3 = t2 * t;
    return 0.5 * ((2 * p1) + (-p0 + p2) * t + (2 * p0 - 5 * p1 + 4 * p2 - p3) * t2 + (-p0 + 3 * p1 - 3 * p2 + p3) * t3);
  }

  function applyPerspectiveWarp(srcCanvas, corners) {
    const [tl, tr, br, bl] = corners;
    const dist = (a, b) => Math.hypot(a.x - b.x, a.y - b.y);
    const outW = clamp(Math.round((dist(tl, tr) + dist(bl, br)) / 2), 60, 6500);
    const outH = clamp(Math.round((dist(tl, bl) + dist(tr, br)) / 2), 60, 6500);
    const dstPts = [
      { x: 0, y: 0 },
      { x: outW - 1, y: 0 },
      { x: outW - 1, y: outH - 1 },
      { x: 0, y: outH - 1 }
    ];
    const srcPts = [tl, tr, br, bl];
    const A = [];
    const b = [];
    for (let i = 0; i < 4; i++) {
      const dx = dstPts[i].x, dy = dstPts[i].y;
      const sx = srcPts[i].x, sy = srcPts[i].y;
      A.push([dx, dy, 1, 0, 0, 0, -sx * dx, -sx * dy]);
      b.push(sx);
      A.push([0, 0, 0, dx, dy, 1, -sy * dx, -sy * dy]);
      b.push(sy);
    }
    const [h0, h1, h2, h3, h4, h5, h6, h7] = solveLinearSystem(A, b);
    const flat = flattenCanvas(srcCanvas);
    const srcW = flat.width;
    const srcH = flat.height;
    const srcData = getPixels(flat).img.data;
    const out = makeCanvas(outW, outH);
    const outCtx = out.getContext('2d');
    const outImg = outCtx.createImageData(outW, outH);
    const od = outImg.data;
    const sample = (x, y, ch) => {
      const cx = clamp(x, 0, srcW - 1);
      const cy = clamp(y, 0, srcH - 1);
      return srcData[(cy * srcW + cx) * 4 + ch];
    };

    for (let y = 0; y < outH; y++) {
      for (let x = 0; x < outW; x++) {
        const denom = h6 * x + h7 * y + 1;
        const sx = (h0 * x + h1 * y + h2) / denom;
        const sy = (h3 * x + h4 * y + h5) / denom;
        const oIdx = (y * outW + x) * 4;
        if (sx < -1 || sx > srcW || sy < -1 || sy > srcH) {
          od[oIdx] = od[oIdx + 1] = od[oIdx + 2] = 255;
          od[oIdx + 3] = 255;
          continue;
        }
        const x0 = Math.floor(sx);
        const y0 = Math.floor(sy);
        const fx = sx - x0;
        const fy = sy - y0;
        // Bicubic sampling keeps small print readable after the warp;
        // bilinear alone visibly softened it.
        for (let ch = 0; ch < 3; ch++) {
          const rows = [];
          for (let dy = -1; dy <= 2; dy++) {
            rows.push(catmullRom(
              sample(x0 - 1, y0 + dy, ch),
              sample(x0, y0 + dy, ch),
              sample(x0 + 1, y0 + dy, ch),
              sample(x0 + 2, y0 + dy, ch),
              fx
            ));
          }
          od[oIdx + ch] = clamp255(catmullRom(rows[0], rows[1], rows[2], rows[3], fy));
        }
        od[oIdx + 3] = 255;
      }
    }
    outCtx.putImageData(outImg, 0, 0);
    return out;
  }

  /* ------------------------------------------------------------------ */
  /* Export: arbitrary dimensions, quality and target file size          */
  /* ------------------------------------------------------------------ */
  function canvasToBlob(canvas, type, quality) {
    return new Promise((resolve, reject) => {
      canvas.toBlob((blob) => {
        if (blob) resolve(blob);
        else reject(new Error('مرورگر نتوانست تصویر را با این قالب بسازد.'));
      }, type, quality);
    });
  }

  const FORMAT_MIME = {
    png: 'image/png',
    jpg: 'image/jpeg',
    jpeg: 'image/jpeg',
    webp: 'image/webp'
  };

  async function encodeCanvas(srcCanvas, opts = {}) {
    const format = (opts.format || 'png').toLowerCase();
    const mime = FORMAT_MIME[format] || 'image/png';
    const width = Math.max(1, Math.round(opts.width || srcCanvas.width));
    const height = Math.max(1, Math.round(opts.height || srcCanvas.height));
    const needsFlatten = mime !== 'image/png' || opts.background;
    let prepared = srcCanvas;
    if (width !== srcCanvas.width || height !== srcCanvas.height) {
      prepared = resizeCanvas(srcCanvas, width, height, needsFlatten ? (opts.background || '#ffffff') : null);
    } else if (needsFlatten) {
      prepared = flattenCanvas(srcCanvas, opts.background || '#ffffff');
    }
    const quality = mime === 'image/png' ? undefined : clamp(opts.quality !== undefined ? opts.quality : 0.92, 0.05, 1);
    const blob = await canvasToBlob(prepared, mime, quality);
    return { blob, canvas: prepared, width, height, format, quality };
  }

  /**
   * Encode at (or under) a target byte size. Quality is binary-searched
   * first so dimensions survive; only if the lowest acceptable quality is
   * still too large does the image shrink, in small steps. PNG has no
   * quality knob, so it shrinks dimensions and reports honestly if the
   * target cannot be met.
   */
  async function fitCanvasToTarget(srcCanvas, opts = {}) {
    const format = (opts.format || 'jpg').toLowerCase();
    const targetBytes = Math.max(4096, Math.round(opts.targetBytes || 200 * 1024));
    const startW = Math.max(1, Math.round(opts.width || srcCanvas.width));
    const startH = Math.max(1, Math.round(opts.height || srcCanvas.height));
    const maxQuality = clamp(opts.quality !== undefined ? opts.quality : 0.94, 0.1, 1);
    const minQuality = clamp(opts.minQuality !== undefined ? opts.minQuality : 0.34, 0.05, maxQuality);
    const allowResize = opts.allowResize !== false;
    let scale = 1;
    let best = null;

    for (let resizeRound = 0; resizeRound < 14; resizeRound++) {
      const width = Math.max(64, Math.round(startW * scale));
      const height = Math.max(64, Math.round(startH * scale));
      if (format === 'png') {
        const encoded = await encodeCanvas(srcCanvas, { ...opts, format, width, height });
        best = { ...encoded, scale, withinTarget: encoded.blob.size <= targetBytes };
        if (best.withinTarget || !allowResize) return best;
      } else {
        let lo = minQuality;
        let hi = maxQuality;
        let candidate = null;
        for (let attempt = 0; attempt < 9; attempt++) {
          const quality = attempt === 0 ? hi : (lo + hi) / 2;
          const encoded = await encodeCanvas(srcCanvas, { ...opts, format, width, height, quality });
          if (encoded.blob.size <= targetBytes) {
            candidate = { ...encoded, scale, withinTarget: true };
            lo = quality;
            if (quality >= maxQuality - 0.001) break;
          } else {
            hi = quality;
            if (!best || encoded.blob.size < best.blob.size) {
              best = { ...encoded, scale, withinTarget: false };
            }
          }
          if (hi - lo < 0.012) break;
        }
        if (candidate) return candidate;
        if (!allowResize) return best;
      }
      if (Math.max(width, height) <= 360) break;
      scale *= 0.86;
    }
    return best;
  }

  function prepareForOcr(srcCanvas, provider = '') {
    let work = flattenCanvas(srcCanvas);
    const maxDim = provider === 'ocr_space' ? 2600 : 2300;
    const longest = Math.max(work.width, work.height);
    if (longest > maxDim) {
      work = resizeToFit(work, maxDim, maxDim, '#ffffff');
    } else if (work.width < 1250 && work.height < 1800) {
      // Small screenshots starve OCR/vision models; a careful upscale with
      // sharpening reads noticeably better than the raw pixels.
      const scale = Math.min(1.7, 1500 / Math.max(1, work.width));
      if (scale > 1.08) work = resizeCanvas(work, work.width * scale, work.height * scale, '#ffffff');
    }
    if (provider === 'ocr_space') {
      return processDocumentScan(work, { preset: 'crisp_gray', shadowStrength: 55, sharpness: 46, denoise: 14 });
    }
    return processDocumentScan(work, { preset: 'magic_color', shadowStrength: 42, saturation: 2, sharpness: 34, denoise: 10 });
  }

  /* ------------------------------------------------------------------ */
  /* 3x4 photo                                                           */
  /* ------------------------------------------------------------------ */
  function buildPhoto3x4(srcCanvas, mode = 'single') {
    const targetRatio = 3 / 4;
    const srcRatio = srcCanvas.width / srcCanvas.height;
    let sx = 0, sy = 0, sw = srcCanvas.width, sh = srcCanvas.height;
    if (srcRatio > targetRatio) {
      sw = Math.round(srcCanvas.height * targetRatio);
      sx = Math.round((srcCanvas.width - sw) / 2);
    } else {
      sh = Math.round(srcCanvas.width / targetRatio);
      sy = Math.round((srcCanvas.height - sh) / 2);
    }
    const cropped = makeCanvas(sw, sh);
    cropped.getContext('2d').drawImage(srcCanvas, sx, sy, sw, sh, 0, 0, sw, sh);
    const enhanced = processDocumentScan(cropped, {
      preset: 'photo', shadowStrength: 22, saturation: 8, sharpness: 30, denoise: 16
    });

    if (mode === 'single') {
      return resizeCanvas(enhanced, 600, 800, '#ffffff');
    }
    const sheet = makeCanvas(1200, 1800);
    const ctx = sheet.getContext('2d');
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, sheet.width, sheet.height);
    const pw = 354;
    const ph = 472;
    const cols = 3, rows = 2;
    const gapX = 36, gapY = 48;
    const startX = Math.round((sheet.width - (cols * pw + (cols - 1) * gapX)) / 2);
    const startY = Math.round((sheet.height - (rows * ph + (rows - 1) * gapY)) / 2);
    const photo = resizeCanvas(enhanced, pw, ph, '#ffffff');
    for (let r = 0; r < rows; r++) {
      for (let c = 0; c < cols; c++) {
        const dx = startX + c * (pw + gapX);
        const dy = startY + r * (ph + gapY);
        ctx.drawImage(photo, dx, dy);
        ctx.strokeStyle = '#94a3b8';
        ctx.lineWidth = 1.5;
        ctx.strokeRect(dx, dy, pw, ph);
      }
    }
    return sheet;
  }

  /* ------------------------------------------------------------------ */
  /* PDF export with real page sizes and optional multi-page slicing     */
  /* ------------------------------------------------------------------ */
  const PAGE_SIZES_MM = {
    A3: [297, 420],
    A4: [210, 297],
    A5: [148, 210],
    A6: [105, 148],
    Letter: [215.9, 279.4],
    Legal: [215.9, 355.6]
  };

  function exportCanvasToPdfBlob(srcCanvas, options = {}) {
    const opts = typeof options === 'number' ? { quality: options } : options;
    const quality = clamp(opts.quality !== undefined ? opts.quality : 0.9, 0.3, 1);
    const pageName = PAGE_SIZES_MM[opts.pageSize] ? opts.pageSize : 'A4';
    let [pageWmm, pageHmm] = PAGE_SIZES_MM[pageName];
    const orientation = opts.orientation || 'auto';
    const imageLandscape = srcCanvas.width > srcCanvas.height;
    if (orientation === 'landscape' || (orientation === 'auto' && imageLandscape)) {
      [pageWmm, pageHmm] = [pageHmm, pageWmm];
    }
    const marginMm = clamp(opts.marginMm !== undefined ? opts.marginMm : 8, 0, 30);
    const printableWmm = pageWmm - marginMm * 2;
    const printableHmm = pageHmm - marginMm * 2;
    const pageRatio = printableHmm / printableWmm;

    // Slice tall captures across pages instead of shrinking them to a
    // stamp in the middle of one A4 (the old behaviour).
    const slices = [];
    if (opts.multipage && srcCanvas.height / srcCanvas.width > pageRatio * 1.12) {
      const sliceH = Math.floor(srcCanvas.width * pageRatio);
      for (let y = 0; y < srcCanvas.height; y += sliceH) {
        const h = Math.min(sliceH, srcCanvas.height - y);
        const slice = makeCanvas(srcCanvas.width, h);
        const sctx = slice.getContext('2d');
        sctx.fillStyle = '#ffffff';
        sctx.fillRect(0, 0, slice.width, h);
        sctx.drawImage(srcCanvas, 0, y, srcCanvas.width, h, 0, 0, srcCanvas.width, h);
        slices.push(slice);
      }
    } else {
      slices.push(flattenCanvas(srcCanvas));
    }

    const mmToPt = 72 / 25.4;
    const pageW = pageWmm * mmToPt;
    const pageH = pageHmm * mmToPt;
    const margin = marginMm * mmToPt;
    const maxW = pageW - margin * 2;
    const maxH = pageH - margin * 2;

    const enc = new TextEncoder();
    const parts = [];
    const offsets = [];
    let length = 0;
    const pushBytes = (bytes) => { parts.push(bytes); length += bytes.length; };
    const pushStr = (str) => pushBytes(enc.encode(str));
    const beginObject = (id) => { offsets[id] = length; pushStr(`${id} 0 obj\n`); };

    // Object layout: 1 catalog, 2 pages, then per page: page, image, content.
    const pageObjectIds = slices.map((_, i) => 3 + i * 3);
    pushStr('%PDF-1.4\n%\xFF\xFF\xFF\xFF\n');
    beginObject(1);
    pushStr('<< /Type /Catalog /Pages 2 0 R >>\nendobj\n');
    beginObject(2);
    pushStr(`<< /Type /Pages /Kids [${pageObjectIds.map((id) => `${id} 0 R`).join(' ')}] /Count ${slices.length} >>\nendobj\n`);

    slices.forEach((slice, index) => {
      const pageId = pageObjectIds[index];
      const imageId = pageId + 1;
      const contentId = pageId + 2;
      const dataUrl = slice.toDataURL('image/jpeg', quality);
      const binary = atob(dataUrl.split(',')[1]);
      const jpg = new Uint8Array(binary.length);
      for (let i = 0; i < binary.length; i++) jpg[i] = binary.charCodeAt(i);

      const ratio = opts.fit === 'fill'
        ? Math.max(maxW / slice.width, maxH / slice.height)
        : Math.min(maxW / slice.width, maxH / slice.height);
      const drawW = slice.width * ratio;
      const drawH = slice.height * ratio;
      const dx = (pageW - drawW) / 2;
      const dy = (pageH - drawH) / 2;

      beginObject(pageId);
      pushStr(
        `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${pageW.toFixed(2)} ${pageH.toFixed(2)}] ` +
        `/Resources << /XObject << /Im${index} ${imageId} 0 R >> >> /Contents ${contentId} 0 R >>\nendobj\n`
      );
      beginObject(imageId);
      pushStr(
        `<< /Type /XObject /Subtype /Image /Width ${slice.width} /Height ${slice.height} ` +
        `/ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode /Length ${jpg.length} >>\nstream\n`
      );
      pushBytes(jpg);
      pushStr('\nendstream\nendobj\n');
      const content = `q\n${drawW.toFixed(2)} 0 0 ${drawH.toFixed(2)} ${dx.toFixed(2)} ${dy.toFixed(2)} cm\n/Im${index} Do\nQ\n`;
      beginObject(contentId);
      pushStr(`<< /Length ${content.length} >>\nstream\n${content}endstream\nendobj\n`);
    });

    const objectCount = 2 + slices.length * 3;
    const xrefPos = length;
    pushStr(`xref\n0 ${objectCount + 1}\n0000000000 65535 f \n`);
    for (let id = 1; id <= objectCount; id++) {
      pushStr(`${String(offsets[id] || 0).padStart(10, '0')} 00000 n \n`);
    }
    pushStr(`trailer\n<< /Size ${objectCount + 1} /Root 1 0 R >>\nstartxref\n${xrefPos}\n%%EOF`);
    return new Blob(parts, { type: 'application/pdf' });
  }

  global.ScannerEngine = {
    extractTransparentStamp,
    detectDocument,
    autoCropMargins,
    estimateDeskewAngle,
    applyDeskewAngle,
    applyPerspectiveWarp,
    processDocumentScan,
    prepareForOcr,
    buildPhoto3x4,
    exportCanvasToPdfBlob,
    resizeCanvas,
    resizeToFit,
    flattenCanvas,
    cloneCanvas,
    encodeCanvas,
    fitCanvasToTarget,
    canvasToBlob,
    PAGE_SIZES_MM,
    PRESET_DEFAULTS
  };
})(typeof self !== 'undefined' ? self : window);
