'use strict';

// AI aytgan kino nomlarini katalogdagi kinolarga moslashtirish.
// Noto'g'ri kinoni ko'rsatib qo'ymaslik uchun qattiq: nom aniq mos bo'lishi kerak,
// qisman mos bo'lsa — yili ham to'g'ri kelishi shart.
// Eslatma: katalogda ko'p kinoning yili yuklangan yil (masalan 2026) bo'lib qolgan — shunga yil farqi jazolanmaydi.

const STRONG = 650; // nom aniq yoki boshlanishi mos
const WEAK = 450; // nom qisman mos — yil ham kerak

function yearBonus(movieYear, wanted) {
  const y = Number(movieYear) || 0;
  if (!wanted || !y) return 0;
  const diff = Math.abs(y - wanted);
  if (diff === 0) return 300;
  if (diff === 1) return 150; // premyera/chiqish yili farqi
  if (y >= new Date().getFullYear()) return -60; // ehtimol yuklangan yil — ishonchsiz
  if (diff === 2) return -150;
  return null; // yil ishonchli va juda farq qiladi — bu boshqa kino (bir xil nomli remeyk va h.k.)
}

/**
 * @param {{search: Function}} searcher  createSearch() natijasi
 * @param {Array<{names: string[], year?: number}>} items  AI aytgan kinolar
 * @returns {{ found: Array<{movie, query}>, missing: string[] }}
 */
function matchCatalog(searcher, items, { maxItems = 5 } = {}) {
  const found = [];
  const missing = [];
  const used = new Set();
  for (const item of items.slice(0, maxItems)) {
    const names = [...new Set((item.names || []).map((n) => String(n).trim()).filter((n) => n.length >= 2))].slice(0, 4);
    if (!names.length) continue;
    let best = null;
    for (const name of names) {
      for (const r of searcher.search(name, { limit: 8, minScore: WEAK })) {
        if (used.has(r.movie.code)) continue;
        const bonus = yearBonus(r.movie.year, item.year);
        if (bonus === null) continue;
        const ok = r.score >= STRONG ? r.score + bonus >= 500 : bonus >= 150;
        if (!ok) continue;
        const total = Math.min(r.score, 1000) + bonus + (Number(r.movie.rating) || 0);
        if (!best || total > best.total) best = { movie: r.movie, total };
      }
    }
    if (best) {
      used.add(best.movie.code);
      found.push({ movie: best.movie, query: names[0] });
    } else {
      missing.push(names[0]);
    }
  }
  return { found, missing };
}

// AI javobidagi yashirin belgilar: [[KINO|1997|Titanik|Titanic|Титаник]]
const TAG_RE = /\[\[\s*KINO\s*\|([^\]\n]*)\]\]/gi;

function extractMovieTags(text) {
  const items = [];
  const clean = String(text || '').replace(TAG_RE, (_, body) => {
    const parts = body.split('|').map((p) => p.trim()).filter(Boolean);
    let year;
    if (parts.length && /^(19|20)\d{2}$/.test(parts[0])) year = Number(parts.shift());
    if (parts.length) items.push({ year, names: parts });
    return '';
  }).replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
  return { text: clean, items };
}

module.exports = { matchCatalog, extractMovieTags, yearBonus };
