document.addEventListener('DOMContentLoaded', async () => {
  const todayEl = document.getElementById('jalali-today');
  if (todayEl && window.JalaliUtil) {
    todayEl.textContent = JalaliUtil.formatJalaliDate(new Date(), true);
  }

  const dbCountEl = document.getElementById('db-count');
  try {
    const records = await PishkhanDB.getAllCaptures();
    dbCountEl.textContent = `بایگانی محلی: ${JalaliUtil.toPersianDigits(records.length)} سند`;
  } catch (_) {
    dbCountEl.textContent = 'بایگانی آماده است';
  }

  const errorBox = document.getElementById('popup-error');
  const showError = (msg) => {
    errorBox.textContent = msg;
    errorBox.hidden = false;
  };

  // Surface the last context-menu / keyboard capture failure (background
  // stores it because those entry points have no UI of their own).
  try {
    const stored = await chrome.storage.local.get('ps_last_capture_error');
    const lastErr = stored.ps_last_capture_error;
    if (lastErr && Date.now() - lastErr.at < 10 * 60 * 1000) {
      showError(`آخرین تلاش برای اسکرین‌شات ناموفق بود: ${lastErr.message}`);
      await chrome.storage.local.remove('ps_last_capture_error');
      await chrome.action.setBadgeText({ text: '' });
    }
  } catch (_) { /* non-fatal */ }

  document.querySelectorAll('.capture-btn').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const mode = btn.dataset.mode;
      errorBox.hidden = true;
      btn.disabled = true;
      try {
        const res = await new Promise((resolve) => {
          chrome.runtime.sendMessage({ type: 'PS_POPUP_CAPTURE', mode }, resolve);
        });
        if (!res || !res.ok) {
          showError(res?.error || 'خطا در شروع تصویربرداری.');
          btn.disabled = false;
          return;
        }
        window.close();
      } catch (err) {
        showError(err.message || 'خطای غیرمنتظره');
        btn.disabled = false;
      }
    });
  });

  document.getElementById('btn-dashboard').addEventListener('click', () => {
    chrome.tabs.create({ url: chrome.runtime.getURL('dashboard.html') });
    window.close();
  });

  document.getElementById('btn-open-editor').addEventListener('click', () => {
    chrome.tabs.create({ url: chrome.runtime.getURL('editor.html') });
    window.close();
  });
});
