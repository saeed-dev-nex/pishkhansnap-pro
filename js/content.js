/**
 * PishkhanSnap Pro — Content Script
 * Implements:
 * 1. Full Page Screenshot (auto-scroll + fixed header handling + canvas stitching)
 * 2. User-Selected Region Screenshot (interactive crosshair overlay)
 * 3. Popup / Modal Screenshot (auto-detect + interactive element picker)
 * 4. Full Scrollable Popup / Modal Screenshot (auto-scroll inside modal container + stitch)
 * 5. Smart Site-Aware DOM Field Scraper (inputs, tables, stacked React/Vue cards,
 *    service-amount cards, and Iranian license plates)
 */
(function () {
  if (window.__PISHKHANSNAP_LOADED__) return;
  window.__PISHKHANSNAP_LOADED__ = true;

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  function requestVisibleSlice() {
    return new Promise((resolve, reject) => {
      chrome.runtime.sendMessage({ type: 'PS_CAPTURE_VISIBLE_SLICE' }, (res) => {
        if (chrome.runtime.lastError || !res || !res.ok) {
          reject(new Error(res?.error || chrome.runtime.lastError?.message || 'خطا در دریافت تصویر'));
        } else {
          resolve(res.dataUrl);
        }
      });
    });
  }

  function loadImage(dataUrl) {
    return new Promise((resolve, reject) => {
      const img = new Image();
      img.onload = () => resolve(img);
      img.onerror = () => reject(new Error('خطا در بارگذاری تصویر'));
      img.src = dataUrl;
    });
  }

  function showProgressBanner(text) {
    removeProgressBanner();
    const banner = document.createElement('div');
    banner.id = 'ps-progress-banner';
    Object.assign(banner.style, {
      position: 'fixed',
      top: '16px',
      right: '16px',
      zIndex: '2147483647',
      background: '#0f4c81',
      color: '#ffffff',
      padding: '10px 16px',
      borderRadius: '8px',
      fontFamily: 'Tahoma, Segoe UI, sans-serif',
      fontSize: '13px',
      direction: 'rtl',
      boxShadow: '0 8px 24px rgba(0,0,0,0.28)',
      display: 'flex',
      alignItems: 'center',
      gap: '8px'
    });
    banner.textContent = text;
    document.documentElement.appendChild(banner);
    return banner;
  }

  function removeProgressBanner() {
    const el = document.getElementById('ps-progress-banner');
    if (el) el.remove();
  }

  // Send the finished capture and SHOW the user when the handoff fails
  // (e.g. oversized image) instead of failing silently.
  function sendCaptureComplete(payload) {
    try {
      chrome.runtime.sendMessage({ type: 'PS_CAPTURE_COMPLETE', payload }, (res) => {
        if (chrome.runtime.lastError || !res || !res.ok) {
          const msg = (res && res.error) || chrome.runtime.lastError?.message || 'خطای نامشخص';
          const b = showProgressBanner(`❌ انتقال اسکرین‌شات به ادیتور ناموفق بود: ${msg}`);
          b.style.background = '#b91c1c';
          setTimeout(removeProgressBanner, 9000);
        }
      });
    } catch (err) {
      const b = showProgressBanner(`❌ انتقال اسکرین‌شات به ادیتور ناموفق بود: ${err.message}`);
      b.style.background = '#b91c1c';
      setTimeout(removeProgressBanner, 9000);
    }
  }

  function showCaptureError(err) {
    const b = showProgressBanner(`❌ اسکرین‌شات ناموفق بود: ${err.message || err}`);
    b.style.background = '#b91c1c';
    setTimeout(removeProgressBanner, 9000);
  }

  function hideBannerTemporarily(hide) {
    const el = document.getElementById('ps-progress-banner');
    if (el) el.style.visibility = hide ? 'hidden' : 'visible';
  }

  function extractCleanText(root = document.body) {
    try {
      const text = (root && root.innerText) ? root.innerText : '';
      return text.replace(/\n{3,}/g, '\n\n').trim().slice(0, 25000);
    } catch (_) {
      return '';
    }
  }

  /**
   * Smart Site-Aware DOM Field Scraper:
   * Handles classic forms/tables AND modern React/Vue/Angular stacked key-value cards
   * (where label is on top and value is below without a colon, e.g. etax, sakha, sana).
   */
  function extractDomFields(root = document.body) {
    const fields = [];
    const seenKeys = new Set();

    const NOISE_RE = /^(ورود|خروج|بستن|تایید|انصراف|جستجو|جستجوی مجدد|منو|خانه|صفحه اصلی|قبلی|بعدی|استعلام|استعلام بدهی|استعلام دیون انتخابی|پرداخت|کپی|جدیدترین|سوالی داری بپرس|ابتدا دیون الزامی را پرداخت نمایید|اطلاعات فنی خودرو|بیشتر|کمتر|مشاهده|دانلود|چاپ|پرینت|ثبت|ذخیره|ویرایش|حذف)$/i;

    const cleanStr = (s) =>
      String(s || '')
        .replace(/[\u200c\u200f\u200e]+/g, ' ')
        .replace(/\s+/g, ' ')
        .replace(/^[\s:：\-*•]+|[\s:：\-*•]+$/g, '')
        .trim();

    const isVisible = (el) => {
      if (!el || el.nodeType !== 1) return false;
      const st = window.getComputedStyle(el);
      if (st.display === 'none' || st.visibility === 'hidden' || parseFloat(st.opacity) === 0) return false;
      const r = el.getBoundingClientRect();
      return r.width > 0 && r.height > 0;
    };

    const addField = (key, value) => {
      const k = cleanStr(key);
      const v = cleanStr(value);
      if (!k || !v) return;
      if (k.length < 2 || k.length > 52 || v.length > 180) return;
      if (k === v) return;
      if (NOISE_RE.test(k) || NOISE_RE.test(v)) return;
      // Avoid picking up long paragraphs as keys
      if (k.split(' ').length > 7) return;
      const keySig = k.toLowerCase();
      if (seenKeys.has(keySig)) return;
      seenKeys.add(keySig);
      fields.push({ key: k, value: v });
    };

    if (!root || !root.querySelectorAll) return fields;

    try {
      // 1. Form inputs, selects, textareas with labels or placeholders
      root.querySelectorAll('input, select, textarea').forEach((el) => {
        const type = (el.type || '').toLowerCase();
        if (['hidden', 'submit', 'button', 'reset', 'file', 'image', 'password'].includes(type)) return;
        if (!isVisible(el)) return;

        let val = '';
        if (el.tagName === 'SELECT') {
          const opt = el.options?.[el.selectedIndex];
          val = opt ? opt.textContent : el.value;
        } else if (type === 'checkbox' || type === 'radio') {
          return;
        } else {
          val = el.value;
        }
        if (!cleanStr(val)) return;

        let labelText = '';
        if (el.id) {
          const lbl = document.querySelector(`label[for="${CSS.escape(el.id)}"]`);
          if (lbl) labelText = lbl.innerText;
        }
        if (!labelText && el.closest('label')) labelText = el.closest('label').innerText;
        if (!labelText) labelText = el.getAttribute('aria-label') || el.getAttribute('placeholder') || el.getAttribute('title') || '';
        if (!labelText && el.parentElement) {
          const prev = el.previousElementSibling;
          if (prev && prev.innerText && prev.innerText.length < 50) labelText = prev.innerText;
        }
        addField(labelText, val);
      });

      // 2. Definition lists (<dt> -> <dd>)
      root.querySelectorAll('dt').forEach((dt) => {
        const dd = dt.nextElementSibling;
        if (dd && dd.tagName === 'DD' && isVisible(dt)) {
          addField(dt.innerText, dd.innerText);
        }
      });

      // 3. Key-value table rows (2-column or 4-column)
      root.querySelectorAll('tr').forEach((tr) => {
        if (!isVisible(tr)) return;
        const cells = Array.from(tr.children).filter((c) => c.tagName === 'TD' || c.tagName === 'TH');
        if (cells.length === 2) {
          addField(cells[0].innerText, cells[1].innerText);
        } else if (cells.length === 4) {
          addField(cells[0].innerText, cells[1].innerText);
          addField(cells[2].innerText, cells[3].innerText);
        }
      });

      // 4. Modern SPA Stacked / Flex Key-Value Rows (e.g. etax sidebar, sakha, sana, bank receipts)
      // Finds compact containers with 2 text-bearing children (ignoring buttons/svg icons)
      const LABEL_HINT_RE = /(شماره|کد|شناسه|نام|مبلغ|تاریخ|مدل|تیپ|سیستم|کلاسه|گروه|پلاک|بدهی|کارمزد|وضعیت|آدرس|مرکز|رشته|مرحله|نوع|مقدار|جمع|مجموع|کاربری|مالک|شعبه|حساب|شبا|تلفن|موبایل|پستی|تحویل|صدور|انقضا|تحصیل|مقطع|استان|شهر|مالیات|عوارض|خلافی|بیمه|تخلف|پرونده|رهگیری|پیگیری|به‌روز\s*رسانی|به\s*روز\s*رسانی|\/)/i;
      const VALUE_DATA_RE = /([\d۰-۹]{2,}|ریال|تومان|فاقد بدهی|دارای بدهی|پرداخت|تایید|سواری|اتومات|هاچ|سدان|پراید|پژو|سمند|دنا|تارا|کوییک|ساینا|تیبا|شاهین|ایران)/i;

      // Perf guard: on huge portal pages this pass used to call
      // getComputedStyle on thousands of elements (multi-second freeze).
      // Cap the scan and check the cheap rect BEFORE any style reads.
      const containers = root.querySelectorAll('div, li, p, section, article');
      let scanned = 0;
      for (const container of containers) {
        if (fields.length >= 35 || scanned >= 2500) break;
        scanned++;
        if (!isVisible(container)) continue;
        // Skip huge layout wrappers
        const rect = container.getBoundingClientRect();
        if (rect.height > 260 || rect.width === 0) continue;

        // Collect direct non-button, non-svg children that have visible text
        const textKids = Array.from(container.children).filter((ch) => {
          if (['BUTTON', 'SVG', 'IMG', 'INPUT', 'SCRIPT', 'STYLE', 'I'].includes(ch.tagName)) return false;
          if (!isVisible(ch)) return false;
          const t = cleanStr(ch.innerText);
          return t.length > 0 && t.length <= 160;
        });

        if (textKids.length === 2) {
          const t1 = cleanStr(textKids[0].innerText);
          const t2 = cleanStr(textKids[1].innerText);
          if (t1.includes('\n') || t2.includes('\n')) continue;
          if (t1.length >= 2 && t1.length <= 45 && t2.length >= 1 && t2.length <= 140) {
            const st1 = window.getComputedStyle(textKids[0]);
            const st2 = window.getComputedStyle(textKids[1]);
            const fs1 = parseFloat(st1.fontSize) || 13;
            const fs2 = parseFloat(st2.fontSize) || 13;
            const fw1 = parseInt(st1.fontWeight, 10) || 400;
            const fw2 = parseInt(st2.fontWeight, 10) || 400;

            const hasColon = /[:：]$/.test((textKids[0].innerText || '').trim());
            const looksLikeLabel = LABEL_HINT_RE.test(t1) || fs1 < fs2 || fw1 < fw2 || st1.color !== st2.color;
            const looksLikeValue = VALUE_DATA_RE.test(t2) || t2.length <= 45;

            if (hasColon || (looksLikeLabel && looksLikeValue)) {
              addField(t1, t2);
            }
          }
        }
      }

      // 5. Service Summary Cards (e.g. عوارض سالیانه خودرو -> 61,350,000 ریال | عوارض طرح ترافیک -> فاقد بدهی)
      root.querySelectorAll('div, section, article').forEach((card) => {
        if (fields.length >= 35) return;
        if (!isVisible(card)) return;
        const r = card.getBoundingClientRect();
        if (r.width < 140 || r.width > 650 || r.height < 80 || r.height > 320) return;

        const rawLines = (card.innerText || '')
          .split(/\r?\n/)
          .map(cleanStr)
          .filter((l) => l && !NOISE_RE.test(l));

        if (rawLines.length >= 2 && rawLines.length <= 8) {
          const titleLine = rawLines[0];
          if (titleLine.length >= 4 && titleLine.length <= 45 && LABEL_HINT_RE.test(titleLine)) {
            const amountLine = rawLines.find((l, i) => i > 0 && /[\d۰-۹,،]+\s*(ریال|تومان)/.test(l));
            const statusLine = rawLines.find((l, i) => i > 0 && /^(فاقد بدهی|دارای بدهی|پرداخت شده|تسویه شده|فعال|غیرفعال)/.test(l));
            if (amountLine) {
              addField(titleLine, amountLine);
            } else if (statusLine) {
              addField(titleLine, statusLine);
            }
          }
        }
      });
    } catch (_) {
      // Non-fatal DOM scrape error
    }

    return fields.slice(0, 35);
  }

  // ==================== 1. FULL PAGE CAPTURE ====================
  async function captureFullPage(tabInfo) {
    const dpr = window.devicePixelRatio || 1;
    const origScrollX = window.scrollX;
    const origScrollY = window.scrollY;
    const origOverflow = document.documentElement.style.overflow;

    const totalHeight = Math.max(
      document.body.scrollHeight,
      document.documentElement.scrollHeight,
      document.body.offsetHeight,
      document.documentElement.offsetHeight
    );
    const viewWidth = window.innerWidth;
    const viewHeight = window.innerHeight;

    const maxSafeHeight = Math.min(totalHeight, Math.floor(28000 / dpr));
    const canvas = document.createElement('canvas');
    canvas.width = Math.round(viewWidth * dpr);
    canvas.height = Math.round(maxSafeHeight * dpr);
    const ctx = canvas.getContext('2d');

    const fixedEls = [];
    document.querySelectorAll('*').forEach((el) => {
      if (el.id === 'ps-progress-banner') return;
      const st = window.getComputedStyle(el);
      if (st.position === 'fixed' || st.position === 'sticky') {
        fixedEls.push({ el, prevVis: el.style.visibility });
      }
    });

    const banner = showProgressBanner('در حال گرفتن اسکرین‌شات تمام صفحه...');
    const domText = extractCleanText(document.body);
    const domFields = extractDomFields(document.body);

    try {
      let y = 0;
      let frameIndex = 0;

      while (y < maxSafeHeight) {
        window.scrollTo(0, y);
        await sleep(320);

        if (frameIndex > 0) {
          fixedEls.forEach(({ el }) => {
            el.style.visibility = 'hidden';
          });
        }

        banner.textContent = `در حال تصویربرداری تمام صفحه... (${Math.min(100, Math.round(((y + viewHeight) / maxSafeHeight) * 100))}٪)`;
        hideBannerTemporarily(true);
        await sleep(60);

        const dataUrl = await requestVisibleSlice();
        hideBannerTemporarily(false);

        const img = await loadImage(dataUrl);
        const actualY = window.scrollY;
        const remaining = maxSafeHeight - actualY;
        const drawHeightCss = Math.min(viewHeight, remaining);

        const srcYCss = Math.max(0, y - actualY);
        const srcH = Math.min(img.height - Math.round(srcYCss * dpr), Math.round(drawHeightCss * dpr));

        if (srcH > 0) {
          ctx.drawImage(
            img,
            0,
            Math.round(srcYCss * dpr),
            img.width,
            srcH,
            0,
            Math.round(y * dpr),
            canvas.width,
            srcH
          );
        }

        y += viewHeight;
        frameIndex++;
        if (frameIndex > 60) break;
      }

      const finalDataUrl = canvas.toDataURL('image/png');
      sendCaptureComplete({
          mode: 'fullpage',
          dataUrl: finalDataUrl,
          pageUrl: tabInfo.url,
          pageTitle: tabInfo.title,
          domText,
          domFields,
          capturedAt: new Date().toISOString()
      });
    } catch (err) {
      showCaptureError(err);
    } finally {
      fixedEls.forEach(({ el, prevVis }) => {
        el.style.visibility = prevVis;
      });
      document.documentElement.style.overflow = origOverflow;
      window.scrollTo(origScrollX, origScrollY);
      removeProgressBanner();
    }
  }

  // ==================== 2. USER-SELECTED REGION CAPTURE ====================
  function captureRegion(tabInfo) {
    const existing = document.getElementById('ps-region-overlay');
    if (existing) existing.remove();

    const overlay = document.createElement('div');
    overlay.id = 'ps-region-overlay';
    Object.assign(overlay.style, {
      position: 'fixed',
      inset: '0',
      zIndex: '2147483647',
      cursor: 'crosshair',
      background: 'rgba(15, 23, 42, 0.35)',
      userSelect: 'none'
    });

    const hint = document.createElement('div');
    Object.assign(hint.style, {
      position: 'fixed',
      top: '16px',
      left: '50%',
      transform: 'translateX(-50%)',
      background: '#0f172a',
      color: '#fff',
      padding: '8px 16px',
      borderRadius: '999px',
      fontFamily: 'Tahoma, sans-serif',
      fontSize: '13px',
      direction: 'rtl',
      boxShadow: '0 4px 16px rgba(0,0,0,0.3)',
      pointerEvents: 'none'
    });
    hint.textContent = 'ناحیه مورد نظر را با ماوس بکشید و رها کنید (برای لغو کلید Esc را بزنید)';

    const box = document.createElement('div');
    Object.assign(box.style, {
      position: 'fixed',
      border: '2px solid #38bdf8',
      background: 'rgba(56, 189, 248, 0.12)',
      boxShadow: '0 0 0 9999px rgba(15, 23, 42, 0.45)',
      display: 'none',
      pointerEvents: 'none'
    });

    const dimTag = document.createElement('div');
    Object.assign(dimTag.style, {
      position: 'absolute',
      top: '-26px',
      right: '0',
      background: '#0f4c81',
      color: '#fff',
      padding: '2px 8px',
      borderRadius: '4px',
      fontSize: '11px',
      fontFamily: 'Tahoma, sans-serif',
      whiteSpace: 'nowrap'
    });
    box.appendChild(dimTag);

    overlay.appendChild(hint);
    overlay.appendChild(box);
    document.documentElement.appendChild(overlay);

    let startX = 0, startY = 0, dragging = false;

    function cleanup() {
      overlay.remove();
      window.removeEventListener('keydown', onKeyDown, true);
    }

    function onKeyDown(e) {
      if (e.key === 'Escape') cleanup();
    }
    window.addEventListener('keydown', onKeyDown, true);

    overlay.addEventListener('mousedown', (e) => {
      if (e.button !== 0) return;
      dragging = true;
      startX = e.clientX;
      startY = e.clientY;
      box.style.display = 'block';
      box.style.left = startX + 'px';
      box.style.top = startY + 'px';
      box.style.width = '0px';
      box.style.height = '0px';
    });

    overlay.addEventListener('mousemove', (e) => {
      if (!dragging) return;
      const x = Math.min(startX, e.clientX);
      const y = Math.min(startY, e.clientY);
      const w = Math.abs(e.clientX - startX);
      const h = Math.abs(e.clientY - startY);
      box.style.left = x + 'px';
      box.style.top = y + 'px';
      box.style.width = w + 'px';
      box.style.height = h + 'px';
      dimTag.textContent = `${w} × ${h} پیکسل`;
    });

    overlay.addEventListener('mouseup', async (e) => {
      if (!dragging) return;
      dragging = false;
      const x = Math.min(startX, e.clientX);
      const y = Math.min(startY, e.clientY);
      const w = Math.abs(e.clientX - startX);
      const h = Math.abs(e.clientY - startY);

      cleanup();
      if (w < 8 || h < 8) return;

      try {
        await sleep(100);
        const dataUrl = await requestVisibleSlice();
        const img = await loadImage(dataUrl);
        const dpr = img.width / window.innerWidth;

        const canvas = document.createElement('canvas');
        canvas.width = Math.round(w * dpr);
        canvas.height = Math.round(h * dpr);
        const ctx = canvas.getContext('2d');
        ctx.drawImage(
          img,
          Math.round(x * dpr),
          Math.round(y * dpr),
          canvas.width,
          canvas.height,
          0,
          0,
          canvas.width,
          canvas.height
        );

        const centerEl = document.elementFromPoint(x + w / 2, y + h / 2);
        const container = centerEl ? centerEl.closest('section, article, form, table, [role="dialog"], .modal, div') || centerEl : document.body;
        const domText = extractCleanText(container);
        const domFields = extractDomFields(container);

        sendCaptureComplete({
          mode: 'region',
          dataUrl: canvas.toDataURL('image/png'),
          pageUrl: tabInfo.url,
          pageTitle: tabInfo.title,
          domText,
          domFields,
          capturedAt: new Date().toISOString()
        });
      } catch (err) {
        showCaptureError(err);
      }
    });
  }

  // ==================== 3 & 4. POPUP / MODAL & SCROLLABLE MODAL CAPTURE ====================
  function findAutoDetectedModals() {
    const selectors = [
      '[role="dialog"]',
      '[aria-modal="true"]',
      '.modal.show',
      '.modal-dialog',
      '.ant-modal',
      '.MuiDialog-paper',
      '.el-dialog',
      '.swal2-popup',
      '.p-dialog',
      '.v-dialog--active',
      '.k-window'
    ];
    const candidates = new Set();
    document.querySelectorAll(selectors.join(',')).forEach((el) => {
      const r = el.getBoundingClientRect();
      const st = window.getComputedStyle(el);
      if (r.width > 120 && r.height > 80 && st.display !== 'none' && st.visibility !== 'hidden' && parseFloat(st.opacity) > 0.1) {
        candidates.add(el);
      }
    });

    if (candidates.size === 0) {
      document.querySelectorAll('div, section, form').forEach((el) => {
        const st = window.getComputedStyle(el);
        const z = parseInt(st.zIndex, 10);
        if ((st.position === 'fixed' || st.position === 'absolute') && z >= 50) {
          const r = el.getBoundingClientRect();
          if (r.width > 200 && r.height > 120 && r.width < window.innerWidth * 0.98) {
            candidates.add(el);
          }
        }
      });
    }
    return Array.from(candidates);
  }

  function findScrollableContainer(rootEl) {
    const isScrollable = (el) => {
      const st = window.getComputedStyle(el);
      const oy = st.overflowY;
      return (oy === 'auto' || oy === 'scroll' || oy === 'overlay') && el.scrollHeight > el.clientHeight + 12;
    };
    if (isScrollable(rootEl)) return rootEl;

    let best = null;
    let bestExtra = 0;
    rootEl.querySelectorAll('*').forEach((child) => {
      if (isScrollable(child)) {
        const extra = child.scrollHeight - child.clientHeight;
        if (extra > bestExtra) {
          bestExtra = extra;
          best = child;
        }
      }
    });
    return best;
  }

  async function captureModalElement(targetEl, scrollFull, tabInfo) {
    const rect = targetEl.getBoundingClientRect();
    if (rect.width < 10 || rect.height < 10) {
      alert('المان انتخاب‌شده ابعاد قابل تصویربرداری ندارد.');
      return;
    }

    const domText = extractCleanText(targetEl);
    const domFields = extractDomFields(targetEl);
    const scrollEl = scrollFull ? findScrollableContainer(targetEl) : null;

    if (!scrollFull || !scrollEl) {
      await sleep(120);
      const dataUrl = await requestVisibleSlice();
      const img = await loadImage(dataUrl);
      const dpr = img.width / window.innerWidth;

      const x = Math.max(0, rect.left);
      const y = Math.max(0, rect.top);
      const w = Math.min(rect.width, window.innerWidth - x);
      const h = Math.min(rect.height, window.innerHeight - y);

      const canvas = document.createElement('canvas');
      canvas.width = Math.round(w * dpr);
      canvas.height = Math.round(h * dpr);
      const ctx = canvas.getContext('2d');
      ctx.drawImage(
        img,
        Math.round(x * dpr),
        Math.round(y * dpr),
        canvas.width,
        canvas.height,
        0,
        0,
        canvas.width,
        canvas.height
      );

      sendCaptureComplete({
          mode: scrollFull ? 'modal-scroll' : 'modal',
          dataUrl: canvas.toDataURL('image/png'),
          pageUrl: tabInfo.url,
          pageTitle: tabInfo.title,
          domText,
          domFields,
          capturedAt: new Date().toISOString()
      });
      return;
    }

    const modalRect = targetEl.getBoundingClientRect();
    const scrollRect = scrollEl.getBoundingClientRect();
    const origScrollTop = scrollEl.scrollTop;

    const headerH = Math.max(0, scrollRect.top - modalRect.top);
    const footerH = Math.max(0, modalRect.bottom - scrollRect.bottom);
    const scrollVisibleH = scrollEl.clientHeight;
    const scrollTotalH = scrollEl.scrollHeight;

    const totalOutH = headerH + scrollTotalH + footerH;
    const banner = showProgressBanner('در حال اسکرین‌شات کامل از مودال اسکرول‌دار...');

    try {
      scrollEl.scrollTop = 0;
      await sleep(250);
      hideBannerTemporarily(true);
      await sleep(50);
      const firstDataUrl = await requestVisibleSlice();
      hideBannerTemporarily(false);
      const firstImg = await loadImage(firstDataUrl);
      const dpr = firstImg.width / window.innerWidth;

      const outW = Math.round(modalRect.width * dpr);
      const outH = Math.min(Math.round(totalOutH * dpr), 28000);
      const canvas = document.createElement('canvas');
      canvas.width = outW;
      canvas.height = outH;
      const ctx = canvas.getContext('2d');

      const cropX = Math.round(Math.max(0, modalRect.left) * dpr);

      if (headerH > 0) {
        ctx.drawImage(
          firstImg,
          cropX,
          Math.round(Math.max(0, modalRect.top) * dpr),
          outW,
          Math.round(headerH * dpr),
          0,
          0,
          outW,
          Math.round(headerH * dpr)
        );
      }

      let capturedScrollY = 0;
      let step = 0;
      while (capturedScrollY < scrollTotalH && step < 80) {
        scrollEl.scrollTop = capturedScrollY;
        await sleep(260);
        const actualTop = scrollEl.scrollTop;

        banner.textContent = `در حال تصویربرداری مودال اسکرول‌دار... (${Math.min(100, Math.round(((capturedScrollY + scrollVisibleH) / scrollTotalH) * 100))}٪)`;
        hideBannerTemporarily(true);
        await sleep(50);
        const sliceUrl = step === 0 ? firstDataUrl : await requestVisibleSlice();
        hideBannerTemporarily(false);

        const sliceImg = step === 0 ? firstImg : await loadImage(sliceUrl);
        const remaining = scrollTotalH - capturedScrollY;
        const sliceH = Math.min(scrollVisibleH, remaining);

        const innerOffsetCss = Math.max(0, capturedScrollY - actualTop);
        const srcY = Math.round((scrollRect.top + innerOffsetCss) * dpr);
        const srcH = Math.round(sliceH * dpr);
        const destY = Math.round((headerH + capturedScrollY) * dpr);

        if (srcH > 0 && destY < outH) {
          ctx.drawImage(sliceImg, cropX, srcY, outW, srcH, 0, destY, outW, srcH);
        }

        capturedScrollY += scrollVisibleH;
        step++;
      }

      if (footerH > 0) {
        const footerDestY = Math.round((headerH + scrollTotalH) * dpr);
        if (footerDestY < outH) {
          ctx.drawImage(
            firstImg,
            cropX,
            Math.round(scrollRect.bottom * dpr),
            outW,
            Math.round(footerH * dpr),
            0,
            footerDestY,
            outW,
            Math.round(footerH * dpr)
          );
        }
      }

      sendCaptureComplete({
          mode: 'modal-scroll',
          dataUrl: canvas.toDataURL('image/png'),
          pageUrl: tabInfo.url,
          pageTitle: tabInfo.title,
          domText,
          domFields,
          capturedAt: new Date().toISOString()
      });
    } finally {
      scrollEl.scrollTop = origScrollTop;
      removeProgressBanner();
    }
  }

  function startModalPicker(scrollFull, tabInfo) {
    const existing = document.getElementById('ps-picker-toolbar');
    if (existing) existing.remove();

    const detected = findAutoDetectedModals();
    let hoveredEl = detected[0] || null;

    const highlight = document.createElement('div');
    highlight.id = 'ps-element-highlight';
    Object.assign(highlight.style, {
      position: 'fixed',
      zIndex: '2147483646',
      border: '3px solid #0d9488',
      background: 'rgba(13, 148, 136, 0.14)',
      pointerEvents: 'none',
      borderRadius: '6px',
      transition: 'all 0.08s ease'
    });

    const toolbar = document.createElement('div');
    toolbar.id = 'ps-picker-toolbar';
    Object.assign(toolbar.style, {
      position: 'fixed',
      top: '14px',
      left: '50%',
      transform: 'translateX(-50%)',
      zIndex: '2147483647',
      background: '#0f172a',
      color: '#fff',
      padding: '10px 16px',
      borderRadius: '10px',
      fontFamily: 'Tahoma, sans-serif',
      fontSize: '13px',
      direction: 'rtl',
      display: 'flex',
      alignItems: 'center',
      gap: '10px',
      boxShadow: '0 8px 28px rgba(0,0,0,0.35)'
    });

    const label = document.createElement('span');
    label.textContent = scrollFull
      ? 'روی پاپ‌آپ یا کادر اسکرول‌دار کلیک کنید تا به‌طور کامل اسکرین‌شات گرفته شود:'
      : 'روی پاپ‌آپ یا مودال مورد نظر کلیک کنید:';
    toolbar.appendChild(label);

    if (detected.length > 0) {
      const autoBtn = document.createElement('button');
      autoBtn.textContent = `انتخاب خودکار مودال شناسایی‌شده (${detected.length})`;
      Object.assign(autoBtn.style, {
        background: '#0d9488',
        color: '#fff',
        border: 'none',
        padding: '6px 12px',
        borderRadius: '6px',
        cursor: 'pointer',
        fontFamily: 'inherit',
        fontWeight: 'bold'
      });
      autoBtn.onclick = (e) => {
        e.stopPropagation();
        const target = detected[0];
        cleanup();
        captureModalElement(target, scrollFull, tabInfo);
      };
      toolbar.appendChild(autoBtn);
    }

    const cancelBtn = document.createElement('button');
    cancelBtn.textContent = 'لغو (Esc)';
    Object.assign(cancelBtn.style, {
      background: '#dc2626',
      color: '#fff',
      border: 'none',
      padding: '6px 10px',
      borderRadius: '6px',
      cursor: 'pointer',
      fontFamily: 'inherit'
    });
    cancelBtn.onclick = (e) => {
      e.stopPropagation();
      cleanup();
    };
    toolbar.appendChild(cancelBtn);

    document.documentElement.appendChild(highlight);
    document.documentElement.appendChild(toolbar);

    function updateHighlight(el) {
      if (!el || el === toolbar || toolbar.contains(el)) return;
      const r = el.getBoundingClientRect();
      highlight.style.left = r.left + 'px';
      highlight.style.top = r.top + 'px';
      highlight.style.width = r.width + 'px';
      highlight.style.height = r.height + 'px';
    }

    if (hoveredEl) updateHighlight(hoveredEl);

    function onMouseMove(e) {
      if (toolbar.contains(e.target)) return;
      hoveredEl = e.target;
      updateHighlight(hoveredEl);
    }

    function onClick(e) {
      if (toolbar.contains(e.target)) return;
      e.preventDefault();
      e.stopPropagation();
      const target = hoveredEl || e.target;
      cleanup();
      captureModalElement(target, scrollFull, tabInfo);
    }

    function onKeyDown(e) {
      if (e.key === 'Escape') cleanup();
    }

    function cleanup() {
      highlight.remove();
      toolbar.remove();
      document.removeEventListener('mousemove', onMouseMove, true);
      document.removeEventListener('click', onClick, true);
      window.removeEventListener('keydown', onKeyDown, true);
    }

    document.addEventListener('mousemove', onMouseMove, true);
    document.addEventListener('click', onClick, true);
    window.addEventListener('keydown', onKeyDown, true);
  }

  chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    if (!msg || !msg.type) return;
    if (msg.type === 'PS_PING') {
      sendResponse({ ok: true });
      return;
    }
    if (msg.type === 'PS_GET_VISIBLE_TEXT') {
      sendResponse({
        ok: true,
        text: extractCleanText(document.body),
        fields: extractDomFields(document.body)
      });
      return;
    }
    if (msg.type === 'PS_START_CAPTURE') {
      sendResponse({ ok: true });
      if (msg.mode === 'fullpage') {
        captureFullPage(msg.tabInfo);
      } else if (msg.mode === 'region') {
        captureRegion(msg.tabInfo);
      } else if (msg.mode === 'modal') {
        startModalPicker(false, msg.tabInfo);
      } else if (msg.mode === 'modal-scroll') {
        startModalPicker(true, msg.tabInfo);
      }
    }
  });
})();
