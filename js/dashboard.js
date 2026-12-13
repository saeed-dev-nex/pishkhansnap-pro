/**
 * PishkhanSnap Pro — Comprehensive Dashboard Controller (Dynamic Fields Support)
 */
document.addEventListener('DOMContentLoaded', async () => {
  let allRecords = [];
  let settings = await PishkhanDB.getSettings();

  function showToast(msg, type = '') {
    const existing = document.querySelector('.toast');
    if (existing) existing.remove();
    const t = document.createElement('div');
    t.className = `toast ${type}`;
    t.textContent = msg;
    document.body.appendChild(t);
    setTimeout(() => t.remove(), 3500);
  }

  // ==================== TABS ====================
  document.querySelectorAll('.nav-tab').forEach((btn) => {
    btn.addEventListener('click', () => {
      document.querySelectorAll('.nav-tab').forEach((b) => b.classList.remove('active'));
      document.querySelectorAll('.tab-panel').forEach((p) => (p.hidden = true));
      btn.classList.add('active');
      document.getElementById(`tab-${btn.dataset.tab}`).hidden = false;
    });
  });

  document.getElementById('btn-new-editor').addEventListener('click', () => {
    window.location.href = 'editor.html';
  });

  // ==================== LOAD & RENDER ARCHIVE ====================
  async function refreshArchive() {
    allRecords = await PishkhanDB.getAllCaptures();
    populateCategoryFilter();
    updateKPIs();
    renderTable();
  }

  function populateCategoryFilter() {
    const sel = document.getElementById('filter-category');
    const current = sel.value;
    const cats = Array.from(new Set(allRecords.map((r) => r.category).filter(Boolean)));
    sel.innerHTML = '<option value="all">همه دسته‌بندی‌ها</option>';
    cats.forEach((c) => {
      const opt = document.createElement('option');
      opt.value = c;
      opt.textContent = c;
      if (c === current) opt.selected = true;
      sel.appendChild(opt);
    });
  }

  function updateKPIs() {
    const todayJalali = JalaliUtil.formatJalaliDate(new Date(), false);
    const todayCount = allRecords.filter((r) => r.jalaliDate === todayJalali).length;
    const syncedCount = allRecords.filter((r) => r.syncStatus === 'synced').length;
    const pendingCount = allRecords.length - syncedCount;

    document.getElementById('kpi-total').textContent = JalaliUtil.toPersianDigits(allRecords.length);
    document.getElementById('kpi-today').textContent = JalaliUtil.toPersianDigits(todayCount);
    document.getElementById('kpi-synced').textContent = JalaliUtil.toPersianDigits(syncedCount);
    document.getElementById('kpi-pending').textContent = JalaliUtil.toPersianDigits(pendingCount);
  }

  function escHtml(str) {
    return String(str ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  function renderTable() {
    const filtered = PishkhanDB.filterCaptures(allRecords, {
      query: document.getElementById('search-input').value,
      category: document.getElementById('filter-category').value,
      syncStatus: document.getElementById('filter-sync').value
    });

    const tbody = document.getElementById('records-tbody');
    const emptyState = document.getElementById('empty-state');
    tbody.innerHTML = '';

    if (filtered.length === 0) {
      emptyState.hidden = false;
      return;
    }
    emptyState.hidden = true;

    filtered.forEach((rec) => {
      const tr = document.createElement('tr');
      const fields = PishkhanDB.getRecordFields(rec);
      const chipsHtml =
        fields.length > 0
          ? `<div style="display:flex;flex-wrap:wrap;gap:5px;">` +
            fields
              .slice(0, 5)
              .map(
                (f) =>
                  `<span class="copy-chip" data-copy="${escHtml(f.value)}" title="کلیک برای کپی مقدار"><strong>${escHtml(f.key)}:</strong> ${escHtml(f.value)}</span>`
              )
              .join('') +
            (fields.length > 5 ? `<span class="badge badge-primary">+${JalaliUtil.toPersianDigits(fields.length - 5)} فیلد دیگر</span>` : '') +
            `</div>`
          : '<span class="cell-sub">بدون فیلد استخراج‌شده</span>';

      const syncBadge =
        rec.syncStatus === 'synced'
          ? `<span class="badge badge-success">✓ درایو</span>${rec.driveFileUrl ? ` <a href="${escHtml(rec.driveFileUrl)}" target="_blank" style="font-size:11px">مشاهده</a>` : ''}`
          : `<span class="badge badge-warning">محلی</span>`;

      tr.innerHTML = `
        <td><img class="thumb-img" src="${rec.thumbDataUrl || rec.imageDataUrl}" data-preview="${rec.id}" alt="تصویر" loading="lazy" /></td>
        <td>
          <div class="cell-title">${escHtml(rec.pageTitle)}</div>
          <span class="badge badge-primary">${escHtml(rec.category || 'عمومی')}</span>
        </td>
        <td>${chipsHtml}</td>
        <td><span class="mono">${escHtml(rec.jalaliDate || '—')}</span></td>
        <td>${syncBadge}</td>
        <td>
          <div class="row-actions">
            <button class="btn btn-sm" data-edit="${rec.id}" title="ویرایش و پرینت">✏️/🖨️</button>
            <button class="btn btn-sm" data-session-add="${rec.id}" title="افزودن به جلسه فاکتور محاسب">🧾</button>
            <button class="btn btn-sm" data-sync="${rec.id}" title="ارسال به گوگل درایو">☁️</button>
            <button class="btn btn-sm btn-danger" data-del="${rec.id}" title="حذف">🗑️</button>
          </div>
        </td>
      `;
      tbody.appendChild(tr);
    });
  }

  document.getElementById('records-tbody').addEventListener('click', async (e) => {
    const copyEl = e.target.closest('[data-copy]');
    if (copyEl) {
      await navigator.clipboard.writeText(copyEl.dataset.copy);
      showToast(`کپی شد: ${copyEl.dataset.copy}`, 'success');
      return;
    }

    const prevEl = e.target.closest('[data-preview]');
    if (prevEl) {
      const rec = allRecords.find((r) => r.id === Number(prevEl.dataset.preview));
      if (rec) openPreview(rec);
      return;
    }

    const editBtn = e.target.closest('[data-edit]');
    if (editBtn) {
      window.location.href = `editor.html?id=${editBtn.dataset.edit}`;
      return;
    }

    const sessionBtn = e.target.closest('[data-session-add]');
    if (sessionBtn) {
      if (window.MohasebUI && window.MohasebUI.addRecordToSession) {
        await window.MohasebUI.addRecordToSession(sessionBtn.dataset.sessionAdd);
      } else {
        showToast('ماژول فاکتور محاسب بارگذاری نشده است.', 'error');
      }
      return;
    }

    const syncBtn = e.target.closest('[data-sync]');
    if (syncBtn) {
      const rec = allRecords.find((r) => r.id === Number(syncBtn.dataset.sync));
      if (!rec) return;
      settings = await PishkhanDB.getSettings();
      showToast('در حال ارسال سند به گوگل درایو...', '');
      const res = await DriveSync.uploadRecord(rec, settings);
      if (res.ok) {
        rec.syncStatus = 'synced';
        rec.driveFileUrl = res.fileUrl || '';
        await PishkhanDB.saveCapture(rec);
        await refreshArchive();
        showToast('سند با موفقیت در گوگل درایو ذخیره شد.', 'success');
      } else {
        showToast(res.error || 'خطا در ارسال به درایو', 'error');
      }
      return;
    }

    const delBtn = e.target.closest('[data-del]');
    if (delBtn) {
      if (!confirm('آیا از حذف این سند از دیتابیس محلی مطمئن هستید؟')) return;
      await PishkhanDB.deleteCapture(Number(delBtn.dataset.del));
      await refreshArchive();
      showToast('سند حذف شد.', 'success');
    }
  });

  ['search-input', 'filter-category', 'filter-sync'].forEach((id) => {
    document.getElementById(id).addEventListener('input', renderTable);
    document.getElementById(id).addEventListener('change', renderTable);
  });

  // ==================== PREVIEW MODAL ====================
  const previewModalEl = document.getElementById('preview-modal');

  function openPreview(rec) {
    document.getElementById('prev-title').textContent = rec.pageTitle || 'پیش‌نمایش سند';
    document.getElementById('prev-img').src = rec.imageDataUrl;
    const fields = PishkhanDB.getRecordFields(rec);
    const fieldsHtml =
      fields.length > 0
        ? fields.map((f) => `<div><strong>${escHtml(f.key)}:</strong> ${escHtml(f.value)}</div>`).join('')
        : '<div>فیلد پویایی ثبت نشده است.</div>';

    document.getElementById('prev-meta').innerHTML = `
      <div><strong>دسته‌بندی:</strong> ${escHtml(rec.category)}</div>
      <div><strong>تاریخ ثبت:</strong> <span class="mono">${escHtml(rec.jalaliDate || '—')}</span></div>
      <div style="border-top:1px solid var(--border);padding-top:6px;margin-top:4px;"><strong>فیلدهای استخراج‌شده:</strong></div>
      ${fieldsHtml}
      <div style="border-top:1px solid var(--border);padding-top:6px;margin-top:4px;"><strong>یادداشت:</strong> ${escHtml(rec.notes || '—')}</div>
      <div><strong>متن کامل استخراج‌شده:</strong><div class="meta-box">${escHtml(rec.ocrText || 'متنی ثبت نشده است.')}</div></div>
    `;
    previewModalEl.hidden = false;
  }

  document.getElementById('btn-close-preview').addEventListener('click', () => {
    previewModalEl.hidden = true;
  });
  previewModalEl.addEventListener('click', (e) => {
    if (e.target === previewModalEl) previewModalEl.hidden = true;
  });
  window.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && !previewModalEl.hidden) previewModalEl.hidden = true;
  });

  // ==================== BATCH SYNC & EXPORTS ====================
  document.getElementById('btn-sync-all').addEventListener('click', async () => {
    settings = await PishkhanDB.getSettings();
    if (!settings.driveWebAppUrl) {
      showToast('ابتدا لینک گوگل اسکریپت را در تب تنظیمات وارد کنید.', 'warning');
      return;
    }
    showToast('در حال همگام‌سازی اسناد در انتظار با گوگل درایو...', '');
    const res = await DriveSync.syncAllPending(settings);
    await refreshArchive();
    if (res.total === 0) {
      showToast('همه اسناد قبلاً با گوگل درایو همگام شده‌اند.', 'success');
    } else {
      showToast(
        `${JalaliUtil.toPersianDigits(res.syncedCount)} سند همگام شد (${JalaliUtil.toPersianDigits(res.failedCount)} ناموفق).`,
        res.failedCount ? 'warning' : 'success'
      );
    }
  });

  document.getElementById('btn-export-csv').addEventListener('click', () => {
    const filtered = PishkhanDB.filterCaptures(allRecords, {
      query: document.getElementById('search-input').value,
      category: document.getElementById('filter-category').value,
      syncStatus: document.getElementById('filter-sync').value
    });
    const csv = PishkhanDB.exportToExcelCSV(filtered);
    const blob = new Blob([csv], { type: 'text/csv;charset=utf-8;' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = `PishkhanSnap_Export_${JalaliUtil.formatJalaliDate(new Date()).replace(/\//g, '-')}.csv`;
    a.click();
    showToast('فایل اکسل پویا (CSV فارسی) دانلود شد.', 'success');
  });

  document.getElementById('btn-export-json').addEventListener('click', () => {
    const blob = new Blob([JSON.stringify(allRecords, null, 2)], { type: 'application/json' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = `PishkhanSnap_Backup_${JalaliUtil.formatJalaliDate(new Date()).replace(/\//g, '-')}.json`;
    a.click();
    showToast('فایل پشتیبان کامل (JSON) دانلود شد.', 'success');
  });

  document.getElementById('file-import-json').addEventListener('change', (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    const reader = new FileReader();
    reader.onload = async () => {
      try {
        const items = JSON.parse(reader.result);
        if (!Array.isArray(items)) throw new Error('فرمت فایل پشتیبان معتبر نیست.');
        for (const item of items) {
          const copy = { ...item };
          delete copy.id;
          await PishkhanDB.saveCapture(copy);
        }
        await refreshArchive();
        showToast(`${JalaliUtil.toPersianDigits(items.length)} سند با موفقیت بازیابی شد.`, 'success');
      } catch (err) {
        showToast(`خطا در بازیابی: ${err.message}`, 'error');
      }
    };
    reader.readAsText(file);
    e.target.value = '';
  });

  // ==================== SETTINGS PANEL ====================
  const OCR_PROVIDER_LABELS = {
    dom_offline: 'آفلاین فوری',
    ocr_space: 'OCR.space',
    openrouter_free: 'OpenRouter',
    ollama_local: 'Ollama',
    avalai: 'AvalAI',
    gapgpt: 'GapGPT',
    custom_openai: 'سرویس دلخواه'
  };
  let activeOcrProvider = settings.ocrProvider || 'dom_offline';
  let ocrProviderDrafts = {};

  function cloneOcrProviderDrafts(source) {
    const normalized = PishkhanDB.normalizeSettings(source || {});
    const drafts = {};
    Object.entries(normalized.ocrProviders).forEach(([provider, value]) => {
      drafts[provider] = { ...value };
    });
    return drafts;
  }

  function captureCurrentOcrDraft() {
    if (!activeOcrProvider) return;
    ocrProviderDrafts[activeOcrProvider] = {
      endpoint: document.getElementById('set-ocr-endpoint').value.trim(),
      model: document.getElementById('set-ocr-model').value.trim(),
      apiKey: document.getElementById('set-ocr-key').value.trim()
    };
  }

  function updateOcrConfiguredSummary() {
    const configured = Object.entries(ocrProviderDrafts)
      .filter(([, value]) => value.endpoint || value.model || value.apiKey)
      .map(([provider]) => OCR_PROVIDER_LABELS[provider] || provider);
    document.getElementById('set-ocr-configured-summary').textContent = configured.length
      ? `تنظیمات اختصاصی ذخیره‌شده/در حال ویرایش: ${configured.join('، ')}`
      : 'هنوز برای هیچ سرویسی تنظیمات اختصاصی وارد نشده است.';
  }

  function renderOcrProviderSettings(provider) {
    activeOcrProvider = provider;
    const preset =
      (typeof OcrEngine !== 'undefined' && OcrEngine.AI_PRESETS[provider]) || {};
    const draft = ocrProviderDrafts[provider] || { endpoint: '', model: '', apiKey: '' };
    const endpointInput = document.getElementById('set-ocr-endpoint');
    const modelInput = document.getElementById('set-ocr-model');
    const keyInput = document.getElementById('set-ocr-key');

    endpointInput.value = draft.endpoint || '';
    modelInput.value = draft.model || '';
    keyInput.value = draft.apiKey || '';

    endpointInput.placeholder = preset.endpoint
      ? `پیش‌فرض: ${preset.endpoint}`
      : 'https://example.com/v1/chat/completions';
    modelInput.placeholder = preset.model
      ? `پیش‌فرض: ${preset.model}`
      : 'نام مدل سرویس دلخواه';
    keyInput.placeholder = preset.requiresKey
      ? 'کلید اختصاصی همین سرویس'
      : 'معمولاً خالی';

    const isOffline = provider === 'dom_offline';
    const isOcrSpace = provider === 'ocr_space';
    endpointInput.disabled = isOffline;
    modelInput.disabled = isOffline || isOcrSpace;
    keyInput.disabled = isOffline;

    document.getElementById('set-ocr-endpoint-label').textContent = isOffline
      ? 'آدرس API (برای آفلاین فوری لازم نیست)'
      : 'آدرس API همین سرویس (خالی = پیش‌فرض)';
    document.getElementById('set-ocr-model-label').textContent = isOcrSpace
      ? 'موتور OCR.space (ثابت: موتور ۳ فارسی)'
      : 'نام مدل همین سرویس (خالی = پیش‌فرض به‌روز)';
    document.getElementById('set-ocr-key-label').textContent = isOffline
      ? 'کلید API (برای آفلاین فوری لازم نیست)'
      : 'کلید API همین سرویس';

    const notes = [
      `در حال ویرایش تنظیمات «${OCR_PROVIDER_LABELS[provider] || provider}» هستید؛ این مقادیر فقط برای همین سرویس استفاده می‌شوند.`
    ];
    if (preset.note) notes.push(preset.note);
    if (isOffline) notes.push('این روش بدون اینترنت و بدون کلید، متن و فیلدهای خود صفحه را می‌خواند.');
    document.getElementById('set-ocr-provider-note').textContent = notes.join(' ');
    updateOcrConfiguredSummary();
  }

  function populateSettingsForm(s) {
    document.getElementById('set-office-name').value = s.officeName || '';
    document.getElementById('set-office-code').value = s.officeCode || '';
    document.getElementById('set-drive-url').value = s.driveWebAppUrl || '';
    document.getElementById('set-drive-token').value = s.driveSecretToken || '';
    ocrProviderDrafts = cloneOcrProviderDrafts(s);
    const provider = s.ocrProvider || 'dom_offline';
    document.getElementById('set-ocr-provider').value = provider;
    renderOcrProviderSettings(provider);

    if (s.officeName) {
      document.getElementById('office-subtitle').textContent = `${s.officeName}${s.officeCode ? ' — کد دفتر ' + JalaliUtil.toPersianDigits(s.officeCode) : ''}`;
    }
  }

  populateSettingsForm(settings);

  document.getElementById('set-ocr-provider').addEventListener('change', (event) => {
    // Keep unsaved edits for the provider being left, then load only the
    // newly selected provider's own endpoint/model/key.
    captureCurrentOcrDraft();
    renderOcrProviderSettings(event.target.value);
  });

  ['set-ocr-endpoint', 'set-ocr-model', 'set-ocr-key'].forEach((id) => {
    document.getElementById(id).addEventListener('input', () => {
      captureCurrentOcrDraft();
      updateOcrConfiguredSummary();
    });
  });

  document.getElementById('btn-reset-ocr-provider').addEventListener('click', () => {
    ocrProviderDrafts[activeOcrProvider] = { endpoint: '', model: '', apiKey: '' };
    renderOcrProviderSettings(activeOcrProvider);
    showToast(
      `تنظیمات اختصاصی ${OCR_PROVIDER_LABELS[activeOcrProvider] || activeOcrProvider} پاک شد؛ برای ثبت نهایی «ذخیره تمام تنظیمات» را بزنید.`,
      'success'
    );
  });

  document.getElementById('btn-save-settings').addEventListener('click', async () => {
    captureCurrentOcrDraft();
    settings = await PishkhanDB.saveSettings({
      officeName: document.getElementById('set-office-name').value.trim(),
      officeCode: document.getElementById('set-office-code').value.trim(),
      driveWebAppUrl: document.getElementById('set-drive-url').value.trim(),
      driveSecretToken: document.getElementById('set-drive-token').value.trim(),
      ocrProvider: document.getElementById('set-ocr-provider').value,
      ocrProviders: ocrProviderDrafts
    });
    populateSettingsForm(settings);
    showToast('تنظیمات ذخیره شد؛ تنظیمات هر سرویس AI جداگانه نگهداری می‌شود.', 'success');
  });

  document.getElementById('btn-test-drive').addEventListener('click', async () => {
    const out = document.getElementById('drive-test-result');
    out.textContent = 'در حال تست اتصال...';
    const tempSettings = {
      driveWebAppUrl: document.getElementById('set-drive-url').value.trim(),
      driveSecretToken: document.getElementById('set-drive-token').value.trim()
    };
    const res = await DriveSync.testConnection(tempSettings);
    if (res.ok) {
      out.style.color = '#16a34a';
      out.textContent = res.message || 'اتصال برقرار است ✓';
    } else {
      out.style.color = '#dc2626';
      out.textContent = res.error || 'خطا در اتصال';
    }
  });

  await refreshArchive();
});
