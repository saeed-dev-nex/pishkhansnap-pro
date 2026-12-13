/**
 * PishkhanSnap Pro — MV3 Background Service Worker
 * Handles screenshot capture orchestration, keyboard shortcuts, context menus,
 * and passing captured payloads (including dynamic DOM fields) to the Editor page.
 */

chrome.runtime.onInstalled.addListener(() => {
  try {
    chrome.contextMenus.removeAll(() => {
      chrome.contextMenus.create({
        id: 'ps-capture-visible',
        title: 'پیشخوان‌اسنپ: اسکرین‌شات از بخش قابل دید',
        contexts: ['page']
      });
      chrome.contextMenus.create({
        id: 'ps-capture-fullpage',
        title: 'پیشخوان‌اسنپ: اسکرین‌شات از تمام صفحه',
        contexts: ['page']
      });
      chrome.contextMenus.create({
        id: 'ps-capture-region',
        title: 'پیشخوان‌اسنپ: اسکرین‌شات از بخش منتخب',
        contexts: ['page']
      });
      chrome.contextMenus.create({
        id: 'ps-capture-modal-scroll',
        title: 'پیشخوان‌اسنپ: اسکرین‌شات کامل از پاپ‌آپ / مودال اسکرول‌دار',
        contexts: ['page']
      });
      chrome.contextMenus.create({
        id: 'ps-open-dashboard',
        title: 'باز کردن داشبورد جامع پیشخوان‌اسنپ',
        contexts: ['page']
      });
    });
  } catch (err) {
    console.error('Context menu init error:', err);
  }
});

chrome.contextMenus.onClicked.addListener(async (info, tab) => {
  if (!tab || !tab.id) return;
  if (info.menuItemId === 'ps-open-dashboard') {
    chrome.tabs.create({ url: chrome.runtime.getURL('dashboard.html') });
    return;
  }
  const modeMap = {
    'ps-capture-visible': 'visible',
    'ps-capture-fullpage': 'fullpage',
    'ps-capture-region': 'region',
    'ps-capture-modal-scroll': 'modal-scroll'
  };
  const mode = modeMap[info.menuItemId];
  if (mode) {
    try {
      await startCapture(mode, tab);
    } catch (err) {
      await notifyCaptureError(err);
    }
  }
});

chrome.commands.onCommand.addListener(async (command) => {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (!tab || !tab.id) return;
  const map = {
    'capture-visible': 'visible',
    'capture-fullpage': 'fullpage',
    'capture-region': 'region',
    'capture-modal': 'modal-scroll'
  };
  if (map[command]) {
    try {
      await startCapture(map[command], tab);
    } catch (err) {
      await notifyCaptureError(err);
    }
  }
});

async function ensureContentScript(tabId) {
  try {
    const res = await chrome.tabs.sendMessage(tabId, { type: 'PS_PING' });
    if (res && res.ok) return true;
  } catch (_) {
    // Not injected yet
  }
  await chrome.scripting.executeScript({
    target: { tabId },
    files: ['js/fullpage-layout.js', 'js/content.js']
  });
  return true;
}

async function captureVisibleDataUrl(windowId) {
  return new Promise((resolve, reject) => {
    chrome.tabs.captureVisibleTab(windowId, { format: 'png' }, (dataUrl) => {
      if (chrome.runtime.lastError || !dataUrl) {
        reject(new Error(chrome.runtime.lastError?.message || 'خطا در گرفتن تصویر از صفحه'));
      } else {
        resolve(dataUrl);
      }
    });
  });
}

async function openEditorWithCapture(payload) {
  // Unique key per capture: two captures in quick succession must not
  // overwrite each other while an editor tab is still loading.
  const tempKey = `ps_pending_capture_${Date.now()}`;
  let dataUrl = payload.dataUrl || '';
  // chrome.storage.local has a ~10MB quota; tall full-page PNGs exceed it.
  // Transcode oversized captures to JPEG so the handoff doesn't silently die.
  if (dataUrl.length > 4_000_000 && dataUrl.startsWith('data:image/png')) {
    try {
      const blob = await (await fetch(dataUrl)).blob();
      const bmp = await createImageBitmap(blob);
      const off = new OffscreenCanvas(bmp.width, bmp.height);
      const octx = off.getContext('2d');
      octx.fillStyle = '#ffffff';
      octx.fillRect(0, 0, bmp.width, bmp.height);
      octx.drawImage(bmp, 0, 0);
      const jpgBlob = await off.convertToBlob({ type: 'image/jpeg', quality: 0.85 });
      dataUrl = await new Promise((resolve, reject) => {
        const r = new FileReader();
        r.onload = () => resolve(r.result);
        r.onerror = reject;
        r.readAsDataURL(jpgBlob);
      });
    } catch (_) {
      // keep the original PNG; the set() below may still succeed
    }
  }
  await chrome.storage.local.set({ [tempKey]: { ...payload, dataUrl } });
  const editorUrl = chrome.runtime.getURL(`editor.html?source=capture&key=${tempKey}`);
  await chrome.tabs.create({ url: editorUrl });
}

async function notifyCaptureError(err) {
  // Context-menu / keyboard captures have no popup to show errors in:
  // leave the message where the popup (and the user) will see it + badge.
  try {
    await chrome.storage.local.set({ ps_last_capture_error: { message: err.message, at: Date.now() } });
    await chrome.action.setBadgeText({ text: '!' });
    await chrome.action.setBadgeBackgroundColor({ color: '#dc2626' });
  } catch (_) { /* best effort */ }
  console.error('Capture error:', err);
}

async function startCapture(mode, tab) {
  if (!tab || !tab.id) {
    throw new Error('تب فعال پیدا نشد.');
  }
  if (/^(chrome|edge|about|chrome-extension):\/\//i.test(tab.url || '')) {
    throw new Error('امکان اسکرین‌شات از صفحات سیستمی مرورگر وجود ندارد. لطفاً یک وب‌سایت را باز کنید.');
  }

  if (mode === 'visible') {
    let domText = '';
    let domFields = [];
    try {
      await ensureContentScript(tab.id);
      const textRes = await chrome.tabs.sendMessage(tab.id, { type: 'PS_GET_VISIBLE_TEXT' });
      domText = textRes?.text || '';
      domFields = textRes?.fields || [];
    } catch (_) {
      // Optional DOM text fallback
    }
    const dataUrl = await captureVisibleDataUrl(tab.windowId);
    await openEditorWithCapture({
      mode: 'visible',
      dataUrl,
      pageUrl: tab.url || '',
      pageTitle: tab.title || 'بدون عنوان',
      domText,
      domFields,
      capturedAt: new Date().toISOString()
    });
    return { ok: true };
  }

  await ensureContentScript(tab.id);
  await chrome.tabs.sendMessage(tab.id, {
    type: 'PS_START_CAPTURE',
    mode,
    tabInfo: {
      url: tab.url || '',
      title: tab.title || 'بدون عنوان',
      windowId: tab.windowId
    }
  });
  return { ok: true };
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg || !msg.type) return;

  if (msg.type === 'PS_POPUP_CAPTURE') {
    (async () => {
      try {
        const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
        const result = await startCapture(msg.mode, tab);
        sendResponse(result);
      } catch (err) {
        sendResponse({ ok: false, error: err.message });
      }
    })();
    return true;
  }

  if (msg.type === 'PS_CAPTURE_VISIBLE_SLICE') {
    (async () => {
      try {
        const winId = sender.tab ? sender.tab.windowId : null;
        const dataUrl = await captureVisibleDataUrl(winId);
        sendResponse({ ok: true, dataUrl });
      } catch (err) {
        sendResponse({ ok: false, error: err.message });
      }
    })();
    return true;
  }

  if (msg.type === 'PS_CAPTURE_COMPLETE') {
    (async () => {
      try {
        await openEditorWithCapture(msg.payload);
        sendResponse({ ok: true });
      } catch (err) {
        sendResponse({ ok: false, error: err.message });
      }
    })();
    return true;
  }
});
