// Lokal "aqlli" qidiruv: xatolarga chidamli, kirill/lotin, apostrof va x/h, q/k farqlarini tushunadi
const CYR = {
  а: 'a', б: 'b', в: 'v', г: 'g', д: 'd', е: 'e', ё: 'yo', ж: 'j', з: 'z', и: 'i', й: 'y', к: 'k', л: 'l',
  м: 'm', н: 'n', о: 'o', п: 'p', р: 'r', с: 's', т: 't', у: 'u', ф: 'f', х: 'x', ц: 'ts', ч: 'ch', ш: 'sh',
  щ: 'sh', ъ: '', ы: 'i', ь: '', э: 'e', ю: 'yu', я: 'ya', ў: 'o', қ: 'q', ғ: 'g', ҳ: 'h', і: 'i', ї: 'yi', є: 'e'
};

// Qidiruvda ma'no bermaydigan so'zlar (agar boshqa so'z ham bo'lsa, tashlab yuboriladi)
const STOP_WORDS = new Set([
  'kino', 'kinosi', 'kinolar', 'kinolari', 'film', 'filmi', 'filmlar', 'filmlari', 'uzbek', 'ozbek', 'ozbekcha',
  'tilida', 'tarjima', 'tarjimada', 'tarjimasi', 'skachat', 'yuklab', 'olish', 'korish', 'hd', 'full', 'online',
  'onlayn', 'barcha', 'va', 'bilan', 'the', 'a', 'an', 'of', 'kinoni', 'filmni'
]);

function normalize(value) {
  let text = String(value || '').normalize('NFKC').toLowerCase();
  text = text.replace(/[\u0400-\u04ff]/g, (ch) => (ch in CYR ? CYR[ch] : ch));
  return text
    .replace(/['‘’ʻʼ`´ʹ"]/g, '') // o'g'il / o‘g‘il / ogil — bir xil
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

// Talaffuzga yaqin kalit: x≈h, q≈k, w≈v, ikki harf ketma-ket → bitta
function phonetic(token) {
  return token
    .replace(/x/g, 'h')
    .replace(/q/g, 'k')
    .replace(/w/g, 'v')
    .replace(/ts/g, 's')
    .replace(/(.)\1+/g, '$1');
}

// Chegaralangan Levenshtein masofasi (max dan oshsa — max+1)
function distance(a, b, max) {
  if (Math.abs(a.length - b.length) > max) return max + 1;
  let prev2 = null;
  let prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const cur = [i];
    let rowMin = i;
    for (let j = 1; j <= b.length; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      let v = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + cost);
      // qo'shni harflar almashinuvi (transpozitsiya): "qsaoskor" ~ "qasoskor"
      if (prev2 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) v = Math.min(v, prev2[j - 2] + 1);
      cur.push(v);
      if (v < rowMin) rowMin = v;
    }
    if (rowMin > max) return max + 1;
    prev2 = prev;
    prev = cur;
  }
  return prev[b.length];
}

function tokenize(text) {
  return normalize(text).split(' ').filter(Boolean);
}

// Bitta so'rov so'zi bitta nom so'ziga qanchalik mos (0..1)
function tokenMatch(q, qp, t, tp) {
  if (q === t) return 1;
  if (/^\d+$/.test(q) || /^\d+$/.test(t)) return 0; // raqamlar (2-qism, yil) faqat aniq mos kelsin
  if (qp === tp) return 0.92;
  if (q.length >= 2 && t.startsWith(q)) return q.length >= 3 ? 0.9 : 0.6; // yozilayotgan so'z
  if (qp.length >= 3 && tp.startsWith(qp)) return 0.85;
  let best = 0;
  if (q.length >= 4) {
    const max = q.length >= 8 ? 2 : 1;
    const d = distance(qp, tp, max);
    if (d <= max) best = d === 1 ? 0.82 : 0.64;
  }
  // so'z oxiridagi qo'shimchalar: "qasoskorlarning" ~ "qasoskorlar", "titanikni" ~ "titanik"
  if (t.length >= 4 && q.startsWith(t) && /^(ni|ning|ga|da|dan|lar|larni|larning|lari|si|ni?)$/.test(q.slice(t.length))) {
    best = Math.max(best, 0.86);
  }
  return best;
}

function createSearch(movies) {
  let entries = [];
  let byCode = new Map();

  // Bitta nom varianti uchun indeks
  function makeName(text, weight) {
    const tokens = tokenize(text);
    return tokens.length ? { tokens, phon: tokens.map(phonetic), joined: tokens.join(''), w: weight } : null;
  }

  function build(movie) {
    const titleTokens = tokenize(movie.title);
    // Nom variantlari: to'liq nom, "A / B | C" qismlari va AI yaratgan muqobil nomlar (ruscha, inglizcha...)
    const parts = String(movie.title || '').split(/\s+[\/|]\s+|\s*\|\s*/).filter((p) => p.trim());
    const names = [makeName(movie.title, 1)];
    if (parts.length > 1) parts.forEach((p) => names.push(makeName(p, 0.98)));
    (Array.isArray(movie.aliases) ? movie.aliases : []).forEach((a) => names.push(makeName(a, 0.95)));
    const seen = new Set();
    const uniqueNames = names.filter((n) => n && !seen.has(n.joined) && seen.add(n.joined));
    const descTokens = new Set(tokenize(movie.description));
    const descPhon = new Set([...descTokens].map(phonetic));
    const genreTokens = String(movie.genre || '').split(',').map((g) => normalize(g)).filter(Boolean);
    return {
      movie,
      title: titleTokens.join(' '),
      joined: titleTokens.join(''),
      tokens: titleTokens,
      phon: titleTokens.map(phonetic),
      names: uniqueNames,
      descTokens,
      descPhon,
      genres: genreTokens,
      genreWords: new Set(genreTokens.flatMap((g) => g.split(' ').map(phonetic))),
      year: Number(movie.year) || 0,
      rating: Number(movie.rating) || 0
    };
  }

  let allGenreWords = new Set();
  let genreNames = new Set();
  function rebuild() {
    entries = movies.map(build);
    byCode = new Map(entries.map((e) => [String(e.movie.code).toUpperCase(), e]));
    // "kino" kabi umumiy so'z janr nomida bo'lsa ham (masalan "Hind kino"), u janr so'zi hisoblanmaydi
    allGenreWords = new Set(entries.flatMap((e) => [...e.genreWords]).filter((w) => !STOP_WORDS.has(w)));
    genreNames = new Set(entries.flatMap((e) => e.genres));
  }
  rebuild();

  function parseQuery(query) {
    const all = tokenize(query);
    const years = all.filter((t) => /^(19|20)\d\d$/.test(t)).map(Number);
    let words = all.filter((t) => !/^(19|20)\d\d$/.test(t));
    const meaningful = words.filter((t) => !STOP_WORDS.has(t));
    if (meaningful.length) words = meaningful;
    const phon = words.map(phonetic);
    // To'liq janr nomi: "o'zbek kino", "hind kino", "marvel"
    const nonYear = all.filter((t) => !/^(19|20)\d\d$/.test(t)).join(' ');
    const genreName = genreNames.has(nonYear) ? nonYear : null;
    const genreOnly = Boolean(genreName) || (phon.length > 0 && phon.every((p) => allGenreWords.has(p)));
    return { raw: all, words, phon, years, joined: words.join(''), genreOnly, genreName, memo: words.map(() => new Map()) };
  }

  // So'rov bitta nom variantiga qanchalik mos
  function nameScore(n, q) {
    let score = 0;
    if (q.joined.length >= 2) {
      if (n.joined === q.joined) score = 1000;
      else if (n.joined.startsWith(q.joined)) score = 650;
      else if (q.joined.length >= 4 && n.joined.includes(q.joined)) score = 450;
    }
    if (q.words.length) {
      let sum = 0;
      let matched = 0;
      for (let i = 0; i < q.words.length; i++) {
        let best = 0;
        const memo = q.memo[i]; // bir xil so'z uchun natija qayta hisoblanmaydi
        for (let j = 0; j < n.tokens.length && best < 1; j++) {
          const token = n.tokens[j];
          let s = memo.get(token);
          if (s === undefined) {
            s = tokenMatch(q.words[i], q.phon[i], token, n.phon[j]);
            memo.set(token, s);
          }
          if (s > best) best = s;
        }
        if (best > 0) matched++;
        sum += best;
      }
      const avg = sum / q.words.length;
      const coverage = matched / q.words.length;
      if (coverage >= 0.5 && avg >= 0.45) {
        // nomdagi ortiqcha so'zlar uchun ozgina jarima — qisqa aniq nom yuqoriroq
        const extra = Math.max(0, n.tokens.length - q.words.length) * 6;
        score = Math.max(score, Math.round(400 * avg * coverage) - extra + (coverage === 1 ? 60 : 0));
      }
    }
    return score;
  }

  // Bitta kino uchun ball (0 — mos emas)
  function scoreEntry(e, q) {
    let score = 0;

    // So'rov faqat janr (+ yil) dan iborat: "komediya 2020", "anime"
    if (q.genreOnly) {
      if (q.genreName ? !e.genres.includes(q.genreName) : !q.phon.some((p) => e.genreWords.has(p))) return 0;
      score = 200 + Math.round(e.rating * 5);
      if (q.years.length) return q.years.includes(e.year) ? score + 300 : 0;
      return score;
    }

    // Eng mos nom varianti (asosiy nom, "/" qismlari, muqobil nomlar)
    for (const name of e.names) {
      const s = nameScore(name, q) * name.w;
      if (s > score) score = s;
    }
    score = Math.round(score);

    if (q.words.length) {

      // Janr so'zi ("komediya", "anime")
      const genreHits = q.phon.filter((p) => e.genreWords.has(p)).length;
      if (genreHits) score += genreHits === q.words.length ? 120 : 30 * genreHits;

      // Tavsifdagi so'zlar (kuchsiz signal)
      let descHits = 0;
      for (let i = 0; i < q.words.length; i++) {
        if (q.words[i].length >= 4 && (e.descTokens.has(q.words[i]) || e.descPhon.has(q.phon[i]))) descHits++;
      }
      if (descHits) {
        const ratio = descHits / q.words.length;
        score += ratio >= 0.6 ? Math.round(90 * ratio) : 12 * descHits;
      }
    }

    if (q.years.length) {
      if (q.years.includes(e.year)) score += q.words.length ? 60 : 300;
      else if (score && q.words.length) score -= 40;
      else if (!q.words.length) score = 0;
    }

    return score;
  }

  /**
   * @returns {Array<{movie, score}>} eng moslari birinchi
   */
  function search(query, { limit = 100, minScore = 90 } = {}) {
    const code = String(query || '').trim().toUpperCase();
    const exact = byCode.get(code);
    if (exact && /^[0-9A-Z]{6,}$/.test(code)) return [{ movie: exact.movie, score: 100000 }];

    const q = parseQuery(query);
    if (!q.words.length && !q.years.length) return [];

    const results = [];
    for (const e of entries) {
      const score = scoreEntry(e, q);
      if (score >= minScore) results.push({ entry: e, score });
    }
    results.sort((a, b) => b.score - a.score || b.entry.rating - a.entry.rating || b.entry.year - a.entry.year);
    // Aniq moslik bo'lsa, juda kuchsiz "shovqin" natijalarni olib tashlaymiz
    const cut = results.length && results[0].score >= 600 ? results[0].score * 0.15 : 0;
    return results
      .filter((r) => r.score >= cut)
      .slice(0, limit)
      .map((r) => ({ movie: r.entry.movie, score: r.score }));
  }

  // AI'dan kelgan filtrlar bo'yicha (janr/yil/kalit so'z) nomzodlar
  function filterSearch({ genres = [], yearFrom, yearTo, keywords = [] }, limit = 40) {
    const wantGenres = genres.map((g) => normalize(g)).filter(Boolean);
    const kw = keywords.flatMap((k) => tokenize(k)).filter((t) => t.length >= 4 && !STOP_WORDS.has(t));
    const kwPhon = kw.map(phonetic);
    if (!wantGenres.length && !yearFrom && !yearTo && !kw.length) return [];

    const results = [];
    for (const e of entries) {
      if (wantGenres.length && !wantGenres.some((g) => e.genres.includes(g))) continue;
      if (yearFrom && e.year && e.year < yearFrom) continue;
      if (yearTo && e.year && e.year > yearTo) continue;
      if ((yearFrom || yearTo) && !e.year) continue;
      let hits = 0;
      for (let i = 0; i < kw.length; i++) {
        if (e.descTokens.has(kw[i]) || e.descPhon.has(kwPhon[i]) || e.phon.includes(kwPhon[i])) hits++;
      }
      if (kw.length && !hits && !wantGenres.length) continue;
      results.push({ movie: e.movie, score: hits * 100 + e.rating * 3 + (e.year > 2015 ? 5 : 0) });
    }
    results.sort((a, b) => b.score - a.score);
    return results.slice(0, limit);
  }

  return { search, filterSearch, rebuild, normalize };
}

module.exports = { createSearch, normalize, phonetic, distance };
