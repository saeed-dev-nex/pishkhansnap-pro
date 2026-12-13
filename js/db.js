/**
 * PishkhanSnap Pro — IndexedDB Local Database & Dynamic Excel Export Layer
 * Stores screenshots + dynamic site-specific fields offline-first with full-text search
 * and dynamic Excel CSV columns!
 */
(function (global) {
  'use strict';

  const DB_NAME = 'PishkhanSnapDB';
  const DB_VERSION = 1;
  const STORE_CAPTURES = 'captures';

  // One shared connection per page: opening a fresh IndexedDB connection on
  // every API call leaks handles and can block future version upgrades.
  let dbPromise = null;
  function openDB() {
    if (dbPromise) return dbPromise;
    dbPromise = new Promise((resolve, reject) => {
      const req = indexedDB.open(DB_NAME, DB_VERSION);
      req.onupgradeneeded = (e) => {
        const db = e.target.result;
        if (!db.objectStoreNames.contains(STORE_CAPTURES)) {
          const store = db.createObjectStore(STORE_CAPTURES, { keyPath: 'id', autoIncrement: true });
          store.createIndex('category', 'category', { unique: false });
          store.createIndex('jalaliDate', 'jalaliDate', { unique: false });
          store.createIndex('syncStatus', 'syncStatus', { unique: false });
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => {
        dbPromise = null;
        reject(req.error);
      };
    });
    return dbPromise;
  }

  function getRecordFields(rec) {
    if (Array.isArray(rec.dynamicFields) && rec.dynamicFields.length > 0) {
      return rec.dynamicFields;
    }
    const legacy = [];
    if (rec.customerName) legacy.push({ key: 'نام مشتری', value: rec.customerName, type: 'text' });
    if (rec.nationalId) legacy.push({ key: 'کد ملی', value: rec.nationalId, type: 'code' });
    if (rec.mobile) legacy.push({ key: 'شماره موبایل', value: rec.mobile, type: 'phone' });
    if (rec.trackingCode) legacy.push({ key: 'کد پیگیری', value: rec.trackingCode, type: 'code' });
    if (rec.amount) legacy.push({ key: 'مبلغ', value: rec.amount, type: 'currency' });
    return legacy;
  }

  async function saveCapture(record) {
    const db = await openDB();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(STORE_CAPTURES, 'readwrite');
      const store = tx.objectStore(STORE_CAPTURES);
      const clean = { ...record };
      if (!clean.id) delete clean.id;
      const req = store.put(clean);
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
  }

  async function getCapture(id) {
    const db = await openDB();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(STORE_CAPTURES, 'readonly');
      const req = tx.objectStore(STORE_CAPTURES).get(Number(id));
      req.onsuccess = () => resolve(req.result || null);
      req.onerror = () => reject(req.error);
    });
  }

  async function getAllCaptures() {
    const db = await openDB();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(STORE_CAPTURES, 'readonly');
      const req = tx.objectStore(STORE_CAPTURES).getAll();
      req.onsuccess = () => {
        const list = req.result || [];
        list.sort((a, b) => new Date(b.createdAt || 0) - new Date(a.createdAt || 0));
        resolve(list);
      };
      req.onerror = () => reject(req.error);
    });
  }

  async function deleteCapture(id) {
    const db = await openDB();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(STORE_CAPTURES, 'readwrite');
      const req = tx.objectStore(STORE_CAPTURES).delete(Number(id));
      req.onsuccess = () => resolve(true);
      req.onerror = () => reject(req.error);
    });
  }

  function filterCaptures(records, { query = '', category = 'all', syncStatus = 'all' } = {}) {
    const q = JalaliUtil.toEnglishDigits(query.trim().toLowerCase());
    return records.filter((r) => {
      if (category !== 'all' && r.category !== category) return false;
      if (syncStatus !== 'all' && (r.syncStatus || 'pending') !== syncStatus) return false;
      if (!q) return true;
      const dynText = getRecordFields(r)
        .map((f) => `${f.key} ${f.value}`)
        .join(' ');
      const haystack = JalaliUtil.toEnglishDigits(
        [r.pageTitle, r.jalaliDate, r.category, r.notes, r.pageUrl, r.ocrText, dynText]
          .filter(Boolean)
          .join(' ')
          .toLowerCase()
      );
      return haystack.includes(q);
    });
  }

  const OCR_PROVIDER_IDS = [
    'dom_offline',
    'ocr_space',
    'openrouter_free',
    'ollama_local',
    'avalai',
    'gapgpt',
    'custom_openai'
  ];

  function emptyOcrProviderSettings() {
    return { endpoint: '', model: '', apiKey: '' };
  }

  function sanitizeOcrProviderSettings(value) {
    const source = value && typeof value === 'object' ? value : {};
    return {
      endpoint: String(source.endpoint || '').trim(),
      model: String(source.model || '').trim(),
      apiKey: String(source.apiKey || '').trim()
    };
  }

  const STAMP_IDS = ['office', 'copy', 'paid', 'secret'];
  const STAMP_SCALE_IDS = ['custom', ...STAMP_IDS];
  const STAMP_SHAPES = ['circle', 'square', 'rectangle'];
  // Preset Persian stamp fonts. These resolve to fonts installed on the
  // user's PC (no font files are bundled or fetched); the editor falls
  // back to Tahoma/Vazirmatn when a named font is not installed.
  const STAMP_FONTS = ['default', 'titr', 'zar', 'nazanin', 'nastaliq', 'koodak'];

  function defaultLineStyles() {
    return [
      { font: 'default', size: 100 },
      { font: 'default', size: 85 },
      { font: 'default', size: 85 }
    ];
  }

  function defaultStampDesigns() {
    const base = {
      shape: 'rectangle',
      line1: '',
      line2: '',
      line3: '',
      lineStyles: defaultLineStyles(),
      divider: true,
      doubleBorder: true,
      aspect: 2.0,
      rotation: -4
    };
    return {
      office: { ...base, color: '#0f4c81', showDate: true },
      copy: { ...base, color: '#b91c1c', showDate: true },
      paid: { ...base, color: '#15803d', showDate: true },
      secret: { ...base, color: '#991b1b', showDate: false }
    };
  }

  function sanitizeStampDesign(value, fallback) {
    const source = value && typeof value === 'object' ? value : {};
    const text = (v) => String(v || '').replace(/\s+/g, ' ').trim().slice(0, 80);
    const number = (v, min, max, def) => {
      const n = Number(v);
      return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : def;
    };
    // Per-line font/size. Migration: a v1.4.3-or-earlier design has no
    // lineStyles; a legacy single font/fontSize (if present) seeds all
    // three lines, otherwise the defaults apply.
    const legacyFont = STAMP_FONTS.includes(source.font) ? source.font : null;
    const legacySize = Number(source.fontSize ?? source.textSize);
    const rawStyles = Array.isArray(source.lineStyles) ? source.lineStyles : [];
    const fallbackStyles = fallback.lineStyles || defaultLineStyles();
    const lineStyles = [0, 1, 2].map((i) => {
      const raw = rawStyles[i] && typeof rawStyles[i] === 'object' ? rawStyles[i] : {};
      const rawFont = raw.font ?? (Array.isArray(source.lineFonts) ? source.lineFonts[i] : undefined);
      const rawSize = raw.size ?? (Array.isArray(source.lineSizes) ? source.lineSizes[i] : undefined);
      return {
        font: STAMP_FONTS.includes(rawFont)
          ? rawFont
          : legacyFont || fallbackStyles[i].font,
        size: number(
          rawSize,
          50,
          180,
          Number.isFinite(legacySize)
            ? Math.min(180, Math.max(50, legacySize))
            : fallbackStyles[i].size
        )
      };
    });
    return {
      shape: STAMP_SHAPES.includes(source.shape) ? source.shape : fallback.shape,
      color: /^#[0-9a-f]{6}$/i.test(String(source.color || '')) ? String(source.color).toLowerCase() : fallback.color,
      line1: text(source.line1),
      line2: text(source.line2),
      line3: text(source.line3),
      lineStyles,
      showDate: typeof source.showDate === 'boolean' ? source.showDate : fallback.showDate,
      divider: typeof source.divider === 'boolean' ? source.divider : fallback.divider,
      doubleBorder: typeof source.doubleBorder === 'boolean' ? source.doubleBorder : fallback.doubleBorder,
      aspect: number(source.aspect, 0.8, 3.2, fallback.aspect),
      rotation: number(source.rotation, -30, 30, fallback.rotation)
    };
  }

  function sanitizeStampDesigns(value) {
    const defaults = defaultStampDesigns();
    const source = value && typeof value === 'object' ? value : {};
    const designs = {};
    STAMP_IDS.forEach((id) => {
      designs[id] = sanitizeStampDesign(source[id], defaults[id]);
    });
    return designs;
  }

  /**
   * Per-stamp size (scale factor 0.5..1.8), one entry per stamp including
   * the uploaded image stamp. Migration: the old single global size
   * (settings.stampScale, or stampScalePercent) seeds every stamp's
   * initial size; after that each stamp scales independently.
   */
  function sanitizeStampScale(value, fallback) {
    const n = Number(value);
    const base = Number.isFinite(Number(fallback)) ? Number(fallback) : 1;
    return Number.isFinite(n) ? Math.min(1.8, Math.max(0.5, n)) : Math.min(1.8, Math.max(0.5, base));
  }

  function defaultStampScales(globalScale) {
    const scales = {};
    STAMP_SCALE_IDS.forEach((id) => {
      scales[id] = sanitizeStampScale(globalScale, 1);
    });
    return scales;
  }

  function sanitizeStampScales(value, legacyGlobalScale) {
    const source = value && typeof value === 'object' ? value : {};
    const scales = {};
    STAMP_SCALE_IDS.forEach((id) => {
      scales[id] = sanitizeStampScale(source[id], legacyGlobalScale);
    });
    return scales;
  }

  /**
   * OCR/AI configuration is stored per provider:
   *   ocrProviders: {
   *     avalai: { endpoint, model, apiKey },
   *     gapgpt: { endpoint, model, apiKey },
   *     ...
   *   }
   * The old single ocrEndpoint/ocrModel/ocrApiKey triple is migrated only
   * into the provider that was selected when it was saved. It is never
   * copied to the other providers, so one provider's key/model can no
   * longer leak into another provider's request.
   */
  function normalizeSettings(rawSettings) {
    const raw = rawSettings && typeof rawSettings === 'object' ? rawSettings : {};
    const defaults = {
      officeName: 'دفتر پیشخوان خدمات دولت',
      officeCode: '',
      customStampDataUrl: '',
      driveWebAppUrl: '',
      driveSecretToken: '',
      ocrProvider: 'dom_offline',
      mohasebBaseUrl: 'http://localhost:8000/api/',
      mohasebUsername: '',
      mohasebRulesJson: ''
    };
    const settings = { ...defaults, ...raw };
    if (!OCR_PROVIDER_IDS.includes(settings.ocrProvider)) {
      settings.ocrProvider = 'dom_offline';
    }

    const providers = {};
    OCR_PROVIDER_IDS.forEach((provider) => {
      providers[provider] = emptyOcrProviderSettings();
    });

    const storedProviders =
      raw.ocrProviders && typeof raw.ocrProviders === 'object' ? raw.ocrProviders : null;
    if (storedProviders) {
      Object.entries(storedProviders).forEach(([provider, value]) => {
        providers[provider] = sanitizeOcrProviderSettings(value);
      });
    } else if (raw.ocrEndpoint || raw.ocrModel || raw.ocrApiKey) {
      providers[settings.ocrProvider] = sanitizeOcrProviderSettings({
        endpoint: raw.ocrEndpoint,
        model: raw.ocrModel,
        apiKey: raw.ocrApiKey
      });
    }

    settings.stampDesigns = sanitizeStampDesigns(raw.stampDesigns);
    const legacyGlobalScale = Number.isFinite(Number(raw.stampScale))
      ? Number(raw.stampScale)
      : Number.isFinite(Number(raw.stampScalePercent))
        ? Number(raw.stampScalePercent) / 100
        : 1;
    settings.stampScales = sanitizeStampScales(raw.stampScales, legacyGlobalScale);
    // Compatibility mirror of the old global size (office stamp's scale).
    settings.stampScale = settings.stampScales.office;
    settings.ocrProviders = providers;
    // Compatibility mirrors for older callers. ocrProviders is the source
    // of truth; these three fields always describe the selected provider.
    const selected = providers[settings.ocrProvider] || emptyOcrProviderSettings();
    settings.ocrEndpoint = selected.endpoint;
    settings.ocrModel = selected.model;
    settings.ocrApiKey = selected.apiKey;
    return settings;
  }

  function getOcrProviderSettings(settings, provider) {
    const normalized = normalizeSettings(settings);
    const providerId = provider || normalized.ocrProvider;
    return {
      ...(normalized.ocrProviders[providerId] || emptyOcrProviderSettings())
    };
  }

  async function getSettings() {
    try {
      const res = await chrome.storage.local.get('ps_settings');
      return normalizeSettings(res.ps_settings || {});
    } catch (_) {
      return normalizeSettings({});
    }
  }

  async function saveSettings(newSettings) {
    const current = await getSettings();
    const patch = newSettings && typeof newSettings === 'object' ? newSettings : {};
    const merged = {
      ...current,
      ...patch,
      ocrProviders: { ...current.ocrProviders }
    };

    if (patch.stampDesigns && typeof patch.stampDesigns === 'object') {
      merged.stampDesigns = sanitizeStampDesigns({
        ...current.stampDesigns,
        ...patch.stampDesigns
      });
    }

    if (patch.stampScales && typeof patch.stampScales === 'object') {
      merged.stampScales = sanitizeStampScales({
        ...current.stampScales,
        ...patch.stampScales
      });
      merged.stampScale = merged.stampScales.office;
    }

    if (patch.ocrProviders && typeof patch.ocrProviders === 'object') {
      Object.entries(patch.ocrProviders).forEach(([provider, value]) => {
        merged.ocrProviders[provider] = {
          ...(merged.ocrProviders[provider] || emptyOcrProviderSettings()),
          ...sanitizeOcrProviderSettings({
            ...(merged.ocrProviders[provider] || {}),
            ...(value || {})
          })
        };
      });
    } else if (
      Object.prototype.hasOwnProperty.call(patch, 'ocrEndpoint') ||
      Object.prototype.hasOwnProperty.call(patch, 'ocrModel') ||
      Object.prototype.hasOwnProperty.call(patch, 'ocrApiKey')
    ) {
      // Legacy callers update only the provider named in the same patch
      // (or the currently selected provider), never every provider.
      const provider = patch.ocrProvider || current.ocrProvider;
      const existing = merged.ocrProviders[provider] || emptyOcrProviderSettings();
      merged.ocrProviders[provider] = sanitizeOcrProviderSettings({
        endpoint: Object.prototype.hasOwnProperty.call(patch, 'ocrEndpoint')
          ? patch.ocrEndpoint
          : existing.endpoint,
        model: Object.prototype.hasOwnProperty.call(patch, 'ocrModel')
          ? patch.ocrModel
          : existing.model,
        apiKey: Object.prototype.hasOwnProperty.call(patch, 'ocrApiKey')
          ? patch.ocrApiKey
          : existing.apiKey
      });
    }

    const normalized = normalizeSettings(merged);
    await chrome.storage.local.set({ ps_settings: normalized });
    return normalized;
  }

  /**
   * Builds dynamic Excel-compatible CSV columns automatically from all
   * discovered field titles across the exported records!
   */
  function exportToExcelCSV(records) {
    const dynamicKeySet = [];
    records.forEach((r) => {
      getRecordFields(r).forEach((f) => {
        if (f.key && !dynamicKeySet.includes(f.key)) {
          dynamicKeySet.push(f.key);
        }
      });
    });

    const baseHeaders = ['شناسه', 'تاریخ ثبت', 'دسته‌بندی', 'عنوان سند'];
    const tailHeaders = ['وضعیت گوگل درایو', 'لینک تصویر در درایو', 'آدرس سایت', 'یادداشت', 'متن کامل'];
    const allHeaders = [...baseHeaders, ...dynamicKeySet, ...tailHeaders];

    const escapeCell = (val) => {
      let s = String(val ?? '').replace(/\r?\n/g, ' ');
      // Neutralize spreadsheet formula injection: a leading =, +, -, @
      // (optionally after whitespace) would be executed by Excel/Sheets.
      if (/^\s*[=+\-@]/.test(s)) s = "'" + s;
      return `"${s.replace(/"/g, '""')}"`;
    };

    const rows = records.map((r) => {
      const fMap = {};
      getRecordFields(r).forEach((f) => {
        if (f.key) fMap[f.key] = f.value;
      });
      const row = [
        r.id,
        r.jalaliDate,
        r.category,
        r.pageTitle,
        ...dynamicKeySet.map((k) => fMap[k] || ''),
        r.syncStatus === 'synced' ? 'همگام‌شده' : 'در انتظار',
        r.driveFileUrl || '',
        r.pageUrl || '',
        r.notes || '',
        (r.ocrText || '').slice(0, 1500)
      ];
      return row.map(escapeCell).join(',');
    });

    return '\uFEFF' + [allHeaders.map(escapeCell).join(','), ...rows].join('\r\n');
  }

  global.PishkhanDB = {
    saveCapture,
    getCapture,
    getAllCaptures,
    deleteCapture,
    filterCaptures,
    getRecordFields,
    getSettings,
    saveSettings,
    normalizeSettings,
    getOcrProviderSettings,
    OCR_PROVIDER_IDS,
    STAMP_IDS,
    STAMP_SCALE_IDS,
    STAMP_FONTS,
    defaultStampDesigns,
    sanitizeStampDesigns,
    defaultStampScales,
    sanitizeStampScales,
    exportToExcelCSV
  };
})(typeof self !== 'undefined' ? self : window);
