/**
 * PishkhanSnap Pro — Iran-Resilient Google Drive + Google Sheets Sync (Dynamic Fields)
 */
(function (global) {
  'use strict';

  async function postToAppsScript(url, payload) {
    if (!url || !url.startsWith('http')) {
      return { ok: false, error: 'آدرس وب‌اپ گوگل اسکریپت در تنظیمات وارد نشده است.' };
    }
    try {
      const res = await fetch(url.trim(), {
        method: 'POST',
        headers: { 'Content-Type': 'text/plain;charset=utf-8' },
        body: JSON.stringify(payload),
        redirect: 'follow'
      });
      if (!res.ok) {
        return { ok: false, error: `کد خطای سرور: ${res.status}` };
      }
      const text = await res.text();
      try {
        return JSON.parse(text);
      } catch (_) {
        return { ok: false, error: 'پاسخ نامعتبر از اسکریپت گوگل درایو دریافت شد.' };
      }
    } catch (_) {
      return {
        ok: false,
        error: 'عدم دسترسی به گوگل درایو (ممکن است اینترنت قطع باشد؛ سند در دیتابیس محلی محفوظ است).'
      };
    }
  }

  async function testConnection(settings) {
    return postToAppsScript(settings.driveWebAppUrl, {
      action: 'ping',
      token: settings.driveSecretToken || ''
    });
  }

  async function uploadRecord(record, settings) {
    const fields = PishkhanDB.getRecordFields(record);
    const firstVal = fields[0]?.value || '';
    const safeName = (record.pageTitle || firstVal || 'screenshot')
      .replace(/[\\/:*?"<>|]/g, '_')
      .slice(0, 45);
    const datePart = (record.jalaliDate || JalaliUtil.formatJalaliDate(new Date())).replace(/\//g, '-');
    const fileName = `${datePart}_${safeName}_${record.id || Date.now()}.png`;

    const base64Data = (record.imageDataUrl || '').replace(/^data:image\/\w+;base64,/, '');

    return postToAppsScript(settings.driveWebAppUrl, {
      action: 'upload',
      token: settings.driveSecretToken || '',
      fileName,
      imageBase64: base64Data,
      metadata: {
        localId: record.id || '',
        jalaliDate: record.jalaliDate || '',
        category: record.category || '',
        pageTitle: record.pageTitle || '',
        dynamicFields: fields,
        dynamicFieldsSummary: fields.map((f) => `${f.key}: ${f.value}`).join(' | '),
        pageUrl: record.pageUrl || '',
        notes: record.notes || '',
        ocrText: (record.ocrText || '').slice(0, 4000),
        officeName: settings.officeName || ''
      }
    });
  }

  async function syncAllPending(settings, onProgress) {
    const all = await PishkhanDB.getAllCaptures();
    const pending = all.filter((r) => r.syncStatus !== 'synced');
    let syncedCount = 0;
    let failedCount = 0;

    for (let i = 0; i < pending.length; i++) {
      const rec = pending[i];
      if (onProgress) onProgress(i + 1, pending.length, rec);
      const res = await uploadRecord(rec, settings);
      if (res.ok) {
        rec.syncStatus = 'synced';
        rec.driveFileUrl = res.fileUrl || '';
        await PishkhanDB.saveCapture(rec);
        syncedCount++;
      } else {
        failedCount++;
      }
    }
    return { total: pending.length, syncedCount, failedCount };
  }

  global.DriveSync = {
    testConnection,
    uploadRecord,
    syncAllPending
  };
})(typeof self !== 'undefined' ? self : window);
