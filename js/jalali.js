/**
 * Zero-dependency Gregorian <-> Jalali (Shamsi) Date & Persian Digit Utilities
 * 100% Offline, Iran-ready
 */
(function (global) {
  'use strict';

  const PERSIAN_DIGITS = ['۰', '۱', '۲', '۳', '۴', '۵', '۶', '۷', '۸', '۹'];
  const JALALI_MONTHS = [
    'فروردین', 'اردیبهشت', 'خرداد', 'تیر', 'مرداد', 'شهریور',
    'مهر', 'آبان', 'آذر', 'دی', 'بهمن', 'اسفند'
  ];

  function toPersianDigits(str) {
    return String(str ?? '').replace(/\d/g, (d) => PERSIAN_DIGITS[Number(d)]);
  }

  function toEnglishDigits(str) {
    return String(str ?? '')
      .replace(/[۰-۹]/g, (d) => String(d.charCodeAt(0) - 1776))
      .replace(/[٠-٩]/g, (d) => String(d.charCodeAt(0) - 1632));
  }

  function gregorianToJalali(gy, gm, gd) {
    const g_d_m = [0, 31, 59, 90, 120, 151, 181, 212, 243, 273, 304, 334];
    let gy2 = gm > 2 ? gy + 1 : gy;
    let days =
      355666 +
      365 * gy +
      Math.floor((gy2 + 3) / 4) -
      Math.floor((gy2 + 99) / 100) +
      Math.floor((gy2 + 399) / 400) +
      gd +
      g_d_m[gm - 1];
    let jy = -1595 + 33 * Math.floor(days / 12053);
    days %= 12053;
    jy += 4 * Math.floor(days / 1461);
    days %= 1461;
    if (days > 365) {
      jy += Math.floor((days - 1) / 365);
      days = (days - 1) % 365;
    }
    let jm, jd;
    if (days < 186) {
      jm = 1 + Math.floor(days / 31);
      jd = 1 + (days % 31);
    } else {
      jm = 7 + Math.floor((days - 186) / 30);
      jd = 1 + ((days - 186) % 30);
    }
    return { jy, jm, jd };
  }

  function pad2(n) {
    return n < 10 ? '0' + n : String(n);
  }

  function formatJalaliDate(date = new Date(), usePersianDigits = false) {
    const d = date instanceof Date ? date : new Date(date);
    const { jy, jm, jd } = gregorianToJalali(d.getFullYear(), d.getMonth() + 1, d.getDate());
    const formatted = `${jy}/${pad2(jm)}/${pad2(jd)}`;
    return usePersianDigits ? toPersianDigits(formatted) : formatted;
  }

  function formatJalaliDateTime(date = new Date(), usePersianDigits = true) {
    const d = date instanceof Date ? date : new Date(date);
    const jDate = formatJalaliDate(d, false);
    const time = `${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
    const full = `${jDate} - ${time}`;
    return usePersianDigits ? toPersianDigits(full) : full;
  }

  function formatJalaliLong(date = new Date()) {
    const d = date instanceof Date ? date : new Date(date);
    const { jy, jm, jd } = gregorianToJalali(d.getFullYear(), d.getMonth() + 1, d.getDate());
    return toPersianDigits(`${jd} ${JALALI_MONTHS[jm - 1]} ${jy}`);
  }

  global.JalaliUtil = {
    toPersianDigits,
    toEnglishDigits,
    gregorianToJalali,
    formatJalaliDate,
    formatJalaliDateTime,
    formatJalaliLong,
    JALALI_MONTHS
  };
})(typeof self !== 'undefined' ? self : window);
