// Gemini AI qidiruv: so'rovni tushunadi va FAQAT bazadagi kinolardan eng moslarini tanlaydi.
// AI hech qachon bazada yo'q kinoni qaytara olmaydi — barcha kodlar nomzodlar ro'yxati bilan tekshiriladi.

const API_BASE = (process.env.GEMINI_BASE_URL || 'https://generativelanguage.googleapis.com/v1beta').replace(/\/+$/, '');
const FALLBACK_MODELS = ['gemini-3.5-flash-lite', 'gemini-3.6-flash', 'gemini-3.1-flash-lite', 'gemini-flash-latest'];
const TIMEOUT_MS = 15000;

function extractJson(text) {
  const cleaned = String(text || '').replace(/^```(?:json)?\s*/i, '').replace(/```\s*$/, '').trim();
  try {
    return JSON.parse(cleaned);
  } catch {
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

  async function callModel(modelName, prompt, config) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
    try {
      const res = await fetch(`${API_BASE}/models/${encodeURIComponent(modelName)}:generateContent`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-goog-api-key': apiKey },
        body: JSON.stringify({ contents: [{ role: 'user', parts: [{ text: prompt }] }], generationConfig: config }),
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
      if (!text) throw Object.assign(new Error('Gemini bo‘sh javob qaytardi'), { status: 502 });
      return extractJson(text);
    } finally {
      clearTimeout(timer);
    }
  }

  async function ask(prompt) {
    const modelList = workingModel ? [workingModel, ...models.filter((m) => m !== workingModel)] : models;
    const configList = workingConfig ? [workingConfig] : configVariants;
    let lastError;
    for (const modelName of modelList) {
      for (const config of configList) {
        try {
          const result = await callModel(modelName, prompt, config);
          workingModel = modelName;
          workingConfig = config;
          return result;
        } catch (error) {
          lastError = error;
          if (error.status === 404) break; // model yo'q — keyingi modelga
          if (error.status === 400) continue; // sozlama qabul qilinmadi — soddaroq sozlama
          if (error.status === 401 || error.status === 403) throw error; // kalit noto'g'ri
          if (error.status === 429) throw error; // limit — boshqa model ham yordam bermaydi
          throw error; // tarmoq/timeout
        }
      }
    }
    throw lastError || new Error('Gemini ishlamadi');
  }

  // 1-bosqich: so'rovni tushunish
  async function analyze(query, genres) {
    const prompt = `You are the search brain of an Uzbek movie catalog (Telegram bot). Users type in Uzbek (Latin or Cyrillic), Russian or English, often with typos, slang or by describing the plot.

Catalog genres (use EXACTLY these strings): ${JSON.stringify(genres)}

User query: ${JSON.stringify(query)}

Return ONLY a JSON object:
{
  "titles": string[],     // up to 6 likely movie titles the user means. Include the Uzbek title as Uzbek dubbing sites write it (e.g. "Qasoskorlar", "O'rgimchak odam", "Temir odam", "Titanik", "Garri Potter", "Forsaj"), the original English title, and the Russian title in Latin letters. Correct typos. If the user describes a plot, actor or character, infer the actual movie titles. Empty if the query is only a genre/mood/year.
  "keywords": string[],   // up to 8 Uzbek (Latin) words likely to appear in the movie description (characters, places, themes). Single words.
  "genres": string[],     // genres from the catalog list that fit, or []
  "yearFrom": number|null,
  "yearTo": number|null,
  "intent": "title" | "describe" | "browse"  // title = looking for a specific movie, describe = plot/actor/theme, browse = genre/mood/year
}`;
    const out = await ask(prompt);
    const arr = (v, n) => (Array.isArray(v) ? v.filter((x) => typeof x === 'string' && x.trim()).map((x) => x.trim().slice(0, 80)).slice(0, n) : []);
    const year = (v) => (Number.isInteger(v) && v >= 1900 && v <= 2100 ? v : null);
    const genreSet = new Set(genres);
    return {
      titles: arr(out.titles, 6),
      keywords: arr(out.keywords, 8),
      genres: arr(out.genres, 4).filter((g) => genreSet.has(g)),
      yearFrom: year(out.yearFrom),
      yearTo: year(out.yearTo),
      intent: ['title', 'describe', 'browse'].includes(out.intent) ? out.intent : 'title'
    };
  }

  // 2-bosqich: nomzodlarni saralash (faqat berilgan ro'yxatdan)
  async function rerank(query, candidates, limit = 20) {
    const list = candidates.map((m) => ({
      id: m.code,
      t: m.title,
      y: m.year || null,
      g: m.genre || '',
      d: String(m.description || '').replace(/\s+/g, ' ').slice(0, 220)
    }));
    const prompt = `User searched an Uzbek movie catalog for: ${JSON.stringify(query)}

Candidates from the catalog (id, title t, year y, genre g, description d):
${list.map((c) => JSON.stringify(c)).join('\n')}

Pick the candidates that truly match what the user wants, best match first (max ${limit}). Consider typos, translations (Uzbek/Russian/English titles), sequels/part numbers, plot descriptions and years. Do NOT include candidates that clearly do not match. Use only ids from the list.

Return ONLY JSON: {"ids": string[], "note": string}
"note": one short sentence in Uzbek (Latin) explaining what you understood, e.g. "Marvel'ning Qasoskorlar seriyasi".`;
    const out = await ask(prompt);
    const allowed = new Set(list.map((c) => c.id));
    const ids = (Array.isArray(out.ids) ? out.ids : [])
      .map((id) => String(id).trim().toUpperCase())
      .filter((id, i, all) => allowed.has(id) && all.indexOf(id) === i)
      .slice(0, limit);
    return { ids, note: typeof out.note === 'string' ? out.note.slice(0, 200) : '' };
  }

  return { analyze, rerank, get model() { return workingModel || models[0]; } };
}

module.exports = { createGemini, extractJson };
