/**
 * PishkhanSnap Pro — Mohaseb Bridge (پل محاسب‌پرو)
 * 1) Dedicated money extraction: label↔amount pairing, totals/discounts separated,
 *    Rial→Toman conversion (سامانه‌ها ریالی‌اند، محاسب تومانی است).
 * 2) Party mapping: free-form extracted fields → Mohaseb's fixed schema
 *    (customer: name/phone/national_id/address — vehicle: plate/vin/type/model/year).
 * 3) Service mapping rules: extracted label → Mohaseb catalog service.
 * 4) Invoice session (جلسه فاکتور): several captures accumulate into ONE session,
 *    then a single idempotent quick_create call sends it to Mohaseb for review.
 */
(function (global) {
  'use strict';

  // ==================== TEXT / NUMBER HELPERS ====================
  function toEn(str) {
    const s = String(str ?? '');
    return global.JalaliUtil ? JalaliUtil.toEnglishDigits(s) : s;
  }

  function normalizeFa(str) {
    return toEn(str)
      .replace(/ي/g, 'ی')
      .replace(/ك/g, 'ک')
      .replace(/[‌‏‎]/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();
  }

  function normKey(str) {
    return normalizeFa(str).replace(/\s+/g, '');
  }

  /**
   * Parse an amount value like "12,500,000 ریال" / "۱٬۲۵۰٬۰۰۰ تومان" / "340000".
   * Returns { amount:int, unit:'rial'|'toman'|null } or null.
   */
  function parseAmount(rawValue) {
    if (rawValue === null || rawValue === undefined) return null;
    let s = normalizeFa(rawValue);
    if (!s) return null;
    let unit = null;
    if (/ریال/.test(s)) unit = 'rial';
    else if (/تومان/.test(s)) unit = 'toman';
    s = s.replace(/ریال|تومان/g, ' ');
    const m = s.match(/(\d[\d,٬،.\s]*\d|\d+)/);
    if (!m) return null;
    let num = m[1].replace(/[,٬،\s]/g, '');
    if (num.includes('.')) {
      const parts = num.split('.');
      // "1.250.000" style: dots as thousand separators → join; "1250.5" → truncate fraction
      num = parts.every((p, i) => i === 0 || p.length === 3) ? parts.join('') : parts[0];
    }
    const amount = parseInt(num, 10);
    if (!Number.isFinite(amount) || amount <= 0) return null;
    return { amount, unit };
  }

  function toRial(parsed) {
    // Portals are Rial-denominated; a missing unit is assumed Rial (flagged in UI).
    return parsed.unit === 'toman' ? parsed.amount * 10 : parsed.amount;
  }

  function rialToToman(rial) {
    return Math.round(rial / 10);
  }

  // ==================== MONEY EXTRACTION ====================
  const MONEY_LABEL_RE = /مالیات|عوارض|کارمزد|بدهی|جریمه|هزینه|مبلغ|حق.?الزحمه|تعرفه|بیمه|خلافی|قیمت|پرداخت|دستمزد|بها|واریز/;
  const TOTAL_LABEL_RE = /جمع کل|مبلغ قابل پرداخت|قابل پرداخت|جمع مبالغ|مبلغ نهایی|مجموع|جمع بدهی|کل بدهی|جمع کل بدهی|مبلغ کل|مجموع کارمزد|جمع کارمزد|^جمع$|^مبلغ$|^کل$/;
  const DISCOUNT_LABEL_RE = /تخفیف/;
  // Labels that are identifiers, never money — even when their value is numeric
  // (شناسه مالیاتی ۱۴ رقمی یا شماره قبض نباید «مبلغ» شود).
  const ID_LABEL_RE = /شناسه|کد رهگیری|کد ملی|شماره قبض|شماره واریز|رهگیری|شماره ملی|کد پستی/;
  // Lines that merely mention an amount inside prose/instructions, not a charge.
  const JUNK_LINE_RE = /اطمینان دارید|کسر نشده|کلیک نمایید|دکمه|بر اساس|لغایت|پرداخت شده توسط|^پرداخت\s+\d|پرداخت\s+[\d,٬]+\s*ریال/;
  // Card titles on the etax portal — a bare «کارمزد» line under one of these
  // titles belongs to that card's service, not to a generic fee.
  const CARD_TITLES = ['مالیات نقل و انتقال', 'عوارض سالیانه', 'عوارض آزادراهی', 'خلافی', 'بیمه شخص ثالث', 'تعویض پلاک'];

  function isMoneyLabel(label) {
    const l = normalizeFa(label);
    return MONEY_LABEL_RE.test(l) || TOTAL_LABEL_RE.test(l) || DISCOUNT_LABEL_RE.test(l);
  }

  function classifyLabel(label) {
    const l = normalizeFa(label);
    if (DISCOUNT_LABEL_RE.test(l)) return 'discount';
    if (TOTAL_LABEL_RE.test(l)) return 'total';
    return 'fee';
  }

  /**
   * Extract money entries from extracted fields + raw page text.
   * Returns { fees:[], totals:[], discounts:[] } — each entry:
   * { label, amountRial, amountToman, unit, unitAssumed, raw }
   */
  function extractAmounts(text = '', fields = []) {
    const out = { fees: [], totals: [], discounts: [] };
    const seen = new Set();

    const addEntry = (label, parsed, raw) => {
      const cleanLabel = normalizeFa(label)
        .replace(/[:：(（]+$/, '')
        .replace(/\s*برابر است با\s*$/, '')
        .trim();
      if (!cleanLabel || cleanLabel.length < 2 || cleanLabel.length > 60) return;
      if (ID_LABEL_RE.test(cleanLabel)) return;
      // A Jalali year (۱۳۰۰–۱۴۱۰) under a سال/تاریخ label is a date, not money.
      if (!parsed.unit && parsed.amount >= 1300 && parsed.amount <= 1410 && /سال|تاریخ/.test(cleanLabel)) return;
      // A full date value (1405/07/14) is never an amount.
      if (/^\d{4}\/\d{1,2}\/\d{1,2}/.test(String(raw ?? '').trim())) return;
      const amountRial = toRial(parsed);
      const key = `${normKey(cleanLabel)}|${amountRial}`;
      if (seen.has(key)) return;
      // A heading that merely CONTAINS a fee label (e.g. the section title
      // «محاسبه مالیات نقل و انتقال» above the actual fee row) resolves to the
      // same service — treat it as the same charge, not a second line item.
      if (classifyLabel(cleanLabel) === 'fee') {
        const newSvc = normKey(resolveServiceTitleOnly(cleanLabel));
        const dupService = out.fees.some(
          (f) => f.amountRial === amountRial && normKey(resolveServiceTitleOnly(f.label)) === newSvc
        );
        if (dupService) return;
      }
      seen.add(key);
      const kind = classifyLabel(cleanLabel);
      const entry = {
        label: cleanLabel,
        amountRial,
        amountToman: rialToToman(amountRial),
        unit: parsed.unit,
        unitAssumed: !parsed.unit,
        raw: String(raw ?? '')
      };
      if (kind === 'total') out.totals.push(entry);
      else if (kind === 'discount') out.discounts.push(entry);
      else out.fees.push(entry);
    };

    // Pass 1 — structured fields (highest trust: real DOM values)
    if (Array.isArray(fields)) {
      fields.forEach((f) => {
        if (!f || !f.key || !f.value) return;
        if (ID_LABEL_RE.test(normalizeFa(f.key))) return;
        const parsed = parseAmount(f.value);
        if (!parsed) return;
        // Pure digit strings longer than 12 digits are identifiers, not money.
        if (!parsed.unit && String(parsed.amount).length > 12) return;
        if (f.type === 'currency' || parsed.unit || isMoneyLabel(f.key)) {
          addEntry(f.key, parsed, f.value);
        }
      });
    }

    // Pass 2 — raw text: "Label : Value" lines and stacked label/value lines
    const cleanText = toEn(text || '')
      .replace(/ي/g, 'ی')
      .replace(/ك/g, 'ک');
    const lines = cleanText
      .split(/\r?\n/)
      .map((l) => l.replace(/\s+/g, ' ').trim())
      .filter((l) => l && l.length <= 200);

    // Pass 2 — raw text: "Label : Value" lines and stacked label/value lines.
    // Track the current etax-style card title: a bare «کارمزد» line belongs to
    // the most recent card title above it (خلافی / عوارض سالیانه / …).
    let currentCard = '';
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      if (JUNK_LINE_RE.test(line)) continue;
      const cardHit = CARD_TITLES.find((t) => line === t || line.startsWith(t + ' '));
      if (cardHit && line.length <= 30 && !/\d/.test(line)) currentCard = cardHit;

      const colon = line.match(/^(.{2,48}?)[:：]\s*(.{1,60})$/);
      if (colon) {
        const parsed = parseAmount(colon[2]);
        if (parsed && (parsed.unit || isMoneyLabel(colon[1]))) {
          let lbl = colon[1].trim();
          if (/^(مبلغ\s+)?کارمزد$/.test(lbl) && currentCard) lbl = `${currentCard} (کارمزد)`;
          addEntry(lbl, parsed, colon[2]);
          continue;
        }
      }
      // Bare "number + unit" anywhere on the line; label = text before the number,
      // or the previous line when this line is only the amount.
      const bare = line.match(/(\d[\d,٬،.\s]*\d|\d+)\s*(ریال|تومان)/);
      if (bare) {
        const parsed = parseAmount(bare[0]);
        if (parsed) {
          let label = line.slice(0, bare.index).replace(/[:：\-]+$/, '').trim();
          if (!label && i > 0) {
            const prev = lines[i - 1];
            if (prev.length <= 48 && !/\d{4,}/.test(prev)) label = prev;
          }
          if (label && isMoneyLabel(label)) {
            if (/^(مبلغ\s+)?کارمزد$/.test(label) && currentCard) label = `${currentCard} (کارمزد)`;
            addEntry(label, parsed, bare[0]);
          }
        }
        continue;
      }
      // Stacked pair: money label on this line, pure amount on the next line.
      // The label may itself END with a bare «کارمزد» word (etax cards print
      // «کارمزد» and the amount on separate lines).
      if (
        i + 1 < lines.length &&
        line.length <= 48 &&
        isMoneyLabel(line) &&
        !/[:：]/.test(line)
      ) {
        const parsed = parseAmount(lines[i + 1]);
        if (parsed && lines[i + 1].replace(/[\d,٬،.\sریالتومان]/g, '').trim().length <= 2) {
          let label = line;
          if (/^(مبلغ\s+)?کارمزد$/.test(label) && currentCard) label = `${currentCard} (کارمزد)`;
          addEntry(label, parsed, lines[i + 1]);
          i++;
        }
      }
      // Colon-less same-line pair: «کارمزد 198,000 ریال» (number already consumed
      // by the bare pass above when a unit exists; this covers unit-less cells
      // like receipt tables «مبلغ واریز شده 20,800,000»).
      const sameLine = line.match(/^(.{2,40}?)\s+(\d[\d,٬،]{3,})$/);
      if (sameLine && isMoneyLabel(sameLine[1]) && !ID_LABEL_RE.test(sameLine[1])) {
        const parsed = parseAmount(sameLine[2]);
        if (parsed) {
          let lbl = sameLine[1].trim();
          if (/^(مبلغ\s+)?کارمزد$/.test(lbl) && currentCard) lbl = `${currentCard} (کارمزد)`;
          addEntry(lbl, parsed, sameLine[2]);
        }
      }
    }

    // Post-pass: with a discount present, a "fee" equal to another fee plus the
    // discount is the pre-discount gross (مبلغ عوارض ۷٬۷۰۰٬۰۰۰ = خالص + تخفیف) —
    // invoicing it would double-count.
    if (out.discounts.length && out.fees.length > 1) {
      for (const d of out.discounts) {
        out.fees = out.fees.filter(
          (f) => !out.fees.some((g) => g !== f && g.amountRial + d.amountRial === f.amountRial)
        );
      }
    }

    return out;
  }

  // ==================== PARTY / VEHICLE MAPPING ====================
  function extractPlateFromText(text) {
    // Normalize per line: normalizeFa collapses newlines, and the
    // stacked-boxes pass below needs real line boundaries.
    const linesArr = String(text || '').split(/\r?\n/).map((l) => normalizeFa(l)).filter(Boolean);
    const t = linesArr.join('\n');
    const m1 = t.match(/ایران\s*(\d{2})\s+(\d{3})\s+([آ-ی])\s+(\d{2})/);
    if (m1) return `${m1[4]} ${m1[3]} ${m1[2]} - ایران ${m1[1]}`;
    const m2 = t.match(/\b(\d{2})\s+([آ-ی])\s+(\d{3})\s+(?:ایران\s*)?(\d{2})\b/);
    if (m2) return `${m2[1]} ${m2[2]} ${m2[3]} - ایران ${m2[4]}`;
    // Compact form «ایران 41 - 181 م 35» or «41-181-م-35»
    const m3 = t.match(/ایران\s*(\d{2})\s*[-–]\s*(\d{3})\s+([آ-ی])\s+(\d{2})/);
    if (m3) return `${m3[4]} ${m3[3]} ${m3[2]} - ایران ${m3[1]}`;
    const m4 = t.match(/(\d{2})-(\d{3})-([آ-ی])-(\d{2})/);
    if (m4) return `${m4[4]} ${m4[3]} ${m4[2]} - ایران ${m4[1]}`;
    // Plate rendered as separate boxes/lines (receipts & certificates):
    // a run of lines [2-digit, 3-digit, single letter, 2-digit] possibly
    // preceded by «ایران NN».
    for (let i = 0; i + 3 < linesArr.length; i++) {
      const a = linesArr[i], b = linesArr[i + 1], c = linesArr[i + 2], d = linesArr[i + 3];
      if (/^\d{2}$/.test(a) && /^\d{3}$/.test(b) && /^[آ-ی]$/.test(c) && /^\d{2}$/.test(d)) {
        const region = (linesArr[i - 1] || '').match(/ایران\s*(\d{2})/);
        return `${a} ${c} ${b}${region ? ` - ایران ${region[1]}` : ''}`;
      }
    }
    // Motorcycle plates: a box like «699» over «67574»
    const moto = t.match(/\b(\d{3})\s+(\d{5})\b/);
    if (moto) return `${moto[1]} ${moto[2]} (موتورسیکلت)`;
    return '';
  }

  function cleanPhone(raw) {
    let d = toEn(raw).replace(/\D/g, '');
    if (d.startsWith('0098')) d = d.slice(4);
    if (d.startsWith('98') && d.length === 12) d = '0' + d.slice(2);
    if (d.startsWith('9') && d.length === 10) d = '0' + d;
    return d;
  }

  /**
   * Map free-form extracted fields to Mohaseb's customer + vehicle schema.
   * Returns { customer:{name,phone,national_id,address},
   *           vehicle:{plate,vin,type,model,year}, warnings:[string] }
   */
  function mapPartyFields(fields = [], text = '') {
    const warnings = [];
    const list = (Array.isArray(fields) ? fields : [])
      .filter((f) => f && f.key && f.value)
      .map((f) => ({ key: normalizeFa(f.key), value: normalizeFa(f.value), type: f.type || '' }));

    const pick = (patterns, excludeRe = null) => {
      for (const re of patterns) {
        const hit = list.find((f) => re.test(f.key) && (!excludeRe || !excludeRe.test(f.key)));
        if (hit) return hit.value;
      }
      return '';
    };

    // --- Customer ---
    let name = pick([/نام مالک/, /نام و نام خانوادگی/, /نام مشتری/, /نام متقاضی/, /نام دارنده/, /^نام$/], /کد|شماره|نام کاربری/);
    // Certificates print split name fields: «نام : امید» + «نام خانوادگی : گودرزی»
    // (either as extracted fields or as raw text lines).
    if (!name) {
      const first = pick([/^نام$/]);
      const last = pick([/نام خانوادگی/, /نام‌خانوادگی/]);
      if (first || last) name = [first, last].filter(Boolean).join(' ');
    }
    if (!name && text) {
      const tLines = String(text).split(/\r?\n/).map((l) => normalizeFa(l)).filter(Boolean);
      const grab = (re) => {
        const hit = tLines.find((l) => re.test(l));
        return hit ? hit.replace(/^.*?(نام خانوادگی|نام)\s*[:：]?\s*/, '').trim() : '';
      };
      const first = grab(/^نام\s*[:：]/);
      const last = grab(/نام خانوادگی\s*[:：]/);
      if (first || last) name = [first, last].filter(Boolean).join(' ');
    }
    let phone = '';
    const phoneField = list.find((f) => f.type === 'phone') || list.find((f) => /موبایل|تلفن همراه|شماره تماس/.test(f.key));
    if (phoneField) {
      phone = cleanPhone(phoneField.value);
      if (!/^09\d{9}$/.test(phone)) {
        warnings.push(`شماره موبایل استخراج‌شده معتبر نیست: ${phoneField.value}`);
        phone = phoneField.value;
      }
    }
    let nationalId = pick([/کد ملی/, /کدملی/, /شماره ملی/, /شناسه ملی/]).replace(/\D/g, '');
    if (nationalId && global.FieldExtractor && !FieldExtractor.isValidIranianNationalId(nationalId)) {
      warnings.push(`کد ملی استخراج‌شده رقم کنترلی معتبر ندارد: ${nationalId}`);
    }
    const address = pick([/آدرس/, /نشانی/, /محل سکونت/]);

    // --- Vehicle ---
    let plate = pick([/پلاک/]);
    if (!plate) plate = extractPlateFromText(text);
    const vinRaw = pick([/شاسی/, /شناسه خودرو/, /VIN/i]).replace(/\s+/g, '').toUpperCase();
    if (vinRaw.includes('*')) {
      warnings.push(`شماره شاسی/VIN ناقص (ماسک‌شده) است و ثبت نشد: ${vinRaw}`);
    }
    const vin = vinRaw.includes('*') ? '' : vinRaw;
    if (!vin && text) {
      // Masked VIN/chassis that only appears in raw text (certificates print
      // e.g. «IRE****406» next to a VIN label) — warn, never store it.
      const vm2 = String(text).match(/(?:VIN|شاسی)\s*[:：]?\s*\n?\s*([A-Za-z0-9*]{6,})/i);
      if (vm2 && vm2[1].includes('*')) {
        warnings.push(`شماره شاسی/VIN ناقص (ماسک‌شده) است و ثبت نشد: ${vm2[1].toUpperCase()}`);
      }
    }
    // etax layout: «کاربری / تیپ» = «سواری / T5-AT» → type = part before slash;
    // «سیستم / مدل» = «جویر / 1402» → model name = part before slash, year = 4-digit part.
    const usageTip = pick([/کاربری\s*\/\s*تیپ/, /کاربری/]);
    const usagePart = usageTip.split('/')[0].trim();
    const tipFromUsage = usageTip.includes('/') ? usageTip.split('/').slice(1).join('/').trim() : '';
    const vehicleType = usagePart || pick([/نوع خودرو/, /نوع وسیله/]);
    const sysModel = pick([/سیستم\s*\/\s*مدل/]);
    const sysPart = sysModel ? sysModel.split('/')[0].trim() : pick([/^سیستم$/, /سیستم خودرو/]);
    const tipPart = tipFromUsage || pick([/^تیپ$/, /تیپ خودرو/]);
    const modelPart = pick([/مدل خودرو/, /نام خودرو/]);
    const vehicleModel = modelPart || [sysPart, tipPart].filter(Boolean).join(' ');
    let yearRaw = pick([/سال ساخت/, /سال تولید/, /مدل سال/]);
    if (!yearRaw && sysModel) yearRaw = sysModel;
    if (!yearRaw) yearRaw = pick([/^مدل$/, /مدل خودرو/]);
    const yearMatch = yearRaw.match(/(1[34]\d{2}|20\d{2})/);
    const vehicleYear = yearMatch ? yearMatch[1] : '';

    return {
      customer: { name, phone, national_id: nationalId, address },
      vehicle: { plate, vin, type: vehicleType, model: vehicleModel, year: vehicleYear },
      warnings
    };
  }

  // ==================== SERVICE MAPPING RULES ====================
  const DEFAULT_RULES = [
    { pattern: 'مالیات نقل و انتقال', serviceTitle: 'مالیات نقل و انتقال خودرو' },
    { pattern: 'عوارض شهرداری', serviceTitle: 'عوارض شهرداری' },
    { pattern: 'عوارض سالیانه', serviceTitle: 'عوارض شهرداری' },
    { pattern: 'عوارض خودرو', serviceTitle: 'عوارض شهرداری' },
    { pattern: 'تعویض پلاک', serviceTitle: 'تعویض پلاک' },
    { pattern: 'خلافی', serviceTitle: 'خلافی خودرو' },
    { pattern: 'عوارض آزادراهی', serviceTitle: 'عوارض آزادراهی' },
    { pattern: 'بیمه شخص ثالث', serviceTitle: 'بیمه شخص ثالث' },
    { pattern: 'برگ سبز', serviceTitle: 'صدور برگ سبز' },
    { pattern: 'کارمزد', serviceTitle: 'کارمزد خدمات' }
  ];

  async function getRules() {
    let stored = '';
    try {
      if (typeof PishkhanDB !== 'undefined') {
        const s = await PishkhanDB.getSettings();
        stored = s.mohasebRulesJson || '';
      }
    } catch (_) { /* defaults */ }
    if (stored) {
      try {
        const parsed = JSON.parse(stored);
        if (Array.isArray(parsed)) {
          return parsed
            .filter((r) => r && r.pattern && r.serviceTitle)
            .map((r) => ({ pattern: String(r.pattern), serviceTitle: String(r.serviceTitle) }));
        }
      } catch (_) { /* fall through to defaults */ }
    }
    return DEFAULT_RULES.map((r) => ({ ...r }));
  }

  /**
   * Resolve a label to its service TITLE using only the static default rules
   * (synchronous; used inside extraction for duplicate detection).
   */
  function resolveServiceTitleOnly(label) {
    const labelNorm = normKey(label);
    for (const rule of DEFAULT_RULES) {
      if (rule.pattern && labelNorm.includes(normKey(rule.pattern))) return rule.serviceTitle;
    }
    return normalizeFa(label);
  }

  /**
   * Resolve an extracted amount label to a Mohaseb service.
   * Returns { serviceId, serviceTitle, mapped, service } — service is the full
   * catalog record (with price defaults) when the title matched the catalog.
   */
  function resolveService(label, rules = [], services = []) {
    const labelNorm = normKey(label);
    const findInCatalog = (title) => {
      const t = normKey(title);
      if (!t) return null;
      return (
        services.find((s) => normKey(s.title) === t) ||
        services.find((s) => normKey(s.title).includes(t) || t.includes(normKey(s.title))) ||
        null
      );
    };
    const wrap = (svc, fallbackTitle) =>
      svc
        ? { serviceId: svc.id, serviceTitle: svc.title, mapped: true, service: svc }
        : { serviceId: null, serviceTitle: fallbackTitle, mapped: false, service: null };
    for (const rule of rules) {
      if (rule.pattern && labelNorm.includes(normKey(rule.pattern))) {
        return wrap(findInCatalog(rule.serviceTitle), rule.serviceTitle);
      }
    }
    return wrap(findInCatalog(label), normalizeFa(label));
  }

  // A portal «کارمزد» line is the charge FOR a service, not the service's due:
  // «خلافی (کارمزد)» is the fee-part of the خلافی service, while a plain
  // «بدهی»/«مبلغ» line for the same service is its payable (main) amount.
  function isFeePartLabel(label) {
    return /کارمزد/.test(normalizeFa(label));
  }

  /**
   * Fill an item's catalog-driven fields from its service, exactly like
   * picking the service in Mohaseb's own invoice form: the extracted amount
   * stays in مبلغ پرداختی (main), while مبلغ استعلام (extra) and کارمزد
   * (commission) come from the service's stored defaults. Values the operator
   * already edited by hand (…Manual flags) are never overwritten.
   */
  function applyServiceDefaults(item, svc) {
    if (!svc) return item;
    item.serviceId = svc.id;
    item.serviceTitle = svc.title;
    item.mapped = true;
    if (!item.extraManual) item.extraToman = Number(svc.defaultExtraPrice || 0);
    if (!item.commissionManual) item.commissionToman = Number(svc.defaultCommission || 0);
    item.serviceDefaultMain = Number(svc.defaultMainPrice || 0);
    return item;
  }

  // ==================== INVOICE SESSION (جلسه فاکتور) ====================
  const SESSION_KEY = 'ps_invoice_session';
  const TOKENS_KEY = 'ps_mohaseb_tokens';
  const SERVICES_CACHE_KEY = 'ps_mohaseb_services';

  function newSession() {
    return {
      id: crypto.randomUUID(),
      createdAt: new Date().toISOString(),
      captureIds: [],
      sources: [],
      customer: { name: '', phone: '', national_id: '', address: '' },
      vehicle: { plate: '', vin: '', type: '', model: '', year: '' },
      items: [],
      totals: [],
      conflicts: [],
      warnings: [],
      sentInvoice: null
    };
  }

  async function getSession() {
    const res = await chrome.storage.local.get(SESSION_KEY);
    return res[SESSION_KEY] || null;
  }

  async function saveSession(session) {
    await chrome.storage.local.set({ [SESSION_KEY]: session });
    return session;
  }

  async function clearSession() {
    await chrome.storage.local.remove(SESSION_KEY);
  }

  /**
   * Merge one capture (fields + text) into the active session (created if none).
   * Customer/vehicle slots: first value wins; a different later value is kept
   * aside in session.conflicts so the operator decides — nothing is overwritten.
   */
  async function mergeCapture({ fields = [], text = '', captureId = null, pageTitle = '' } = {}) {
    let session = (await getSession()) || newSession();
    if (session.sentInvoice) session = newSession(); // a sent session is closed; start fresh
    const result = { session, addedItems: 0, filled: [], conflicts: [], amounts: null };

    const party = mapPartyFields(fields, text);
    party.warnings.forEach((w) => {
      if (!session.warnings.includes(w)) session.warnings.push(w);
    });

    const mergeSlots = (target, source, prefix) => {
      Object.keys(source).forEach((k) => {
        const val = source[k];
        if (!val) return;
        if (!target[k]) {
          target[k] = val;
          result.filled.push(`${prefix}.${k}`);
        } else if (normKey(target[k]) !== normKey(val)) {
          const conflict = { field: `${prefix}.${k}`, kept: target[k], ignored: val, from: pageTitle || '' };
          if (!session.conflicts.some((c) => c.field === conflict.field && c.ignored === conflict.ignored)) {
            session.conflicts.push(conflict);
            result.conflicts.push(conflict);
          }
        }
      });
    };
    mergeSlots(session.customer, party.customer, 'customer');
    mergeSlots(session.vehicle, party.vehicle, 'vehicle');

    const amounts = extractAmounts(text, fields);
    result.amounts = amounts;
    const rules = await getRules();
    const services = await getCachedServices();

    amounts.fees.forEach((fee) => {
      const resolved = resolveService(fee.label, rules, services);
      // Manual entry in Mohaseb has ONE row per service. When this fee and an
      // existing row resolve to the same catalog service, fold them together:
      // the payable (بدهی/مبلغ) part is مبلغ پرداختی, a «کارمزد» part becomes
      // the row's commission when the service itself defines none.
      if (resolved.serviceId) {
        const sibling = session.items.find((i) => i.serviceId === resolved.serviceId);
        if (sibling) {
          if (isFeePartLabel(fee.label)) {
            // A portal کارمزد for this service is the real charge for the
            // service — it supersedes the catalog's default commission
            // (unless the operator already typed a commission by hand).
            if (!sibling.commissionManual) {
              sibling.commissionToman = fee.amountToman;
              sibling.commissionFromPortal = true;
            }
          } else if (!isFeePartLabel(sibling.label)) {
            // two payable parts for one service: keep the larger as the due
            if (fee.amountToman > sibling.amountToman) {
              sibling.amountToman = fee.amountToman;
              sibling.amountRial = fee.amountRial;
              sibling.label = fee.label;
            }
          } else {
            // existing row is only the fee part; this payable becomes the due
            // and the fee part moves into the row's commission.
            if (!sibling.commissionManual) {
              sibling.commissionToman = sibling.amountToman;
              sibling.commissionFromPortal = true;
            }
            sibling.amountToman = fee.amountToman;
            sibling.amountRial = fee.amountRial;
            sibling.label = fee.label;
          }
          return;
        }
      }
      const dup = session.items.some(
        (i) => normKey(i.label) === normKey(fee.label) && i.amountRial === fee.amountRial
      );
      if (dup) return;
      const item = {
        uid: crypto.randomUUID(),
        label: fee.label,
        serviceId: resolved.serviceId,
        serviceTitle: resolved.serviceTitle,
        mapped: resolved.mapped,
        amountRial: fee.amountRial,
        amountToman: fee.amountToman,
        extraToman: 0,
        commissionToman: 0,
        unitAssumed: fee.unitAssumed,
        source: pageTitle || ''
      };
      if (resolved.service) applyServiceDefaults(item, resolved.service);
      session.items.push(item);
      result.addedItems++;
    });

    amounts.totals.forEach((t) => {
      const dup = session.totals.some(
        (x) => normKey(x.label) === normKey(t.label) && x.amountRial === t.amountRial
      );
      if (!dup) session.totals.push({ ...t, source: pageTitle || '' });
    });

    if (captureId && !session.captureIds.includes(captureId)) session.captureIds.push(captureId);
    if (pageTitle && !session.sources.includes(pageTitle)) session.sources.push(pageTitle);

    await saveSession(session);
    result.session = session;
    return result;
  }

  // ==================== MOHASEB API CLIENT ====================
  async function getSettingsSafe() {
    try {
      if (typeof PishkhanDB !== 'undefined') return await PishkhanDB.getSettings();
    } catch (_) { /* ignore */ }
    return {};
  }

  function baseUrl(settings) {
    let u = String(settings.mohasebBaseUrl || 'http://localhost:8000/api/').trim();
    if (!/^https?:\/\//i.test(u)) u = 'http://' + u;
    if (!u.endsWith('/')) u += '/';
    return u;
  }

  async function getTokens() {
    const res = await chrome.storage.local.get(TOKENS_KEY);
    return res[TOKENS_KEY] || null;
  }

  async function setTokens(tokens) {
    if (tokens) await chrome.storage.local.set({ [TOKENS_KEY]: tokens });
    else await chrome.storage.local.remove(TOKENS_KEY);
  }

  async function isLoggedIn() {
    const t = await getTokens();
    return !!(t && t.access);
  }

  async function login(username, password) {
    const settings = await getSettingsSafe();
    const res = await fetch(baseUrl(settings) + 'token/', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username, password })
    });
    if (!res.ok) {
      throw new Error('ورود به محاسب ناموفق بود. نام کاربری، گذرواژه و آدرس سرور را بررسی کنید.');
    }
    const data = await res.json();
    await setTokens({ access: data.access, refresh: data.refresh });
    return data;
  }

  async function logout() {
    await setTokens(null);
  }

  async function refreshTokens() {
    const tokens = await getTokens();
    if (!tokens || !tokens.refresh) return false;
    const settings = await getSettingsSafe();
    const res = await fetch(baseUrl(settings) + 'token/refresh/', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ refresh: tokens.refresh })
    });
    if (!res.ok) return false;
    const data = await res.json();
    await setTokens({ access: data.access, refresh: data.refresh || tokens.refresh });
    return true;
  }

  async function apiFetch(path, { method = 'GET', body = null } = {}) {
    const settings = await getSettingsSafe();
    const doCall = async () => {
      const tokens = await getTokens();
      const headers = { 'Content-Type': 'application/json' };
      if (tokens && tokens.access) headers['Authorization'] = `Bearer ${tokens.access}`;
      const opts = { method, headers };
      if (body !== null) opts.body = JSON.stringify(body);
      return fetch(baseUrl(settings) + path, opts);
    };
    let res = await doCall();
    if (res.status === 401) {
      if (await refreshTokens()) {
        res = await doCall();
      }
      if (res.status === 401) {
        throw new Error('نشست محاسب منقضی شده است. از تب «فاکتور محاسب» دوباره وارد شوید.');
      }
    }
    if (!res.ok) {
      let msg = `خطای سرور محاسب (${res.status})`;
      try {
        const err = await res.json();
        msg = err.detail || err.error || msg;
      } catch (_) { /* keep default */ }
      throw new Error(msg);
    }
    return res.json();
  }

  async function fetchServices() {
    const data = await apiFetch('services/');
    const list = Array.isArray(data) ? data : data.results || [];
    // Keep the FULL catalog record: the session must build invoice rows
    // exactly like manual entry in Mohaseb — picking a service there fills
    // main_price from the operator's amount and extra_price (مبلغ استعلام)
    // + commission from the service's stored defaults.
    const services = list
      .filter((s) => s && s.id && s.title && s.is_active !== false)
      .map((s) => ({
        id: s.id,
        title: s.title,
        defaultMainPrice: Number(s.default_main_price || 0),
        defaultExtraPrice: Number(s.default_extra_price || 0),
        defaultCommission: Number(s.default_commission || 0),
        hasExtra: !!s.has_extra,
        extraLabel: s.extra_label || '',
        commissionLabel: s.commission_label || 'کارمزد'
      }));
    await chrome.storage.local.set({ [SERVICES_CACHE_KEY]: services });
    return services;
  }

  async function getCachedServices() {
    try {
      const res = await chrome.storage.local.get(SERVICES_CACHE_KEY);
      return res[SERVICES_CACHE_KEY] || [];
    } catch (_) {
      return [];
    }
  }

  // ==================== SEND SESSION → QUICK_CREATE ====================
  /**
   * Re-resolve every item against a FRESH copy of the Mohaseb catalog, the
   * same list the manual invoice form loads: items merged while logged out
   * (or against a stale cache) get their service link + مبلغ استعلام +
   * کارمزد defaults here, so the invoice is built from the database's
   * services — not from whatever the extension happened to cache.
   */
  async function resolveSessionItems(session) {
    let services = [];
    try {
      services = await fetchServices();
    } catch (_) {
      services = await getCachedServices();
    }
    if (!services.length) return session;
    const rules = await getRules();
    (session.items || []).forEach((item) => {
      if (item.serviceId) {
        const svc = services.find((s) => s.id === item.serviceId);
        if (svc) applyServiceDefaults(item, svc);
        return;
      }
      const r = resolveService(item.label, rules, services);
      if (r.service) applyServiceDefaults(item, r.service);
      else {
        item.serviceTitle = r.serviceTitle;
        item.mapped = r.mapped;
      }
    });
    return session;
  }

  function buildPayload(session) {
    const items = (session.items || [])
      .filter((i) => i.amountToman > 0 || Number(i.extraToman || 0) > 0)
      .map((i) => {
        // Same shape as a manually-filled row: مبلغ پرداختی = the extracted
        // payable amount, مبلغ استعلام + کارمزد = the service's stored
        // defaults (or the operator's edits in the session review).
        const item = {
          service_title_snapshot: i.serviceTitle || i.label,
          quantity: 1,
          main_price: i.amountToman,
          extra_price: Number(i.extraToman || 0),
          commission: Number(i.commissionToman || 0),
          notes: `مبلغ اصلی: ${Number(i.amountRial).toLocaleString('en-US')} ریال — استخراج خودکار${i.source ? ` از «${i.source}»` : ''}`
        };
        if (i.serviceId) item.service = i.serviceId;
        return item;
      });
    const payload = {
      customer_name: session.customer.name || '',
      status: 'pending',
      idempotency_key: session.id,
      description: 'ایجادشده از جلسهٔ استخراج پیشخوان‌اسنپ پرو',
      items
    };
    if (session.customer.phone) payload.customer_phone = session.customer.phone;
    if (session.vehicle.plate) payload.vehicle_plate = session.vehicle.plate;
    if (session.vehicle.vin) payload.vehicle_vin = session.vehicle.vin;
    if (session.vehicle.type) payload.vehicle_type = session.vehicle.type;
    if (session.vehicle.model) payload.vehicle_model = session.vehicle.model;
    if (session.vehicle.year) payload.vehicle_year = session.vehicle.year;
    return payload;
  }

  async function sendSession(session) {
    if (!session || !session.customer.name) {
      throw new Error('نام مشتری در جلسه خالی است؛ ابتدا از یک اسکرین‌شات به جلسه اضافه کنید یا دستی وارد کنید.');
    }
    if (!session.items || session.items.filter((i) => i.amountToman > 0 || Number(i.extraToman || 0) > 0).length === 0) {
      throw new Error('جلسه هیچ ردیف مبلغی ندارد.');
    }
    await resolveSessionItems(session);
    const res = await apiFetch('invoices/quick_create/', { method: 'POST', body: buildPayload(session) });
    // quick_create only accepts name+phone for the customer; enrich a NEW
    // customer with the extracted national id / address (best-effort).
    if (
      res.customer &&
      res.customer.id &&
      res.customer.is_new &&
      (session.customer.national_id || session.customer.address)
    ) {
      try {
        await apiFetch(`customers/${res.customer.id}/`, {
          method: 'PATCH',
          body: {
            national_id: session.customer.national_id || '',
            address: session.customer.address || ''
          }
        });
      } catch (_) { /* enrichment is optional; the invoice itself succeeded */ }
    }
    session.sentInvoice = {
      id: res.invoice ? res.invoice.id : null,
      number: res.invoice ? res.invoice.invoice_number : '',
      at: new Date().toISOString()
    };
    await saveSession(session);
    return res;
  }

  global.MohasebBridge = {
    normalizeFa,
    parseAmount,
    extractAmounts,
    mapPartyFields,
    extractPlateFromText,
    DEFAULT_RULES,
    getRules,
    resolveService,
    applyServiceDefaults,
    resolveSessionItems,
    newSession,
    getSession,
    saveSession,
    clearSession,
    mergeCapture,
    login,
    logout,
    isLoggedIn,
    apiFetch,
    fetchServices,
    getCachedServices,
    buildPayload,
    sendSession
  };
})(typeof self !== 'undefined' ? self : window);
