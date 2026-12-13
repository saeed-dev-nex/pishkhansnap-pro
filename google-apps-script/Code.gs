/**
 * ============================================================================
 * PishkhanSnap Pro — Google Drive & Google Sheets Backend (Apps Script)
 * Supports Dynamic Content-Adaptive Fields!
 * ============================================================================
 */

const FOLDER_NAME = 'PishkhanSnap_Archive';
const SHEET_NAME = 'PishkhanSnap_Database';
const SECRET_TOKEN = '';

function getOrCreateFolder() {
  const folders = DriveApp.getFoldersByName(FOLDER_NAME);
  if (folders.hasNext()) return folders.next();
  return DriveApp.createFolder(FOLDER_NAME);
}

function getOrCreateSpreadsheet(folder) {
  const files = folder.getFilesByName(SHEET_NAME);
  if (files.hasNext()) {
    return SpreadsheetApp.open(files.next());
  }
  const ss = SpreadsheetApp.create(SHEET_NAME);
  const sheet = ss.getActiveSheet();
  sheet.setName('بایگانی اسناد');
  sheet.setRightToLeft(true);
  sheet.appendRow([
    'شناسه محلی',
    'تاریخ شمسی',
    'دسته‌بندی موضوعی',
    'عنوان سند / سایت',
    'فیلدهای پویای استخراج‌شده',
    'ساختار JSON فیلدها',
    'لینک تصویر در گوگل درایو',
    'آدرس وب‌سایت',
    'یادداشت',
    'متن استخراج‌شده (OCR)',
    'نام دفتر',
    'زمان ثبت سرور'
  ]);
  sheet.getRange(1, 1, 1, 12).setFontWeight('bold').setBackground('#0f4c81').setFontColor('#ffffff');
  sheet.setFrozenRows(1);

  const ssFile = DriveApp.getFileById(ss.getId());
  folder.addFile(ssFile);
  DriveApp.getRootFolder().removeFile(ssFile);
  return ss;
}

function jsonResponse(obj) {
  return ContentService.createTextOutput(JSON.stringify(obj)).setMimeType(ContentService.MimeType.JSON);
}

function doGet() {
  return jsonResponse({
    ok: true,
    service: 'PishkhanSnap Pro Drive Bridge (Dynamic Fields)',
    status: 'active'
  });
}

function doPost(e) {
  try {
    const body = JSON.parse(e.postData.contents || '{}');
    if (SECRET_TOKEN && body.token !== SECRET_TOKEN) {
      return jsonResponse({ ok: false, error: 'رمز امنیتی (Token) نامعتبر است.' });
    }

    const folder = getOrCreateFolder();
    const ss = getOrCreateSpreadsheet(folder);

    if (body.action === 'ping') {
      return jsonResponse({
        ok: true,
        message: 'اتصال با گوگل درایو و گوگل شیت با موفقیت برقرار شد!',
        folderUrl: folder.getUrl(),
        sheetUrl: ss.getUrl()
      });
    }

    if (body.action === 'upload') {
      const m = body.metadata || {};
      let fileUrl = '';
      let fileId = '';

      if (body.imageBase64) {
        const bytes = Utilities.base64Decode(body.imageBase64);
        const blob = Utilities.newBlob(bytes, 'image/png', body.fileName || 'screenshot.png');
        const file = folder.createFile(blob);
        fileId = file.getId();
        fileUrl = file.getUrl();
      }

      const sheet = ss.getSheets()[0];
      sheet.appendRow([
        m.localId || '',
        m.jalaliDate || '',
        m.category || '',
        m.pageTitle || '',
        m.dynamicFieldsSummary || '',
        JSON.stringify(m.dynamicFields || []),
        fileUrl,
        m.pageUrl || '',
        m.notes || '',
        m.ocrText || '',
        m.officeName || '',
        new Date().toISOString()
      ]);

      return jsonResponse({
        ok: true,
        fileId: fileId,
        fileUrl: fileUrl,
        sheetUrl: ss.getUrl()
      });
    }

    return jsonResponse({ ok: false, error: 'عملیات ناشناخته' });
  } catch (err) {
    return jsonResponse({ ok: false, error: String(err) });
  }
}
