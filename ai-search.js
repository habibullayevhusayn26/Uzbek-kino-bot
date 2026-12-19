// Lokal qidiruv + Gemini AI. AI faqat BITTA tez chaqiruv qiladi (so'rovni tushunish),
// natijalar lokal indeksdan olinadi — shuning uchun faqat bazadagi kinolar qaytadi.
const { normalize } = require('./search');

const CACHE_TTL = 12 * 60 * 60 * 1000;
const CACHE_MAX = 2000;
const RATE_LIMIT = 20; // bir foydalanuvchi uchun daqiqasiga AI so'rovlar
const STRONG = 650; // lokal natija shu balldan yuqori bo'lsa — aniq topilgan

function createAiSearch({ search, gemini, getGenres, findByCode }) {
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

    // 1) AI aytgan nomlar — birinchi nom eng ehtimolli
    analysis.titles.forEach((title, i) => {
      const weight = 1 - i * 0.06;
      for (const r of search.search(title, { limit: 12, minScore: 300 })) bump(r.movie, (r.score + 400) * weight);
    });
    // 2) Lokal natijalar (foydalanuvchi aynan yozgani)
    for (const r of local) bump(r.movie, r.score >= STRONG ? r.score + 400 : r.score * 0.8);
    // 3) Janr / yil / kalit so'zlar (tavsif bo'yicha qidiruv, "browse")
    const filtered = search.filterSearch(analysis, analysis.intent === 'browse' ? 40 : 15);
    for (const r of filtered) bump(r.movie, analysis.intent === 'browse' ? 300 + r.score : 120 + r.score / 4);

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
    if (!gemini) return localResult({ aiError: 'AI sozlanmagan' });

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
      const analysis = await gemini.analyze(text, getGenres());
      let codes = rankWithAnalysis(text, analysis, local, limit);
      if (!codes.length) codes = local.slice(0, limit).map((r) => r.movie.code);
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
    if (!gemini || (local[0] && local[0].score >= STRONG && words <= 4)) {
      return { movies: local.slice(0, options.limit || 20).map((r) => r.movie), note: '', ai: false };
    }
    return aiSearch(query, options);
  }

  return { aiSearch, smartSearch, clearCache, enabled: Boolean(gemini), STRONG };
}

module.exports = { createAiSearch };
