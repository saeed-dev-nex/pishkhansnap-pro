/**
 * PishkhanSnap Pro — Mohaseb Tab UI (رابط تب «فاکتور محاسب» در داشبورد)
 * Connection, invoice-session review/edit, service mapping rules, one-shot send.
 * Also exposes window.MohasebUI.addRecordToSession(id) for the archive table.
 */
document.addEventListener('DOMContentLoaded', async () => {
  if (typeof MohasebBridge === 'undefined') return;
  const $ = (id) => document.getElementById(id);
  const faNum = (n) => (window.JalaliUtil ? JalaliUtil.toPersianDigits(Number(n || 0).toLocaleString('en-US')) : String(n));

  function showToast(msg, type = '') {
    const existing = document.querySelector('.toast');
    if (existing) existing.remove();
    const t = document.createElement('div');
    t.className = `toast ${type}`;
    t.textContent = msg;
    document.body.appendChild(t);
    setTimeout(() => t.remove(), 4000);
  }

  function escHtml(str) {
    return String(str ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  let services = await MohasebBridge.getCachedServices();
  let session = await MohasebBridge.getSession();

  // ==================== CONNECTION ====================
  async function renderConnection() {
    const settings = await PishkhanDB.getSettings();
    $('mb-url').value = settings.mohasebBaseUrl || 'http://localhost:8000/api/';
    if (!$('mb-username').value) $('mb-username').value = settings.mohasebUsername || '';
    const logged = await MohasebBridge.isLoggedIn();
    $('mb-conn-status').textContent = logged ? '✓ وارد شده‌اید' : 'وارد نشده‌اید';
    $('mb-conn-status').style.color = logged ? '#16a34a' : '#b45309';
    $('mb-btn-logout').hidden = !logged;
    $('mb-services-info').textContent = services.length
      ? `${faNum(services.length)} خدمت از محاسب دریافت شده و برای نگاشت آماده است.`
      : 'هنوز خدمات محاسب دریافت نشده است؛ برای نگاشت خودکار ردیف‌ها، بعد از ورود «دریافت خدمات محاسب» را بزنید.';
  }

  $('mb-btn-login').addEventListener('click', async () => {
    const btn = $('mb-btn-login');
    btn.disabled = true;
    try {
      await PishkhanDB.saveSettings({
        mohasebBaseUrl: $('mb-url').value.trim(),
        mohasebUsername: $('mb-username').value.trim()
      });
      await MohasebBridge.login($('mb-username').value.trim(), $('mb-password').value);
      $('mb-password').value = '';
      showToast('ورود به محاسب انجام شد.', 'success');
      try {
        services = await MohasebBridge.fetchServices();
      } catch (_) { /* services can be fetched later */ }
    } catch (err) {
      showToast(err.message, 'error');
    } finally {
      btn.disabled = false;
      await renderConnection();
      await renderSession();
    }
  });

  $('mb-btn-logout').addEventListener('click', async () => {
    await MohasebBridge.logout();
    await renderConnection();
    showToast('از محاسب خارج شدید.', 'success');
  });

  $('mb-btn-services').addEventListener('click', async () => {
    try {
      services = await MohasebBridge.fetchServices();
      showToast(`${faNum(services.length)} خدمت از محاسب دریافت شد.`, 'success');
      // Re-resolve session items against the fresh catalog — including the
      // مبلغ استعلام / کارمزد defaults of each matched service.
      if (session && !session.sentInvoice) {
        const rules = await MohasebBridge.getRules();
        session.items.forEach((i) => {
          if (i.serviceId) {
            const svc = services.find((s) => s.id === i.serviceId);
            if (svc) MohasebBridge.applyServiceDefaults(i, svc);
          } else {
            const r = MohasebBridge.resolveService(i.label, rules, services);
            if (r.service) MohasebBridge.applyServiceDefaults(i, r.service);
            else {
              i.serviceTitle = r.serviceTitle;
              i.mapped = r.mapped;
            }
          }
        });
        await MohasebBridge.saveSession(session);
      }
    } catch (err) {
      showToast(err.message, 'error');
    }
    await renderConnection();
    await renderSession();
  });

  // ==================== SESSION ====================
  const FIELD_BINDINGS = [
    ['mb-cust-name', 'customer', 'name'],
    ['mb-cust-phone', 'customer', 'phone'],
    ['mb-cust-nid', 'customer', 'national_id'],
    ['mb-cust-address', 'customer', 'address'],
    ['mb-veh-plate', 'vehicle', 'plate'],
    ['mb-veh-vin', 'vehicle', 'vin'],
    ['mb-veh-type', 'vehicle', 'type'],
    ['mb-veh-model', 'vehicle', 'model'],
    ['mb-veh-year', 'vehicle', 'year']
  ];

  FIELD_BINDINGS.forEach(([id, group, key]) => {
    $(id).addEventListener('change', async () => {
      if (!session) return;
      session[group][key] = $(id).value.trim();
      await MohasebBridge.saveSession(session);
    });
  });

  function serviceOptionsHtml(item) {
    let html = `<option value="">— عنوان آزاد (بدون خدمت کاتالوگ) —</option>`;
    services.forEach((s) => {
      html += `<option value="${s.id}" ${item.serviceId === s.id ? 'selected' : ''}>${escHtml(s.title)}</option>`;
    });
    if (!item.serviceId && item.serviceTitle) {
      html += `<option value="" selected>عنوان آزاد فعلی: ${escHtml(item.serviceTitle)}</option>`;
    }
    return html;
  }

  function renderTotalsCheck() {
    const el = $('mb-totals-check');
    if (!session || !session.items.length) {
      el.textContent = '';
      return;
    }
    // Invoice total the way Mohaseb computes it: (پرداختی + استعلام) × تعداد
    // per row; commission is tracked separately and is not part of the sum.
    const sumRial = session.items.reduce((a, i) => a + Number(i.amountRial || 0), 0);
    const sumToman = session.items.reduce(
      (a, i) => a + Number(i.amountToman || 0) + Number(i.extraToman || 0),
      0
    );
    let msg = `جمع ردیف‌ها (پرداختی + استعلام): ${faNum(sumToman)} تومان — مبالغ پرداختی: ${faNum(sumRial)} ریال`;
    if (session.totals && session.totals.length) {
      // The grand total is the largest extracted total across all captures
      const expected = session.totals.reduce((a, b) => (b.amountRial > a.amountRial ? b : a), session.totals[0]);
      const diff = sumRial - expected.amountRial;
      if (diff === 0) {
        msg += ` — ✓ با «${expected.label}» استخراج‌شده برابر است`;
        el.style.color = '#16a34a';
      } else {
        msg += ` — ⚠️ با «${expected.label}» (${faNum(expected.amountRial)} ریال) اختلاف دارد: ${faNum(Math.abs(diff))} ریال ${diff > 0 ? 'بیشتر' : 'کمتر'}`;
        el.style.color = '#b45309';
      }
    } else {
      el.style.color = '';
    }
    el.textContent = msg;
  }

  async function renderSession() {
    session = await MohasebBridge.getSession();
    const has = !!session;
    $('mb-session-empty').hidden = has;
    $('mb-session-body').hidden = !has;
    $('mb-items-card').hidden = !has;
    if (!has) return;

    FIELD_BINDINGS.forEach(([id, group, key]) => {
      $(id).value = session[group][key] || '';
    });

    const conflictsEl = $('mb-conflicts');
    if (session.conflicts && session.conflicts.length) {
      conflictsEl.innerHTML =
        '⚠️ مقادیر متفاوت از اسکرین‌شات‌های دیگر (مقدار اول نگه داشته شد):<br>' +
        session.conflicts
          .map((c) => `• ${escHtml(c.field)}: نگه‌داشته‌شده «${escHtml(c.kept)}» — نادیده‌گرفته‌شده «${escHtml(c.ignored)}»`)
          .join('<br>');
    } else conflictsEl.innerHTML = '';

    const warningsEl = $('mb-warnings');
    warningsEl.innerHTML = (session.warnings || []).map((w) => `⚠️ ${escHtml(w)}`).join('<br>');

    const tbody = $('mb-items-tbody');
    tbody.innerHTML = '';
    $('mb-items-empty').hidden = session.items.length > 0;
    session.items.forEach((item) => {
      const tr = document.createElement('tr');
      tr.innerHTML = `
        <td>
          <div class="cell-title">${escHtml(item.label)}</div>
          ${item.mapped ? '<span class="badge badge-success">متصل به خدمت</span>' : '<span class="badge badge-warning">عنوان آزاد</span>'}
          ${item.unitAssumed ? '<span class="badge badge-warning">واحد نامشخص — ریالی فرض شد</span>' : ''}
          ${item.commissionFromPortal ? '<span class="badge">کارمزد از سامانه</span>' : ''}
        </td>
        <td><select class="select" data-item-service="${item.uid}" style="min-width:170px;">${serviceOptionsHtml(item)}</select></td>
        <td><span class="mono">${faNum(item.amountRial)}</span></td>
        <td><input type="number" class="input" data-item-toman="${item.uid}" value="${Number(item.amountToman || 0)}" style="width:120px;" dir="ltr" /></td>
        <td><input type="number" class="input" data-item-extra="${item.uid}" value="${Number(item.extraToman || 0)}" style="width:110px;" dir="ltr" title="مبلغ استعلام — پیش‌فرض از خدمتِ محاسب" /></td>
        <td><input type="number" class="input" data-item-commission="${item.uid}" value="${Number(item.commissionToman || 0)}" style="width:110px;" dir="ltr" title="کارمزد — پیش‌فرض از خدمتِ محاسب" /></td>
        <td><span class="cell-sub">${escHtml(item.source || '—')}</span></td>
        <td><button class="btn btn-sm btn-danger" data-item-del="${item.uid}" title="حذف ردیف">🗑️</button></td>
      `;
      tbody.appendChild(tr);
    });
    renderTotalsCheck();

    const resultEl = $('mb-send-result');
    if (session.sentInvoice) {
      resultEl.textContent = `✓ فاکتور ${session.sentInvoice.number} در محاسب ساخته شد. برای فاکتور بعدی یک جلسهٔ جدید شروع کنید.`;
      resultEl.style.color = '#16a34a';
      $('mb-btn-send').disabled = true;
    } else {
      resultEl.textContent = '';
      $('mb-btn-send').disabled = false;
    }
  }

  $('mb-items-tbody').addEventListener('change', async (e) => {
    if (!session) return;
    const svcSel = e.target.closest('[data-item-service]');
    if (svcSel) {
      const item = session.items.find((i) => i.uid === svcSel.dataset.itemService);
      if (item) {
        const svc = services.find((s) => s.id === Number(svcSel.value));
        if (svc) {
          // Exactly like picking the service in Mohaseb's form: استعلام and
          // کارمزد refill from the service's stored defaults.
          item.extraManual = false;
          item.commissionManual = false;
          MohasebBridge.applyServiceDefaults(item, svc);
        } else {
          item.serviceId = null;
          item.mapped = false;
          if (!item.serviceTitle) item.serviceTitle = item.label;
        }
        await MohasebBridge.saveSession(session);
        await renderSession();
      }
      return;
    }
    const tomanInput = e.target.closest('[data-item-toman]');
    if (tomanInput) {
      const item = session.items.find((i) => i.uid === tomanInput.dataset.itemToman);
      if (item) {
        item.amountToman = Math.max(0, parseInt(tomanInput.value, 10) || 0);
        item.amountRial = item.amountToman * 10;
        await MohasebBridge.saveSession(session);
        renderTotalsCheck();
      }
      return;
    }
    const extraInput = e.target.closest('[data-item-extra]');
    if (extraInput) {
      const item = session.items.find((i) => i.uid === extraInput.dataset.itemExtra);
      if (item) {
        item.extraToman = Math.max(0, parseInt(extraInput.value, 10) || 0);
        item.extraManual = true;
        await MohasebBridge.saveSession(session);
        renderTotalsCheck();
      }
      return;
    }
    const commInput = e.target.closest('[data-item-commission]');
    if (commInput) {
      const item = session.items.find((i) => i.uid === commInput.dataset.itemCommission);
      if (item) {
        item.commissionToman = Math.max(0, parseInt(commInput.value, 10) || 0);
        item.commissionManual = true;
        item.commissionFromPortal = false;
        await MohasebBridge.saveSession(session);
        renderTotalsCheck();
      }
    }
  });

  $('mb-items-tbody').addEventListener('click', async (e) => {
    const delBtn = e.target.closest('[data-item-del]');
    if (!delBtn || !session) return;
    session.items = session.items.filter((i) => i.uid !== delBtn.dataset.itemDel);
    await MohasebBridge.saveSession(session);
    await renderSession();
  });

  $('mb-btn-new-session').addEventListener('click', async () => {
    session = MohasebBridge.newSession();
    await MohasebBridge.saveSession(session);
    await renderSession();
    showToast('جلسهٔ فاکتور جدید شروع شد. حالا از اسکرین‌شات‌ها به جلسه اضافه کنید.', 'success');
  });

  $('mb-btn-clear-session').addEventListener('click', async () => {
    if (!confirm('جلسهٔ فاکتور جاری و همهٔ ردیف‌هایش حذف شود؟')) return;
    await MohasebBridge.clearSession();
    session = null;
    await renderSession();
    showToast('جلسه حذف شد.', 'success');
  });

  $('mb-btn-add-item').addEventListener('click', async () => {
    if (!session) return;
    session.items.push({
      uid: crypto.randomUUID(),
      label: 'ردیف دستی',
      serviceId: null,
      serviceTitle: 'ردیف دستی',
      mapped: false,
      amountRial: 0,
      amountToman: 0,
      extraToman: 0,
      commissionToman: 0,
      unitAssumed: false,
      source: 'دستی'
    });
    await MohasebBridge.saveSession(session);
    await renderSession();
  });

  $('mb-btn-send').addEventListener('click', async () => {
    if (!session) return;
    const btn = $('mb-btn-send');
    btn.disabled = true;
    try {
      const res = await MohasebBridge.sendSession(session);
      session = await MohasebBridge.getSession();
      showToast(res.message || `فاکتور ${res.invoice?.invoice_number || ''} ساخته شد.`, 'success');
    } catch (err) {
      showToast(err.message, 'error');
    } finally {
      btn.disabled = false;
      await renderSession();
    }
  });

  // ==================== RULES ====================
  let rulesDraft = await MohasebBridge.getRules();

  function renderRules() {
    const tbody = $('mb-rules-tbody');
    tbody.innerHTML = '';
    rulesDraft.forEach((rule, idx) => {
      const tr = document.createElement('tr');
      tr.innerHTML = `
        <td><input type="text" class="input" data-rule-pattern="${idx}" value="${escHtml(rule.pattern)}" /></td>
        <td><input type="text" class="input" data-rule-title="${idx}" value="${escHtml(rule.serviceTitle)}" /></td>
        <td><button class="btn btn-sm btn-danger" data-rule-del="${idx}" title="حذف قاعده">🗑️</button></td>
      `;
      tbody.appendChild(tr);
    });
  }

  $('mb-rules-tbody').addEventListener('input', (e) => {
    const p = e.target.closest('[data-rule-pattern]');
    if (p) rulesDraft[Number(p.dataset.rulePattern)].pattern = p.value;
    const t = e.target.closest('[data-rule-title]');
    if (t) rulesDraft[Number(t.dataset.ruleTitle)].serviceTitle = t.value;
  });

  $('mb-rules-tbody').addEventListener('click', (e) => {
    const del = e.target.closest('[data-rule-del]');
    if (!del) return;
    rulesDraft.splice(Number(del.dataset.ruleDel), 1);
    renderRules();
  });

  $('mb-btn-add-rule').addEventListener('click', () => {
    rulesDraft.push({ pattern: '', serviceTitle: '' });
    renderRules();
  });

  $('mb-btn-save-rules').addEventListener('click', async () => {
    const clean = rulesDraft.filter((r) => r.pattern.trim() && r.serviceTitle.trim());
    await PishkhanDB.saveSettings({ mohasebRulesJson: JSON.stringify(clean) });
    rulesDraft = clean;
    renderRules();
    $('mb-rules-msg').textContent = 'قواعد ذخیره شد ✓';
    // Re-resolve unmapped session items with the new rules
    if (session && !session.sentInvoice) {
      session.items.forEach((i) => {
        if (!i.serviceId) {
          const r = MohasebBridge.resolveService(i.label, clean, services);
          if (r.service) MohasebBridge.applyServiceDefaults(i, r.service);
          else {
            i.serviceTitle = r.serviceTitle;
            i.mapped = r.mapped;
          }
        }
      });
      await MohasebBridge.saveSession(session);
      await renderSession();
    }
  });

  $('mb-btn-reset-rules').addEventListener('click', async () => {
    await PishkhanDB.saveSettings({ mohasebRulesJson: '' });
    rulesDraft = await MohasebBridge.getRules();
    renderRules();
    $('mb-rules-msg').textContent = 'قواعد به پیش‌فرض برگشت ✓';
  });

  // ==================== ARCHIVE → SESSION (used by dashboard.js) ====================
  window.MohasebUI = {
    async addRecordToSession(recordId) {
      const rec = await PishkhanDB.getCapture(Number(recordId));
      if (!rec) return;
      const fields = PishkhanDB.getRecordFields(rec);
      const res = await MohasebBridge.mergeCapture({
        fields,
        text: rec.ocrText || '',
        captureId: rec.id,
        pageTitle: rec.pageTitle || ''
      });
      session = res.session;
      await renderSession();
      if (!res.addedItems && !res.filled.length) {
        showToast('مبلغ یا فیلد قابل استفاده‌ای در این رکورد پیدا نشد؛ متن استخراج‌شده را در ویرایشگر بررسی کنید.', 'warning');
        return;
      }
      const parts = [`${faNum(res.addedItems)} ردیف مبلغی اضافه شد`];
      if (res.filled.length) parts.push(`${faNum(res.filled.length)} فیلد مشتری/خودرو تکمیل شد`);
      if (res.conflicts.length) parts.push(`${faNum(res.conflicts.length)} مقدار متفاوت نگه داشته شد (در تب فاکتور محاسب ببینید)`);
      showToast(`به جلسهٔ فاکتور اضافه شد: ${parts.join('، ')}.`, 'success');
      document.querySelector('.nav-tab[data-tab="mohaseb"]')?.click();
    }
  };

  await renderConnection();
  await renderSession();
  renderRules();
});
