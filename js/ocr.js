/**
 * PishkhanSnap Pro 1.4 — OCR / vision extraction, ordered for Iran:
 * 1) offline DOM text (no network, no key),
 * 2) OCR.space Engine 3 (free key; Persian is an Engine-3 language),
 * 3) OpenRouter free vision router + free fallbacks (free key),
 * 4) local Ollama Qwen3-VL (free, fully offline after download),
 * 5) Iranian gateways AvalAI / GapGPT (reachable without a VPN; they run
 *    on account credit / signup grants, so they are not labelled "free").
 * Requests time out instead of hanging, transient failures retry once,
 * and free-model failures fall through to the next free model.
 */
(function (global) {
  'use strict';

  const AI_PRESETS = {
    dom_offline: {
      label: 'آفلاین فوری (متن و فیلدهای صفحه — بدون اینترنت)',
      endpoint: '',
      model: '',
      requiresKey: false,
      free: true
    },
    ocr_space: {
      label: 'OCR.space رایگان (فارسی — موتور ۳)',
      endpoint: 'https://api.ocr.space/parse/image',
      model: 'Engine3',
      requiresKey: true,
      free: true,
      note: 'کلید رایگان با ایمیل؛ سقف فایل رایگان ۱ مگابایت است و اکستنشن تصویر را خودکار زیر این سقف می‌آورد.'
    },
    openrouter_free: {
      label: 'OpenRouter رایگان (مدل‌های Vision رایگان)',
      endpoint: 'https://openrouter.ai/api/v1/chat/completions',
      model: 'openrouter/free',
      fallbackModels: [
        'google/gemma-4-31b-it:free',
        'google/gemma-4-26b-a4b-it:free',
        'nvidia/nemotron-3.5-super-vl:free'
      ],
      requiresKey: true,
      free: true,
      note: 'کلید رایگان لازم است؛ اگر دسترسی مستقیم در ایران برقرار نبود، از OCR.space، Ollama یا درگاه ایرانی استفاده کنید.'
    },
    ollama_local: {
      label: 'آفلاین محلی با Ollama (رایگان، روی سیستم دفتر)',
      endpoint: 'http://localhost:11434/v1/chat/completions',
      model: 'qwen3-vl:8b',
      fallbackModels: ['qwen3-vl:4b', 'qwen2.5vl:7b'],
      requiresKey: false,
      free: true,
      note: 'یک بار اجرا کنید: ollama pull qwen3-vl:8b — سیستم ضعیف‌تر: qwen3-vl:4b'
    },
    avalai: {
      label: 'AvalAI (درگاه ایران — با اعتبار حساب)',
      endpoint: 'https://api.avalai.ir/v1/chat/completions',
      model: 'gpt-4o-mini',
      requiresKey: true,
      free: false,
      note: 'بدون فیلترشکن در ایران در دسترس است؛ مصرف از اعتبار/هدیه ثبت‌نام حساب کم می‌شود.'
    },
    gapgpt: {
      label: 'GapGPT (درگاه ایران — با اعتبار حساب)',
      endpoint: 'https://api.gapgpt.app/v1/chat/completions',
      model: 'gpt-4o-mini',
      requiresKey: true,
      free: false,
      note: 'بدون فیلترشکن در ایران در دسترس است؛ مصرف از اعتبار حساب کم می‌شود.'
    },
    custom_openai: {
      label: 'سرویس دلخواه سازگار با OpenAI',
      endpoint: '',
      model: 'gpt-4o-mini',
      requiresKey: false,
      free: false
    }
  };

  function buildDynamicVisionPrompt(pageTitle, pageUrl) {
    return `این یک اسکرین‌شات از یک وب‌سایت یا سامانه است.
عنوان صفحه: "${pageTitle || 'نامشخص'}"
آدرس صفحه: "${pageUrl || 'نامشخص'}"

وظیفه تو:
1. تمام متن‌های قابل خواندن داخل تصویر را دقیق و به همان ترتیب خواندن استخراج کن؛ ردیف‌های جدول را با « | » جدا کن.
2. بر اساس محتوای همین اسکرین‌شات، تمام فیلدهای اطلاعاتی مهم را با عنوان دقیق متناسب با همین سایت، مقدار و نوع فیلد استخراج کن.
3. ارقام فارسی و انگلیسی، کد ملی، موبایل، پلاک، شماره پیگیری و مبلغ‌ها را دقیقاً همان‌طور که دیده می‌شوند بنویس؛ مبلغ و واحد آن (ریال/تومان) را جدا و روشن نگه دار.
4. چیزی را حدس نزن؛ فیلدی که در تصویر نیست اضافه نکن و مقدار ناخوانا را خالی بگذار.
انواع مجاز برای type: "text" | "code" | "number" | "currency" | "date" | "phone" | "status" | "url".

خروجی را فقط و فقط در قالب JSON معتبر زیر برگردان:
{
  "suggestedTitle": "عنوان مناسب برای این سند",
  "category": "دسته‌بندی موضوعی سایت",
  "fullText": "متن کامل استخراج‌شده از تصویر",
  "fields": [
    { "key": "عنوان دقیق فیلد در این سایت", "value": "مقدار استخراج‌شده", "type": "code" }
  ]
}`;
  }

  async function fetchWithTimeout(url, options, timeoutMs = 75000) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      return await fetch(url, { ...options, signal: controller.signal });
    } finally {
      clearTimeout(timer);
    }
  }

  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

  function friendlyHttpError(provider, status, bodyText) {
    const detail = String(bodyText || '').slice(0, 160);
    if (status === 401 || status === 403) {
      return new Error(`کلید API سرویس ${provider} پذیرفته نشد (${status}). کلید را در داشبورد ← تنظیمات بررسی کنید. ${detail}`);
    }
    if (status === 402) {
      return new Error(`اعتبار حساب ${provider} کافی نیست (402). از گزینه رایگان OCR.space/OpenRouter یا Ollama محلی استفاده کنید.`);
    }
    if (status === 429) {
      return new Error(`سقف درخواست رایگان ${provider} پر شده است (429). کمی بعد دوباره تلاش کنید یا سرویس دیگری انتخاب کنید.`);
    }
    if (status === 404) {
      return new Error(`مدل یا آدرس سرویس ${provider} پیدا نشد (404). نام مدل را در تنظیمات بررسی کنید. ${detail}`);
    }
    return new Error(`خطای سرور ${provider} (${status}): ${detail}`);
  }

  function parseVisionContent(content) {
    const cleaned = String(content || '').replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/i, '');
    const start = cleaned.indexOf('{');
    const end = cleaned.lastIndexOf('}');
    if (start >= 0 && end > start) {
      try {
        const parsed = JSON.parse(cleaned.slice(start, end + 1));
        const aiFields = Array.isArray(parsed.fields)
          ? parsed.fields
              .filter((f) => f && f.key && f.value)
              .map((f) => ({
                key: String(f.key).trim(),
                value: String(f.value).trim(),
                type: f.type || FieldExtractor.inferFieldType(f.key, f.value)
              }))
          : [];
        return {
          text: parsed.fullText || cleaned,
          suggestedTitle: parsed.suggestedTitle || '',
          category: parsed.category || '',
          aiFields
        };
      } catch (_) {
        // Plain-text fallback below.
      }
    }
    return { text: cleaned, suggestedTitle: '', category: '', aiFields: [] };
  }

  async function runOpenAIVisionOnce(dataUrl, endpoint, model, apiKey, pageTitle, pageUrl, providerLabel) {
    const headers = { 'Content-Type': 'application/json' };
    if (apiKey) headers.Authorization = `Bearer ${apiKey.trim()}`;
    if (endpoint.includes('openrouter.ai')) {
      headers['X-Title'] = 'PishkhanSnap Pro';
    }
    const body = {
      model,
      temperature: 0.1,
      messages: [
        {
          role: 'user',
          content: [
            { type: 'text', text: buildDynamicVisionPrompt(pageTitle, pageUrl) },
            { type: 'image_url', image_url: { url: dataUrl } }
          ]
        }
      ]
    };

    let lastError = null;
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const res = await fetchWithTimeout(endpoint, {
          method: 'POST',
          headers,
          body: JSON.stringify(body)
        });
        if (!res.ok) {
          const errText = await res.text().catch(() => '');
          const error = friendlyHttpError(providerLabel, res.status, errText);
          error.status = res.status;
          if ((res.status === 429 || res.status >= 500) && attempt === 0) {
            lastError = error;
            await sleep(1400);
            continue;
          }
          throw error;
        }
        const json = await res.json();
        const content = json?.choices?.[0]?.message?.content || '';
        if (!content) throw new Error(`پاسخ ${providerLabel} خالی بود؛ مدل دیگری را امتحان کنید.`);
        return { ...parseVisionContent(content), modelUsed: json.model || model };
      } catch (err) {
        if (err.name === 'AbortError') {
          throw new Error(`پاسخ ${providerLabel} بیش از حد طول کشید و متوقف شد. تصویر کوچک‌تر یا سرویس دیگری را امتحان کنید.`);
        }
        if (err.status) throw err;
        lastError = err;
        if (attempt === 0) await sleep(900);
      }
    }
    throw lastError || new Error(`اتصال به ${providerLabel} برقرار نشد.`);
  }

  async function runOpenAIVision(dataUrl, endpoint, model, apiKey, pageTitle, pageUrl, preset, providerKey) {
    if (!endpoint) throw new Error('آدرس سرویس هوش مصنوعی در تنظیمات وارد نشده است.');
    const providerLabel = preset?.label || 'هوش مصنوعی';
    const models = [model, ...(preset?.fallbackModels || [])].filter(Boolean);
    const uniqueModels = [...new Set(models)];
    let lastError = null;
    for (const candidate of uniqueModels) {
      try {
        return await runOpenAIVisionOnce(dataUrl, endpoint, candidate, apiKey, pageTitle, pageUrl, providerLabel);
      } catch (err) {
        lastError = err;
        // A bad key / empty credit will fail identically on every model.
        if (err.status === 401 || err.status === 402 || err.status === 403) break;
      }
    }
    if (providerKey === 'ollama_local') {
      throw new Error(
        'اتصال به Ollama محلی برقرار نشد. مطمئن شوید Ollama در حال اجراست و مدل دانلود شده است: ' +
        'ollama pull qwen3-vl:8b (سیستم ضعیف‌تر: ollama pull qwen3-vl:4b). ' +
        `جزئیات: ${lastError?.message || lastError}`
      );
    }
    if (providerKey === 'openrouter_free') {
      throw new Error(
        `${lastError?.message || lastError} اگر OpenRouter در شبکه شما در دسترس نیست، ` +
        'OCR.space رایگان، Ollama محلی یا درگاه ایرانی AvalAI/GapGPT را انتخاب کنید.'
      );
    }
    throw lastError;
  }

  async function runOcrSpace(dataUrl, apiKey, endpoint) {
    const key = (apiKey || '').trim();
    if (!key) {
      throw new Error('برای OCR.space رایگان، ابتدا کلید API رایگان خودتان را در داشبورد ← تنظیمات وارد کنید.');
    }
    const form = new FormData();
    form.append('base64Image', dataUrl);
    // Engine 3 is the one that lists Persian; language auto-detects and
    // handles mixed Persian/English documents.
    form.append('language', 'auto');
    form.append('OCREngine', '3');
    form.append('scale', 'true');
    form.append('isTable', 'true');
    form.append('isOverlayRequired', 'false');

    let res;
    try {
      res = await fetchWithTimeout(endpoint || 'https://api.ocr.space/parse/image', {
        method: 'POST',
        headers: { apikey: key },
        body: form
      });
    } catch (err) {
      if (err.name === 'AbortError') throw new Error('پاسخ OCR.space بیش از حد طول کشید و متوقف شد.');
      throw new Error('اتصال به OCR.space برقرار نشد؛ اینترنت یا دسترسی شبکه به این سرویس را بررسی کنید.');
    }
    if (!res.ok) {
      const errText = await res.text().catch(() => '');
      throw friendlyHttpError('OCR.space', res.status, errText);
    }
    const data = await res.json();
    if (data.IsErroredOnProcessing) {
      const message = Array.isArray(data.ErrorMessage) ? data.ErrorMessage[0] : data.ErrorMessage;
      throw new Error(message || 'خطا در پردازش تصویر توسط OCR.space');
    }
    const text = (data.ParsedResults || []).map((r) => r.ParsedText || '').join('\n').trim();
    if (!text) throw new Error('OCR.space متنی در تصویر پیدا نکرد؛ برش نزدیک‌تر یا سرویس Vision را امتحان کنید.');
    return { text, suggestedTitle: '', category: '', aiFields: [], modelUsed: 'OCR.space Engine 3' };
  }

  function resolveProviderSettings(settings, provider) {
    const source = settings && typeof settings === 'object' ? settings : {};
    const providerId = provider || source.ocrProvider || 'dom_offline';
    const stored =
      source.ocrProviders && typeof source.ocrProviders === 'object'
        ? source.ocrProviders[providerId]
        : null;
    if (stored && typeof stored === 'object') {
      return {
        endpoint: String(stored.endpoint || '').trim(),
        model: String(stored.model || '').trim(),
        apiKey: String(stored.apiKey || '').trim()
      };
    }
    // Pre-1.4.1 settings had one shared triple. It belongs only to the
    // provider that was selected then; every other provider starts empty
    // instead of inheriting that provider's key/model/endpoint.
    if (providerId === source.ocrProvider) {
      return {
        endpoint: String(source.ocrEndpoint || '').trim(),
        model: String(source.ocrModel || '').trim(),
        apiKey: String(source.ocrApiKey || '').trim()
      };
    }
    return { endpoint: '', model: '', apiKey: '' };
  }

  async function extractTextAndFields({
    dataUrl,
    domText = '',
    domFields = [],
    pageUrl = '',
    pageTitle = '',
    settings = {}
  }) {
    const provider = settings.ocrProvider || 'dom_offline';
    const providerSettings = resolveProviderSettings(settings, provider);
    let text = '';
    let aiFields = [];
    let suggestedTitle = '';
    let aiCategory = '';
    let modelUsed = '';

    if (provider === 'dom_offline') {
      text = domText || '';
      if (!text.trim() && (!domFields || domFields.length === 0)) {
        throw new Error(
          'متن مستقیم صفحه در دسترس نیست (مثلاً تصویر از کامپیوتر بارگذاری شده). ' +
          'برای خواندن خود تصویر، OCR.space رایگان، OpenRouter رایگان، Ollama محلی یا درگاه ایرانی را انتخاب کنید.'
        );
      }
    } else if (provider === 'ocr_space') {
      const out = await runOcrSpace(dataUrl, providerSettings.apiKey, providerSettings.endpoint);
      text = out.text;
      modelUsed = out.modelUsed;
    } else {
      const preset = AI_PRESETS[provider] || AI_PRESETS.custom_openai;
      const endpoint = providerSettings.endpoint || preset.endpoint;
      // A model typed by the user wins; otherwise the preset's current
      // default (and its free fallbacks) is used.
      const model = providerSettings.model || preset.model;
      const effectivePreset = providerSettings.model ? { ...preset, fallbackModels: [] } : preset;
      const out = await runOpenAIVision(
        dataUrl, endpoint, model, providerSettings.apiKey, pageTitle, pageUrl, effectivePreset, provider
      );
      text = out.text;
      aiFields = out.aiFields || [];
      suggestedTitle = out.suggestedTitle || '';
      aiCategory = out.category || '';
      modelUsed = out.modelUsed || model;
    }

    const combinedSeedFields = [...aiFields, ...(domFields || [])];
    const parsed = FieldExtractor.extractDynamicFields(text, combinedSeedFields, pageUrl, pageTitle);

    return {
      text,
      suggestedTitle: suggestedTitle || pageTitle,
      category: aiCategory || parsed.category,
      jalaliDate: parsed.jalaliDate,
      dynamicFields: parsed.dynamicFields,
      modelUsed
    };
  }

  global.OcrEngine = {
    AI_PRESETS,
    resolveProviderSettings,
    extractTextAndFields
  };
})(typeof self !== 'undefined' ? self : window);
