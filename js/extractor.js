/**
 * PishkhanSnap Pro — Dynamic Content-Adaptive Field Extractor (v2)
 * Handles:
 * 1. DOM-scraped fields (inputs, tables, stacked SPA cards, service summary cards)
 * 2. Single-line "Label : Value" pairs
 * 3. Two-line stacked pairs (Label on line N, Value on line N+1 — e.g. etax, sakha, sana)
 * 4. Iranian License Plates (پلاک خودرو), National ID (Mod-11), Mobile, Sheba, Card, Currency
 */
(function (global) {
  'use strict';

  const FIELD_TYPES = {
    text: 'متن',
    code: 'کد / شناسه',
    number: 'عدد',
    currency: 'مبلغ',
    date: 'تاریخ',
    phone: 'تلفن / موبایل',
    status: 'وضعیت',
    url: 'لینک / ایمیل'
  };

  const NOISE_KEYS_RE = /^(ورود|خروج|بستن|تایید|انصراف|جستجو|جستجوی مجدد|منو|خانه|صفحه اصلی|قبلی|بعدی|استعلام|استعلام بدهی|استعلام دیون انتخابی|پرداخت|کپی|جدیدترین|سوالی داری بپرس|ابتدا دیون الزامی را پرداخت نمایید|اطلاعات فنی خودرو|قصد نقل و انتقال خودرو را دارم|بیشتر|کمتر|مشاهده|دانلود|چاپ|پرینت|ثبت|ذخیره|ویرایش|حذف|توجه|تذکر|نکته|قوانین|راهنما|هشدار)$/i;

  const STACKED_LABEL_RE = /(شماره|کد|شناسه|نام|مبلغ|تاریخ|مدل|تیپ|سیستم|کلاسه|گروه|پلاک|بدهی|کارمزد|وضعیت|آدرس|مرکز|رشته|مرحله|نوع|مقدار|جمع|مجموع|کاربری|مالک|شعبه|حساب|شبا|تلفن|موبایل|پستی|تحویل|صدور|انقضا|تحصیل|مقطع|استان|شهر|مالیات|عوارض|خلافی|بیمه|تخلف|پرونده|رهگیری|پیگیری|به‌روز\s*رسانی|به\s*روز\s*رسانی|\/)/i;

  function normalizeText(raw) {
    if (!raw) return '';
    return JalaliUtil.toEnglishDigits(String(raw))
      .replace(/ي/g, 'ی')
      .replace(/ك/g, 'ک')
      // Persian thousand separator (٬) and Arabic comma between digits are
      // amount separators, not punctuation: ۴٬۵۵۰٬۰۰۰ -> 4,550,000.
      .replace(/\u066c/g, ',')
      .replace(/(\d)\u060c(?=\d)/g, '$1,')
      .replace(/[\u200c\u200f\u200e]+/g, ' ')
      .replace(/[ \t]+/g, ' ');
  }

  const JALALI_MONTH_NAMES = [
    'فروردین', 'اردیبهشت', 'خرداد', 'تیر', 'مرداد', 'شهریور',
    'مهر', 'آبان', 'آذر', 'دی', 'بهمن', 'اسفند'
  ];

  // Amounts as OCR of Persian invoices actually prints them: Persian or
  // Latin digits (already normalised to Latin), thousand separators ٬ / ,
  // (normalised to ,), then the unit. «۴٬۵۵۰٬۰۰۰ تومان», «۸۹۴,۰۰۰ تومان»,
  // «0 تومان», «12,500,000 ریال».
  const AMOUNT_RE = /(\d{1,3}(?:,\d{3})+|\d+)\s*(تومان|ریال)/g;

  function parseAmountsInLine(line) {
    const out = [];
    const re = new RegExp(AMOUNT_RE.source, 'g');
    let m;
    while ((m = re.exec(String(line || ''))) !== null) {
      const value = parseInt(m[1].replace(/,/g, ''), 10);
      if (Number.isFinite(value)) out.push({ value, unit: m[2], raw: m[0] });
    }
    return out;
  }

  function formatAmount(amount) {
    return `${amount.value.toLocaleString('en-US')} ${amount.unit}`;
  }

  function isValidIranianNationalId(code) {
    const clean = String(code || '').replace(/\D/g, '');
    if (clean.length !== 10) return false;
    if (/^(\d)\1{9}$/.test(clean)) return false;
    const check = parseInt(clean[9], 10);
    let sum = 0;
    for (let i = 0; i < 9; i++) {
      sum += parseInt(clean[i], 10) * (10 - i);
    }
    const rem = sum % 11;
    return rem < 2 ? check === rem : check === 11 - rem;
  }

  function inferFieldType(key, value) {
    const k = normalizeText(key).toLowerCase();
    const v = normalizeText(value).trim();

    if (/^(فاقد بدهی|دارای بدهی|پرداخت شده|تسویه شده|فعال|غیرفعال|تایید شده|در انتظار)/.test(v) || /وضعیت|مرحله|نتیجه|status/i.test(k)) {
      return 'status';
    }
    if (/(ریال|تومان)/.test(v)) {
      return 'currency';
    }
    if (
      /^1[34]\d{2}[\/\-]\d{1,2}[\/\-]\d{1,2}/.test(v) ||
      new RegExp(`\\d{1,2}\\s+(${JALALI_MONTH_NAMES.join('|')})\\s+1[34]\\d{2}`).test(v) ||
      /تاریخ|زمان|تولد|انقضا|به روز رسانی|date/i.test(k)
    ) {
      return 'date';
    }
    if (/موبایل|تلفن|همراه|تماس|شماره تماس|phone|mobile/i.test(k) || /^09\d{9}$/.test(v.replace(/\s+/g, ''))) {
      return 'phone';
    }
    if (/کد|شناسه|شماره|رهگیری|پیگیری|پلاک|شبا|کارت|پرونده|پستی|مرجع|سفارش|پذیرش|id|code/i.test(k) || /^[A-Za-z0-9\-]{6,}$/.test(v)) {
      return 'code';
    }
    if (/مبلغ|ریال|تومان|هزینه|بدهی|جریمه|قیمت|جمع|کارمزد|عوارض|مالیات/i.test(k)) {
      return 'currency';
    }
    if (/ایمیل|پست الکترونیک|سایت|آدرس اینترنتی|email|url/i.test(k) || /@|^https?:\/\//i.test(v)) {
      return 'url';
    }
    if (/^[\d,،.]+$/.test(v)) {
      return 'number';
    }
    return 'text';
  }

  function detectCategory(text, url, pageTitle = '') {
    const combined = normalizeText(`${pageTitle} ${text} ${url || ''}`).toLowerCase();
    const rules = [
      { cat: 'سخا / نظام وظیفه و پلیس', keys: ['sakha', 'سخا', 'پلیس', 'ناجا', 'فراجا', 'پاسپورت', 'گذرنامه', 'گواهینامه'] },
      { cat: 'ثنا / قوه قضائیه', keys: ['adliran', 'sana', 'ثنا', 'ابلاغیه', 'قضائیه', 'دادگستری', 'سوء پیشینه'] },
      { cat: 'خلافی و امور خودرو', keys: ['etax', 'دیون قانونی', 'وسائط نقلیه', 'خلافی', 'پلاک', 'تعویض پلاک', 'عوارض آزادراه', 'مالیات نقل و انتقال', 'راهور', 'خودرو', 'بیمه شخص ثالث'] },
      { cat: 'املاک و اسکان', keys: ['amlak', 'املاک و اسکان', 'کد پستی', 'ملک', 'اجاره نامه', 'کد رهگیری ملک'] },
      { cat: 'قبوض و انشعابات', keys: ['قبض', 'آب و فاضلاب', 'برق', 'گاز', 'شناسه قبض', 'شناسه پرداخت', 'کنتور', 'انشعاب'] },
      { cat: 'سیم‌کارت و مخابرات', keys: ['همراه اول', 'ایرانسل', 'رایتل', 'مخابرات', 'سیم کارت', 'mci', 'irancell', 'rightel'] },
      { cat: 'بانکی و مالیاتی', keys: ['مالیات', 'tax.gov', 'شبا', 'تراکنش', 'رسید پرداخت', 'شاپرک', 'بانک', 'واریز'] },
      { cat: 'آموزشی / حوزوی / دانشگاهی', keys: ['پذیرش', 'طلاب', 'حوزه علمیه', 'دانشگاه', 'سنجش', 'کارنامه', 'ثبت نام', 'دانشجو', 'آموزش و پرورش'] }
    ];
    for (const rule of rules) {
      if (rule.keys.some((k) => combined.includes(k))) {
        return rule.cat;
      }
    }
    return 'عمومی / سایر خدمات';
  }

  function extractIranianPlate(text) {
    // Pattern 1: "ایران 41 897 م 31" or "31 م 897 ایران 41" across lines or spaces
    const m1 = text.match(/ایران\s*(\d{2})\s+(\d{3})\s+([آ-ی])\s+(\d{2})/);
    if (m1) return `${m1[4]} ${m1[3]} ${m1[2]} - ایران ${m1[1]}`;
    const m2 = text.match(/\b(\d{2})\s+([آ-ی])\s+(\d{3})\s+(?:ایران\s*)?(\d{2})\b/);
    if (m2) return `${m2[1]} ${m2[2]} ${m2[3]} - ایران ${m2[4]}`;
    return '';
  }

  /**
   * Document/invoice pass (v1.4.2).
   *
   * The generic label:value and stacked-pair passes cannot read an invoice:
   * its data lives in table rows («۱ خلافی ۱ ۴٬۴۸۰٬۰۰۰ تومان ۷۰٬۰۰۰ تومان
   * ۴٬۵۵۰٬۰۰۰ تومان»), colon-less totals («جمع قابل پرداخت ۸٬۱۹۰٬۰۰۰ تومان»),
   * month-name dates («۲۷ مهر ۱۴۰۵») and an unlabelled customer name at the
   * top. On a live mohaseb-pro invoice that meant 2 fields out of ~15.
   * This pass runs first and claims those shapes explicitly; the generic
   * passes then fill in whatever is left (dedup is by key in addField).
   */
  function extractDocumentFields(lines, text, addField) {
    const consumed = new Set();
    const isInvoiceLike =
      /INV-\d+/i.test(text) || /جمع قابل پرداخت|فاکتور|جمع خدمات/.test(text);

    // Invoice number: INV-00055 (also «شماره فاکتور 12345»).
    const inv = text.match(/\bINV-\d+\b/i);
    if (inv) addField('شماره فاکتور', inv[0].toUpperCase(), 'code');

    // --- Dates: month-name («27 مهر 1405») and numeric («1405/09/22»),
    // assigned by the words around them so the payment date in the
    // «دریافت … در تاریخ 27 مهر 1405» note never lands in «تاریخ صدور».
    const dateKeyFor = (ctx) => {
      if (/صدور|صادر/.test(ctx)) return 'تاریخ صدور';
      if (/دریافت|پرداخت|نقدی|واریز|تسویه/.test(ctx)) return 'تاریخ پرداخت';
      if (/انقضا|اعتبار/.test(ctx)) return 'تاریخ انقضا';
      if (/تولد/.test(ctx)) return 'تاریخ تولد';
      if (/سررسید/.test(ctx)) return 'تاریخ سررسید';
      if (/ثبت/.test(ctx)) return 'تاریخ ثبت سند';
      return null;
    };
    const monthRe = new RegExp(`(\\d{1,2})\\s+(${JALALI_MONTH_NAMES.join('|')})\\s+(1[34]\\d{2})`, 'g');
    const numericRe = /\b(1[34]\d{2})[\/\-](\d{1,2})[\/\-](\d{1,2})\b/g;
    const usedDateKeys = new Set();
    const addDate = (key, value) => {
      let k = key;
      let n = 2;
      while (usedDateKeys.has(k)) k = `${key} ${n++}`;
      usedDateKeys.add(k);
      addField(k, value, 'date');
    };
    lines.forEach((line, i) => {
      const ctx = `${i > 0 ? lines[i - 1] : ''} ${line}`;
      let m;
      const mre = new RegExp(monthRe.source, 'g');
      while ((m = mre.exec(line)) !== null) {
        const key = dateKeyFor(ctx) || (isInvoiceLike && !usedDateKeys.has('تاریخ صدور') ? 'تاریخ صدور' : 'تاریخ سند');
        addDate(key, `${parseInt(m[1], 10)} ${m[2]} ${m[3]}`);
      }
      const nre = new RegExp(numericRe.source, 'g');
      while ((m = nre.exec(line)) !== null) {
        const key = dateKeyFor(ctx) || (isInvoiceLike && !usedDateKeys.has('تاریخ صدور') ? 'تاریخ صدور' : 'تاریخ سند');
        addDate(key, `${m[1]}/${m[2].padStart(2, '0')}/${m[3].padStart(2, '0')}`);
      }
    });

    // --- Labelled totals/fees, colon or not, amount on the same line or
    // the next one («جمع قابل پرداخت» / «۸٬۱۹۰٬۰۰۰ تومان» stacked).
    const TOTAL_LABELS = [
      [/جمع قابل پرداخت|مبلغ قابل پرداخت|قابل پرداخت/, 'جمع قابل پرداخت'],
      [/جمع خدمات/, 'جمع خدمات'],
      [/جمع کل|جمع فاکتور|مبلغ کل/, 'جمع کل'],
      [/مالیات بر ارزش افزوده/, 'مالیات بر ارزش افزوده'],
      [/تخفیف/, 'تخفیف'],
      [/کارمزد/, 'کارمزد']
    ];
    lines.forEach((line, i) => {
      for (const [re, key] of TOTAL_LABELS) {
        if (!re.test(line)) continue;
        let amounts = parseAmountsInLine(line);
        let amountLine = i;
        if (!amounts.length && i + 1 < lines.length) {
          amounts = parseAmountsInLine(lines[i + 1]);
          amountLine = i + 1;
        }
        if (amounts.length) {
          const best = amounts.reduce((a, b) => (b.value > a.value ? b : a));
          addField(key, formatAmount(best), 'currency');
          consumed.add(i);
          consumed.add(amountLine);
        }
        break;
      }
    });

    // --- Payment-received note: «دریافت ۴۰۰٬۰۰۰ تومان از طریق نقدی …».
    lines.forEach((line, i) => {
      if (consumed.has(i)) return;
      if (!/دریافت|از طریق نقدی|پرداخت نقدی/.test(line)) return;
      const amounts = parseAmountsInLine(line);
      if (amounts.length) {
        addField('مبلغ دریافتی', formatAmount(amounts[0]), 'currency');
        consumed.add(i);
      }
    });

    // --- Service table rows. A row carries 1–3 amounts (پرداختی /
    // استعلامی / جمع ردیف); the row total is the largest of them in both
    // logical and visual (RTL-reversed) OCR order, so take the max.
    const ROW_STOP_RE = /^(خدمت|تعداد|مبلغ|جمع|جمع ردیف|مبلغ پرداختی|مبلغ استعلامی|توضیحات|توضیحات پرداخت|ردیف|شرح|عنوان)$/;
    const KNOWN_SERVICE_RE = /خلافی|شهرداری|عوارض|مالیات|طرح ترافیک|بیمه|ثبت|صدور|استعلام|خدمات|کارمزد|جریمه|پلاک|سمیع|همفکران/;
    const usedRowNames = new Map();
    lines.forEach((line, i) => {
      if (consumed.has(i)) return;
      const amounts = parseAmountsInLine(line);
      if (!amounts.length) return;
      // Header row («# خدمت تعداد مبلغ پرداختی …») has no amounts, but a
      // totals/prose line must not become a service either.
      if (/قابل پرداخت|جمع خدمات|توضیحات|دریافت|به حروف|مدت اعتبار/.test(line)) return;
      const name = line
        .replace(new RegExp(AMOUNT_RE.source, 'g'), ' ')
        .replace(/\bINV-\d+\b/gi, ' ')
        .replace(/(^|\s)\d+(\s|$)/g, ' ') // row number / quantity
        .replace(/[|:#\-–—_]+/g, ' ')
        .replace(/\s+/g, ' ')
        .trim();
      if (!name || name.length < 2 || name.length > 45) return;
      if (!/[\u0600-\u06FF]/.test(name)) return;
      if (ROW_STOP_RE.test(name) || name.split(' ').length > 6) return;
      // Single-amount lines are only rows when they look like one: a known
      // service word or a leading/trailing row number. Multi-amount lines
      // are table rows by shape.
      const hasRowNumber = /^\d+\s/.test(line) || /\s\d+$/.test(line);
      if (amounts.length < 2 && !KNOWN_SERVICE_RE.test(name) && !hasRowNumber) return;
      const total = amounts.reduce((a, b) => (b.value > a.value ? b : a));
      const seen = usedRowNames.get(name) || 0;
      usedRowNames.set(name, seen + 1);
      addField(seen ? `${name} (${seen + 1})` : name, formatAmount(total), 'currency');
      consumed.add(i);
    });

    // --- Customer name: labelled («نام مشتری: …») anywhere, or — only on
    // invoice-like documents — the unlabelled name line near the top
    // («اشرف عباس زاده (صیدی)»).
    let customerFound = false;
    for (const line of lines) {
      const m = line.match(/(?:نام مشتری|مشتری|نام و نام خانوادگی|خریدار|گیرنده|صاحب حساب)\s*[:：]?\s+(.{2,45})$/);
      if (m && /[\u0600-\u06FF]/.test(m[1]) && !/\d/.test(m[1])) {
        addField('نام مشتری', m[1].trim(), 'text');
        customerFound = true;
        break;
      }
    }
    if (!customerFound && isInvoiceLike) {
      for (const line of lines.slice(0, 6)) {
        const words = line.replace(/[()]/g, ' ').split(/\s+/).filter(Boolean);
        if (
          words.length >= 2 && words.length <= 5 &&
          !/\d/.test(line) &&
          /^[\u0600-\u06FF\s()]+$/.test(line) &&
          !/فاکتور|خدمت|جمع|مبلغ|تاریخ|توضیحات|پیشخوان|دفتر|سامانه|استعلام/.test(line)
        ) {
          addField('نام مشتری', line.trim(), 'text');
          break;
        }
      }
    }
  }

  function extractDynamicFields(rawText = '', domFields = [], pageUrl = '', pageTitle = '') {
    const fields = [];
    const seenKeys = new Set();

    const cleanKey = (k) => String(k || '').replace(/\s+/g, ' ').replace(/^[\s:：\-*•!؟]+|[\s:：\-*•!؟]+$/g, '').trim();
    const cleanVal = (v) => String(v || '').replace(/\s+/g, ' ').trim();

    const addField = (key, value, explicitType = null) => {
      const k = cleanKey(key);
      const v = cleanVal(value);
      if (!k || !v) return;
      if (k.length < 2 || k.length > 55 || v.length > 180) return;
      if (k === v) return;
      if (NOISE_KEYS_RE.test(k) || NOISE_KEYS_RE.test(v)) return;
      if (k.split(' ').length > 7) return;
      const keyNorm = normalizeText(k).toLowerCase();
      if (seenKeys.has(keyNorm)) return;
      seenKeys.add(keyNorm);
      fields.push({
        key: k,
        value: v,
        type: explicitType || inferFieldType(k, v)
      });
    };

    // 1. First priority: Real DOM fields scraped directly from the site
    if (Array.isArray(domFields)) {
      domFields.forEach((f) => {
        if (f && f.key && f.value) addField(f.key, f.value, f.type);
      });
    }

    const text = normalizeText(rawText);
    if (text.trim()) {
      // 2. Detect Iranian vehicle license plate if present
      const plate = extractIranianPlate(text);
      if (plate) addField('پلاک خودرو', plate, 'code');

      const lines = text
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter((l) => l && l.length <= 200);

      // 2b. Document/invoice shapes (table rows, totals, month-name
      // dates, invoice number, customer) before the generic passes.
      extractDocumentFields(lines, text, addField);

      // 3. Single-line "Label : Value" pairs
      for (const line of lines) {
        if (fields.length >= 30) break;
        const m = line.match(/^([\u0600-\u06FFa-zA-Z0-9\s\/\(\)\-]{2,48}?)\s*[:：]\s*(.{1,150})$/);
        if (m) {
          const k = m[1].trim();
          const v = m[2].trim();
          if (k.split(' ').length <= 6 && !NOISE_KEYS_RE.test(k) && !NOISE_KEYS_RE.test(v)) {
            addField(k, v);
          }
        }
      }

      // 4. Two-line stacked pairs (Label on line i, Value on line i+1 — super common in React/Vue portals like etax!)
      for (let i = 0; i < lines.length - 1; i++) {
        if (fields.length >= 32) break;
        const curr = lines[i];
        const next = lines[i + 1];

        // Skip if current line already has a colon value or is noisy/too long
        if (/[:：]/.test(curr) || NOISE_KEYS_RE.test(curr) || NOISE_KEYS_RE.test(next)) continue;
        if (curr.length < 2 || curr.length > 42 || curr.split(' ').length > 6) continue;
        if (next.length < 1 || next.length > 100) continue;

        // Current line must look like a label (not pure digits/currency), and next line must look like a value (not another label)
        const currIsPureNumber = /^[\d,،.\-\/\s]+(ریال|تومان)?$/.test(curr);
        if (currIsPureNumber) continue;
        // A line already carrying an amount is a table row / total, not a
        // label waiting for its value on the next line.
        if (/(تومان|ریال)/.test(curr)) continue;
        if (/^(خدمت|تعداد|مبلغ پرداختی|مبلغ استعلامی|جمع ردیف)/.test(curr)) continue;
        // A line already carrying its value (a date, a code) is not a
        // label; and an amount-bearing next line only pairs with a money
        // label, never with whatever text happens to precede a table row.
        if (/\d{4}[\/\-]\d{1,2}[\/\-]\d{1,2}/.test(curr)) continue;
        if (/(تومان|ریال)/.test(next) && !/مبلغ|جمع|کارمزد|بدهی|هزینه|قیمت|عوارض|مالیات|جریمه/.test(curr)) continue;

        const currLooksLikeLabel = STACKED_LABEL_RE.test(curr);
        const nextIsDataLike =
          /[\d]/.test(next) ||
          /(ریال|تومان|فاقد بدهی|دارای بدهی|سواری|اتومات|هاچ|سدان|تایید|فعال)/.test(next) ||
          /\//.test(next) ||
          (!STACKED_LABEL_RE.test(next) && next.split(' ').length <= 7);

        if (currLooksLikeLabel && nextIsDataLike && !/[:：]/.test(next)) {
          addField(curr, next);
          i++; // consume the value line
        }
      }

      // 5. Fallback high-confidence Iranian identifiers (only if not already captured in any field)
      const hasVal = (val) => fields.some((f) => normalizeText(f.value).includes(val));

      const all10 = text.match(/\b\d{10}\b/g) || [];
      for (const cand of all10) {
        if (isValidIranianNationalId(cand) && !hasVal(cand)) {
          addField('کد ملی', cand, 'code');
          break;
        }
      }

      const mob = text.match(/(?:\+98|0098|0)?(9\d{9})\b/);
      if (mob) {
        const num = '0' + mob[1];
        if (!hasVal(num)) addField('شماره موبایل', num, 'phone');
      }

      const sheba = text.match(/\b(IR\d{24})\b/i);
      if (sheba && !hasVal(sheba[1].toUpperCase())) {
        addField('شماره شبا', sheba[1].toUpperCase(), 'code');
      }

      const card = text.match(/\b([4569]\d{3}[\s\-]?\d{4}[\s\-]?\d{4}[\s\-]?\d{4})\b/);
      if (card) {
        const cNum = card[1].replace(/[\s\-]/g, '');
        if (!hasVal(cNum)) addField('شماره کارت', cNum, 'code');
      }
    }

    return {
      category: detectCategory(text, pageUrl, pageTitle),
      jalaliDate: JalaliUtil.formatJalaliDate(new Date(), false),
      dynamicFields: fields.slice(0, 32)
    };
  }

  global.FieldExtractor = {
    FIELD_TYPES,
    extractDynamicFields,
    extractDocumentFields,
    parseAmountsInLine,
    inferFieldType,
    isValidIranianNationalId,
    detectCategory,
    normalizeText
  };
})(typeof self !== 'undefined' ? self : window);
