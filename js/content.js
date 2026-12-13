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

  // Chrome allows roughly two captureVisibleTab calls per second. The old
  // full-page loop captured every ~380ms, so tall pages could die on the
  // quota mid-stitch. Pace every slice request and retry quota errors.
  let lastSliceCaptureStartedAt = 0;

  function requestVisibleSliceOnce() {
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

  async function requestVisibleSlice() {
    const layout = window.FullPageLayout;
    const minInterval = layout ? layout.MIN_CAPTURE_INTERVAL_MS : 550;
    let lastError = null;
    for (let attempt = 0; attempt < 4; attempt++) {
      const waitMs = layout
        ? layout.nextCaptureDelayMs(lastSliceCaptureStartedAt, Date.now(), minInterval)
        : Math.max(0, minInterval - (Date.now() - lastSliceCaptureStartedAt));
      if (waitMs > 0) await sleep(waitMs);
      lastSliceCaptureStartedAt = Date.now();
      try {
        return await requestVisibleSliceOnce();
      } catch (err) {
        lastError = err;
        const quota = /MAX_CAPTURE_VISIBLE_TAB_CALLS_PER_SECOND|quota|too many/i.test(err.message || '');
        if (!quota || attempt === 3) throw err;
        await sleep(750);
      }
    }
    throw lastError || new Error('خطا در دریافت تصویر');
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
  //
  // Root cause of the "only the visible part" bug: the old loop assumed the
  // window is always the scroller and never verified that scrolling actually
  // moved. On app-shell pages (html/body overflow hidden, content in one
  // inner pane — common in سامانه‌ها) window.scrollTo() is a no-op and the
  // document height equals the viewport, so exactly one visible slice was
  // captured. CSS scroll-behavior:smooth made it worse elsewhere: after a
  // fixed 320ms wait the page was still animating, the source-offset math
  // produced empty slices, and those were silently skipped. The capture
  // pacing also violated Chrome's captureVisibleTab quota, and the error
  // banner was removed by the finally block before the user could see it.
  //
  // The fix: pick the real scroller (document first; dominant inner pane
  // only when the document cannot scroll), force instant scrolling, wait
  // until the scroll position actually settles at the requested offset,
  // pace/retry slice captures, and fail loudly instead of stitching a
  // repeated or blank image.

  function getDocumentHeight() {
    const doc = document.documentElement;
    const body = document.body;
    return Math.max(
      body ? body.scrollHeight : 0,
      doc ? doc.scrollHeight : 0,
      body ? body.offsetHeight : 0,
      doc ? doc.offsetHeight : 0,
      window.innerHeight
    );
  }

  function findDominantScrollContainer() {
    const layout = window.FullPageLayout;
    if (!layout || !document.body) return null;
    // A scrollable document always wins; don't scan the whole DOM for a
    // fallback pane that would not be used.
    if (getDocumentHeight() - window.innerHeight > 8) return null;
    const candidates = [];
    document.querySelectorAll('*').forEach((el) => {
      if (el.id === 'ps-progress-banner') return;
      if (!el || el === document.body || el === document.documentElement) return;
      if (!el.clientHeight || el.scrollHeight <= el.clientHeight + 12) return;
      const rect = el.getBoundingClientRect();
      // A pane hanging off the top/left edge cannot be cropped faithfully.
      if (rect.top < -2 || rect.left < -2) return;
      const visibleWidth = Math.max(0, Math.min(rect.right, window.innerWidth) - Math.max(rect.left, 0));
      const visibleHeight = Math.max(0, Math.min(rect.bottom, window.innerHeight) - Math.max(rect.top, 0));
      if (visibleWidth < window.innerWidth * 0.55 || visibleHeight < window.innerHeight * 0.55) return;
      candidates.push({
        el,
        overflowY: window.getComputedStyle(el).overflowY,
        clientWidth: el.clientWidth,
        clientHeight: el.clientHeight,
        scrollHeight: el.scrollHeight,
        visibleWidth,
        visibleHeight
      });
    });
    const choice = layout.chooseScroller({
      viewportWidth: window.innerWidth,
      viewportHeight: window.innerHeight,
      documentScrollHeight: getDocumentHeight(),
      containers: candidates
    });
    return choice.kind === 'container' ? candidates[choice.containerIndex].el : null;
  }

  async function waitForScrollSettle(getPosition, target) {
    const deadline = Date.now() + 1600;
    let lastPosition = getPosition();
    let stablePolls = 0;
    while (Date.now() < deadline) {
      const position = getPosition();
      if (Math.abs(position - target) <= 1) break;
      if (Math.abs(position - lastPosition) <= 0.5) {
        stablePolls++;
        // Position stopped moving away from the target: the scroller is
        // clamped or refusing. Let the caller decide whether that is the
        // expected final-slice clamp or a hard failure.
        if (stablePolls >= 4) break;
      } else {
        stablePolls = 0;
      }
      lastPosition = position;
      await sleep(50);
    }
    // Two frames so lazy content / sticky layout paints before capture.
    await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    await sleep(60);
    return getPosition();
  }

  async function captureFullPage(tabInfo) {
    const layout = window.FullPageLayout;
    if (!layout) {
      showCaptureError(new Error('ماژول اسکرین‌شات تمام صفحه بارگذاری نشده است؛ صفحه را تازه‌سازی کنید و دوباره تلاش کنید.'));
      return;
    }

    const dpr = window.devicePixelRatio || 1;
    const origScrollX = window.scrollX;
    const origScrollY = window.scrollY;
    const container = findDominantScrollContainer();
    const origContainerScrollTop = container ? container.scrollTop : 0;

    // The scroller abstraction: document normally, dominant inner pane for
    // app-shell pages where the window itself cannot scroll.
    const scroller = container
      ? {
          kind: 'container',
          element: container,
          getTotalHeight: () => container.scrollHeight,
          getSliceHeight: () => {
            const rect = container.getBoundingClientRect();
            const visible = Math.min(rect.bottom, window.innerHeight) - Math.max(rect.top, 0);
            return Math.max(1, Math.min(container.clientHeight, Math.floor(visible)));
          },
          getCrop: () => {
            const rect = container.getBoundingClientRect();
            const x = Math.max(0, rect.left);
            const y = Math.max(0, rect.top);
            return {
              x,
              y,
              width: Math.max(1, Math.min(rect.width, window.innerWidth - x)),
              height: Math.max(1, Math.min(rect.height, window.innerHeight - y))
            };
          },
          getPosition: () => container.scrollTop,
          setPosition: (y) => {
            container.scrollTop = y;
          }
        }
      : {
          kind: 'document',
          element: document.scrollingElement || document.documentElement,
          getTotalHeight: getDocumentHeight,
          getSliceHeight: () => window.innerHeight,
          getCrop: () => ({ x: 0, y: 0, width: window.innerWidth, height: window.innerHeight }),
          getPosition: () => window.scrollY,
          setPosition: (y) => {
            try {
              window.scrollTo({ left: 0, top: y, behavior: 'instant' });
            } catch (_) {
              window.scrollTo(0, y);
            }
            const el = document.scrollingElement;
            if (el && Math.abs(el.scrollTop - y) > 1 && Math.abs(window.scrollY - y) > 1) {
              el.scrollTop = y;
            }
          }
        };

    // Force instant scrolling: a site's CSS scroll-behavior:smooth would
    // otherwise leave the page mid-animation at capture time.
    const styleTargets = [document.documentElement, document.body, container].filter(Boolean);
    const savedStyles = styleTargets.map((el) => ({
      el,
      scrollBehavior: el.style.scrollBehavior,
      overflowAnchor: el.style.overflowAnchor
    }));
    styleTargets.forEach((el) => {
      el.style.scrollBehavior = 'auto';
      el.style.overflowAnchor = 'none';
    });

    // Fixed/sticky elements: shown on the first slice, hidden afterwards so
    // headers do not repeat down the stitched image. Never hide the inner
    // scroller itself or an ancestor of it (that would blank the capture).
    const fixedEls = [];
    document.querySelectorAll('*').forEach((el) => {
      if (el.id === 'ps-progress-banner') return;
      if (container && (el === container || el.contains(container))) return;
      const st = window.getComputedStyle(el);
      if (st.position === 'fixed' || st.position === 'sticky') {
        fixedEls.push({ el, prevVis: el.style.visibility });
      }
    });

    const banner = showProgressBanner('در حال گرفتن اسکرین‌شات تمام صفحه...');
    const domText = extractCleanText(document.body);
    const domFields = extractDomFields(document.body);

    let captureError = null;
    try {
      let plan = layout.planFullPageCapture({
        totalHeight: scroller.getTotalHeight(),
        viewportHeight: scroller.getSliceHeight(),
        dpr
      });

      let canvas = null;
      let ctx = null;
      const ensureCanvas = (widthPx, heightPx) => {
        if (!canvas) {
          canvas = document.createElement('canvas');
          canvas.width = widthPx;
          canvas.height = heightPx;
          ctx = canvas.getContext('2d');
          ctx.fillStyle = '#ffffff';
          ctx.fillRect(0, 0, canvas.width, canvas.height);
          return;
        }
        if (heightPx > canvas.height) {
          const grown = document.createElement('canvas');
          grown.width = canvas.width;
          grown.height = heightPx;
          const gctx = grown.getContext('2d');
          gctx.fillStyle = '#ffffff';
          gctx.fillRect(0, 0, grown.width, grown.height);
          gctx.drawImage(canvas, 0, 0);
          canvas = grown;
          ctx = gctx;
        }
      };

      let destY = 0;
      let sliceIndex = 0;
      let previousActual = null;

      while (destY < plan.captureHeightCss) {
        if (sliceIndex >= 200) {
          throw new Error('صفحه بیش از حد بلند است و تصویربرداری تمام صفحه متوقف شد.');
        }
        const sliceHeightCss = Math.min(
          scroller.getSliceHeight(),
          plan.captureHeightCss - destY
        );
        const slice = {
          destY,
          requestedScrollY: Math.min(destY, plan.maxScrollY),
          heightCss: sliceHeightCss
        };

        scroller.setPosition(slice.requestedScrollY);
        let actualY = await waitForScrollSettle(scroller.getPosition, slice.requestedScrollY);
        if (Math.abs(actualY - slice.requestedScrollY) > 2) {
          // One retry for scroll anchoring / late layout shifts.
          scroller.setPosition(slice.requestedScrollY);
          actualY = await waitForScrollSettle(scroller.getPosition, slice.requestedScrollY);
        }

        // Verify the page really moved. Stitching the same viewport over
        // and over (or blank slices) is exactly the reported bug; surface
        // it as an error instead of shipping a wrong image.
        if (
          slice.requestedScrollY > 8 &&
          Math.abs(actualY - slice.requestedScrollY) > 2 &&
          (previousActual === null || Math.abs(actualY - previousActual) <= 1)
        ) {
          throw new Error(
            'صفحه هنگام اسکرین‌شات تمام صفحه اسکرول نشد؛ ممکن است محتوای اصلی داخل کادری باشد که اجازهٔ اسکرول خودکار نمی‌دهد. از حالت «مودال اسکرول‌دار» روی همان کادر استفاده کنید.'
          );
        }
        previousActual = actualY;

        if (sliceIndex > 0) {
          fixedEls.forEach(({ el }) => {
            el.style.visibility = 'hidden';
          });
        }

        banner.textContent = `در حال تصویربرداری تمام صفحه... (${Math.min(100, Math.round(((destY + sliceHeightCss) / plan.captureHeightCss) * 100))}٪)`;
        hideBannerTemporarily(true);
        await sleep(60);
        let dataUrl;
        try {
          dataUrl = await requestVisibleSlice();
        } finally {
          hideBannerTemporarily(false);
        }
        const img = await loadImage(dataUrl);
        const crop = scroller.getCrop();
        const canvasWidthPx =
          scroller.kind === 'document' ? img.width : Math.round(crop.width * dpr);
        ensureCanvas(canvasWidthPx, plan.canvasHeightPx);

        const rect = layout.sliceSourceRect({
          slice,
          actualScrollY: actualY,
          cropTopCss: crop.y,
          imageHeightPx: img.height,
          canvasHeightPx: canvas.height,
          dpr
        });
        if (!rect) {
          throw new Error('چسباندن بخش‌های اسکرین‌شات تمام صفحه ناموفق بود؛ دوباره تلاش کنید.');
        }
        ctx.drawImage(
          img,
          Math.round(crop.x * dpr),
          rect.srcY,
          canvas.width,
          rect.heightPx,
          0,
          rect.destY,
          canvas.width,
          rect.heightPx
        );

        destY += sliceHeightCss;
        sliceIndex++;

        // Lazy-loaded pages can grow while scrolling; extend the plan (and
        // canvas) instead of stopping at the initially measured height.
        const grownTotal = scroller.getTotalHeight();
        if (grownTotal > plan.totalHeight) {
          plan = layout.planFullPageCapture({
            totalHeight: grownTotal,
            viewportHeight: scroller.getSliceHeight(),
            dpr
          });
          ensureCanvas(canvas.width, plan.canvasHeightPx);
        }
      }

      if (!canvas) {
        throw new Error('اسکرین‌شات تمام صفحه تصویری تولید نکرد.');
      }

      const warnings = [];
      if (plan.truncated) {
        warnings.push(
          `صفحه بسیار بلند بود و اسکرین‌شات در سقف ایمنی ${Math.round(plan.captureHeightCss).toLocaleString('fa-IR')} پیکسل بریده شد؛ بخش پایینی صفحه در تصویر نیست.`
        );
      }
      if (scroller.kind === 'container') {
        warnings.push('محتوای اصلی این صفحه داخل کادر اسکرول‌دار بود و همان کادر به‌طور کامل از بالا تا پایین گرفته شد.');
      }

      sendCaptureComplete({
        mode: 'fullpage',
        dataUrl: canvas.toDataURL('image/png'),
        pageUrl: tabInfo.url,
        pageTitle: tabInfo.title,
        domText,
        domFields,
        captureWarning: warnings.join(' '),
        capturedAt: new Date().toISOString()
      });
    } catch (err) {
      captureError = err;
    } finally {
      fixedEls.forEach(({ el, prevVis }) => {
        el.style.visibility = prevVis;
      });
      savedStyles.forEach(({ el, scrollBehavior, overflowAnchor }) => {
        el.style.scrollBehavior = scrollBehavior;
        el.style.overflowAnchor = overflowAnchor;
      });
      if (container) container.scrollTop = origContainerScrollTop;
      try {
        window.scrollTo({ left: origScrollX, top: origScrollY, behavior: 'instant' });
      } catch (_) {
        window.scrollTo(origScrollX, origScrollY);
      }
      // Only remove the progress banner on success; on failure it is
      // replaced by the error banner below (the old finally removed the
      // error before the user ever saw it).
      if (!captureError) removeProgressBanner();
    }
    if (captureError) showCaptureError(captureError);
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
    let modalError = null;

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
    } catch (err) {
      modalError = err;
    } finally {
      scrollEl.scrollTop = origScrollTop;
      if (!modalError) removeProgressBanner();
    }
    if (modalError) showCaptureError(modalError);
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
