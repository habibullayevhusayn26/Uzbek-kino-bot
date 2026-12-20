// Gemini AI qidiruv: so'rovni tushunadi va FAQAT bazadagi kinolardan eng moslarini tanlaydi.
// AI hech qachon bazada yo'q kinoni qaytara olmaydi — barcha kodlar nomzodlar ro'yxati bilan tekshiriladi.

const API_BASE = (process.env.GEMINI_BASE_URL || 'https://generativelanguage.googleapis.com/v1beta').replace(/\/+$/, '');
const FALLBACK_MODELS = ['gemini-3.5-flash-lite', 'gemini-3.6-flash', 'gemini-3.1-flash-lite', 'gemini-flash-latest'];
const SEARCH_TIMEOUT_MS = 8000; // qidiruv tez bo'lishi kerak; oshsa — lokal natija
const BATCH_TIMEOUT_MS = 90000;
const CHAT_TIMEOUT_MS = 45000; // AI yordamchi uzunroq javob yozishi mumkin

function extractJson(text) {
  const cleaned = String(text || '').replace(/^```(?:json)?\s*/i, '').replace(/```\s*$/, '').trim();
  try {
    return JSON.parse(cleaned);
  } catch {
    // Model ba'zan noto'g'ri escape yozadi (masalan \' yoki \x) — tuzatib qayta urinamiz
    try { return JSON.parse(cleaned.replace(/\\(?!["\\/bfnrtu])/g, '')); } catch { /* quyida */ }
    const start = cleaned.indexOf('{');
    const end = cleaned.lastIndexOf('}');
    if (start >= 0 && end > start) return JSON.parse(cleaned.slice(start, end + 1));
    throw new Error('AI javobi JSON emas');
  }
}

function createGemini({ apiKey, model }) {
  const models = [...new Set([model, ...FALLBACK_MODELS].filter(Boolean))];
  let workingModel = null; // birinchi ishlagan model eslab qolinadi
  // Ba'zi model/API versiyalari ayrim maydonlarni qabul qilmasligi mumkin — bosqichma-bosqich soddalashtiramiz
  const configVariants = [
    { responseMimeType: 'application/json', temperature: 0.2, thinkingConfig: { thinkingLevel: 'minimal' } },
    { responseMimeType: 'application/json', temperature: 0.2 },
    { temperature: 0.2 }
  ];
  let workingConfig = null;

  async function callModel(modelName, prompt, config, timeoutMs) {
    return extractJson(await callText(modelName, { contents: [{ role: 'user', parts: [{ text: prompt }] }], generationConfig: config }, timeoutMs));
  }

  // Xom so'rov: javob matnini qaytaradi (fikrlash qismlarisiz)
  async function callText(modelName, body, timeoutMs) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const res = await fetch(`${API_BASE}/models/${encodeURIComponent(modelName)}:generateContent`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-goog-api-key': apiKey },
        body: JSON.stringify(body),
        signal: controller.signal
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        const error = new Error(data.error?.message || `Gemini HTTP ${res.status}`);
        error.status = res.status;
        throw error;
      }
      const parts = data.candidates?.[0]?.content?.parts || [];
      const text = parts.filter((p) => !p.thought && typeof p.text === 'string').map((p) => p.text).join('');
      if (!text) {
        // xavfsizlik filtri to'xtatgan bo'lsa — boshqa model ham yordam bermaydi, alohida belgilaymiz
        const reason = data.promptFeedback?.blockReason || data.candidates?.[0]?.finishReason;
        if (/SAFETY|PROHIBITED|BLOCKLIST|SPII|OTHER/.test(String(reason || ''))) {
          throw Object.assign(new Error(`Gemini javobni to‘xtatdi: ${reason}`), { status: 451, blocked: true });
        }
        throw Object.assign(new Error('Gemini bo‘sh javob qaytardi'), { status: 502 });
      }
      return text;
    } finally {
      clearTimeout(timer);
    }
  }

  async function ask(prompt, { timeoutMs = SEARCH_TIMEOUT_MS, maxOutputTokens } = {}) {
    const modelList = workingModel ? [workingModel, ...models.filter((m) => m !== workingModel)] : models;
    const configList = workingConfig ? [workingConfig] : configVariants;
    let lastError;
    for (const modelName of modelList) {
      for (const config of configList) {
        try {
          const cfg = maxOutputTokens ? { ...config, maxOutputTokens } : config;
          const result = await callModel(modelName, prompt, cfg, timeoutMs);
          workingModel = modelName;
          workingConfig = config;
          return result;
        } catch (error) {
          lastError = error;
          if (error.status === 404 || error.status >= 500) break; // model yo'q yoki band (5xx) — keyingi modelga
          if (error.status === 400) continue; // sozlama qabul qilinmadi — soddaroq sozlama
          if (error.status === 401 || error.status === 403) throw error; // kalit noto'g'ri
          if (error.status === 429) throw error; // limit — boshqa model ham yordam bermaydi
          throw error; // tarmoq/timeout
        }
      }
    }
    throw lastError || new Error('Gemini ishlamadi');
  }

  // Qidiruv so'rovini tushunish — BITTA tez chaqiruv
  async function analyze(query, genres) {
    const prompt = `Uzbek movie catalog search. Query may be Uzbek (Latin/Cyrillic), Russian, English, with typos, or a plot description.
Genres: ${JSON.stringify(genres)}
Query: ${JSON.stringify(query)}
Return JSON: {"titles":[...],"year":null,"keywords":[...],"genres":[...],"yearFrom":null,"yearTo":null,"intent":"title|describe|browse"}
- titles: up to 6 titles of the movie(s) meant: Uzbek title as Uzbek dubbing sites write it (e.g. Qasoskorlar, O'rgimchak odam, Temir odam, Forsaj, Garri Potter, Titanik), original English title, Russian title. Fix typos. If plot/actor/character is described, name the actual movie(s). [] if only genre/mood/year.
- year: original release year of the movie meant by titles[0] (e.g. Inception → 2010) — ONLY if the query clearly means one specific movie. null for a franchise/series ("harry potter", "forsaj"), if unknown, or if titles is empty.
- keywords: up to 6 Uzbek Latin single words likely in the description.
- genres: only from the list above.`;
    const out = await ask(prompt, { maxOutputTokens: 400 });
    const arr = (v, n) => (Array.isArray(v) ? v.filter((x) => typeof x === 'string' && x.trim()).map((x) => x.trim().slice(0, 80)).slice(0, n) : []);
    const year = (v) => (Number.isInteger(v) && v >= 1900 && v <= 2100 ? v : null);
    const genreSet = new Set(genres);
    return {
      titles: arr(out.titles, 6),
      keywords: arr(out.keywords, 6),
      genres: arr(out.genres, 4).filter((g) => genreSet.has(g)),
      year: year(out.year),
      yearFrom: year(out.yearFrom),
      yearTo: year(out.yearTo),
      intent: ['title', 'describe', 'browse'].includes(out.intent) ? out.intent : 'title'
    };
  }

  // Kinolar uchun muqobil nomlar (inglizcha, ruscha, boshqa yozilishlar) — fonda, bir marta
  async function generateAliases(movies, { detailed = false } = {}) {
    const list = movies.map((m) => ({
      id: m.code,
      t: m.title,
      y: m.year || null,
      ...(detailed && m.genre ? { g: m.genre } : {}),
      d: String(m.description || '').replace(/\s+/g, ' ').slice(0, detailed ? 320 : 120)
    }));
    const prompt = `These are movies from an Uzbek movie catalog (titles are Uzbek translations, sometimes "Uzbek / alternative").
For each movie give other names people may type when searching for it:
- the original title (usually English; for Indian/Korean/Turkish films the original Latin title),
- the Russian title in Cyrillic,
- common alternative Latin spellings (e.g. "Garri Potter" / "Harry Potter", "Forsaj" / "Forsazh").
Max 5 names per movie. Only names you are confident about — if unsure (e.g. a local Uzbek film), return []. Do not repeat the given title.${detailed ? `
The Uzbek titles are often loose translations (e.g. "Muqaddima / Boshlanish" = Inception), so identify each movie mainly from its plot description (character names, setting), year and genre. Note: year may be wrong (upload year, e.g. ${new Date().getFullYear()}) — trust the plot.
Return an item for EVERY id, with "a":[] when you can't identify it.` : ''}
Movies:
${list.map((m) => JSON.stringify(m)).join('\n')}
Return JSON: {"items":[{"id":"...","a":["..."]}]}`;
    const out = await ask(prompt, { timeoutMs: BATCH_TIMEOUT_MS });
    const allowed = new Set(list.map((m) => m.id));
    const result = new Map();
    for (const item of Array.isArray(out.items) ? out.items : []) {
      const id = String(item?.id || '').toUpperCase();
      if (!allowed.has(id)) continue;
      const names = (Array.isArray(item.a) ? item.a : [])
        .filter((x) => typeof x === 'string')
        .map((x) => x.replace(/\s+/g, ' ').trim().slice(0, 100))
        .filter(Boolean)
        .slice(0, 5);
      result.set(id, names);
    }
    return result;
  }

  // Erkin suhbat (AI yordamchi): history = [{ role: 'user'|'model', text, image? }], oddiy matn qaytaradi
  const chatConfigs = [
    // 'minimal' fikrlash — javob ~2x tezroq (o'lchov: low ≈ 5-6 s, minimal ≈ 3 s)
    { temperature: 0.7, maxOutputTokens: 4096, thinkingConfig: { thinkingLevel: 'minimal' } },
    { temperature: 0.7, maxOutputTokens: 4096 }
  ];
  let chatModel = null;
  let chatConfig = null;
  async function chat(history, { system, timeoutMs = CHAT_TIMEOUT_MS } = {}) {
    // m.image = { mimeType, data (base64) } — Gemini rasmni ham ko'radi
    const contents = history.map((m) => ({
      role: m.role === 'model' ? 'model' : 'user',
      parts: [
        ...(m.image ? [{ inlineData: { mimeType: m.image.mimeType, data: m.image.data } }] : []),
        { text: String(m.text) }
      ]
    }));
    const modelList = chatModel ? [chatModel, ...models.filter((m) => m !== chatModel)] : models;
    let lastError;
    for (const modelName of modelList) {
      for (const config of chatConfig ? [chatConfig] : chatConfigs) {
        try {
          const body = { contents, generationConfig: config };
          if (system) body.systemInstruction = { parts: [{ text: system }] };
          const text = await callText(modelName, body, timeoutMs);
          chatModel = modelName;
          chatConfig = config;
          return text.trim();
        } catch (error) {
          lastError = error;
          if (error.status === 404 || error.status >= 500) break; // model yo'q yoki band (5xx) — keyingisi
          if (error.status === 400) continue; // sozlama qabul qilinmadi — soddarog'i
          throw error; // kalit, limit (429), tarmoq yoki timeout
        }
      }
    }
    throw lastError || new Error('Gemini ishlamadi');
  }

  // Qisqa JSON savol (masalan, foydalanuvchi maqsadini aniqlash)
  const askJson = (prompt, options) => ask(prompt, options);

  return { analyze, generateAliases, chat, askJson, get model() { return workingModel || models[0]; } };
}

module.exports = { createGemini, extractJson };
