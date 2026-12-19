// Lokal qidiruv + Gemini AI ni birlashtiradi
const { normalize } = require('./search');

const CACHE_TTL = 6 * 60 * 60 * 1000;
const CACHE_MAX = 1000;
const RATE_LIMIT = 15; // bir foydalanuvchi uchun daqiqasiga AI so'rovlar

function createAiSearch({ search, gemini, getGenres, findByCode }) {
  const cache = new Map(); // normalized query -> { expires, value }
  const rate = new Map(); // userKey -> number[] (timestamps)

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

  /**
   * AI bilan qidirish. Har doim faqat bazadagi kinolarni qaytaradi.
   * @returns {{ movies: object[], note: string, ai: boolean, aiError?: string }}
   */
  async function aiSearch(query, { userKey, limit = 20 } = {}) {
    const text = String(query || '').trim().slice(0, 200);
    const local = search.search(text, { limit: 40 });
    const localResult = (extra = {}) => ({ movies: local.slice(0, limit).map((r) => r.movie), note: '', ai: false, ...extra });

    if (!text) return { movies: [], note: '', ai: false };
    if (local[0] && local[0].score >= 100000) return localResult(); // aniq kod
    if (!gemini) return localResult({ aiError: 'AI sozlanmagan' });

    const key = normalize(text);
    const cached = cache.get(key);
    if (cached && cached.expires > Date.now()) {
      // Kesh — kodlar; o'chirilgan kinolar avtomatik tushib qoladi
      return { ...cached.value, movies: cached.value.codes.map(findByCode).filter(Boolean) };
    }

    if (!rateOk(userKey)) return localResult({ aiError: 'Juda ko‘p so‘rov. Bir daqiqadan keyin urinib ko‘ring.' });

    try {
      const analysis = await gemini.analyze(text, getGenres());

      // Nomzodlarni yig'amiz: lokal natijalar + AI taxmin qilgan nomlar + janr/yil/kalit so'zlar
      const candidates = new Map();
      const add = (movie) => {
        if (movie && candidates.size < 70 && !candidates.has(movie.code)) candidates.set(movie.code, movie);
      };
      local.slice(0, 20).forEach((r) => add(r.movie));
      for (const title of analysis.titles) search.search(title, { limit: 8 }).forEach((r) => add(r.movie));
      search.filterSearch(analysis, analysis.intent === 'browse' ? 40 : 20).forEach((r) => add(r.movie));

      if (!candidates.size) {
        const value = { codes: [], note: 'Bazadan mos kino topilmadi', ai: true };
        cache.set(key, { expires: Date.now() + CACHE_TTL, value });
        return { ...value, movies: [] };
      }

      let codes;
      let note = '';
      if (candidates.size === 1) {
        codes = [...candidates.keys()];
      } else {
        const ranked = await gemini.rerank(text, [...candidates.values()], limit);
        codes = ranked.ids;
        note = ranked.note;
      }

      // Xavfsizlik: nomi aniq mos kelgan kinolarni AI tashlab yubormasin
      for (const r of local) {
        if (r.score >= 650 && !codes.includes(r.movie.code)) codes.push(r.movie.code);
      }
      // AI hech narsa tanlamasa — lokal natijalar
      if (!codes.length) codes = local.slice(0, limit).map((r) => r.movie.code);

      codes = codes.slice(0, limit);
      const value = { codes, note, ai: true };
      if (cache.size >= CACHE_MAX) cache.delete(cache.keys().next().value);
      cache.set(key, { expires: Date.now() + CACHE_TTL, value });
      return { ...value, movies: codes.map(findByCode).filter(Boolean) };
    } catch (error) {
      console.warn('Gemini qidiruv xatosi:', error.status || '', error.message);
      const message = error.status === 429 ? 'AI limiti tugadi' : (error.status === 401 || error.status === 403) ? 'AI kaliti noto‘g‘ri' : 'AI vaqtincha ishlamayapti';
      return localResult({ aiError: message });
    }
  }

  /**
   * Bot uchun: avval tez lokal qidiruv, kerak bo'lsagina AI.
   */
  async function smartSearch(query, options = {}) {
    const local = search.search(query, { limit: 40 });
    const words = normalize(query).split(' ').filter(Boolean).length;
    const strong = local[0] && local[0].score >= 650;
    if (!gemini || (strong && words <= 3)) {
      return { movies: local.slice(0, options.limit || 20).map((r) => r.movie), note: '', ai: false };
    }
    return aiSearch(query, options);
  }

  return { aiSearch, smartSearch, clearCache, enabled: Boolean(gemini) };
}

module.exports = { createAiSearch };
