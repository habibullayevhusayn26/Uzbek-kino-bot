// Gemini AI qidiruv: so'rovni tushunadi va FAQAT bazadagi kinolardan eng moslarini tanlaydi.
// AI hech qachon bazada yo'q kinoni qaytara olmaydi — barcha kodlar nomzodlar ro'yxati bilan tekshiriladi.

const API_BASE = (process.env.GEMINI_BASE_URL || 'https://generativelanguage.googleapis.com/v1beta').replace(/\/+$/, '');
const FALLBACK_MODELS = ['gemini-3.5-flash-lite', 'gemini-3.1-flash-lite', 'gemini-3.6-flash', 'gemini-flash-latest'];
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

// Qidiruv (oddiy JSON vazifa, kuniga ko'p so'rov) — tez va alohida limitli modeldan boshlanadi,
// shunda asosiy modelning kunlik limiti AI suhbat uchun qoladi
const SEARCH_MODEL = process.env.GEMINI_SEARCH_MODEL || 'gemini-3.1-flash-lite';
// Ovozli javob (matn → nutq). Javob WAV (24 kHz, 16-bit, mono) bo'lib keladi
const TTS_MODELS = String(process.env.GEMINI_TTS_MODELS || 'gemini-3.8-flash-lite-tts,gemini-3.8-flash-tts,gemini-2.5-flash-preview-tts').split(/[,\s]+/).filter(Boolean);
const TTS_VOICE = process.env.GEMINI_TTS_VOICE || 'Kore';
const TTS_TIMEOUT_MS = 60000; // 1 daqiqalik ovoz ham ulgursin

// 429 xabaridan qancha kutish kerakligini aniqlash ("Please retry in 16h54m30.6s" yoki retryDelay "42s")
function retryAfterMs(error) {
  const text = String(error?.message || '');
  const m = text.match(/retry in\s+(?:(\d+)h)?(?:(\d+)m(?!s))?(?:([\d.]+)s)?/i);
  let ms = m ? ((Number(m[1]) || 0) * 3600 + (Number(m[2]) || 0) * 60 + (Number(m[3]) || 0)) * 1000 : 0;
  if (!ms && error?.retryDelay) ms = (parseFloat(error.retryDelay) || 0) * 1000;
  if (!ms) ms = /per day|PerDay/i.test(text) ? 3600000 : 60000; // noma'lum: kunlik → 1 soat, daqiqalik → 1 daqiqa
  return Math.min(ms + 1000, 24 * 3600000);
}

// Gemini kunlik limitlari Tinch okeani vaqti bo'yicha yarim tunda yangilanadi
const quotaDay = () => new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Los_Angeles' }).format(new Date());
// Ma'lum kunlik limitlar (so'rov/kun, bepul tarif). Noma'lumlari 429 xabaridan o'rganiladi ("limit: 500, model: ...")
const KNOWN_DAILY_LIMITS = { 'gemini-3.5-flash-lite': 500 };

function createGemini({ apiKey, apiKeys = [], model, onUsageChange = null }) {
  // Kalitlar soni cheklanmagan; admin paneldan ish vaqtida qo'shiladi/o'chiriladi (setKeys).
  // Kalitlar har xil Google Cloud loyihalaridan bo'lishi kerak (limit loyihaga beriladi).
  // Biri limitga yetsa — keyingisi; hammasida tugasa — keyingi (zaxira) model.
  const clean = (list) => [...new Set(list.map((k) => String(k || '').trim()).filter(Boolean))];
  let keys = clean([...apiKeys, apiKey]);
  const label = (key) => `…${key.slice(-4)}`; // logda/adminga kalitning faqat oxirgi 4 belgisi
  const models = [...new Set([model, ...FALLBACK_MODELS].filter(Boolean))];
  let lastModel = null; // oxirgi ishlagan model (admin ma'lumoti uchun)
  let lastKey = null; // hozir ishlatilayotgan kalit
  // Kunlik hisob: bot o'zi sanaydi (Google qolgan limitni ko'rsatmaydi). Kalit o'rniga uning xeshi saqlanadi.
  const keyHash = (key) => require('crypto').createHash('sha256').update(key).digest('hex').slice(0, 12);
  let usage = { day: quotaDay(), counts: {} }; // counts["xesh|model"] = so'rovlar soni
  const dailyLimits = { ...KNOWN_DAILY_LIMITS };
  function usageNow() {
    const day = quotaDay();
    if (usage.day !== day) usage = { day, counts: {} };
    return usage;
  }
  function countUse(key, m, value = null) {
    const u = usageNow();
    const id = `${keyHash(key)}|${m}`;
    u.counts[id] = value ?? (u.counts[id] || 0) + 1;
    if (onUsageChange) onUsageChange();
  }
  // Chetga qo'yilganlar: "kalit|model" (limit), "kalit|*" (kalit yaroqsiz), "*|model" (model yo'q / band)
  const cooldown = new Map();
  const cooled = (id) => cooldown.get(id) > Date.now();
  const limited = (key, m) => cooled(`${key}|${m}`) || cooled(`${key}|*`) || cooled(`*|${m}`);
  const cool = (id, ms) => cooldown.set(id, Date.now() + ms);
  function markLimited(key, modelName, error) {
    const ms = retryAfterMs(error);
    cool(`${key}|${modelName}`, ms);
    // kunlik limit bo'lsa: limit qiymatini o'rganamiz va hisobni 100% qilamiz
    if (/per day|PerDay/i.test(String(error.message))) {
      const lim = Number(String(error.message).match(/limit:\s*(\d+)/i)?.[1]);
      if (lim > 0) dailyLimits[modelName] = lim;
      if (dailyLimits[modelName]) countUse(key, modelName, Math.max(dailyLimits[modelName], usageNow().counts[`${keyHash(key)}|${modelName}`] || 0));
    }
    const next = keys.length > 1 ? 'keyingi kalit/model' : 'boshqa model';
    console.warn(`Gemini kalit ${label(key)}: ${modelName} limiti tugadi — ${Math.round(ms / 60000)} daqiqa ${next} ishlatiladi.`);
  }
  function badKey(key, error) {
    cool(`${key}|*`, 6 * 3600000);
    console.warn(`Gemini kalit ${label(key)} ishlamayapti (${error.status}: ${String(error.message).slice(0, 120)}) — 6 soat ishlatilmaydi.`);
  }
  const allLimited = () => Object.assign(new Error('Barcha Gemini kalit/modellarining limiti tugagan'), { status: 429 });
  // Tartib: avval eng yaxshi model BARCHA kalitlarda, keyin keyingi model (sifat iloji boricha saqlanadi)
  function slots(prefer, modelList = models) {
    const order = prefer ? [prefer, ...modelList.filter((m) => m !== prefer)] : modelList;
    const list = [];
    for (const m of order) for (const key of keys) if (!limited(key, m)) list.push({ model: m, key });
    return list;
  }
  // har bir model uchun ishlagan sozlama alohida eslab qolinadi (masalan, ba'zi modellar 'minimal' fikrlashni qabul qilmaydi)
  const modelConfig = new Map();

  async function run(kind, configs, exec, prefer, modelList) {
    if (!keys.length) throw Object.assign(new Error('Gemini API kaliti qo‘shilmagan'), { status: 503, noKeys: true });
    const list = slots(prefer, modelList);
    if (!list.length) throw allLimited(); // tarmoqqa chiqmasdan — darhol (qidiruv lokal natija beradi)
    let lastError;
    for (const { model: m, key } of list) {
      if (limited(key, m) || !keys.includes(key)) continue; // shu aylanishda chetga qo'yilgan yoki o'chirilgan
      const known = modelConfig.get(`${kind}:${m}`);
      for (const config of known ? [known] : configs) {
        try {
          const result = await exec(m, key, config);
          modelConfig.set(`${kind}:${m}`, config);
          lastModel = m;
          lastKey = key;
          countUse(key, m);
          return result;
        } catch (error) {
          lastError = error;
          const st = error.status;
          if (st === 401 || st === 403 || (st === 400 && /API key|API_KEY/i.test(error.message))) { badKey(key, error); break; }
          if (st === 429) { markLimited(key, m, error); break; } // shu kalit+model limiti — keyingisiga
          if (st === 404) { cool(`*|${m}`, 3600000); break; } // model yo'q
          // 503 "high demand" — model hamma uchun band: qisqa vaqt chetga. Boshqa 5xx ko'pincha shu so'rovga xos — faqat keyingi modelga
          if (st === 503) { cool(`*|${m}`, 15000); break; }
          if (st >= 500) break;
          if (st === 400) { if (known) modelConfig.delete(`${kind}:${m}`); continue; } // sozlama qabul qilinmadi
          throw error; // tarmoq, timeout yoki xavfsizlik bloki (451)
        }
      }
    }
    throw lastError || new Error('Gemini ishlamadi');
  }

  // Har bir kalit holati: admin panel va AI uchun (kalitning o'zi emas — faqat oxirgi 4 belgisi)
  function keyStatus() {
    const now = Date.now();
    const u = usageNow();
    return keys.map((key) => {
      const h = keyHash(key);
      // shu kalitda ishlatilgan modellar: so'rovlar soni, ma'lum bo'lsa — limit va foiz
      const used = models.map((m) => {
        const count = u.counts[`${h}|${m}`] || 0;
        const limit = dailyLimits[m] || null;
        return { model: m, count, limit, pct: limit ? Math.min(100, Math.round((count / limit) * 100)) : null };
      }).filter((x) => x.count > 0);
      const total = used.reduce((n, x) => n + x.count, 0);
      if (cooled(`${key}|*`)) return { key, label: label(key), state: 'bad', used, total, active: false };
      const busy = models.filter((m) => cooled(`${key}|${m}`)).map((m) => ({ model: m, hours: Math.max(1, Math.round((cooldown.get(`${key}|${m}`) - now) / 3600000)) }));
      // asosiy model limitda bo'lsa "limitda" (zaxira modellar ishlayotgan bo'lsa ham)
      const state = busy.some((b) => b.model === models[0]) || busy.length === models.length ? 'limited' : 'ok';
      return { key, label: label(key), state, busy, used, total, active: key === lastKey && state !== 'bad' };
    });
  }
  function status() {
    if (!keys.length) return '0 ta kalit (AI o‘chiq)';
    const parts = keyStatus().map((k, i) => `#${i + 1} ${k.label}${k.active ? ' (hozir ishlatilmoqda)' : ''}: ${k.state === 'bad' ? 'ishlamayapti' : k.state === 'limited' ? 'limitda — ' + k.busy.map((b) => `${b.model} (${b.hours} soatda tiklanadi)`).join(', ') : 'ishlayapti'}; bugun ${k.used.map((x) => `${x.model} ${x.count}${x.limit ? `/${x.limit} (${x.pct}%)` : ''}`).join(', ') || '0 so‘rov'}`);
    return `${keys.length} ta kalit. ${parts.join('; ')}`;
  }
  function setKeys(list) {
    keys = clean(list);
  }
  // Hisobni bazaga saqlash/yuklash (server qayta ishga tushsa yo'qolmasin)
  function exportUsage() {
    return { ...usageNow(), limits: dailyLimits };
  }
  function importUsage(saved) {
    if (!saved || typeof saved !== 'object') return;
    if (saved.limits) for (const [m, v] of Object.entries(saved.limits)) if (Number(v) > 0) dailyLimits[m] = Number(v);
    if (saved.day === quotaDay() && saved.counts) usage = { day: saved.day, counts: { ...saved.counts } };
  }
  // Kalitni tekshirish: modellar ro'yxatini so'raydi — kunlik generatsiya limitini sarflamaydi
  async function checkKey(key) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 10000);
    try {
      const res = await fetch(`${API_BASE}/models?pageSize=1`, { headers: { 'x-goog-api-key': String(key).trim() }, signal: controller.signal });
      if (res.ok) return { ok: true };
      const data = await res.json().catch(() => ({}));
      return { ok: false, status: res.status, message: String(data.error?.message || `HTTP ${res.status}`).slice(0, 200) };
    } catch (error) {
      return { ok: false, status: 0, message: error.name === 'AbortError' ? 'Google javob bermadi (10 s)' : error.message };
    } finally {
      clearTimeout(timer);
    }
  }

  // Ba'zi model/API versiyalari ayrim maydonlarni qabul qilmasligi mumkin — bosqichma-bosqich soddalashtiramiz
  const configVariants = [
    { responseMimeType: 'application/json', temperature: 0.2, thinkingConfig: { thinkingLevel: 'minimal' } },
    { responseMimeType: 'application/json', temperature: 0.2 },
    { temperature: 0.2 }
  ];

  async function callModel(modelName, prompt, config, timeoutMs, key) {
    return extractJson(await callText(modelName, { contents: [{ role: 'user', parts: [{ text: prompt }] }], generationConfig: config }, timeoutMs, key));
  }

  // Xom so'rov: javob matnini qaytaradi (fikrlash qismlarisiz)
  async function callText(modelName, body, timeoutMs, key) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const res = await fetch(`${API_BASE}/models/${encodeURIComponent(modelName)}:generateContent`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-goog-api-key': key },
        body: JSON.stringify(body),
        signal: controller.signal
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        const error = new Error(data.error?.message || `Gemini HTTP ${res.status}`);
        error.status = res.status;
        error.retryDelay = (data.error?.details || []).find((d) => d.retryDelay)?.retryDelay;
        throw error;
      }
      const parts = data.candidates?.[0]?.content?.parts || [];
      const text = parts.filter((p) => !p.thought && typeof p.text === 'string').map((p) => p.text).join('');
      const stopReason = String(data.candidates?.[0]?.finishReason || '');
      if (text.trim() && /SAFETY|PROHIBITED|BLOCKLIST|SPII/.test(stopReason)) {
        const reason = stopReason;
        throw Object.assign(new Error(`Gemini javobni yarmida to‘xtatdi: ${reason}`), { status: 451, blocked: true, partial: text });
      }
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

  async function ask(prompt, { timeoutMs = SEARCH_TIMEOUT_MS, maxOutputTokens, prefer } = {}) {
    return run('ask', configVariants, (m, key, config) =>
      callModel(m, prompt, maxOutputTokens ? { ...config, maxOutputTokens } : config, timeoutMs, key), prefer);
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
    const out = await ask(prompt, { maxOutputTokens: 400, prefer: SEARCH_MODEL });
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
  // relaxed: faqat admin shaxsiy chati — Gemini'ning sozlanadigan filtrlari o'chiriladi
  // (flirt/ishqiy gaplar bekorga to'xtatilmasin; juda ochiq-oydin narsani Gemini baribir to'xtatadi)
  const RELAXED_SAFETY = ['HARM_CATEGORY_SEXUALLY_EXPLICIT', 'HARM_CATEGORY_HARASSMENT', 'HARM_CATEGORY_HATE_SPEECH', 'HARM_CATEGORY_DANGEROUS_CONTENT']
    .map((category) => ({ category, threshold: 'OFF' })); // sozlanadigan filtrlar o'chiq (Google'ning o'zgarmas himoyasi baribir ishlaydi)

  async function chat(history, { system, timeoutMs = CHAT_TIMEOUT_MS, relaxed = false } = {}) {
    // m.image = { mimeType, data (base64) } — Gemini rasmni ham ko'radi
    const contents = history.map((m) => ({
      role: m.role === 'model' ? 'model' : 'user',
      parts: [
        ...(m.image ? [{ inlineData: { mimeType: m.image.mimeType, data: m.image.data } }] : []),
        { text: String(m.text) }
      ]
    }));
    return run('chat', chatConfigs, async (m, key, config) => {
      const body = { contents, generationConfig: config };
      if (system) body.systemInstruction = { parts: [{ text: system }] };
      if (relaxed) body.safetySettings = RELAXED_SAFETY;
      return (await callText(m, body, timeoutMs, key)).trim();
    });
  }

  // Oqimli suhbat: javob yozilayotganda onText(hozirgacha yozilgan matn) chaqiriladi
  async function callStream(modelName, body, timeoutMs, key, onText) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const res = await fetch(`${API_BASE}/models/${encodeURIComponent(modelName)}:streamGenerateContent?alt=sse`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-goog-api-key': key },
        body: JSON.stringify(body),
        signal: controller.signal
      });
      if (!res.ok) {
        const data = await res.json().catch(() => ({}));
        const error = new Error((Array.isArray(data) ? data[0] : data).error?.message || `Gemini HTTP ${res.status}`);
        error.status = res.status;
        error.retryDelay = ((Array.isArray(data) ? data[0] : data).error?.details || []).find((d) => d.retryDelay)?.retryDelay;
        throw error;
      }
      const decoder = new TextDecoder();
      let buffer = '';
      let text = '';
      let reason = '';
      const handle = (line) => {
        if (!line.startsWith('data:')) return;
        let chunk;
        try { chunk = JSON.parse(line.slice(5)); } catch { return; }
        const parts = chunk.candidates?.[0]?.content?.parts || [];
        const add = parts.filter((p) => !p.thought && typeof p.text === 'string').map((p) => p.text).join('');
        reason = chunk.promptFeedback?.blockReason || chunk.candidates?.[0]?.finishReason || reason;
        if (add) { text += add; onText?.(text); }
      };
      for await (const piece of res.body) {
        buffer += decoder.decode(piece, { stream: true });
        let nl;
        while ((nl = buffer.indexOf('\n')) >= 0) { handle(buffer.slice(0, nl).trim()); buffer = buffer.slice(nl + 1); }
      }
      handle(buffer.trim());
      // filtr javobni yarmida to'xtatgan bo'lsa — chala matn bilan xato (AI chat qayta yozdiradi)
      if (text.trim() && /SAFETY|PROHIBITED|BLOCKLIST|SPII/.test(String(reason))) throw Object.assign(new Error(`Gemini javobni yarmida to‘xtatdi: ${reason}`), { status: 451, blocked: true, partial: text });
      if (!text.trim()) {
        if (/SAFETY|PROHIBITED|BLOCKLIST|SPII|OTHER/.test(String(reason))) throw Object.assign(new Error(`Gemini javobni to‘xtatdi: ${reason}`), { status: 451, blocked: true });
        throw Object.assign(new Error('Gemini bo‘sh javob qaytardi'), { status: 502 });
      }
      return text;
    } finally {
      clearTimeout(timer);
    }
  }

  async function chatStream(history, { system, timeoutMs = CHAT_TIMEOUT_MS, onText, relaxed = false } = {}) {
    const contents = history.map((m) => ({
      role: m.role === 'model' ? 'model' : 'user',
      parts: [
        ...(m.image ? [{ inlineData: { mimeType: m.image.mimeType, data: m.image.data } }] : []),
        { text: String(m.text) }
      ]
    }));
    return run('chat', chatConfigs, async (m, key, config) => {
      const body = { contents, generationConfig: config };
      if (system) body.systemInstruction = { parts: [{ text: system }] };
      if (relaxed) body.safetySettings = RELAXED_SAFETY;
      return (await callStream(m, body, timeoutMs, key, onText)).trim();
    });
  }

  // Matnni ovozga aylantirish: { mimeType, data: Buffer } (WAV yoki PCM)
  // prefer: avval shu TTS modeli (masalan, [whispers]/[laughs] teglarini aniq bajaradigani)
  async function speak(text, { voice = TTS_VOICE, prefer = null } = {}) {
    const ttsConfig = { responseModalities: ['AUDIO'], speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: voice } } } };
    // ovoz har so'rovda o'zi (run() modelning 'ishlagan sozlamasini' eslab qoladi — ovoz unga kirmasin)
    return run('tts', [{}], async (m, key) => {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), TTS_TIMEOUT_MS);
      try {
        const res = await fetch(`${API_BASE}/models/${encodeURIComponent(m)}:generateContent`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'x-goog-api-key': key },
          body: JSON.stringify({ contents: [{ parts: [{ text }] }], generationConfig: ttsConfig }),
          signal: controller.signal
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) {
          const error = new Error(data.error?.message || `Gemini TTS HTTP ${res.status}`);
          error.status = res.status;
          error.retryDelay = (data.error?.details || []).find((d) => d.retryDelay)?.retryDelay;
          throw error;
        }
        const part = (data.candidates?.[0]?.content?.parts || []).find((p) => p.inlineData?.data);
        if (!part) throw Object.assign(new Error('Gemini TTS ovoz qaytarmadi'), { status: 502 });
        return { mimeType: String(part.inlineData.mimeType || ''), data: Buffer.from(part.inlineData.data, 'base64') };
      } finally {
        clearTimeout(timer);
      }
    }, prefer, TTS_MODELS);
  }

  // Qisqa JSON savol (masalan, foydalanuvchi maqsadini aniqlash)
  const askJson = (prompt, options) => ask(prompt, options);

  return {
    analyze, generateAliases, chat, chatStream, speak, askJson, status, keyStatus, setKeys, checkKey, exportUsage, importUsage,
    get keyCount() { return keys.length; },
    get enabled() { return keys.length > 0; },
    get model() { return lastModel || models[0]; }
  };
}

module.exports = { createGemini, extractJson };
