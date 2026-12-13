/**
 * PishkhanSnap Pro — Full Canvas Image Editor, Toggleable Stamp Layers,
 * Offline CamScanner Studio, 3x4 Photo Maker, Direct PDF & Special Print Studio
 */
document.addEventListener('DOMContentLoaded', async () => {
  const canvas = document.getElementById('editor-canvas');
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  const overlayCanvas = document.getElementById('overlay-canvas');
  const octx = overlayCanvas.getContext('2d');
  const emptyHint = document.getElementById('empty-hint');
  const dimInfo = document.getElementById('canvas-dims');
  const modeBadge = document.getElementById('capture-mode-badge');
  const dynListEl = document.getElementById('dynamic-fields-list');
  const dynEmptyEl = document.getElementById('dynamic-empty-hint');

  let currentTool = 'select';
  let stepCounter = 1;
  let pendingCrop = null;
  let isDrawing = false;
  let startX = 0, startY = 0;
  let snapshotBeforeDrag = null;
  let history = [];
  let historyIndex = -1;
  let currentRecordId = null;
  let dynamicFields = [];
  let customStampImg = null;
  // Draggable stamp state: one normalised centre (0..1 of image width/height)
  // per stamp id. Positions are assigned from the preset control when a stamp
  // first appears, then dragging overrides them. The overlay stays
  // non-destructive, so every composite path (export/print/archive/clipboard)
  // picks the dragged position up automatically.
  const stampPositions = {};
  let renderedStampBounds = [];
  let hoveredStampId = null;
  let draggedStamp = null;
  let resizingStamp = null;
  let currentMeta = {
    pageUrl: '',
    pageTitle: '',
    mode: 'upload',
    domText: '',
    domFields: []
  };
  let settings = await PishkhanDB.getSettings();

  const ocrSelect = document.getElementById('ocr-provider-quick');
  ocrSelect.value = settings.ocrProvider || 'dom_offline';

  function updateOcrProviderConfigNote() {
    const note = document.getElementById('ocr-provider-config-note');
    if (!note || typeof OcrEngine === 'undefined') return;
    const provider = ocrSelect.value;
    const preset = OcrEngine.AI_PRESETS[provider] || {};
    const providerSettings = OcrEngine.resolveProviderSettings(settings, provider);
    if (provider === 'dom_offline') {
      note.textContent = 'آفلاین فوری بدون کلید و مدل اجرا می‌شود.';
      return;
    }
    const model = providerSettings.model || preset.model || 'مدل پیش‌فرض';
    const endpointKind = providerSettings.endpoint ? 'آدرس اختصاصی همین سرویس' : 'آدرس پیش‌فرض سرویس';
    const keyKind = providerSettings.apiKey
      ? 'کلید اختصاصی همین سرویس ثبت شده است'
      : preset.requiresKey
        ? 'کلید اختصاصی این سرویس هنوز ثبت نشده است'
        : 'کلید لازم نیست';
    note.textContent = `تنظیمات اختصاصی همین سرویس اعمال می‌شود: مدل ${model}، ${endpointKind}، ${keyKind}.`;
  }

  ocrSelect.addEventListener('change', async () => {
    settings = await PishkhanDB.getSettings();
    updateOcrProviderConfigNote();
  });
  updateOcrProviderConfigNote();
  document.getElementById('meta-date').value = JalaliUtil.formatJalaliDate(new Date(), false);

  function showToast(msg, type = '', durationMs = 3500) {
    const existing = document.querySelector('.toast');
    if (existing) existing.remove();
    const t = document.createElement('div');
    t.className = `toast ${type}`;
    t.textContent = msg;
    document.body.appendChild(t);
    setTimeout(() => t.remove(), durationMs);
  }

  // ==================== CUSTOM SCANNED STAMP LOADING ====================
  const customStampPreview = document.getElementById('custom-stamp-preview');
  const customStampPreviewWrap = document.getElementById('custom-stamp-preview-wrap');
  const btnClearStamp = document.getElementById('btn-clear-stamp');

  function loadCustomStampFromDataUrl(dataUrl) {
    if (!dataUrl) {
      customStampImg = null;
      customStampPreviewWrap.hidden = true;
      btnClearStamp.hidden = true;
      return;
    }
    const img = new Image();
    img.onload = () => {
      customStampImg = img;
      customStampPreview.src = dataUrl;
      customStampPreviewWrap.hidden = false;
      btnClearStamp.hidden = false;
      renderOverlayLayers();
    };
    img.src = dataUrl;
  }

  if (settings.customStampDataUrl) {
    loadCustomStampFromDataUrl(settings.customStampDataUrl);
  }

  document.getElementById('file-custom-stamp').addEventListener('change', (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    const reader = new FileReader();
    reader.onload = () => {
      const rawImg = new Image();
      rawImg.onload = async () => {
        const transparentPng = ScannerEngine.extractTransparentStamp(rawImg, 205);
        settings = await PishkhanDB.saveSettings({ customStampDataUrl: transparentPng });
        loadCustomStampFromDataUrl(transparentPng);
        document.getElementById('chk-stamp-custom').checked = true;
        showToast('پس‌زمینه مهر اسکن‌شده حذف و به‌صورت دائمی ذخیره شد.', 'success');
      };
      rawImg.src = reader.result;
    };
    reader.readAsDataURL(file);
    e.target.value = '';
  });

  btnClearStamp.addEventListener('click', async () => {
    settings = await PishkhanDB.saveSettings({ customStampDataUrl: '' });
    document.getElementById('chk-stamp-custom').checked = false;
    loadCustomStampFromDataUrl('');
    renderOverlayLayers();
    showToast('مهر اسکن‌شده حذف شد.', 'success');
  });

  // ==================== NON-DESTRUCTIVE TOGGLEABLE STAMP & WATERMARK LAYERS ====================
  function syncOverlaySize() {
    overlayCanvas.width = canvas.width;
    overlayCanvas.height = canvas.height;
    renderOverlayLayers();
  }

  function stampDesignFor(id) {
    const designs = settings.stampDesigns || PishkhanDB.defaultStampDesigns();
    return designs[id] || PishkhanDB.defaultStampDesigns()[id];
  }

  // Preset Persian stamp fonts, resolved from fonts installed on the
  // user's PC by family name (nothing is bundled or fetched). Every stack
  // ends in Tahoma/Vazirmatn so text still renders when the named font is
  // not installed.
  const STAMP_FONT_STACKS = {
    default: 'Tahoma, Vazirmatn, sans-serif',
    titr: '"B Titr", Titr, "B Nazanin", Nazanin, Tahoma, Vazirmatn, sans-serif',
    zar: '"B Zar", Zar, "B Nazanin", Nazanin, Tahoma, Vazirmatn, sans-serif',
    nazanin: '"B Nazanin", Nazanin, Tahoma, Vazirmatn, sans-serif',
    nastaliq: 'IranNastaliq, "Iran Nastaliq", "B Nastaliq", Nastaliq, "B Nazanin", Tahoma, Vazirmatn, sans-serif',
    koodak: '"B Koodak", Koodak, "B Koodak Bold", Tahoma, Vazirmatn, sans-serif'
  };
  const STAMP_FONT_CANDIDATES = {
    titr: ['B Titr', 'Titr'],
    zar: ['B Zar', 'Zar'],
    nazanin: ['B Nazanin', 'Nazanin'],
    nastaliq: ['IranNastaliq', 'Iran Nastaliq', 'B Nastaliq', 'Nastaliq'],
    koodak: ['B Koodak', 'Koodak', 'B Koodak Bold']
  };

  function stampFontStack(fontId) {
    return STAMP_FONT_STACKS[fontId] || STAMP_FONT_STACKS.default;
  }

  function stampCanvasFont(line, fontSize) {
    const weight = line.font === 'nastaliq' ? '400' : line.main ? 'bold' : '600';
    return `${weight} ${fontSize}px ${stampFontStack(line.font)}`;
  }

  // Best-effort local-font detection by measuring a Persian sample: if the
  // candidate family is missing, the width collapses to the monospace
  // fallback width. Used only to annotate the picker, never to block a
  // choice (the stack falls back gracefully either way).
  function stampFontInstalled(fontId) {
    const candidates = STAMP_FONT_CANDIDATES[fontId];
    if (!candidates) return true;
    try {
      const sample = 'دفتر پیشخوان خدمات دولت ۱۲۳۴';
      octx.save();
      octx.font = '32px monospace';
      const fallbackWidth = octx.measureText(sample).width;
      const installed = candidates.some((family) => {
        octx.font = `32px "${family}", monospace`;
        return Math.abs(octx.measureText(sample).width - fallbackWidth) > 0.5;
      });
      octx.restore();
      return installed;
    } catch (_) {
      return true;
    }
  }

  // Each stamp (including the uploaded image stamp) has its own persisted
  // size; the old global size only seeds the initial values (db.js).
  function stampScaleFor(id) {
    const scales = settings.stampScales || PishkhanDB.defaultStampScales(settings.stampScale);
    const value = Number(scales[id]);
    return Number.isFinite(value) ? Math.min(1.8, Math.max(0.5, value)) : 1;
  }

  let stampScaleSaveTimer = null;
  function persistStampScales() {
    clearTimeout(stampScaleSaveTimer);
    stampScaleSaveTimer = setTimeout(async () => {
      settings = await PishkhanDB.saveSettings({ stampScales: settings.stampScales });
    }, 250);
  }

  function setStampScale(id, scale, persist = true) {
    if (!settings.stampScales) {
      settings.stampScales = PishkhanDB.defaultStampScales(settings.stampScale);
    }
    settings.stampScales[id] = Math.min(1.8, Math.max(0.5, Number(scale) || 1));
    const input = document.getElementById(`stamp-scale-${id}`);
    if (input) input.value = Math.round(settings.stampScales[id] * 100);
    const val = document.getElementById(`stamp-scale-${id}-val`);
    if (val) val.textContent = `${JalaliUtil.toPersianDigits(Math.round(settings.stampScales[id] * 100))}٪`;
    if (persist) persistStampScales();
  }

  function resolvedStampLines(id, design) {
    const autoMain = {
      office: settings.officeName || 'دفتر پیشخوان دولت',
      copy: 'کپی برابر اصل است',
      paid: 'پرداخت شد ✓',
      secret: 'محرمانه'
    }[id];
    const styles = design.lineStyles || [];
    const styleFor = (slot) => ({
      font: styles[slot]?.font || 'default',
      size: Number(styles[slot]?.size) || (slot === 0 ? 100 : 85)
    });
    const lines = [
      { slot: 0, text: design.line1 || autoMain, main: true, ...styleFor(0) },
      { slot: 1, text: design.line2, main: false, ...styleFor(1) },
      {
        slot: 2,
        text: design.line3 || (id === 'office' && settings.officeCode
          ? `کد ${JalaliUtil.toPersianDigits(settings.officeCode)}`
          : ''),
        main: false,
        ...styleFor(2)
      }
    ];
    if (design.showDate) {
      lines.push({
        slot: 3,
        text: id === 'copy' || id === 'secret'
          ? JalaliUtil.formatJalaliDate(new Date(), true)
          : JalaliUtil.formatJalaliDateTime(new Date(), true),
        main: false,
        date: true,
        // The automatic date follows the middle line's font at a smaller
        // size, so it sits naturally in the centre of a circular stamp.
        font: styleFor(1).font,
        size: Math.round(styleFor(1).size * 0.8)
      });
    }
    return lines;
  }

  /**
   * Geometry for a designed stamp (v1.4.5 proportional model).
   *
   * The footprint comes from the canvas width and the stamp's own scale
   * factor only, and the base type size is a fixed fraction of that
   * footprint (StampLayout.stampFootprint), so resizing a stamp scales
   * every line's font in exact proportion; the per-line size percent is
   * a multiplier on the base, never an absolute pixel size. Long text
   * shrinks by a scale-invariant fit factor instead of inflating the
   * stamp.
   *
   * Circle layout follows the classic scanned office stamp: line 1 on
   * the top arc inside the ring band, line 3 on the bottom arc, and the
   * middle content enclosed by an inner circle in the centre. A stamp
   * whose only text is the main line (محرمانه / پرداخت شد / کپی برابر
   * اصل است, plus the optional automatic date) centres its text and
   * auto-fits it to the stamp instead of leaving a lone word on the top
   * arc of an empty circle.
   */
  function measureDesignedStamp(id, design, scaleFactor) {
    const present = resolvedStampLines(id, design).filter(
      (line) => line.text && line.text.trim()
    );
    const footprint = StampLayout.stampFootprint(
      design.shape,
      design.aspect,
      scaleFactor,
      overlayCanvas.width
    );
    const { width, height, baseFontSize } = footprint;
    const singleLine = StampLayout.isSingleLineStamp(present);
    const lineHeightFactor = (line) => (line.font === 'nastaliq' ? 1.65 : 1.32);
    const maxArcSpan = 2.6;

    const buildLines = (fit) =>
      present.map((line) => {
        const fontSize = baseFontSize * (line.size / 100) * fit;
        octx.save();
        octx.font = stampCanvasFont(line, fontSize);
        const textWidth = octx.measureText(line.text).width;
        const words = StampLayout.splitArcWords(line.text).map((word) => ({
          text: word,
          width: octx.measureText(word).width
        }));
        octx.restore();
        const wordGap = fontSize * 0.32;
        const arcWidth =
          words.reduce((sum, w) => sum + w.width, 0) +
          wordGap * Math.max(0, words.length - 1);
        return {
          ...line,
          fontSize,
          width: textWidth,
          words,
          wordGap,
          arcWidth,
          height: fontSize * lineHeightFactor(line)
        };
      });

    // Rescale one measured line to a new font size (widths scale linearly).
    const rescaleLine = (line, fontSize) => {
      const factor = fontSize / line.fontSize;
      line.fontSize = fontSize;
      line.width *= factor;
      line.height *= factor;
      line.wordGap *= factor;
      line.arcWidth *= factor;
      line.words.forEach((word) => { word.width *= factor; });
    };

    let lines = buildLines(1);
    let arcRadius = 0;
    let innerRadius = 0;

    if (singleLine) {
      const main = lines.find((line) => line.slot === 0);
      const date = lines.find((line) => line.slot === 3);
      const grown = StampLayout.singleLineFontSize({
        shape: design.shape,
        width,
        height,
        textWidth: main.width,
        fontSize: main.fontSize,
        sizePercent: main.size,
        hasDate: Boolean(date)
      });
      rescaleLine(main, grown);
      if (date) {
        // Date sits centred under the main text, proportionally smaller
        // and never wider than the stamp allows.
        const dateFont = Math.min(
          grown * 0.45,
          (date.fontSize * (width * 0.8)) / Math.max(1, date.width)
        );
        rescaleLine(date, dateFont);
      }
      if (design.shape === 'circle') {
        innerRadius = StampLayout.singleLineInnerRadius({
          diameter: width,
          stackWidth: Math.max(main.width, date ? date.width : 0),
          stackHeight: main.height + (date ? date.height : 0),
          baseFontSize
        });
      }
    } else if (design.shape === 'circle') {
      const geometry = StampLayout.circleStampGeometry({
        diameter: width,
        baseFontSize,
        centreWidth: 0,
        centreHeight: 0
      });
      arcRadius = geometry.arcRadius;
      const centreDims = (list) => {
        const centre = list.filter((line) => line.slot === 1 || line.slot === 3);
        return {
          centreWidth: Math.max(0, ...centre.map((line) => line.width)),
          centreHeight: centre.reduce((sum, line) => sum + line.height, 0)
        };
      };
      let fit = 1;
      lines
        .filter((line) => line.slot === 0 || line.slot === 2)
        .forEach((line) => {
          fit = Math.min(fit, (maxArcSpan * arcRadius) / Math.max(1, line.arcWidth));
        });
      fit = Math.min(
        fit,
        StampLayout.centreFitScale({
          innerRadiusMax: geometry.innerRadiusMax,
          ...centreDims(lines)
        })
      );
      fit = Math.max(0.3, Math.min(1, fit));
      if (fit < 1) lines = buildLines(fit);
      innerRadius = StampLayout.circleStampGeometry({
        diameter: width,
        baseFontSize,
        ...centreDims(lines)
      }).innerRadius;
    } else {
      const totalTextH = lines.reduce((sum, line) => sum + line.height, 0);
      const maxTextW = Math.max(...lines.map((line) => line.width), 1);
      const fit = Math.max(
        0.3,
        Math.min(1, (width * 0.86) / maxTextW, (height * 0.86) / Math.max(1, totalTextH))
      );
      if (fit < 1) lines = buildLines(fit);
    }

    return {
      lines,
      width,
      height,
      singleLine,
      arcRadius,
      innerRadius,
      angle: (design.rotation * Math.PI) / 180
    };
  }

  function drawArcStampLine(context, line, radius, side) {
    const layout = StampLayout.arcTextLayout(line.words, radius, side, {
      gap: line.wordGap,
      maxSpan: 2.6
    });
    context.save();
    context.font = stampCanvasFont(line, line.fontSize * layout.fontScale);
    context.textAlign = 'center';
    context.textBaseline = 'middle';
    try { context.direction = 'rtl'; } catch (_) { /* older canvas */ }
    layout.placements.forEach((place) => {
      context.save();
      context.translate(place.x, place.y);
      context.rotate(place.rotation);
      context.fillText(place.text, 0, 0);
      context.restore();
    });
    context.restore();
  }

  function drawDesignedStamp(context, cx, cy, item, scaleFactor) {
    const { design, lines, width, height } = item;
    context.save();
    context.translate(cx, cy);
    context.rotate(item.angle);

    // Border weights are fractions of the stamp's own size so the whole
    // stamp — frame included — scales proportionally when resized.
    const unit = Math.min(width, height);
    const traceShape = (inset) => {
      context.beginPath();
      if (design.shape === 'circle') {
        context.arc(0, 0, Math.max(1, width / 2 - inset), 0, Math.PI * 2);
      } else {
        const radius = Math.min(unit * 0.09, Math.max(0, unit / 2 - inset));
        context.roundRect(
          -width / 2 + inset,
          -height / 2 + inset,
          width - inset * 2,
          height - inset * 2,
          radius
        );
      }
    };

    traceShape(0);
    context.fillStyle = 'rgba(255,255,255,0.82)';
    context.fill();
    context.strokeStyle = design.color;
    context.lineWidth = Math.max(1.5, unit * 0.014);
    context.stroke();
    if (design.doubleBorder) {
      traceShape(unit * 0.028);
      context.lineWidth = Math.max(1, unit * 0.007);
      context.stroke();
    }

    context.fillStyle = design.color;
    context.textAlign = 'center';
    context.textBaseline = 'middle';
    try { context.direction = 'rtl'; } catch (_) { /* older canvas */ }

    const drawCentredStack = (stack) => {
      const totalH = stack.reduce((sum, line) => sum + line.height, 0);
      let cursorY = -totalH / 2;
      stack.forEach((line) => {
        context.font = stampCanvasFont(line, line.fontSize);
        context.fillText(line.text, 0, cursorY + line.height / 2);
        cursorY += line.height;
      });
      return totalH;
    };

    if (design.shape === 'circle') {
      if (item.singleLine) {
        // Lone main line (+ automatic date): centred and auto-fitted,
        // ringed by the inner circle like the scanned sample.
        if (design.divider && item.innerRadius > 0) {
          context.save();
          context.strokeStyle = design.color;
          context.lineWidth = Math.max(1, unit * 0.008);
          context.beginPath();
          context.arc(0, 0, item.innerRadius, 0, Math.PI * 2);
          context.stroke();
          context.restore();
        }
        drawCentredStack(lines);
        context.restore();
        return;
      }
      const top = lines.find((line) => line.slot === 0);
      const bottom = lines.find((line) => line.slot === 2);
      const centreLines = lines.filter((line) => line.slot === 1 || line.slot === 3);
      if (top) drawArcStampLine(context, top, item.arcRadius, 'top');
      if (bottom) drawArcStampLine(context, bottom, item.arcRadius, 'bottom');
      if (design.divider && item.innerRadius > 0) {
        // The divider in circular mode is an inner circle in the centre
        // around the middle content, like a real scanned office stamp —
        // not straight lines across the ring.
        context.save();
        context.strokeStyle = design.color;
        context.lineWidth = Math.max(1, unit * 0.008);
        context.beginPath();
        context.arc(0, 0, item.innerRadius, 0, Math.PI * 2);
        context.stroke();
        context.restore();
      }
      drawCentredStack(centreLines);
      context.restore();
      return;
    }

    const totalTextH = lines.reduce((sum, line) => sum + line.height, 0);
    let cursorY = -totalTextH / 2;
    lines.forEach((line, i) => {
      context.font = stampCanvasFont(line, line.fontSize);
      context.fillText(line.text, 0, cursorY + line.height / 2);
      cursorY += line.height;
      const isDividerSpot = i === 0 || i === lines.length - 2;
      if (design.divider && lines.length > 1 && i < lines.length - 1 && isDividerSpot) {
        const dividerW = width * 0.55;
        context.save();
        context.strokeStyle = design.color;
        context.lineWidth = Math.max(1, unit * 0.008);
        context.beginPath();
        context.moveTo(-dividerW / 2, cursorY);
        context.lineTo(dividerW / 2, cursorY);
        context.stroke();
        context.restore();
      }
    });
    context.restore();
  }

  function getActiveStampItems() {
    const w = overlayCanvas.width;
    const items = [];
    if (document.getElementById('chk-stamp-custom').checked && customStampImg) {
      const scaleFactor = stampScaleFor('custom');
      const width = Math.max(90, Math.round(w * 0.17 * scaleFactor));
      items.push({
        id: 'custom',
        kind: 'image',
        img: customStampImg,
        scaleFactor,
        width,
        height: Math.round(width * (customStampImg.height / customStampImg.width)),
        angle: -0.06
      });
    }
    ['office', 'copy', 'paid', 'secret'].forEach((id) => {
      if (!document.getElementById(`chk-stamp-${id}`).checked) return;
      const design = stampDesignFor(id);
      const scaleFactor = stampScaleFor(id);
      items.push({
        id,
        kind: 'designed',
        design,
        scaleFactor,
        ...measureDesignedStamp(id, design, scaleFactor)
      });
    });
    return items;
  }

  function renderOverlayLayers(options = {}) {
    const includeSelection = options.includeSelection !== false;
    renderedStampBounds = [];
    if (!overlayCanvas.width || !overlayCanvas.height) return;
    octx.clearRect(0, 0, overlayCanvas.width, overlayCanvas.height);

    const w = overlayCanvas.width;
    const h = overlayCanvas.height;
    const opacity = Number(document.getElementById('stamp-opacity').value) / 100;
    const pos = document.getElementById('stamp-position').value;

    // 1. Diagonal Anti-Misuse Security Watermark (if enabled). This is a
    // tiled pattern across the whole page, not a single placed stamp, so it
    // is intentionally not draggable.
    if (document.getElementById('chk-security-wm').checked) {
      const wmText =
        (document.getElementById('security-wm-text').value.trim() || 'صرفاً جهت ارائه به سازمان مربوطه') +
        ' — ' +
        JalaliUtil.formatJalaliDate(new Date(), true);
      octx.save();
      octx.globalAlpha = 0.22;
      octx.fillStyle = '#0f4c81';
      const wmSize = Math.max(18, Math.round(w * 0.028));
      octx.font = `bold ${wmSize}px Tahoma, Vazirmatn, sans-serif`;
      octx.textAlign = 'center';
      octx.translate(w / 2, h / 2);
      octx.rotate(-Math.PI / 6);
      const stepY = wmSize * 4.5;
      for (let y = -h; y <= h; y += stepY) {
        octx.fillText(wmText, 0, y);
      }
      octx.restore();
    }

    // 2. Active stamps. Each stamp keeps its own centre: first appearance
    // takes the next preset stack slot; after that only dragging (or changing
    // the preset control, which resets all centres) moves it.
    const activeItems = getActiveStampItems();
    if (activeItems.length === 0) return;

    const preset = StampLayout.presetCenters(activeItems, w, h, pos, 1);
    activeItems.forEach((item, index) => {
      if (!stampPositions[item.id]) stampPositions[item.id] = preset[index];
    });

    octx.save();
    octx.globalAlpha = opacity;
    activeItems.forEach((item) => {
      const center = stampPositions[item.id];
      const cx = center.x * w;
      const cy = center.y * h;
      if (item.kind === 'image') {
        octx.save();
        octx.translate(cx, cy);
        octx.rotate(item.angle);
        octx.drawImage(item.img, -item.width / 2, -item.height / 2, item.width, item.height);
        octx.restore();
      } else {
        drawDesignedStamp(octx, cx, cy, item, item.scaleFactor);
      }
      renderedStampBounds.push({
        id: item.id,
        shape: item.design?.shape || 'rectangle',
        cx,
        cy,
        width: item.width,
        height: item.height,
        angle: item.angle
      });
    });
    octx.restore();

    // Hover/drag affordance only: a dashed outline around the stamp under
    // the pointer. getCompositeCanvas re-renders without it, so the outline
    // can never leak into an export, print, archive save or clipboard copy.
    const selectedId = draggedStamp?.id || resizingStamp?.id || hoveredStampId;
    if (includeSelection && selectedId && currentTool === 'select') {
      const b = renderedStampBounds.find((bound) => bound.id === selectedId);
      if (b) {
        octx.save();
        octx.translate(b.cx, b.cy);
        octx.rotate(b.angle);
        octx.strokeStyle = '#0284c7';
        octx.lineWidth = Math.max(1.5, w / 900);
        octx.setLineDash([8, 5]);
        octx.strokeRect(-b.width / 2 - 5, -b.height / 2 - 5, b.width + 10, b.height + 10);
        // Corner resize handle (bottom-right): drag to scale this stamp
        // alone. Preview-only, like the dashed outline.
        const handle = Math.max(10, w / 110);
        octx.setLineDash([]);
        octx.fillStyle = '#0284c7';
        octx.strokeStyle = '#ffffff';
        octx.lineWidth = Math.max(1.5, w / 900);
        octx.beginPath();
        octx.rect(b.width / 2 + 5 - handle / 2, b.height / 2 + 5 - handle / 2, handle, handle);
        octx.fill();
        octx.stroke();
        octx.restore();
      }
    }
  }

  /**
   * Returns a single flattened canvas merging base edits + active toggleable stamps/watermarks.
   */
  function getCompositeCanvas() {
    if (overlayCanvas.width !== canvas.width || overlayCanvas.height !== canvas.height) {
      overlayCanvas.width = canvas.width;
      overlayCanvas.height = canvas.height;
    }
    // Composite from a selection-free render, then restore the preview.
    renderOverlayLayers({ includeSelection: false });
    const comp = document.createElement('canvas');
    comp.width = canvas.width;
    comp.height = canvas.height;
    const cctx = comp.getContext('2d');
    cctx.drawImage(canvas, 0, 0);
    cctx.drawImage(overlayCanvas, 0, 0);
    renderOverlayLayers();
    return comp;
  }

  [
    'chk-stamp-custom',
    'chk-stamp-office',
    'chk-stamp-copy',
    'chk-stamp-paid',
    'chk-stamp-secret',
    'chk-security-wm',
    'stamp-position',
    'stamp-opacity',
    'security-wm-text'
  ].forEach((id) => {
    const el = document.getElementById(id);
    if (!el) return;
    el.addEventListener('change', () => {
      if (id === 'chk-stamp-custom' && el.checked && !customStampImg) {
        el.checked = false;
        showToast('ابتدا تصویر مهر اسکن‌شده دفتر را آپلود کنید.', 'warning');
        return;
      }
      if (id === 'stamp-position') {
        // Choosing a preset is the explicit "put them back" action: forget
        // dragged centres so every active stamp re-stacks at the preset.
        Object.keys(stampPositions).forEach((key) => delete stampPositions[key]);
        hoveredStampId = null;
      }
      if (id.startsWith('chk-stamp-') && !el.checked) {
        const stampId = id.replace('chk-stamp-', '');
        if (hoveredStampId === stampId) hoveredStampId = null;
      }
      renderOverlayLayers();
    });
    if (el.type === 'range' || el.type === 'text') {
      el.addEventListener('input', renderOverlayLayers);
    }
  });

  // Per-stamp size sliders: each stamp scales independently and its size
  // persists. The corner handle on the canvas drives the same value.
  document.querySelectorAll('.stamp-scale-input').forEach((input) => {
    const id = input.dataset.stampId;
    input.value = Math.round(stampScaleFor(id) * 100);
    const val = document.getElementById(`stamp-scale-${id}-val`);
    if (val) val.textContent = `${JalaliUtil.toPersianDigits(input.value)}٪`;
    input.addEventListener('input', () => {
      setStampScale(id, Number(input.value) / 100);
      renderOverlayLayers();
    });
  });

  // ==================== STAMP DESIGNER ====================
  // Per-stamp design (shape/colour/text/layout) persisted in settings.
  // Editing a design auto-enables that stamp so the preview is visible;
  // the designed stamp is the same overlay object that dragging moves and
  // compositing exports.
  const stampDesignEls = {
    target: document.getElementById('stamp-design-target'),
    shape: document.getElementById('stamp-shape'),
    color: document.getElementById('stamp-color'),
    line1: document.getElementById('stamp-line1'),
    line2: document.getElementById('stamp-line2'),
    line3: document.getElementById('stamp-line3'),
    showDate: document.getElementById('stamp-show-date'),
    divider: document.getElementById('stamp-divider'),
    doubleBorder: document.getElementById('stamp-double-border'),
    aspect: document.getElementById('stamp-aspect'),
    aspectVal: document.getElementById('stamp-aspect-val'),
    rotation: document.getElementById('stamp-rotation'),
    rotationVal: document.getElementById('stamp-rotation-val'),
    lineFonts: [1, 2, 3].map((n) => document.getElementById(`stamp-line${n}-font`)),
    lineSizes: [1, 2, 3].map((n) => document.getElementById(`stamp-line${n}-size`)),
    lineSizeVals: [1, 2, 3].map((n) => document.getElementById(`stamp-line${n}-size-val`)),
    lineInputs: [1, 2, 3].map((n) => document.getElementById(`stamp-line${n}`))
  };
  let stampDesignSaveTimer = null;

  // Mark preset fonts that are not installed on this PC; choosing one is
  // still allowed and simply falls back until the font is installed.
  stampDesignEls.lineFonts.forEach((select) => {
    Array.from(select.options).forEach((option) => {
      if (option.value !== 'default' && !stampFontInstalled(option.value)) {
        option.textContent = `${option.textContent} (نصب نیست)`;
      }
    });
  });

  function syncStampDesigner() {
    const id = stampDesignEls.target.value;
    const design = stampDesignFor(id);
    stampDesignEls.shape.value = design.shape;
    stampDesignEls.color.value = design.color;
    stampDesignEls.line1.value = design.line1;
    stampDesignEls.line2.value = design.line2;
    stampDesignEls.line3.value = design.line3;
    (design.lineStyles || []).forEach((style, i) => {
      stampDesignEls.lineFonts[i].value = style.font;
      stampDesignEls.lineSizes[i].value = Math.round(style.size);
      stampDesignEls.lineSizeVals[i].textContent =
        `${JalaliUtil.toPersianDigits(Math.round(style.size))}٪`;
      stampDesignEls.lineInputs[i].style.fontFamily = stampFontStack(style.font);
    });
    stampDesignEls.showDate.checked = design.showDate;
    stampDesignEls.divider.checked = design.divider;
    stampDesignEls.doubleBorder.checked = design.doubleBorder;
    stampDesignEls.aspect.value = Math.round(design.aspect * 100);
    stampDesignEls.rotation.value = Math.round(design.rotation);
    stampDesignEls.aspect.disabled = design.shape !== 'rectangle';
    stampDesignEls.aspectVal.textContent = JalaliUtil.toPersianDigits((design.aspect).toFixed(2));
    stampDesignEls.rotationVal.textContent = `${JalaliUtil.toPersianDigits(Math.round(design.rotation))}°`;
    const autoPlaceholders = {
      office: settings.officeName || 'دفتر پیشخوان دولت',
      copy: 'کپی برابر اصل است',
      paid: 'پرداخت شد ✓',
      secret: 'محرمانه'
    };
    stampDesignEls.line1.placeholder = `خط اول (خالی = ${autoPlaceholders[id]})`;
    stampDesignEls.line3.placeholder = id === 'office' && settings.officeCode
      ? `خط سوم (خالی = کد ${JalaliUtil.toPersianDigits(settings.officeCode)})`
      : 'خط سوم (اختیاری)';
  }

  function persistStampDesigns() {
    clearTimeout(stampDesignSaveTimer);
    stampDesignSaveTimer = setTimeout(async () => {
      settings = await PishkhanDB.saveSettings({ stampDesigns: settings.stampDesigns });
    }, 250);
  }

  function updateStampDesignFromControls() {
    const id = stampDesignEls.target.value;
    if (!settings.stampDesigns) settings.stampDesigns = PishkhanDB.defaultStampDesigns();
    settings.stampDesigns[id] = {
      shape: stampDesignEls.shape.value,
      color: stampDesignEls.color.value,
      line1: stampDesignEls.line1.value,
      line2: stampDesignEls.line2.value,
      line3: stampDesignEls.line3.value,
      lineStyles: stampDesignEls.lineFonts.map((select, i) => ({
        font: select.value,
        size: Number(stampDesignEls.lineSizes[i].value)
      })),
      showDate: stampDesignEls.showDate.checked,
      divider: stampDesignEls.divider.checked,
      doubleBorder: stampDesignEls.doubleBorder.checked,
      aspect: Number(stampDesignEls.aspect.value) / 100,
      rotation: Number(stampDesignEls.rotation.value)
    };
    document.getElementById(`chk-stamp-${id}`).checked = true;
    stampDesignEls.aspect.disabled = stampDesignEls.shape.value !== 'rectangle';
    stampDesignEls.aspectVal.textContent =
      JalaliUtil.toPersianDigits((Number(stampDesignEls.aspect.value) / 100).toFixed(2));
    stampDesignEls.rotationVal.textContent =
      `${JalaliUtil.toPersianDigits(stampDesignEls.rotation.value)}°`;
    stampDesignEls.lineSizes.forEach((input, i) => {
      stampDesignEls.lineSizeVals[i].textContent =
        `${JalaliUtil.toPersianDigits(input.value)}٪`;
      stampDesignEls.lineInputs[i].style.fontFamily =
        stampFontStack(stampDesignEls.lineFonts[i].value);
    });
    renderOverlayLayers();
    persistStampDesigns();
  }

  stampDesignEls.target.addEventListener('change', () => {
    document.getElementById(`chk-stamp-${stampDesignEls.target.value}`).checked = true;
    syncStampDesigner();
    renderOverlayLayers();
  });
  [
    stampDesignEls.shape,
    stampDesignEls.color,
    stampDesignEls.line1,
    stampDesignEls.line2,
    stampDesignEls.line3,
    stampDesignEls.showDate,
    stampDesignEls.divider,
    stampDesignEls.doubleBorder,
    stampDesignEls.aspect,
    stampDesignEls.rotation,
    ...stampDesignEls.lineFonts,
    ...stampDesignEls.lineSizes
  ].forEach((el) => {
    el.addEventListener('input', updateStampDesignFromControls);
    el.addEventListener('change', updateStampDesignFromControls);
  });
  document.getElementById('btn-stamp-design-reset').addEventListener('click', () => {
    const id = stampDesignEls.target.value;
    if (!settings.stampDesigns) settings.stampDesigns = PishkhanDB.defaultStampDesigns();
    settings.stampDesigns[id] = PishkhanDB.defaultStampDesigns()[id];
    document.getElementById(`chk-stamp-${id}`).checked = true;
    syncStampDesigner();
    renderOverlayLayers();
    persistStampDesigns();
    showToast('طرح این مهر به پیش‌فرض برگشت.', 'success');
  });
  syncStampDesigner();

  // ==================== DYNAMIC FIELDS RENDERER ====================
  function renderDynamicFields() {
    dynListEl.innerHTML = '';
    if (!dynamicFields || dynamicFields.length === 0) {
      dynEmptyEl.hidden = false;
      return;
    }
    dynEmptyEl.hidden = true;

    const types = FieldExtractor.FIELD_TYPES;
    dynamicFields.forEach((field, idx) => {
      const card = document.createElement('div');
      card.className = 'dyn-field-card';

      const top = document.createElement('div');
      top.className = 'dyn-field-top';

      const keyInput = document.createElement('input');
      keyInput.type = 'text';
      keyInput.className = 'dyn-key-input';
      keyInput.value = field.key || '';
      keyInput.placeholder = 'عنوان فیلد';
      keyInput.addEventListener('input', () => {
        dynamicFields[idx].key = keyInput.value;
      });

      const typeSel = document.createElement('select');
      typeSel.className = 'dyn-type-select';
      Object.entries(types).forEach(([tKey, tLabel]) => {
        const opt = document.createElement('option');
        opt.value = tKey;
        opt.textContent = tLabel;
        if ((field.type || 'text') === tKey) opt.selected = true;
        typeSel.appendChild(opt);
      });
      typeSel.addEventListener('change', () => {
        dynamicFields[idx].type = typeSel.value;
        valInput.dir = ['code', 'number', 'date', 'phone', 'url'].includes(typeSel.value) ? 'ltr' : 'rtl';
      });

      const copyBtn = document.createElement('button');
      copyBtn.type = 'button';
      copyBtn.className = 'dyn-icon-btn';
      copyBtn.title = 'کپی مقدار';
      copyBtn.textContent = '📋';
      copyBtn.addEventListener('click', async () => {
        if (!dynamicFields[idx].value) return;
        await navigator.clipboard.writeText(dynamicFields[idx].value);
        showToast(`کپی شد: ${dynamicFields[idx].value}`, 'success');
      });

      const delBtn = document.createElement('button');
      delBtn.type = 'button';
      delBtn.className = 'dyn-icon-btn del';
      delBtn.title = 'حذف فیلد';
      delBtn.textContent = '✕';
      delBtn.addEventListener('click', () => {
        dynamicFields.splice(idx, 1);
        renderDynamicFields();
      });

      top.append(keyInput, typeSel, copyBtn, delBtn);

      const valInput = document.createElement('input');
      valInput.type = 'text';
      valInput.className = 'dyn-val-input';
      valInput.value = field.value || '';
      valInput.placeholder = 'مقدار فیلد...';
      valInput.dir = ['code', 'number', 'date', 'phone', 'url'].includes(field.type) ? 'ltr' : 'rtl';
      valInput.addEventListener('input', () => {
        dynamicFields[idx].value = valInput.value;
      });

      card.append(top, valInput);
      dynListEl.appendChild(card);
    });
  }

  document.getElementById('btn-add-field').addEventListener('click', () => {
    dynamicFields.push({ key: '', value: '', type: 'text' });
    renderDynamicFields();
    const lastKey = dynListEl.querySelector('.dyn-field-card:last-child .dyn-key-input');
    if (lastKey) lastKey.focus();
  });

  function pushHistory() {
    if (canvas.width === 0 || canvas.height === 0) return;
    history = history.slice(0, historyIndex + 1);
    // Full-resolution PNG snapshots of tall captures are tens of MB each;
    // store large canvases as JPEG so a few edits can't blow up tab memory.
    const big = canvas.width * canvas.height > 6_000_000;
    history.push(big ? canvas.toDataURL('image/jpeg', 0.85) : canvas.toDataURL('image/png'));
    if (history.length > 25) history.shift();
    historyIndex = history.length - 1;
    updateDimInfo();
    syncOverlaySize();
  }

  function updateDimInfo() {
    if (canvas.width && canvas.height) {
      dimInfo.textContent = `${canvas.width} × ${canvas.height} px`;
      emptyHint.hidden = true;
      canvas.parentElement.hidden = false;
    } else {
      dimInfo.textContent = '—';
      emptyHint.hidden = false;
      canvas.parentElement.hidden = true;
    }
  }

  function loadDataUrlToCanvas(dataUrl, recordHistory = true) {
    return new Promise((resolve, reject) => {
      const img = new Image();
      img.onload = () => {
        canvas.width = img.width;
        canvas.height = img.height;
        ctx.clearRect(0, 0, canvas.width, canvas.height);
        ctx.drawImage(img, 0, 0);
        if (recordHistory) pushHistory();
        else {
          updateDimInfo();
          syncOverlaySize();
        }
        resolve();
      };
      img.onerror = reject;
      img.src = dataUrl;
    });
  }

  function fillForm(data) {
    if (data.pageTitle !== undefined) document.getElementById('meta-title').value = data.pageTitle || '';
    if (data.category !== undefined) document.getElementById('meta-category').value = data.category || '';
    if (data.jalaliDate) document.getElementById('meta-date').value = data.jalaliDate;
    if (data.notes !== undefined) document.getElementById('meta-notes').value = data.notes || '';
    if (data.ocrText !== undefined) document.getElementById('meta-ocr-text').value = data.ocrText || '';

    if (Array.isArray(data.dynamicFields)) {
      dynamicFields = data.dynamicFields.map((f) => ({ ...f }));
    } else {
      dynamicFields = PishkhanDB.getRecordFields(data);
    }
    renderDynamicFields();
  }

  // ==================== LOAD INITIAL IMAGE ====================
  // Wrapped in try/catch: a corrupt record image or a storage failure must
  // not kill the whole editor — every tool listener below still registers.
  const params = new URLSearchParams(window.location.search);
  const recordIdParam = params.get('id');
  const sourceParam = params.get('source');

  try {
  if (recordIdParam) {
    const rec = await PishkhanDB.getCapture(Number(recordIdParam));
    if (rec) {
      currentRecordId = rec.id;
      currentMeta = {
        pageUrl: rec.pageUrl,
        pageTitle: rec.pageTitle,
        mode: rec.mode,
        domText: rec.ocrText || '',
        domFields: rec.dynamicFields || []
      };
      await loadDataUrlToCanvas(rec.imageDataUrl, true);
      fillForm(rec);
      modeBadge.textContent = 'ویرایش سند بایگانی‌شده';
    }
  } else if (sourceParam === 'capture') {
    const captureKey = params.get('key') || 'ps_pending_capture';
    const stored = await chrome.storage.local.get(captureKey);
    const payload = stored[captureKey];
    if (payload && payload.dataUrl) {
      currentMeta = {
        pageUrl: payload.pageUrl || '',
        pageTitle: payload.pageTitle || '',
        mode: payload.mode || 'visible',
        domText: payload.domText || '',
        domFields: payload.domFields || []
      };
      const modeNames = {
        visible: 'بخش قابل دید',
        fullpage: 'تمام صفحه',
        region: 'بخش منتخب',
        modal: 'پاپ‌آپ / مودال',
        'modal-scroll': 'مودال اسکرول‌دار کامل'
      };
      modeBadge.textContent = modeNames[payload.mode] || 'اسکرین‌شات';
      await loadDataUrlToCanvas(payload.dataUrl, true);

      const extracted = FieldExtractor.extractDynamicFields(
        payload.domText || '',
        payload.domFields || [],
        payload.pageUrl,
        payload.pageTitle
      );
      fillForm({
        pageTitle: payload.pageTitle,
        ocrText: payload.domText || '',
        category: extracted.category,
        jalaliDate: extracted.jalaliDate,
        dynamicFields: extracted.dynamicFields
      });
      await chrome.storage.local.remove(captureKey);
      if (payload.captureWarning) {
        showToast(payload.captureWarning, 'warning', 9000);
      }
    } else {
      updateDimInfo();
      renderDynamicFields();
    }
  } else {
    updateDimInfo();
    renderDynamicFields();
  }
  } catch (loadErr) {
    console.error('Initial load failed:', loadErr);
    showToast(`بارگذاری تصویر ناموفق بود: ${loadErr.message || loadErr} — می‌توانید تصویر دیگری باز کنید.`, 'error');
    updateDimInfo();
    renderDynamicFields();
  }

  // ==================== DRAWING TOOLS ====================
  document.querySelectorAll('.tool-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      document.querySelectorAll('.tool-btn').forEach((b) => b.classList.remove('active'));
      btn.classList.add('active');
      currentTool = btn.dataset.tool;
      hoveredStampId = null;
      canvas.style.cursor = currentTool === 'select' ? 'default' : 'crosshair';
      // In select mode the canvas owns touch gestures so stamps can be
      // dragged by finger/stylus; other tools keep normal stage scrolling.
      canvas.style.touchAction = currentTool === 'select' ? 'none' : 'auto';
      renderOverlayLayers();
    });
  });

  function getCanvasCoords(e) {
    const rect = canvas.getBoundingClientRect();
    return StampLayout.clientToImage(e.clientX, e.clientY, rect, canvas.width, canvas.height);
  }

  // ==================== DRAGGABLE STAMPS (Pointer Events) ====================
  // Dragging lives in the select tool only: with a drawing/crop/text tool
  // active, pointer input belongs to that tool even over a stamp. In select
  // mode a press that lands on a stamp grabs it; anywhere else does nothing,
  // exactly as select behaved before.
  function stampHitAtEvent(e) {
    if (currentTool !== 'select' || !canvas.width || renderedStampBounds.length === 0) return null;
    const rect = canvas.getBoundingClientRect();
    if (!rect.width || !rect.height) return null;
    const displayScale = rect.width / canvas.width;
    // ~10 CSS px of grab tolerance, converted to image pixels and capped so
    // a heavily downscaled preview does not make the whole page grabbable.
    const padding = Math.min(64, 10 / Math.max(displayScale, 0.01));
    return StampLayout.hitTest(renderedStampBounds, getCanvasCoords(e), padding);
  }

  // Corner handle of the hovered stamp: pressing it resizes that stamp
  // alone (same value as its panel slider), centre stays fixed.
  function stampResizeHandleAtEvent(e) {
    if (currentTool !== 'select' || !canvas.width || renderedStampBounds.length === 0) return null;
    const rect = canvas.getBoundingClientRect();
    if (!rect.width) return null;
    const pos = getCanvasCoords(e);
    const tolerance = Math.min(72, 14 / Math.max(rect.width / canvas.width, 0.01));
    for (let i = renderedStampBounds.length - 1; i >= 0; i--) {
      const b = renderedStampBounds[i];
      const localX = b.width / 2 + 5;
      const localY = b.height / 2 + 5;
      const handleX = b.cx + localX * Math.cos(b.angle) - localY * Math.sin(b.angle);
      const handleY = b.cy + localX * Math.sin(b.angle) + localY * Math.cos(b.angle);
      if (Math.hypot(pos.x - handleX, pos.y - handleY) <= tolerance) return b;
    }
    return null;
  }

  canvas.addEventListener('pointerdown', (e) => {
    if (e.isPrimary === false || (e.button !== undefined && e.button !== 0)) return;
    const handleHit = stampResizeHandleAtEvent(e);
    if (handleHit) {
      const pos = getCanvasCoords(e);
      resizingStamp = {
        id: handleHit.id,
        pointerId: e.pointerId,
        cx: handleHit.cx,
        cy: handleHit.cy,
        startDistance: Math.max(1, Math.hypot(pos.x - handleHit.cx, pos.y - handleHit.cy)),
        startScale: stampScaleFor(handleHit.id)
      };
      hoveredStampId = handleHit.id;
      try { canvas.setPointerCapture(e.pointerId); } catch (_) { /* best-effort */ }
      canvas.style.cursor = 'nwse-resize';
      e.preventDefault();
      renderOverlayLayers();
      return;
    }
    const hit = stampHitAtEvent(e);
    if (!hit) return;
    const pos = getCanvasCoords(e);
    draggedStamp = {
      id: hit.id,
      pointerId: e.pointerId,
      grabOffset: { x: hit.cx - pos.x, y: hit.cy - pos.y }
    };
    hoveredStampId = hit.id;
    try { canvas.setPointerCapture(e.pointerId); } catch (_) { /* capture is best-effort */ }
    canvas.style.cursor = 'grabbing';
    e.preventDefault();
    renderOverlayLayers();
  });

  canvas.addEventListener('pointermove', (e) => {
    if (resizingStamp && e.pointerId === resizingStamp.pointerId) {
      const pos = getCanvasCoords(e);
      const distance = Math.hypot(pos.x - resizingStamp.cx, pos.y - resizingStamp.cy);
      setStampScale(
        resizingStamp.id,
        resizingStamp.startScale * (distance / resizingStamp.startDistance),
        false
      );
      e.preventDefault();
      renderOverlayLayers();
      return;
    }
    if (draggedStamp && e.pointerId === draggedStamp.pointerId) {
      stampPositions[draggedStamp.id] = StampLayout.dragCenter(
        getCanvasCoords(e),
        draggedStamp.grabOffset,
        canvas.width,
        canvas.height
      );
      e.preventDefault();
      renderOverlayLayers();
      return;
    }
    if (e.pointerType === 'touch') return;
    const handleHit = stampResizeHandleAtEvent(e);
    const hit = handleHit || stampHitAtEvent(e);
    const nextHover = hit ? hit.id : null;
    if (nextHover !== hoveredStampId) {
      hoveredStampId = nextHover;
      renderOverlayLayers();
    }
    if (currentTool === 'select') {
      canvas.style.cursor = handleHit ? 'nwse-resize' : hit ? 'grab' : 'default';
    }
  });

  function endStampDrag(e) {
    if (resizingStamp && e.pointerId === resizingStamp.pointerId) {
      resizingStamp = null;
      try { canvas.releasePointerCapture(e.pointerId); } catch (_) { /* already released */ }
      persistStampScales();
      const hit = stampHitAtEvent(e);
      hoveredStampId = hit ? hit.id : null;
      canvas.style.cursor = hit ? 'grab' : 'default';
      renderOverlayLayers();
      return;
    }
    if (!draggedStamp || e.pointerId !== draggedStamp.pointerId) return;
    const finishedId = draggedStamp.id;
    draggedStamp = null;
    try { canvas.releasePointerCapture(e.pointerId); } catch (_) { /* already released */ }
    const hit = stampHitAtEvent(e);
    hoveredStampId = hit ? hit.id : null;
    canvas.style.cursor = hit ? 'grab' : 'default';
    renderOverlayLayers();
    return finishedId;
  }
  canvas.addEventListener('pointerup', endStampDrag);
  canvas.addEventListener('pointercancel', endStampDrag);
  canvas.addEventListener('pointerleave', () => {
    if (draggedStamp || resizingStamp || hoveredStampId === null) return;
    hoveredStampId = null;
    if (currentTool === 'select') canvas.style.cursor = 'default';
    renderOverlayLayers();
  });

  function drawArrow(context, x1, y1, x2, y2, color, width) {
    const headLen = Math.max(12, width * 4);
    const angle = Math.atan2(y2 - y1, x2 - x1);
    context.save();
    context.strokeStyle = color;
    context.fillStyle = color;
    context.lineWidth = width;
    context.lineCap = 'round';
    context.beginPath();
    context.moveTo(x1, y1);
    context.lineTo(x2, y2);
    context.stroke();
    context.beginPath();
    context.moveTo(x2, y2);
    context.lineTo(x2 - headLen * Math.cos(angle - Math.PI / 6), y2 - headLen * Math.sin(angle - Math.PI / 6));
    context.lineTo(x2 - headLen * Math.cos(angle + Math.PI / 6), y2 - headLen * Math.sin(angle + Math.PI / 6));
    context.closePath();
    context.fill();
    context.restore();
  }

  function pixelateRect(x, y, w, h, blockSize = 14) {
    const rx = Math.max(0, Math.round(Math.min(x, x + w)));
    const ry = Math.max(0, Math.round(Math.min(y, y + h)));
    const rw = Math.min(canvas.width - rx, Math.round(Math.abs(w)));
    const rh = Math.min(canvas.height - ry, Math.round(Math.abs(h)));
    if (rw < 4 || rh < 4) return;
    const imgData = ctx.getImageData(rx, ry, rw, rh);
    const d = imgData.data;
    const source = new Uint8ClampedArray(d);
    for (let by = 0; by < rh; by += blockSize) {
      for (let bx = 0; bx < rw; bx += blockSize) {
        const bw = Math.min(blockSize, rw - bx);
        const bh = Math.min(blockSize, rh - by);
        let r = 0, g = 0, b = 0;
        for (let py = by; py < by + bh; py++) {
          for (let px = bx; px < bx + bw; px++) {
            const idx = (py * rw + px) * 4;
            r += source[idx]; g += source[idx + 1]; b += source[idx + 2];
          }
        }
        const n = bw * bh;
        r /= n; g /= n; b /= n;
        for (let py = by; py < by + bh; py++) {
          for (let px = bx; px < bx + bw; px++) {
            const pIdx = (py * rw + px) * 4;
            d[pIdx] = r; d[pIdx + 1] = g; d[pIdx + 2] = b; d[pIdx + 3] = 255;
          }
        }
      }
    }
    ctx.putImageData(imgData, rx, ry);
  }

  canvas.addEventListener('mousedown', (e) => {
    if (canvas.width === 0 || currentTool === 'select') return;
    const pos = getCanvasCoords(e);
    startX = pos.x;
    startY = pos.y;

    if (currentTool === 'text') {
      const txt = prompt('متن فارسی مورد نظر را وارد کنید:');
      if (txt && txt.trim()) {
        const size = Number(document.getElementById('tool-font-size').value);
        ctx.save();
        ctx.globalAlpha = Number(document.getElementById('tool-opacity').value) / 100;
        ctx.font = `bold ${size}px Tahoma, Vazirmatn, sans-serif`;
        ctx.direction = 'rtl';
        ctx.textAlign = 'right';
        ctx.textBaseline = 'middle';
        // White halo keeps annotations readable over busy screenshots.
        ctx.lineWidth = Math.max(3, size / 7);
        ctx.strokeStyle = 'rgba(255,255,255,0.92)';
        ctx.strokeText(txt.trim(), startX, startY);
        ctx.fillStyle = document.getElementById('tool-color').value;
        ctx.fillText(txt.trim(), startX, startY);
        ctx.restore();
        pushHistory();
      }
      return;
    }

    if (currentTool === 'step') {
      const radius = Math.max(15, Number(document.getElementById('tool-font-size').value) * 0.62);
      ctx.save();
      ctx.globalAlpha = Number(document.getElementById('tool-opacity').value) / 100;
      ctx.beginPath();
      ctx.arc(startX, startY, radius, 0, Math.PI * 2);
      ctx.fillStyle = document.getElementById('tool-color').value;
      ctx.fill();
      ctx.lineWidth = Math.max(2, radius / 8);
      ctx.strokeStyle = '#ffffff';
      ctx.stroke();
      ctx.fillStyle = '#ffffff';
      ctx.font = `bold ${Math.round(radius * 1.05)}px Tahoma, sans-serif`;
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText(JalaliUtil.toPersianDigits(stepCounter), startX, startY + 1);
      ctx.restore();
      stepCounter++;
      pushHistory();
      return;
    }

    isDrawing = true;
    snapshotBeforeDrag = ctx.getImageData(0, 0, canvas.width, canvas.height);

    if (currentTool === 'pen' || currentTool === 'eraser') {
      ctx.save();
      ctx.globalAlpha = currentTool === 'eraser' ? 1 : Number(document.getElementById('tool-opacity').value) / 100;
      ctx.strokeStyle = currentTool === 'eraser' ? '#ffffff' : document.getElementById('tool-color').value;
      ctx.lineWidth = Number(document.getElementById('tool-size').value) * (currentTool === 'eraser' ? 3 : 1);
      ctx.lineCap = 'round';
      ctx.lineJoin = 'round';
      ctx.beginPath();
      ctx.moveTo(startX, startY);
    }
  });

  canvas.addEventListener('mousemove', (e) => {
    if (!isDrawing) return;
    const pos = getCanvasCoords(e);
    const color = document.getElementById('tool-color').value;
    const size = Number(document.getElementById('tool-size').value);

    if (currentTool === 'pen' || currentTool === 'eraser') {
      ctx.lineTo(pos.x, pos.y);
      ctx.stroke();
      return;
    }

    ctx.putImageData(snapshotBeforeDrag, 0, 0);
    let w = pos.x - startX;
    let h = pos.y - startY;
    const opacity = Number(document.getElementById('tool-opacity').value) / 100;

    if (currentTool === 'crop') {
      const aspectValue = document.getElementById('crop-aspect').value;
      if (aspectValue !== 'free') {
        const aspect = Number(aspectValue);
        if (Math.abs(w) / Math.max(1, Math.abs(h)) > aspect) w = Math.sign(w || 1) * Math.abs(h) * aspect;
        else h = Math.sign(h || 1) * Math.abs(w) / aspect;
      }
      const rx = Math.min(startX, startX + w);
      const ry = Math.min(startY, startY + h);
      ctx.save();
      ctx.fillStyle = 'rgba(15,23,42,0.52)';
      ctx.fillRect(0, 0, canvas.width, ry);
      ctx.fillRect(0, ry + Math.abs(h), canvas.width, canvas.height - ry - Math.abs(h));
      ctx.fillRect(0, ry, rx, Math.abs(h));
      ctx.fillRect(rx + Math.abs(w), ry, canvas.width - rx - Math.abs(w), Math.abs(h));
      ctx.strokeStyle = '#38bdf8';
      ctx.lineWidth = Math.max(2, canvas.width / 700);
      ctx.setLineDash([8, 5]);
      ctx.strokeRect(rx, ry, Math.abs(w), Math.abs(h));
      ctx.restore();
      pendingCrop = { x: rx, y: ry, width: Math.abs(w), height: Math.abs(h), snapshot: snapshotBeforeDrag };
      return;
    }

    ctx.save();
    ctx.globalAlpha = opacity;
    if (currentTool === 'rect') {
      ctx.strokeStyle = color;
      ctx.lineWidth = size;
      ctx.strokeRect(startX, startY, w, h);
    } else if (currentTool === 'ellipse') {
      ctx.strokeStyle = color;
      ctx.lineWidth = size;
      ctx.beginPath();
      ctx.ellipse(startX + w / 2, startY + h / 2, Math.abs(w / 2), Math.abs(h / 2), 0, 0, Math.PI * 2);
      ctx.stroke();
    } else if (currentTool === 'line') {
      ctx.strokeStyle = color;
      ctx.lineWidth = size;
      ctx.lineCap = 'round';
      ctx.beginPath();
      ctx.moveTo(startX, startY);
      ctx.lineTo(pos.x, pos.y);
      ctx.stroke();
    } else if (currentTool === 'highlight') {
      ctx.fillStyle = 'rgba(250, 204, 21, 0.42)';
      ctx.fillRect(startX, startY, w, h);
    } else if (currentTool === 'redact') {
      ctx.globalAlpha = 1;
      ctx.fillStyle = '#0f172a';
      ctx.fillRect(startX, startY, w, h);
    } else if (currentTool === 'blur') {
      ctx.strokeStyle = '#f59e0b';
      ctx.lineWidth = 2;
      ctx.setLineDash([6, 4]);
      ctx.strokeRect(startX, startY, w, h);
    } else if (currentTool === 'arrow') {
      drawArrow(ctx, startX, startY, pos.x, pos.y, color, size);
    }
    ctx.restore();
  });

  canvas.addEventListener('mouseup', (e) => {
    if (!isDrawing) return;
    isDrawing = false;
    const pos = getCanvasCoords(e);
    const w = pos.x - startX;
    const h = pos.y - startY;

    if (currentTool === 'pen' || currentTool === 'eraser') {
      ctx.restore();
      pushHistory();
      return;
    }

    if (currentTool === 'blur') {
      ctx.putImageData(snapshotBeforeDrag, 0, 0);
      pixelateRect(startX, startY, w, h, 14);
      pushHistory();
      return;
    }

    if (currentTool === 'crop') {
      if (pendingCrop && pendingCrop.width > 10 && pendingCrop.height > 10) {
        document.getElementById('crop-dims').textContent =
          `${Math.round(pendingCrop.width)} × ${Math.round(pendingCrop.height)} px`;
        document.getElementById('crop-bar').hidden = false;
        showToast('ناحیه برش انتخاب شد؛ برای اعمال یا لغو از نوار برش استفاده کنید.', 'success');
      } else {
        ctx.putImageData(snapshotBeforeDrag, 0, 0);
        pendingCrop = null;
      }
      return;
    }

    pushHistory();
  });

  // Releasing the mouse OUTSIDE the canvas must still finish the stroke:
  // otherwise isDrawing stays true and the pen keeps drawing on hover.
  window.addEventListener('mouseup', (e) => {
    if (!isDrawing || e.target === canvas) return;
    isDrawing = false;
    if (currentTool === 'pen' || currentTool === 'eraser') {
      ctx.restore();
      pushHistory();
    } else if (snapshotBeforeDrag) {
      // shape previews are not committed off-canvas; restore the snapshot
      ctx.putImageData(snapshotBeforeDrag, 0, 0);
    }
  });

  // ==================== UNDO / REDO / TRANSFORMS ====================
  document.getElementById('btn-undo').addEventListener('click', () => {
    if (historyIndex > 0) {
      historyIndex--;
      loadDataUrlToCanvas(history[historyIndex], false);
    }
  });

  document.getElementById('btn-redo').addEventListener('click', () => {
    if (historyIndex < history.length - 1) {
      historyIndex++;
      loadDataUrlToCanvas(history[historyIndex], false);
    }
  });

  window.addEventListener('keydown', (e) => {
    // Don't hijack text undo inside form fields — Ctrl+Z there belongs to
    // the input, not to the canvas.
    const t = e.target;
    if (t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.tagName === 'SELECT' || t.isContentEditable)) return;
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'z') {
      e.preventDefault();
      document.getElementById('btn-undo').click();
    } else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'y') {
      e.preventDefault();
      document.getElementById('btn-redo').click();
    }
  });

  function rotateCanvas(deg) {
    if (!canvas.width) return;
    const temp = document.createElement('canvas');
    temp.width = canvas.height;
    temp.height = canvas.width;
    const tctx = temp.getContext('2d');
    tctx.translate(temp.width / 2, temp.height / 2);
    tctx.rotate((deg * Math.PI) / 180);
    tctx.drawImage(canvas, -canvas.width / 2, -canvas.height / 2);
    canvas.width = temp.width;
    canvas.height = temp.height;
    ctx.drawImage(temp, 0, 0);
    // Keep dragged stamps glued to the same spot on the document.
    Object.values(stampPositions).forEach((p) => {
      const { x, y } = p;
      if (deg > 0) { p.x = 1 - y; p.y = x; } else { p.x = y; p.y = 1 - x; }
    });
    pushHistory();
  }

  document.getElementById('btn-rotate-right').addEventListener('click', () => rotateCanvas(90));
  document.getElementById('btn-rotate-left').addEventListener('click', () => rotateCanvas(-90));
  document.getElementById('btn-flip-h').addEventListener('click', () => {
    if (!canvas.width) return;
    const temp = document.createElement('canvas');
    temp.width = canvas.width;
    temp.height = canvas.height;
    const tctx = temp.getContext('2d');
    tctx.translate(temp.width, 0);
    tctx.scale(-1, 1);
    tctx.drawImage(canvas, 0, 0);
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    ctx.drawImage(temp, 0, 0);
    Object.values(stampPositions).forEach((p) => { p.x = 1 - p.x; });
    pushHistory();
  });


  // ==================== CROP CONFIRM / STEP / ZOOM / COPY ====================
  document.getElementById('btn-crop-apply').addEventListener('click', () => {
    if (!pendingCrop) return;
    const { x, y, width, height, snapshot } = pendingCrop;
    ctx.putImageData(snapshot, 0, 0);
    const rx = Math.max(0, Math.round(x));
    const ry = Math.max(0, Math.round(y));
    const rw = Math.min(canvas.width - rx, Math.round(width));
    const rh = Math.min(canvas.height - ry, Math.round(height));
    if (rw > 10 && rh > 10) {
      const cropped = ctx.getImageData(rx, ry, rw, rh);
      const oldW = canvas.width;
      const oldH = canvas.height;
      canvas.width = rw;
      canvas.height = rh;
      ctx.putImageData(cropped, 0, 0);
      Object.values(stampPositions).forEach((p) => {
        p.x = StampLayout.clamp01((p.x * oldW - rx) / rw);
        p.y = StampLayout.clamp01((p.y * oldH - ry) / rh);
      });
      pushHistory();
      showToast(`تصویر به ${JalaliUtil.toPersianDigits(rw)}×${JalaliUtil.toPersianDigits(rh)} پیکسل برش خورد.`, 'success');
    }
    pendingCrop = null;
    document.getElementById('crop-bar').hidden = true;
  });

  document.getElementById('btn-crop-cancel').addEventListener('click', () => {
    if (pendingCrop?.snapshot) ctx.putImageData(pendingCrop.snapshot, 0, 0);
    pendingCrop = null;
    document.getElementById('crop-bar').hidden = true;
  });

  document.getElementById('btn-reset-step').addEventListener('click', () => {
    stepCounter = 1;
    showToast('شماره‌گذاری مراحل از ۱ شروع می‌شود.', 'success');
  });

  function applyEditorZoom() {
    const value = document.getElementById('editor-zoom').value;
    const wrap = document.getElementById('canvas-wrap');
    if (value === 'fit' || !canvas.width) {
      wrap.classList.remove('zoomed');
      canvas.style.width = '';
      canvas.style.height = '';
      return;
    }
    const zoom = Number(value);
    wrap.classList.add('zoomed');
    canvas.style.width = `${Math.round(canvas.width * zoom)}px`;
    canvas.style.height = `${Math.round(canvas.height * zoom)}px`;
  }
  document.getElementById('editor-zoom').addEventListener('change', applyEditorZoom);

  async function copyCompositeToClipboard() {
    if (!canvas.width) return;
    try {
      const blob = await ScannerEngine.canvasToBlob(getCompositeCanvas(), 'image/png');
      await navigator.clipboard.write([new ClipboardItem({ 'image/png': blob })]);
      showToast('تصویر در حافظه کپی شد؛ در پیام‌رسان یا سند Paste کنید.', 'success');
    } catch (err) {
      showToast(`کپی تصویر ممکن نشد: ${err.message || err}`, 'error');
    }
  }
  document.getElementById('btn-copy-image').addEventListener('click', copyCompositeToClipboard);
  window.addEventListener('keydown', (e) => {
    if ((e.ctrlKey || e.metaKey) && e.shiftKey && e.key.toLowerCase() === 'c') {
      e.preventDefault();
      copyCompositeToClipboard();
    }
  });

  // ==================== QUICK CAFENET & PISHKHAN TOOLS ====================
  document.getElementById('btn-quick-autocrop').addEventListener('click', () => {
    if (!canvas.width) return;
    const cropped = ScannerEngine.autoCropMargins(canvas);
    // autoCropMargins returns the SAME canvas when there is nothing to crop;
    // resizing it would clear it and drawImage(self) would copy a blank.
    if (cropped === canvas) {
      showToast('حاشیهٔ اضافی قابل برش پیدا نشد.', 'success');
      return;
    }
    canvas.width = cropped.width;
    canvas.height = cropped.height;
    ctx.drawImage(cropped, 0, 0);
    pushHistory();
    showToast(`حاشیه اضافی برش خورد؛ اندازه جدید ${JalaliUtil.toPersianDigits(canvas.width)}×${JalaliUtil.toPersianDigits(canvas.height)} پیکسل است.`, 'success');
  });

  document.getElementById('btn-doc-scan').addEventListener('click', () => {
    if (!canvas.width) return;
    const processed = ScannerEngine.processDocumentScan(canvas, { preset: 'clean_bw', shadowStrength: 82, sharpness: 38, denoise: 16 });
    ctx.drawImage(processed, 0, 0);
    pushHistory();
    showToast('حذف سایه و حالت اسکن اداری (کاهش تونر) اعمال شد.', 'success');
  });

  document.getElementById('file-merge-back').addEventListener('change', (e) => {
    const file = e.target.files?.[0];
    if (!file || !canvas.width) return;
    const reader = new FileReader();
    reader.onload = () => {
      const backImg = new Image();
      backImg.onload = () => {
        const pageW = 1240;
        const pageH = 1754;
        const margin = 90;
        const maxCardW = pageW - margin * 2;
        const maxCardH = (pageH - margin * 3) / 2;

        const merged = document.createElement('canvas');
        merged.width = pageW;
        merged.height = pageH;
        const mctx = merged.getContext('2d');
        mctx.fillStyle = '#ffffff';
        mctx.fillRect(0, 0, pageW, pageH);

        const drawFitted = (src, boxY) => {
          const ratio = Math.min(maxCardW / src.width, maxCardH / src.height, 1);
          const dw = src.width * ratio;
          const dh = src.height * ratio;
          const dx = (pageW - dw) / 2;
          const dy = boxY + (maxCardH - dh) / 2;
          mctx.drawImage(src, dx, dy, dw, dh);
          mctx.strokeStyle = '#cbd5e1';
          mctx.lineWidth = 2;
          mctx.strokeRect(dx, dy, dw, dh);
        };

        drawFitted(canvas, margin);
        mctx.save();
        mctx.setLineDash([10, 8]);
        mctx.strokeStyle = '#94a3b8';
        mctx.beginPath();
        mctx.moveTo(margin, pageH / 2);
        mctx.lineTo(pageW - margin, pageH / 2);
        mctx.stroke();
        mctx.restore();
        drawFitted(backImg, pageH / 2 + margin / 2);

        canvas.width = pageW;
        canvas.height = pageH;
        ctx.drawImage(merged, 0, 0);
        pushHistory();
        showToast('تصویر پشت و رو در یک صفحه A4 آماده چاپ ترکیب شد.', 'success');
      };
      backImg.src = reader.result;
    };
    reader.readAsDataURL(file);
    e.target.value = '';
  });

  document.getElementById('btn-photo-3x4').addEventListener('click', () => {
    if (!canvas.width) return;
    const out = ScannerEngine.buildPhoto3x4(canvas, 'single');
    canvas.width = out.width;
    canvas.height = out.height;
    ctx.drawImage(out, 0, 0);
    pushHistory();
    showToast('عکس پرسنلی ۳×۴ با وضوح ۶۰۰×۸۰۰ پیکسل آماده شد.', 'success');
  });

  document.getElementById('btn-photo-6up').addEventListener('click', () => {
    if (!canvas.width) return;
    const sheet = ScannerEngine.buildPhoto3x4(canvas, 'sheet6');
    canvas.width = sheet.width;
    canvas.height = sheet.height;
    ctx.drawImage(sheet, 0, 0);
    pushHistory();
    showToast('شیت ۶تایی عکس ۳×۴ آماده چاپ روی کاغذ ۱۰×۱۵ ساخته شد.', 'success');
  });

  // ==================== CAMSCANNER STUDIO MODAL ====================
  const scannerModal = document.getElementById('scanner-modal');
  const scanPreviewCanvas = document.getElementById('scanner-preview-canvas');
  const scanPreviewCtx = scanPreviewCanvas.getContext('2d', { willReadFrequently: true });
  const perspSvg = document.getElementById('perspective-svg');
  const perspPoly = document.getElementById('perspective-poly');
  const cornerHandles = Array.from(document.querySelectorAll('.corner-handle'));

  let scanWorkCanvas = null; // working copy of image inside scanner modal
  let scanPreset = 'magic_color';
  let scanPreviewSource = null;
  let scanCompareHeld = false;
  let scanRenderQueued = false;
  let perspCorners = [
    { x: 0.08, y: 0.08 },
    { x: 0.92, y: 0.08 },
    { x: 0.92, y: 0.92 },
    { x: 0.08, y: 0.92 }
  ]; // normalized 0..1 coords

  function setScanSlider(id, valueId, value, suffix = '') {
    document.getElementById(id).value = value;
    document.getElementById(valueId).textContent = `${value}${suffix}`;
  }

  function applyScanPresetDefaults(preset) {
    const defaults = ScannerEngine.PRESET_DEFAULTS[preset] || ScannerEngine.PRESET_DEFAULTS.original;
    document.getElementById('scan-remove-shadow').checked = defaults.shadow > 0;
    setScanSlider('scan-shadow', 'scan-shadow-val', defaults.shadow);
    setScanSlider('scan-saturation', 'scan-saturation-val', defaults.saturation);
    setScanSlider('scan-denoise', 'scan-denoise-val', defaults.denoise);
    setScanSlider('scan-sharp', 'scan-sharp-val', defaults.sharpness);
    setScanSlider('scan-bright', 'scan-bright-val', 0);
    setScanSlider('scan-contrast', 'scan-contrast-val', 0);
  }

  function resetScannerControls() {
    scanPreset = 'magic_color';
    document.querySelectorAll('.scan-preset').forEach((b) => b.classList.toggle('active', b.dataset.preset === 'magic_color'));
    setScanSlider('scan-angle', 'scan-angle-val', 0, '°');
    applyScanPresetDefaults(scanPreset);
    document.getElementById('scan-chk-perspective').checked = false;
    togglePerspectiveOverlay(false);
  }

  function refreshScanPreviewSource() {
    scanPreviewSource = scanWorkCanvas
      ? ScannerEngine.resizeToFit(scanWorkCanvas, 1100, 1100, '#ffffff')
      : null;
  }

  function updatePerspectiveUI() {
    const pw = scanPreviewCanvas.clientWidth;
    const ph = scanPreviewCanvas.clientHeight;
    if (!pw || !ph) return;
    perspSvg.setAttribute('viewBox', `0 0 ${pw} ${ph}`);
    const pts = perspCorners.map((c) => `${(c.x * pw).toFixed(1)},${(c.y * ph).toFixed(1)}`).join(' ');
    perspPoly.setAttribute('points', pts);
    cornerHandles.forEach((h, i) => {
      h.style.left = `${perspCorners[i].x * 100}%`;
      h.style.top = `${perspCorners[i].y * 100}%`;
    });
  }

  function togglePerspectiveOverlay(show, corners) {
    perspSvg.hidden = !show;
    cornerHandles.forEach((h) => (h.hidden = !show));
    document.getElementById('scan-btn-apply-perspective').hidden = !show;
    if (show) {
      perspCorners = corners || [
        { x: 0.06, y: 0.06 },
        { x: 0.94, y: 0.06 },
        { x: 0.94, y: 0.94 },
        { x: 0.06, y: 0.94 }
      ];
      requestAnimationFrame(updatePerspectiveUI);
    }
  }

  // Preview runs on a downscaled copy (the old code reprocessed the full
  // image on every slider tick, then downscaled the result). Final apply
  // and perspective warp recompute at full resolution with the same
  // settings; corner coordinates are normalized, so they transfer exactly.
  let scanProcessedCanvas = null;

  function computeScanProcessed(sourceCanvas) {
    const source = sourceCanvas || scanWorkCanvas;
    if (!source) return null;
    const angle = Number(document.getElementById('scan-angle').value);
    const deskewed = ScannerEngine.applyDeskewAngle(source, angle);
    return ScannerEngine.processDocumentScan(deskewed, {
      preset: scanPreset,
      shadowStrength: document.getElementById('scan-remove-shadow').checked
        ? Number(document.getElementById('scan-shadow').value)
        : 0,
      brightness: Number(document.getElementById('scan-bright').value),
      contrast: Number(document.getElementById('scan-contrast').value),
      saturation: Number(document.getElementById('scan-saturation').value),
      denoise: Number(document.getElementById('scan-denoise').value),
      sharpness: Number(document.getElementById('scan-sharp').value)
    });
  }

  function renderScannerPreview() {
    if (!scanWorkCanvas || !scanPreviewSource) return;
    const angle = Number(document.getElementById('scan-angle').value);
    scanProcessedCanvas = scanCompareHeld
      ? ScannerEngine.applyDeskewAngle(scanPreviewSource, angle)
      : computeScanProcessed(scanPreviewSource);
    if (!scanProcessedCanvas) return;
    const out = scanProcessedCanvas;

    scanPreviewCanvas.width = out.width;
    scanPreviewCanvas.height = out.height;
    scanPreviewCtx.drawImage(out, 0, 0);

    // Draw subtle alignment grid when rotating
    if (Math.abs(angle) > 0.05) {
      scanPreviewCtx.save();
      scanPreviewCtx.strokeStyle = 'rgba(14, 165, 233, 0.45)';
      scanPreviewCtx.lineWidth = 1;
      for (let i = 1; i < 6; i++) {
        scanPreviewCtx.beginPath();
        scanPreviewCtx.moveTo(0, (out.height * i) / 6);
        scanPreviewCtx.lineTo(out.width, (out.height * i) / 6);
        scanPreviewCtx.stroke();
        scanPreviewCtx.beginPath();
        scanPreviewCtx.moveTo((out.width * i) / 6, 0);
        scanPreviewCtx.lineTo((out.width * i) / 6, out.height);
        scanPreviewCtx.stroke();
      }
      scanPreviewCtx.restore();
    }

    if (!perspSvg.hidden) requestAnimationFrame(updatePerspectiveUI);
  }

  document.getElementById('btn-open-scanner').addEventListener('click', () => {
    if (!canvas.width) {
      showToast('ابتدا تصویری بارگذاری کنید.', 'warning');
      return;
    }
    scanWorkCanvas = document.createElement('canvas');
    scanWorkCanvas.width = canvas.width;
    scanWorkCanvas.height = canvas.height;
    scanWorkCanvas.getContext('2d').drawImage(canvas, 0, 0);
    refreshScanPreviewSource();
    resetScannerControls();
    scannerModal.hidden = false;
    renderScannerPreview();
  });

  document.getElementById('btn-close-scanner').addEventListener('click', () => {
    scannerModal.hidden = true;
  });
  scannerModal.addEventListener('click', (e) => {
    if (e.target === scannerModal) scannerModal.hidden = true;
  });

  document.querySelectorAll('.scan-preset').forEach((btn) => {
    btn.addEventListener('click', () => {
      document.querySelectorAll('.scan-preset').forEach((b) => b.classList.remove('active'));
      btn.classList.add('active');
      scanPreset = btn.dataset.preset;
      applyScanPresetDefaults(scanPreset);
      renderScannerPreview();
    });
  });

  function queueScannerPreview() {
    if (scanRenderQueued) return;
    scanRenderQueued = true;
    requestAnimationFrame(() => {
      scanRenderQueued = false;
      renderScannerPreview();
    });
  }

  [
    ['scan-angle', 'scan-angle-val', '°'],
    ['scan-shadow', 'scan-shadow-val', ''],
    ['scan-bright', 'scan-bright-val', ''],
    ['scan-contrast', 'scan-contrast-val', ''],
    ['scan-saturation', 'scan-saturation-val', ''],
    ['scan-denoise', 'scan-denoise-val', ''],
    ['scan-sharp', 'scan-sharp-val', '']
  ].forEach(([id, valueId, suffix]) => {
    document.getElementById(id).addEventListener('input', (e) => {
      document.getElementById(valueId).textContent = `${e.target.value}${suffix}`;
      if (id === 'scan-shadow' && Number(e.target.value) > 0) {
        document.getElementById('scan-remove-shadow').checked = true;
      }
      queueScannerPreview();
    });
  });
  document.getElementById('scan-remove-shadow').addEventListener('change', renderScannerPreview);

  const compareBtn = document.getElementById('scan-btn-compare');
  compareBtn.addEventListener('pointerdown', () => { scanCompareHeld = true; renderScannerPreview(); });
  ['pointerup', 'pointerleave', 'pointercancel'].forEach((eventName) => {
    compareBtn.addEventListener(eventName, () => {
      if (!scanCompareHeld) return;
      scanCompareHeld = false;
      renderScannerPreview();
    });
  });

  document.getElementById('scan-btn-autocrop').addEventListener('click', () => {
    if (!scanWorkCanvas) return;
    const cropped = ScannerEngine.autoCropMargins(scanWorkCanvas);
    if (cropped === scanWorkCanvas) {
      showToast('حاشیهٔ اضافی قابل برش پیدا نشد.', 'success');
      return;
    }
    scanWorkCanvas = cropped;
    refreshScanPreviewSource();
    renderScannerPreview();
    showToast(`حاشیه برش خورد؛ اندازه سند ${JalaliUtil.toPersianDigits(scanWorkCanvas.width)}×${JalaliUtil.toPersianDigits(scanWorkCanvas.height)} پیکسل شد.`, 'success');
  });

  document.getElementById('scan-btn-detect-doc').addEventListener('click', () => {
    if (!scanWorkCanvas) return;
    const detection = ScannerEngine.detectDocument(scanWorkCanvas);
    document.getElementById('scan-chk-perspective').checked = true;
    togglePerspectiveOverlay(true, detection.corners.map((c) => ({ ...c })));
    const confidence = JalaliUtil.toPersianDigits(Math.round(detection.confidence * 100));
    showToast(
      detection.kind === 'document'
        ? `گوشه‌های سند با اطمینان ${confidence}٪ تشخیص داده شد؛ در صورت نیاز نقاط آبی را جابه‌جا کنید.`
        : `ناحیه محتوای سند با اطمینان ${confidence}٪ پیدا شد؛ نقاط آبی را روی گوشه‌های واقعی تنظیم کنید.`,
      'success'
    );
  });

  document.getElementById('scan-btn-auto-deskew').addEventListener('click', () => {
    if (!scanWorkCanvas) return;
    const angle = ScannerEngine.estimateDeskewAngle(scanWorkCanvas);
    setScanSlider('scan-angle', 'scan-angle-val', angle, '°');
    renderScannerPreview();
    showToast(
      Math.abs(angle) < 0.15
        ? 'کجی قابل توجهی در متن پیدا نشد.'
        : `کجی متن تشخیص داده شد و اصلاح ${JalaliUtil.toPersianDigits(angle)} درجه اعمال شد.`,
      'success'
    );
  });

  document.getElementById('scan-chk-perspective').addEventListener('change', (e) => {
    togglePerspectiveOverlay(e.target.checked);
  });

  // Dragging 4 perspective corner handles
  let draggingCorner = -1;
  cornerHandles.forEach((handle) => {
    handle.addEventListener('mousedown', (e) => {
      e.preventDefault();
      draggingCorner = Number(handle.dataset.corner);
    });
  });
  window.addEventListener('mousemove', (e) => {
    if (draggingCorner < 0) return;
    const rect = scanPreviewCanvas.getBoundingClientRect();
    if (!rect.width || !rect.height) return;
    const nx = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width));
    const ny = Math.max(0, Math.min(1, (e.clientY - rect.top) / rect.height));
    perspCorners[draggingCorner] = { x: nx, y: ny };
    updatePerspectiveUI();
  });
  window.addEventListener('mouseup', () => {
    draggingCorner = -1;
  });

  document.getElementById('scan-btn-apply-perspective').addEventListener('click', () => {
    if (!scanWorkCanvas) return;
    // Corners were placed on the processed preview → warp the processed
    // image, then bake the result in as the new working canvas and clear
    // the controls whose effect is now part of the pixels.
    const base = computeScanProcessed(scanWorkCanvas);
    if (!base) return;
    const pixelCorners = perspCorners.map((c) => ({
      x: c.x * base.width,
      y: c.y * base.height
    }));
    scanWorkCanvas = ScannerEngine.applyPerspectiveWarp(base, pixelCorners);
    refreshScanPreviewSource();
    resetScannerControls();
    renderScannerPreview();
    showToast('اصلاح پرسپکتیو و راست کردن سند انجام شد.', 'success');
  });

  document.getElementById('scan-btn-reset').addEventListener('click', () => {
    scanWorkCanvas = document.createElement('canvas');
    scanWorkCanvas.width = canvas.width;
    scanWorkCanvas.height = canvas.height;
    scanWorkCanvas.getContext('2d').drawImage(canvas, 0, 0);
    refreshScanPreviewSource();
    resetScannerControls();
    renderScannerPreview();
  });

  document.getElementById('scan-btn-apply').addEventListener('click', () => {
    if (!scanWorkCanvas) return;
    const finalOut = computeScanProcessed(scanWorkCanvas);
    if (!finalOut) return;

    canvas.width = finalOut.width;
    canvas.height = finalOut.height;
    ctx.drawImage(finalOut, 0, 0);
    pushHistory();
    scannerModal.hidden = true;
    showToast('تغییرات اسکنر هوشمند روی سند اعمال شد.', 'success');
  });

  // ==================== UPLOAD / ADVANCED EXPORT / PORTAL COMPRESS ====================
  document.getElementById('file-upload').addEventListener('change', (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    const reader = new FileReader();
    reader.onload = async () => {
      await loadDataUrlToCanvas(reader.result, true);
      document.getElementById('meta-title').value = file.name.replace(/\.[^.]+$/, '');
      showToast('تصویر بارگذاری شد.', 'success');
    };
    reader.readAsDataURL(file);
    e.target.value = '';
  });

  function downloadBlob(blob, filename) {
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 4000);
  }

  function formatBytes(bytes) {
    if (bytes < 1024) return `${JalaliUtil.toPersianDigits(bytes)} بایت`;
    if (bytes < 1024 * 1024) return `${JalaliUtil.toPersianDigits(Math.round(bytes / 1024))} کیلوبایت`;
    return `${JalaliUtil.toPersianDigits((bytes / (1024 * 1024)).toFixed(2))} مگابایت`;
  }

  const exportModal = document.getElementById('export-modal');
  let exportEstimateTimer = null;

  function exportDimensions() {
    return {
      width: Math.max(16, Math.round(Number(document.getElementById('export-width').value) || canvas.width)),
      height: Math.max(16, Math.round(Number(document.getElementById('export-height').value) || canvas.height))
    };
  }

  function syncExportPrintWidth() {
    const { width } = exportDimensions();
    const dpi = Number(document.getElementById('export-dpi').value) || 300;
    document.getElementById('export-print-width').value = (width / dpi * 25.4).toFixed(1);
  }

  async function updateExportEstimate() {
    const estimateEl = document.getElementById('export-estimate');
    if (!canvas.width || exportModal.hidden) return;
    const format = document.getElementById('export-format').value;
    const { width, height } = exportDimensions();
    const dpi = Number(document.getElementById('export-dpi').value) || 300;
    const printW = width / dpi * 25.4;
    const printH = height / dpi * 25.4;
    estimateEl.textContent = 'در حال محاسبه حجم تقریبی...';
    try {
      const comp = getCompositeCanvas();
      let size;
      if (format === 'pdf') {
        const prepared = ScannerEngine.resizeCanvas(comp, width, height, '#ffffff');
        size = ScannerEngine.exportCanvasToPdfBlob(prepared, {
          quality: Number(document.getElementById('export-quality').value) / 100,
          pageSize: document.getElementById('export-pdf-page').value,
          orientation: document.getElementById('export-pdf-layout').value.startsWith('landscape') ? 'landscape'
            : document.getElementById('export-pdf-layout').value.startsWith('portrait') ? 'portrait' : 'auto',
          multipage: document.getElementById('export-pdf-layout').value.includes('multipage'),
          marginMm: 8
        }).size;
      } else {
        const encoded = await ScannerEngine.encodeCanvas(comp, {
          format, width, height,
          quality: Number(document.getElementById('export-quality').value) / 100
        });
        size = encoded.blob.size;
      }
      const targetNote = document.getElementById('export-target-enabled').checked
        ? ' — هنگام دانلود، حجم هدف اعمال می‌شود.'
        : '';
      estimateEl.textContent =
        `خروجی ${JalaliUtil.toPersianDigits(width)}×${JalaliUtil.toPersianDigits(height)} پیکسل، ` +
        `اندازه چاپی ${JalaliUtil.toPersianDigits(printW.toFixed(1))}×${JalaliUtil.toPersianDigits(printH.toFixed(1))} میلی‌متر ` +
        `در ${JalaliUtil.toPersianDigits(dpi)} DPI، حجم تقریبی ${formatBytes(size)}${targetNote}`;
    } catch (err) {
      estimateEl.textContent = `محاسبه حجم ممکن نشد: ${err.message || err}`;
    }
  }

  function queueExportEstimate() {
    clearTimeout(exportEstimateTimer);
    exportEstimateTimer = setTimeout(updateExportEstimate, 320);
  }

  document.getElementById('btn-open-export').addEventListener('click', () => {
    if (!canvas.width) {
      showToast('ابتدا تصویری بارگذاری کنید.', 'warning');
      return;
    }
    document.getElementById('export-filename').value =
      `PishkhanSnap_${JalaliUtil.formatJalaliDate(new Date()).replace(/\//g, '-')}`;
    document.getElementById('export-width').value = canvas.width;
    document.getElementById('export-height').value = canvas.height;
    syncExportPrintWidth();
    exportModal.hidden = false;
    queueExportEstimate();
  });
  document.getElementById('btn-close-export').addEventListener('click', () => { exportModal.hidden = true; });
  exportModal.addEventListener('click', (e) => {
    if (e.target === exportModal) exportModal.hidden = true;
  });

  document.getElementById('export-format').addEventListener('change', (e) => {
    document.getElementById('export-pdf-options').hidden = e.target.value !== 'pdf';
    queueExportEstimate();
  });
  document.getElementById('export-quality').addEventListener('input', (e) => {
    document.getElementById('export-quality-val').textContent = `${JalaliUtil.toPersianDigits(e.target.value)}٪`;
    queueExportEstimate();
  });
  ['export-pdf-page', 'export-pdf-layout', 'export-target-enabled'].forEach((id) => {
    document.getElementById(id).addEventListener('change', queueExportEstimate);
  });

  document.getElementById('export-width').addEventListener('input', (e) => {
    if (document.getElementById('export-lock').checked && canvas.width) {
      document.getElementById('export-height').value =
        Math.max(16, Math.round(Number(e.target.value) * canvas.height / canvas.width));
    }
    syncExportPrintWidth();
    queueExportEstimate();
  });
  document.getElementById('export-height').addEventListener('input', (e) => {
    if (document.getElementById('export-lock').checked && canvas.height) {
      document.getElementById('export-width').value =
        Math.max(16, Math.round(Number(e.target.value) * canvas.width / canvas.height));
    }
    syncExportPrintWidth();
    queueExportEstimate();
  });
  document.getElementById('export-dpi').addEventListener('change', () => {
    syncExportPrintWidth();
    queueExportEstimate();
  });
  document.getElementById('export-print-width').addEventListener('input', (e) => {
    const dpi = Number(document.getElementById('export-dpi').value) || 300;
    const width = Math.max(16, Math.round(Number(e.target.value) / 25.4 * dpi));
    document.getElementById('export-width').value = width;
    if (document.getElementById('export-lock').checked && canvas.width) {
      document.getElementById('export-height').value = Math.max(16, Math.round(width * canvas.height / canvas.width));
    }
    queueExportEstimate();
  });
  document.querySelectorAll('.export-preset').forEach((btn) => {
    btn.addEventListener('click', () => {
      if (!canvas.width) return;
      const width = btn.dataset.width
        ? Number(btn.dataset.width)
        : Math.round(canvas.width * Number(btn.dataset.scale || 1));
      document.getElementById('export-width').value = width;
      document.getElementById('export-height').value = Math.max(16, Math.round(width * canvas.height / canvas.width));
      syncExportPrintWidth();
      queueExportEstimate();
    });
  });
  document.getElementById('export-target-preset').addEventListener('change', (e) => {
    if (!e.target.value) return;
    document.getElementById('export-target-enabled').checked = true;
    document.getElementById('export-target-size').value = e.target.value;
    document.getElementById('export-target-unit').value = 'KB';
    queueExportEstimate();
  });

  document.getElementById('btn-do-export').addEventListener('click', async () => {
    if (!canvas.width) return;
    const btn = document.getElementById('btn-do-export');
    btn.disabled = true;
    try {
      const format = document.getElementById('export-format').value;
      const { width, height } = exportDimensions();
      const quality = Number(document.getElementById('export-quality').value) / 100;
      const targetEnabled = document.getElementById('export-target-enabled').checked;
      const targetBytes = Math.round(
        Number(document.getElementById('export-target-size').value || 200) *
        (document.getElementById('export-target-unit').value === 'MB' ? 1024 * 1024 : 1024)
      );
      const baseName = (document.getElementById('export-filename').value.trim() || 'PishkhanSnap')
        .replace(/[\\/:*?"<>|]+/g, '-')
        .replace(/\.(png|jpe?g|webp|pdf)$/i, '');
      const comp = getCompositeCanvas();
      let blob;
      let actualWidth = width;
      let actualHeight = height;
      let withinTarget = true;

      if (format === 'pdf') {
        let prepared = ScannerEngine.resizeCanvas(comp, width, height, '#ffffff');
        let pdfQuality = quality;
        if (targetEnabled) {
          const fitted = await ScannerEngine.fitCanvasToTarget(prepared, {
            format: 'jpg', targetBytes: Math.max(8192, targetBytes - 4096),
            width, height, quality
          });
          prepared = fitted.canvas;
          actualWidth = fitted.width;
          actualHeight = fitted.height;
          pdfQuality = Math.max(pdfQuality, fitted.quality || 0.9);
        }
        const layout = document.getElementById('export-pdf-layout').value;
        blob = ScannerEngine.exportCanvasToPdfBlob(prepared, {
          quality: pdfQuality,
          pageSize: document.getElementById('export-pdf-page').value,
          orientation: layout.startsWith('landscape') ? 'landscape' : layout.startsWith('portrait') ? 'portrait' : 'auto',
          multipage: layout.includes('multipage'),
          marginMm: 8
        });
        withinTarget = !targetEnabled || blob.size <= targetBytes;
      } else if (targetEnabled) {
        const fitted = await ScannerEngine.fitCanvasToTarget(comp, {
          format, targetBytes, width, height, quality
        });
        blob = fitted.blob;
        actualWidth = fitted.width;
        actualHeight = fitted.height;
        withinTarget = fitted.withinTarget;
      } else {
        const encoded = await ScannerEngine.encodeCanvas(comp, { format, width, height, quality });
        blob = encoded.blob;
      }

      downloadBlob(blob, `${baseName}.${format}`);
      showToast(
        `فایل ${format.toUpperCase()} با ابعاد ${JalaliUtil.toPersianDigits(actualWidth)}×${JalaliUtil.toPersianDigits(actualHeight)} ` +
        `و حجم ${formatBytes(blob.size)} دانلود شد${withinTarget ? '.' : '؛ رسیدن به حجم هدف با حفظ خوانایی ممکن نشد.'}`,
        withinTarget ? 'success' : 'warning'
      );
      exportModal.hidden = true;
    } catch (err) {
      showToast(`ذخیره فایل ممکن نشد: ${err.message || err}`, 'error');
    } finally {
      btn.disabled = false;
    }
  });

  document.getElementById('btn-export-copy').addEventListener('click', async () => {
    const { width, height } = exportDimensions();
    try {
      const encoded = await ScannerEngine.encodeCanvas(getCompositeCanvas(), { format: 'png', width, height });
      await navigator.clipboard.write([new ClipboardItem({ 'image/png': encoded.blob })]);
      showToast('تصویر با ابعاد انتخابی در حافظه کپی شد.', 'success');
    } catch (err) {
      showToast(`کپی تصویر ممکن نشد: ${err.message || err}`, 'error');
    }
  });

  document.getElementById('portal-compress-select').addEventListener('change', async (e) => {
    const maxKb = Number(e.target.value);
    e.target.value = '';
    if (!maxKb || !canvas.width) return;
    try {
      const fitted = await ScannerEngine.fitCanvasToTarget(getCompositeCanvas(), {
        format: 'jpg',
        targetBytes: maxKb * 1024,
        quality: 0.92
      });
      downloadBlob(fitted.blob, `PortalReady_${Math.round(fitted.blob.size / 1024)}KB.jpg`);
      showToast(
        `فایل آماده آپلود با حجم ${formatBytes(fitted.blob.size)} و ابعاد ` +
        `${JalaliUtil.toPersianDigits(fitted.width)}×${JalaliUtil.toPersianDigits(fitted.height)} دانلود شد.`,
        fitted.withinTarget ? 'success' : 'warning'
      );
    } catch (err) {
      showToast(`فشرده‌سازی ممکن نشد: ${err.message || err}`, 'error');
    }
  });

  async function prepareOcrDataUrl(provider) {
    if (provider === 'dom_offline') return '';
    const prepared = ScannerEngine.prepareForOcr(canvas, provider);
    // OCR.space free tier caps files at 1MB; vision gateways also reject
    // or slow down on multi-megabyte screenshots. Fit under the cap while
    // keeping dimensions (quality is searched first).
    const targetBytes = provider === 'ocr_space' ? 940 * 1024 : 1750 * 1024;
    const fitted = await ScannerEngine.fitCanvasToTarget(prepared, {
      format: 'jpg',
      targetBytes,
      quality: 0.92,
      minQuality: 0.58
    });
    return await new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(reader.result);
      reader.onerror = reject;
      reader.readAsDataURL(fitted.blob);
    });
  }

  // ==================== DYNAMIC OCR & FIELD EXTRACTION ====================
  const ocrStatus = document.getElementById('ocr-status');

  document.getElementById('btn-run-ocr').addEventListener('click', async () => {
    if (!canvas.width) {
      showToast('ابتدا تصویری بارگذاری کنید.', 'warning');
      return;
    }
    settings = await PishkhanDB.getSettings();
    updateOcrProviderConfigNote();
    const selectedProvider = ocrSelect.value;
    ocrStatus.hidden = false;
    ocrStatus.className = 'ocr-status';
    ocrStatus.textContent = 'در حال استخراج هوشمند متن و کشف فیلدهای صفحه...';

    try {
      const res = await OcrEngine.extractTextAndFields({
        dataUrl: await prepareOcrDataUrl(selectedProvider),
        domText: currentMeta.domText || document.getElementById('meta-ocr-text').value,
        domFields: currentMeta.domFields || [],
        pageUrl: currentMeta.pageUrl,
        pageTitle: document.getElementById('meta-title').value || currentMeta.pageTitle,
        settings: { ...settings, ocrProvider: selectedProvider }
      });

      document.getElementById('meta-ocr-text').value = res.text;
      if (res.suggestedTitle && !document.getElementById('meta-title').value.trim()) {
        document.getElementById('meta-title').value = res.suggestedTitle;
      }
      if (res.category) {
        document.getElementById('meta-category').value = res.category;
      }
      dynamicFields = res.dynamicFields || [];
      renderDynamicFields();

      ocrStatus.textContent = `${JalaliUtil.toPersianDigits(dynamicFields.length)} فیلد متناسب با محتوای صفحه استخراج شد${res.modelUsed ? ` (${res.modelUsed})` : ''}.`;
      showToast('استخراج هوشمند با موفقیت انجام شد.', 'success');
    } catch (err) {
      ocrStatus.className = 'ocr-status error';
      ocrStatus.textContent = err.message;
    }
  });

  document.getElementById('btn-reparse').addEventListener('click', () => {
    const raw = document.getElementById('meta-ocr-text').value;
    const parsed = FieldExtractor.extractDynamicFields(
      raw,
      currentMeta.domFields || [],
      currentMeta.pageUrl,
      document.getElementById('meta-title').value
    );
    if (parsed.category) document.getElementById('meta-category').value = parsed.category;
    dynamicFields = parsed.dynamicFields;
    renderDynamicFields();
    showToast(`${JalaliUtil.toPersianDigits(dynamicFields.length)} فیلد از متن کشف شد.`, 'success');
  });

  // ==================== SAVE TO DATABASE & GOOGLE DRIVE ====================
  document.getElementById('btn-save-db').addEventListener('click', async () => {
    if (!canvas.width) {
      showToast('تصویری برای ذخیره وجود ندارد.', 'warning');
      return;
    }
    const btn = document.getElementById('btn-save-db');
    btn.disabled = true;
    try {
      const cleanDynamicFields = dynamicFields
        .map((f) => ({
          key: String(f.key || '').trim(),
          value: String(f.value || '').trim(),
          type: f.type || 'text'
        }))
        .filter((f) => f.key && f.value);

      const comp = getCompositeCanvas();
      // Re-saving an existing record must keep its identity: createdAt,
      // Drive sync state and thumbnail survive an edit.
      let existing = null;
      if (currentRecordId) {
        try { existing = await PishkhanDB.getCapture(currentRecordId); } catch (_) { /* new record */ }
      }
      const thumb = document.createElement('canvas');
      const tScale = Math.min(1, 320 / comp.width);
      thumb.width = Math.max(1, Math.round(comp.width * tScale));
      thumb.height = Math.max(1, Math.round(comp.height * tScale));
      thumb.getContext('2d').drawImage(comp, 0, 0, thumb.width, thumb.height);
      const record = {
        id: currentRecordId || undefined,
        pageTitle: document.getElementById('meta-title').value.trim() || 'سند بدون عنوان',
        pageUrl: currentMeta.pageUrl || '',
        mode: currentMeta.mode || 'editor',
        category: document.getElementById('meta-category').value.trim() || 'عمومی / سایر خدمات',
        jalaliDate: document.getElementById('meta-date').value.trim() || JalaliUtil.formatJalaliDate(new Date(), false),
        notes: document.getElementById('meta-notes').value.trim(),
        ocrText: document.getElementById('meta-ocr-text').value.trim(),
        dynamicFields: cleanDynamicFields,
        imageDataUrl: comp.toDataURL('image/png'),
        thumbDataUrl: thumb.toDataURL('image/jpeg', 0.7),
        createdAt: existing?.createdAt || new Date().toISOString(),
        syncStatus: existing?.syncStatus || 'pending',
        driveFileUrl: existing?.driveFileUrl || ''
      };

      const savedId = await PishkhanDB.saveCapture(record);
      currentRecordId = savedId;
      record.id = savedId;

      if (document.getElementById('chk-sync-drive').checked) {
        settings = await PishkhanDB.getSettings();
        if (settings.driveWebAppUrl) {
          showToast('ذخیره محلی انجام شد. در حال ارسال به گوگل درایو...', '');
          const syncRes = await DriveSync.uploadRecord(record, settings);
          if (syncRes.ok) {
            record.syncStatus = 'synced';
            record.driveFileUrl = syncRes.fileUrl || '';
            await PishkhanDB.saveCapture(record);
            showToast('سند در دیتابیس محلی و گوگل درایو ذخیره شد!', 'success');
          } else {
            showToast(`در دیتابیس محلی ذخیره شد (خطای درایو: ${syncRes.error})`, 'warning');
          }
        } else {
          showToast('در دیتابیس محلی ذخیره شد. (برای همگام‌سازی، لینک گوگل درایو را در داشبورد تنظیم کنید)', 'success');
        }
      } else {
        showToast('سند با موفقیت در دیتابیس محلی ذخیره شد.', 'success');
      }
    } catch (err) {
      showToast(`خطا در ذخیره: ${err.message}`, 'error');
    } finally {
      btn.disabled = false;
    }
  });

  document.getElementById('btn-go-dashboard').addEventListener('click', () => {
    window.location.href = 'dashboard.html';
  });

  // ==================== ADD TO MOHASEB INVOICE SESSION ====================
  document.getElementById('btn-add-session').addEventListener('click', async () => {
    if (typeof MohasebBridge === 'undefined') {
      showToast('ماژول محاسب بارگذاری نشده است.', 'error');
      return;
    }
    const btn = document.getElementById('btn-add-session');
    btn.disabled = true;
    try {
      const collectFields = () =>
        dynamicFields
          .map((f) => ({
            key: String(f.key || '').trim(),
            value: String(f.value || '').trim(),
            type: f.type || 'text'
          }))
          .filter((f) => f.key && f.value);
      let cleanFields = collectFields();
      let ocrText = document.getElementById('meta-ocr-text').value.trim() || currentMeta.domText || '';

      // Screenshot-only records (uploaded image / capture without DOM text)
      // have no text yet: run the smart extraction on the image FIRST, so a
      // single click takes the screenshot → fields/text → invoice session.
      if (!ocrText && !cleanFields.length && canvas.width && typeof OcrEngine !== 'undefined') {
        showToast('در حال استخراج متن و مبالغ از تصویر...', 'success');
        const st = await PishkhanDB.getSettings();
        const res = await OcrEngine.extractTextAndFields({
          dataUrl: await prepareOcrDataUrl(ocrSelect.value),
          domText: '',
          domFields: [],
          pageUrl: currentMeta.pageUrl,
          pageTitle: document.getElementById('meta-title').value || currentMeta.pageTitle,
          settings: { ...st, ocrProvider: ocrSelect.value }
        });
        document.getElementById('meta-ocr-text').value = res.text || '';
        if (res.category) document.getElementById('meta-category').value = res.category;
        dynamicFields = res.dynamicFields || [];
        renderDynamicFields();
        cleanFields = collectFields();
        ocrText = (res.text || '').trim();
      }

      if (!ocrText && !cleanFields.length) {
        showToast('متنی برای استخراج مبلغ پیدا نشد؛ ابتدا دکمهٔ «استخراج هوشمند» را روی تصویر اجرا کنید.', 'warning');
        return;
      }

      const res = await MohasebBridge.mergeCapture({
        fields: cleanFields,
        text: ocrText,
        captureId: currentRecordId || null,
        pageTitle: document.getElementById('meta-title').value.trim() || currentMeta.pageTitle || ''
      });
      const fa = (n) => JalaliUtil.toPersianDigits(n);
      let msg = `به جلسهٔ فاکتور محاسب اضافه شد: ${fa(res.addedItems)} ردیف مبلغی`;
      if (res.filled.length) msg += `، ${fa(res.filled.length)} فیلد مشتری/خودرو تکمیل شد`;
      if (res.conflicts.length) msg += `، ${fa(res.conflicts.length)} مقدار متفاوت (در داشبورد بررسی کنید)`;
      msg += '. ادامه و ارسال از داشبورد ← تب «فاکتور محاسب».';
      showToast(msg, 'success');
    } catch (err) {
      showToast(`خطا در افزودن به جلسه: ${err.message}`, 'error');
    } finally {
      btn.disabled = false;
    }
  });

  // ==================== SPECIAL PRINT STUDIO (real paper geometry) ====================
  const printModal = document.getElementById('print-modal');
  const previewContainer = document.getElementById('print-preview-container');
  const printOutputArea = document.getElementById('print-output-area');
  const PRINT_PAPERS_MM = {
    A3: [297, 420],
    A4: [210, 297],
    A5: [148, 210],
    A6: [105, 148],
    Letter: [215.9, 279.4],
    Legal: [215.9, 355.6],
    thermal80: [80, 297],
    thermal58: [58, 297]
  };

  function getPrintConfig(comp) {
    const paper = document.getElementById('print-paper').value;
    const orientChoice = document.getElementById('print-orient').value;
    const layout = document.getElementById('print-layout').value;
    const thermal = paper.startsWith('thermal');
    let [paperW, paperH] = PRINT_PAPERS_MM[paper] || PRINT_PAPERS_MM.A4;
    const orient = thermal
      ? 'portrait'
      : orientChoice === 'auto'
        ? (comp && comp.width > comp.height ? 'landscape' : 'portrait')
        : orientChoice;
    if (orient === 'landscape') [paperW, paperH] = [paperH, paperW];
    const marginMm = thermal ? 3 : Number(document.getElementById('print-margin').value || 10);
    const showHeader = document.getElementById('print-header').checked;
    const showFooter = document.getElementById('print-footer').checked;
    const reservedMm = (showHeader ? 11 : 0) + (showFooter ? 11 : 0);
    return {
      paper,
      thermal,
      orient,
      layout,
      paperW,
      paperH,
      marginMm,
      printableW: Math.max(20, paperW - marginMm * 2),
      printableH: Math.max(20, paperH - marginMm * 2 - reservedMm),
      colorMode: document.getElementById('print-color').value,
      scaleMode: document.getElementById('print-scale').value,
      showHeader,
      showFooter
    };
  }

  function preparePrintCanvas(comp, colorMode) {
    if (colorMode === 'grayscale') {
      return ScannerEngine.processDocumentScan(comp, {
        preset: 'crisp_gray', shadowStrength: 0, sharpness: 24, denoise: 8
      });
    }
    if (colorMode === 'highcontrast') {
      return ScannerEngine.processDocumentScan(comp, {
        preset: 'clean_bw', shadowStrength: 35, sharpness: 34, denoise: 10
      });
    }
    return comp;
  }

  function sliceCanvasForPrint(srcCanvas, config) {
    const sliceRatio = config.printableH / config.printableW;
    const sliceH = Math.max(80, Math.floor(srcCanvas.width * sliceRatio));
    if (srcCanvas.height <= sliceH * 1.08) return [srcCanvas];
    const slices = [];
    const overlap = Math.round(sliceH * 0.015);
    for (let y = 0; y < srcCanvas.height; y += sliceH - overlap) {
      const h = Math.min(sliceH, srcCanvas.height - y);
      const slice = document.createElement('canvas');
      slice.width = srcCanvas.width;
      slice.height = h;
      const sctx = slice.getContext('2d');
      sctx.fillStyle = '#ffffff';
      sctx.fillRect(0, 0, slice.width, h);
      sctx.drawImage(srcCanvas, 0, y, srcCanvas.width, h, 0, 0, srcCanvas.width, h);
      slices.push(slice);
      if (y + h >= srcCanvas.height) break;
    }
    return slices;
  }

  function printPageCount(comp, config) {
    if (config.layout !== 'multipage') return 1;
    const sliceH = Math.max(80, Math.floor(comp.width * config.printableH / config.printableW));
    return Math.max(1, Math.ceil(comp.height / (sliceH * 0.985)));
  }

  function updatePrintSizeNote(comp) {
    const config = getPrintConfig(comp);
    const pages = comp ? printPageCount(comp, config) : 1;
    const paperLabel = config.thermal
      ? `فیش ${JalaliUtil.toPersianDigits(config.paperW)} میلی‌متری`
      : `${config.paper} — ${JalaliUtil.toPersianDigits(config.paperW)}×${JalaliUtil.toPersianDigits(config.paperH)} میلی‌متر`;
    document.getElementById('print-size-note').textContent =
      `اندازه واقعی چاپ: ${paperLabel}، ${config.orient === 'landscape' ? 'افقی' : 'عمودی'}، ` +
      `ناحیه چاپ ${JalaliUtil.toPersianDigits(Math.round(config.printableW))}×${JalaliUtil.toPersianDigits(Math.round(config.printableH))} میلی‌متر، ` +
      `${JalaliUtil.toPersianDigits(pages)} صفحه. در پنجره چاپ مرورگر هم همین اندازه کاغذ را انتخاب کنید.`;
    return config;
  }

  async function renderPrintSheets(targetEl) {
    settings = await PishkhanDB.getSettings();
    const comp = getCompositeCanvas();
    const config = updatePrintSizeNote(comp);
    const prepared = preparePrintCanvas(comp, config.colorMode);
    const officeName = settings.officeName || 'دفتر پیشخوان خدمات دولت';
    const officeCode = settings.officeCode ? `کد دفتر: ${JalaliUtil.toPersianDigits(settings.officeCode)}` : '';
    const printDate = JalaliUtil.formatJalaliDateTime(new Date(), true);
    const footerSummary = dynamicFields
      .filter((f) => f.key && f.value)
      .slice(0, 3)
      .map((f) => `${f.key}: ${f.value}`)
      .join(' | ');

    targetEl.innerHTML = '';

    const makeSheet = (pageNum, totalPages) => {
      const sheet = document.createElement('div');
      sheet.className = `print-sheet ${config.thermal ? 'thermal' : ''} ${config.orient === 'landscape' ? 'landscape' : ''}`;
      const previewW = Math.round(Math.min(760, Math.max(170, config.paperW * 2.476)));
      sheet.style.setProperty('--paper-w', `${config.paperW}mm`);
      sheet.style.setProperty('--paper-h', `${config.paperH}mm`);
      sheet.style.setProperty('--paper-margin', `${config.marginMm}mm`);
      sheet.style.setProperty('--paper-ratio', `${config.paperW} / ${config.paperH}`);
      sheet.style.setProperty('--preview-w', `${previewW}px`);
      sheet.style.setProperty('--preview-margin', `${Math.max(4, Math.round(config.marginMm * previewW / config.paperW))}px`);

      if (config.showHeader) {
        const header = document.createElement('div');
        header.className = 'print-sheet-header';
        const right = document.createElement('span');
        right.textContent = `${officeName}${officeCode ? ' — ' + officeCode : ''}`;
        const left = document.createElement('span');
        left.textContent = `تاریخ چاپ: ${printDate}${totalPages > 1 ? ` (صفحه ${JalaliUtil.toPersianDigits(pageNum)} از ${JalaliUtil.toPersianDigits(totalPages)})` : ''}`;
        header.append(right, left);
        sheet.appendChild(header);
      }
      return sheet;
    };

    const appendFooter = (sheet) => {
      if (!config.showFooter) return;
      const footer = document.createElement('div');
      footer.className = 'print-sheet-footer';
      const summary = document.createElement('span');
      summary.textContent = footerSummary || document.getElementById('meta-title').value || '';
      const sign = document.createElement('span');
      sign.textContent = 'مهر و امضای دفتر: __________________';
      footer.append(summary, sign);
      sheet.appendChild(footer);
    };

    const makeImage = (srcCanvas) => {
      const img = document.createElement('img');
      img.alt = 'تصویر آماده چاپ';
      img.src = srcCanvas.toDataURL('image/jpeg', 0.95);
      if (config.scaleMode === 'fill') {
        img.className = 'fit-fill';
      } else if (config.scaleMode === 'actual') {
        img.className = 'fit-actual';
        img.style.width = `${srcCanvas.width / 96 * 25.4}mm`;
        img.style.height = 'auto';
        img.style.maxWidth = 'none';
        img.style.maxHeight = 'none';
      } else if (config.scaleMode !== 'fit') {
        img.style.width = `${Number(config.scaleMode)}%`;
        img.style.height = 'auto';
      }
      return img;
    };

    if (config.layout === 'multipage') {
      const slices = sliceCanvasForPrint(prepared, config);
      slices.forEach((slice, i) => {
        const sheet = makeSheet(i + 1, slices.length);
        const area = document.createElement('div');
        area.className = 'print-image-area';
        area.appendChild(makeImage(slice));
        sheet.appendChild(area);
        appendFooter(sheet);
        targetEl.appendChild(sheet);
      });
    } else if (config.layout === '2up' || config.layout === '4up') {
      const count = config.layout === '2up' ? 2 : 4;
      const sheet = makeSheet(1, 1);
      const grid = document.createElement('div');
      grid.className = `print-grid-${config.layout}`;
      for (let i = 0; i < count; i++) grid.appendChild(makeImage(prepared));
      sheet.appendChild(grid);
      appendFooter(sheet);
      targetEl.appendChild(sheet);
    } else {
      const sheet = makeSheet(1, 1);
      const area = document.createElement('div');
      area.className = 'print-image-area';
      area.appendChild(makeImage(prepared));
      sheet.appendChild(area);
      appendFooter(sheet);
      targetEl.appendChild(sheet);
    }
  }

  document.getElementById('btn-open-print').addEventListener('click', async () => {
    if (!canvas.width) {
      showToast('ابتدا تصویری بارگذاری کنید.', 'warning');
      return;
    }
    printModal.hidden = false;
    await renderPrintSheets(previewContainer);
  });

  document.getElementById('btn-close-print').addEventListener('click', () => {
    printModal.hidden = true;
  });
  printModal.addEventListener('click', (e) => {
    if (e.target === printModal) printModal.hidden = true;
  });
  window.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      if (!printModal.hidden) printModal.hidden = true;
      if (!scannerModal.hidden) scannerModal.hidden = true;
      if (!exportModal.hidden) exportModal.hidden = true;
    }
  });

  ['print-paper', 'print-orient', 'print-layout', 'print-color', 'print-margin', 'print-scale', 'print-header', 'print-footer']
    .forEach((id) => {
      document.getElementById(id).addEventListener('change', () => renderPrintSheets(previewContainer));
    });

  document.getElementById('btn-execute-print').addEventListener('click', async () => {
    const config = getPrintConfig(getCompositeCanvas());
    let styleEl = document.getElementById('ps-dynamic-print-style');
    if (!styleEl) {
      styleEl = document.createElement('style');
      styleEl.id = 'ps-dynamic-print-style';
      document.head.appendChild(styleEl);
    }
    // Exact millimetre page size with zero page margin: the sheet itself
    // carries the chosen margin, so Chrome cannot silently fall back to
    // the printer's stored paper (the old A5-looking output).
    const sizeRule = config.thermal
      ? `${config.paperW}mm auto`
      : `${config.paperW}mm ${config.paperH}mm`;
    styleEl.textContent = `@media print { @page { size: ${sizeRule}; margin: 0; } }`;

    await renderPrintSheets(printOutputArea);
    // Wait for the print images to decode before opening the dialog,
    // otherwise Chrome can paginate with unloaded image heights.
    await Promise.all(Array.from(printOutputArea.querySelectorAll('img')).map((img) =>
      img.complete ? Promise.resolve() : img.decode().catch(() => {})
    ));
    setTimeout(() => window.print(), 80);
  });

});
