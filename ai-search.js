// Lokal qidiruv + Gemini AI. AI faqat BITTA tez chaqiruv qiladi (so'rovni tushunish),
// natijalar lokal indeksdan olinadi — shuning uchun faqat bazadagi kinolar qaytadi.
const { normalize } = require('./search');
const { yearBonus } = require('./catalog-match');

// AI yilni faqat aniq BITTA kino so'ralganda aytadi (seriyaga — null). Shunda yili ishonchli va
// 3+ yil farq qiladigan kino boshqa kino hisoblanadi ("Inception" 2010 ≠ "Yangi ibtido / Начало" 2019).

const CACHE_TTL = 12 * 60 * 60 * 1000;
const CACHE_MAX = 2000;
const RATE_LIMIT = 20; // bir foydalanuvchi uchun daqiqasiga AI so'rovlar
const STRONG = 650; // lokal natija shu balldan yuqori bo'lsa — aniq topilgan

function createAiSearch({ search, gemini, getGenres, findByCode, store = null }) {
  const cache = new Map(); // normalized query -> { expires, value }
  const inflight = new Map(); // bir xil so'rov parallel kelsa — bitta Gemini chaqiruvi
  const rate = new Map();

  function rateOk(userKey) {
    if (!userKey) return true;
    const now = Date.now();
    const list = (rate.get(userKey) || []).filter((t) => now - t < 60000);
    if (list.length >= RATE_LIMIT) {
      rate.set(userKey, list);
      return false;
    }
    list.push(now);
    rate.set(userKey, list);
    if (rate.size > 5000) rate.delete(rate.keys().next().value);
    return true;
  }

  function clearCache() {
    cache.clear();
  }

  // AI tahlili asosida nomzodlarni yig'ish va tartiblash
  function rankWithAnalysis(text, analysis, local, limit) {
    const scores = new Map(); // code -> { movie, score }
    const bump = (movie, score) => {
      const prev = scores.get(movie.code);
      if (!prev || score > prev.score) scores.set(movie.code, { movie, score });
    };

    // 1) AI aytgan nomlar (birinchisi eng ehtimolli) + 2) foydalanuvchi aynan yozgani (lokal).
    // AI aniq bitta kino uchun yilini ham aytadi: bir xil/o'xshash nomli kinolar orasidan yili mosi oldinga chiqadi
    // ("Inception" → "Начало" muqobil nomi ko'p kinoda bor, lekin 2010 yilgisi bitta).
    const titleIntent = analysis.intent === 'title' && analysis.titles.length > 0;
    const candidates = []; // { movie, base, bonus }
    analysis.titles.forEach((title, i) => {
      const weight = 1 - i * 0.06;
      for (const r of search.search(title, { limit: 12, minScore: 300 })) {
        const bonus = yearBonus(r.movie.year, analysis.year);
        // nom qisman mos: yil ham mos bo'lishi va nom yetarlicha o'xshash bo'lishi shart ("3 idiots" ≠ "Forsaj 3")
        if (r.score < STRONG && (!analysis.year || bonus === null || bonus < 150 || r.score < 450)) continue;
        candidates.push({ movie: r.movie, base: (Math.min(r.score, 1000) + 400) * weight, bonus, weight });
      }
    });
    for (const r of local) {
      const bonus = analysis.year ? yearBonus(r.movie.year, analysis.year) : 0;
      if (r.score >= STRONG) candidates.push({ movie: r.movie, base: Math.min(r.score, 1000) + 400, bonus, weight: 1 });
      else if (!titleIntent) candidates.push({ movie: r.movie, base: r.score * 0.8, bonus: Math.min(bonus ?? -300, 0), weight: 0 });
    }
    // Yili mos nomzod bor bo'lsa — yili keskin farq qiladiganlar boshqa kino (tashlanadi).
    // Yo'q bo'lsa (katalogda yil xato yozilgan bo'lishi mumkin) — qoladi, lekin pastroqda.
    const hasGoodYear = candidates.some((c) => c.bonus !== null && c.bonus >= 150);
    let titleHits = 0;
    for (const c of candidates) {
      if (c.bonus === null && hasGoodYear) continue;
      if (c.weight) titleHits++;
      bump(c.movie, c.base + (c.bonus ?? -300) * (c.weight || 1));
    }
    // 3) Janr / yil / kalit so'zlar (tavsif bo'yicha qidiruv, "browse").
    // Aniq nom so'ralgan bo'lsa va topilgan bo'lsa — tasodifiy "shovqin" qo'shilmaydi
    // Aniq nom so'ralib, u katalogda topilmasa ham — tasodifiy kinolar o'rniga "topilmadi"
    if (analysis.intent !== 'title') {
      const filtered = search.filterSearch(analysis, analysis.intent === 'browse' ? 40 : 15);
      for (const r of filtered) bump(r.movie, analysis.intent === 'browse' ? 300 + r.score : 120 + r.score / 4);
    }

    let list = [...scores.values()];
    // Yil oralig'i so'ralgan bo'lsa — mos kelmaganlarni pastga
    if (analysis.yearFrom || analysis.yearTo) {
      list = list.map((r) => {
        const y = Number(r.movie.year) || 0;
        const okYear = y && (!analysis.yearFrom || y >= analysis.yearFrom) && (!analysis.yearTo || y <= analysis.yearTo);
        return okYear ? r : { ...r, score: r.score * 0.4 };
      });
    }
    list.sort((a, b) => b.score - a.score || (Number(b.movie.rating) || 0) - (Number(a.movie.rating) || 0));
    // Aniq topilgan kino bo'lsa — undan ancha kuchsiz natijalarni olib tashlaymiz
    const top = list[0]?.score || 0;
    if (titleHits && top >= 1300) list = list.filter((r) => r.score >= top * 0.55);
    return list.slice(0, limit).map((r) => r.movie.code);
  }

  /**
   * AI bilan qidirish. Har doim faqat bazadagi kinolarni qaytaradi.
   * @returns {Promise<{ movies: object[], note: string, ai: boolean, aiError?: string }>}
   */
  async function aiSearch(query, { userKey, limit = 24 } = {}) {
    const text = String(query || '').trim().slice(0, 200);
    if (!text) return { movies: [], note: '', ai: false };
    const local = search.search(text, { limit: 40 });
    const localResult = (extra = {}) => ({ movies: local.slice(0, limit).map((r) => r.movie), note: '', ai: false, ...extra });

    if (local[0] && local[0].score >= 100000) return localResult(); // aniq kod
    if (!gemini?.enabled) return localResult({ aiError: 'AI sozlanmagan' });

    const key = normalize(text);
    const cached = cache.get(key);
    if (cached && cached.expires > Date.now()) {
      return { ...cached.value, movies: cached.value.codes.map(findByCode).filter(Boolean) };
    }

    if (inflight.has(key)) {
      const value = await inflight.get(key);
      return value ? { ...value, movies: value.codes.map(findByCode).filter(Boolean) } : localResult();
    }
    if (!rateOk(userKey)) return localResult({ aiError: 'Juda ko‘p so‘rov. Bir daqiqadan keyin urinib ko‘ring.' });

    const job = (async () => {
      // avval bazadagi saqlangan tahlil (server qayta ishga tushsa ham), bo'lmasa — Gemini
      let analysis = await Promise.resolve(store?.get(key)).catch(() => null);
      if (!analysis?.intent) {
        analysis = await gemini.analyze(text, getGenres());
        Promise.resolve(store?.set(key, analysis)).catch(() => {});
      }
      let codes = rankWithAnalysis(text, analysis, local, limit);
      if (!codes.length) {
        // aniq nom so'ralgan bo'lsa — faqat yetarlicha mos lokal natijalar (tasodifiy shovqin emas)
        const pool = analysis.intent === 'title' ? local.filter((r) => r.score >= 450) : local;
        codes = pool.slice(0, limit).map((r) => r.movie.code);
      }
      const note = analysis.titles.length
        ? `“${analysis.titles.slice(0, 2).join('” / “')}”`
        : analysis.genres.length ? analysis.genres.join(', ') : '';
      return { codes, note, ai: true };
    })();
    inflight.set(key, job.catch(() => null));

    try {
      const value = await job;
      if (cache.size >= CACHE_MAX) cache.delete(cache.keys().next().value);
      cache.set(key, { expires: Date.now() + CACHE_TTL, value });
      return { ...value, movies: value.codes.map(findByCode).filter(Boolean) };
    } catch (error) {
      console.warn('Gemini qidiruv xatosi:', error.status || error.name || '', error.message);
      const message = error.status === 429 ? 'AI limiti tugadi'
        : (error.status === 401 || error.status === 403) ? 'AI kaliti noto‘g‘ri'
        : error.name === 'AbortError' ? 'AI javobi kechikdi' : 'AI vaqtincha ishlamayapti';
      return localResult({ aiError: message });
    } finally {
      inflight.delete(key);
    }
  }

  /** Bot uchun: aniq topilsa — darhol lokal, aks holda AI. */
  async function smartSearch(query, options = {}) {
    const local = search.search(query, { limit: 40 });
    const words = normalize(query).split(' ').filter(Boolean).length;
    if (!gemini?.enabled || (local[0] && local[0].score >= STRONG && words <= 4)) {
      return { movies: local.slice(0, options.limit || 20).map((r) => r.movie), note: '', ai: false };
    }
    return aiSearch(query, options);
  }

  return { aiSearch, smartSearch, clearCache, get enabled() { return Boolean(gemini?.enabled); }, STRONG };
}

module.exports = { createAiSearch };
