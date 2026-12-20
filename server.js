const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { Readable } = require('stream');
const zlib = require('zlib');
const { createAdmin, QUALITIES } = require('./admin');
const UPLOADS_DIR = path.join(__dirname, 'uploads'); // eski yuklangan posterlar
const { createSearch } = require('./search');
const { createAiSearch } = require('./ai-search');

const WEBAPP_DIR = path.join(__dirname, 'webapp');
// Brauzerga beriladigan tashqi kutubxonalar (node_modules dan)
const VENDOR_FILES = {
  '/vendor/hls.min.js': path.join(__dirname, 'node_modules', 'hls.js', 'dist', 'hls.min.js')
};
const UA = 'Mozilla/5.0 (Linux; Android 12) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120 Mobile Safari/537.36';
const BAD_HOSTS = new Set(['counter.yadro.ru']);

// Foydalanuvchiga ko'rsatiladigan matndan havola va sayt nomlarini olib tashlash (manba ko'rinmasin)
const DOMAIN_RE = /(?:https?:\/\/\S+|\b(?:www\.)?[a-z0-9-]+(?:\.[a-z0-9-]+)*\.(?:com|net|org|uz|ru|me|tv|biz|io|club|pro|xyz|site|online|info|cc|to|su|kz|top|live|app|dev)\b\S*|(?:^|\s)t\.me\/\S+|(?:^|\s)@[a-z0-9_]{4,})/gi;
function publicText(text) {
  return String(text || '').replace(DOMAIN_RE, ' ').replace(/[ \t]{2,}/g, ' ').replace(/\s+([.,!?;:])/g, '$1').trim();
}

// Kinoning barcha mumkin bo'lgan video havolalari (faqat to'liq http(s) manzillar)
function candidateUrls(movie) {
  const list = [movie.streamUrl, movie.videoUrl, movie.cdnUrl, ...(Array.isArray(movie.altUrls) ? movie.altUrls : [])];
  const seen = new Set();
  return list.filter((url) => {
    if (typeof url !== 'string' || !/^https?:\/\//i.test(url) || seen.has(url)) return false;
    seen.add(url);
    try {
      return !BAD_HOSTS.has(new URL(url).host);
    } catch {
      return false;
    }
  });
}

// Sifat tanlash: asosiy manbada (…/player/dl/<id>/<sifat>/<hash>) 480/720/1080 versiyalari bor.
// 1080p ~3 GB (~3.4 Mbit/s kerak), 480p ~0.7 GB (~0.8 Mbit/s) — sekin internetda qotmasligi uchun.
const PLAY_QUALITIES = ['480', '720', '1080'];
const QUALITY_RE = /(\/player\/dl\/\d+\/)(\d{3,4})(\/)/;
const hasQualities = (url) => QUALITY_RE.test(url);
const withQuality = (url, q) => url.replace(QUALITY_RE, `$1${q}$3`);
// so'ralgan sifat ishlamasa: avval pastrog'i (sekin internetga mos), keyin yuqorirog'i
function qualityOrder(q) {
  const i = PLAY_QUALITIES.indexOf(q);
  if (i < 0) return [...PLAY_QUALITIES].reverse();
  return [q, ...PLAY_QUALITIES.slice(0, i).reverse(), ...PLAY_QUALITIES.slice(i + 1)];
}

function refererFor(movie) {
  if (!movie.needsReferer || !movie.sourceUrl) return '';
  try {
    return new URL(movie.sourceUrl).origin + '/';
  } catch {
    return '';
  }
}

function isHls(url, contentType) {
  return /mpegurl/i.test(contentType || '') || /\.m3u8(\?|$)/i.test(url);
}
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.json': 'application/json; charset=utf-8'
};

// Telegram Mini App initData imzosini tekshirish
// https://core.telegram.org/bots/webapps#validating-data-received-via-the-mini-app
function verifyInitData(initData, botToken, maxAgeSeconds = 24 * 60 * 60) {
  if (!initData) return null;
  const params = new URLSearchParams(initData);
  const hash = params.get('hash');
  if (!hash) return null;
  params.delete('hash');

  const dataCheckString = [...params.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([key, value]) => `${key}=${value}`)
    .join('\n');

  const secret = crypto.createHmac('sha256', 'WebAppData').update(botToken).digest();
  const expected = crypto.createHmac('sha256', secret).update(dataCheckString).digest('hex');

  const a = Buffer.from(expected, 'hex');
  const b = Buffer.from(hash, 'hex');
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;

  const authDate = Number(params.get('auth_date') || 0);
  if (!authDate || Date.now() / 1000 - authDate > maxAgeSeconds) return null;

  try {
    const user = JSON.parse(params.get('user') || 'null');
    return user && user.id ? user : null;
  } catch {
    return null;
  }
}

function sendJson(res, status, data) {
  let body = JSON.stringify(data);
  const accept = (res.req && res.req.headers['accept-encoding']) || '';
  if (body.length > 1400 && /\bgzip\b/.test(accept)) {
    body = zlib.gzipSync(body, { level: 6 });
    res.setHeader('Content-Encoding', 'gzip');
    res.setHeader('Vary', 'Accept-Encoding');
  }
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store'
  });
  res.end(body);
}

// ---------- statik fayllar: siqish (br/gzip), ETag, versiyali uzoq kesh ----------
const COMPRESSIBLE = /^(text\/|application\/(javascript|json)|image\/svg)/;
const staticCache = new Map(); // filePath -> { mtimeMs, data, etag, br, gzip }

function loadStatic(filePath) {
  const stat = fs.statSync(filePath);
  if (!stat.isFile()) throw new Error('not a file');
  const cached = staticCache.get(filePath);
  if (cached && cached.mtimeMs === stat.mtimeMs) return cached;
  let data = fs.readFileSync(filePath);
  const ext = path.extname(filePath).toLowerCase();
  if (ext === '.html') {
    // app.js / app.css ga versiya — brauzer ularni yil davomida keshlaydi, yangilansa avtomatik yangi versiya
    data = Buffer.from(data.toString('utf8').replace(/(src|href)="(app\.(?:js|css))"/g, (m, attr, file) => {
      try {
        const asset = loadStatic(path.join(WEBAPP_DIR, file));
        return `${attr}="${file}?v=${asset.etag.slice(1, 11)}"`;
      } catch {
        return m;
      }
    }));
  }
  const type = MIME[ext] || 'application/octet-stream';
  const entry = {
    mtimeMs: stat.mtimeMs,
    data,
    type,
    etag: `"${crypto.createHash('sha1').update(data).digest('hex').slice(0, 20)}"`,
    br: null,
    gzip: null
  };
  if (COMPRESSIBLE.test(type) && data.length > 1024) {
    entry.br = zlib.brotliCompressSync(data, { params: { [zlib.constants.BROTLI_PARAM_QUALITY]: data.length > 200000 ? 9 : 11 } });
    entry.gzip = zlib.gzipSync(data, { level: 9 });
  }
  if (staticCache.size > 200) staticCache.delete(staticCache.keys().next().value);
  staticCache.set(filePath, entry);
  return entry;
}

function sendStatic(req, res, filePath, cacheControl) {
  let entry;
  try {
    entry = loadStatic(filePath);
  } catch {
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    return res.end('Topilmadi');
  }
  const headers = { 'Content-Type': entry.type, 'Cache-Control': cacheControl, ETag: entry.etag, Vary: 'Accept-Encoding' };
  if (req.headers['if-none-match'] === entry.etag) {
    res.writeHead(304, headers);
    return res.end();
  }
  const accept = req.headers['accept-encoding'] || '';
  let body = entry.data;
  if (entry.br && /\bbr\b/.test(accept)) {
    body = entry.br;
    headers['Content-Encoding'] = 'br';
  } else if (entry.gzip && /\bgzip\b/.test(accept)) {
    body = entry.gzip;
    headers['Content-Encoding'] = 'gzip';
  }
  headers['Content-Length'] = body.length;
  res.writeHead(200, headers);
  res.end(req.method === 'HEAD' ? undefined : body);
}

function serveStatic(req, res, pathname, search = '') {
  if (VENDOR_FILES[pathname]) {
    // faqat kerak bo'lganda yuklanadi (HLS kino ochilganda); kutubxona versiyasi o'zgarmaydi
    return sendStatic(req, res, VENDOR_FILES[pathname], 'public, max-age=604800');
  }
  let baseDir = WEBAPP_DIR;
  let relative = pathname === '/' ? 'index.html' : decodeURIComponent(pathname).replace(/^\/+/, '');
  if (pathname.startsWith('/uploads/')) {
    baseDir = UPLOADS_DIR;
    relative = decodeURIComponent(pathname.slice('/uploads/'.length));
  }
  const filePath = path.resolve(baseDir, relative);
  if (!filePath.startsWith(baseDir + path.sep)) {
    res.writeHead(403);
    return res.end('Forbidden');
  }
  const ext = path.extname(filePath).toLowerCase();
  const versioned = /(^|&)v=/.test(search.replace(/^\?/, ''));
  const cacheControl = ext === '.html' ? 'no-cache'
    : versioned ? 'public, max-age=31536000, immutable'
      : 'public, max-age=0, must-revalidate';
  sendStatic(req, res, filePath, cacheControl);
}

function startServer({
  movies, findByCode, normalizeText, getGenres, sendMovieTo, telegram, botToken, port,
  adminIds = new Set(),
  storage = memoryStorage(),
  // Telegram webhook: { path, handler } — bot.js beradi (Render'da)
  webhook = null,
  onMovieAdded = null,
  // Kino qo'shish/o'chirish: avval bazaga, keyin xotiraga (bot.js beradi)
  movieStore = {
    async add(movie) { movies.push(movie); },
    async remove(movie) { const i = movies.indexOf(movie); if (i >= 0) movies.splice(i, 1); },
    async update(movie, fields) { Object.assign(movie, fields); }
  },
  search = createSearch(movies),
  aiSearch = createAiSearch({ search, gemini: null, getGenres, findByCode }),
  // qo'shimcha yo'l (masalan, /ai-img/… — guest mode rasmlari): true qaytarsa — javob berildi
  extraRoute = null
}) {
  const toListItem = (movie) => ({
    code: movie.code,
    title: movie.title,
    year: movie.year || null,
    genre: movie.genre || '',
    rating: movie.rating || null,
    quality: movie.quality || '',
    poster: publicPoster(movie)
  });

  const toDetail = (movie) => ({
    ...toListItem(movie),
    description: publicText(movie.description),
    playable: candidateUrls(movie).length > 0
  });

  // ---------- video: manba havolasi foydalanuvchiga ko'rinmaydi ----------
  // Brauzer faqat /v/<shifrlangan token> ni ko'radi: ichida manba havolasi (AES-256-GCM),
  // token 12 soatdan keyin eskiradi va uni o'zgartirib bo'lmaydi (ochiq proxy emas).
  const videoKey = crypto.createHash('sha256').update(`kinobot-video:${botToken}`).digest();
  const TOKEN_TTL = 12 * 3600;

  function proxyUrl(url, referer = '') {
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv('aes-256-gcm', videoKey, iv);
    const payload = JSON.stringify({ u: url, r: referer, e: Math.floor(Date.now() / 1000) + TOKEN_TTL });
    const body = Buffer.concat([cipher.update(payload, 'utf8'), cipher.final()]);
    return `/v/${Buffer.concat([iv, body, cipher.getAuthTag()]).toString('base64url')}`;
  }

  function openToken(token) {
    try {
      const raw = Buffer.from(token, 'base64url');
      if (raw.length < 29) return null;
      const decipher = crypto.createDecipheriv('aes-256-gcm', videoKey, raw.subarray(0, 12));
      decipher.setAuthTag(raw.subarray(raw.length - 16));
      const data = JSON.parse(Buffer.concat([decipher.update(raw.subarray(12, raw.length - 16)), decipher.final()]).toString('utf8'));
      if (!data.u || !(data.e > Date.now() / 1000)) return null;
      return data;
    } catch {
      return null;
    }
  }

  // ---------- posterlar ham server orqali (manba sayt ko'rinmasin) ----------
  const posterSource = (movie) => movie.poster || movie.posterImage || movie.thumbnail || '';
  function publicPoster(movie) {
    const src = posterSource(movie);
    if (!src) return '';
    if (src.startsWith('/')) return src; // bazadagi poster (/posters/...)
    if (!/^https?:\/\//i.test(src)) return '';
    const version = crypto.createHash('sha1').update(src).digest('hex').slice(0, 8); // tahrirlansa — yangi rasm
    return `/img/${encodeURIComponent(movie.code)}?v=${version}`;
  }

  async function handleImage(req, res, code) {
    const movie = findByCode(code);
    const src = movie ? posterSource(movie) : '';
    const notFound = () => {
      if (!res.headersSent) res.writeHead(404, { 'Cache-Control': 'public, max-age=300' });
      res.end();
    };
    if (!/^https?:\/\//i.test(src)) return notFound();
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 15000);
    res.on('close', () => controller.abort());
    let upstream;
    try {
      upstream = await fetch(src, { headers: { 'User-Agent': UA, Accept: 'image/*' }, redirect: 'follow', signal: controller.signal });
    } catch {
      clearTimeout(timer);
      return notFound();
    }
    clearTimeout(timer);
    const type = upstream.headers.get('content-type') || '';
    const length = Number(upstream.headers.get('content-length')) || 0;
    if (!upstream.ok || !/^image\//i.test(type) || length > 8 * 1024 * 1024 || !upstream.body) {
      upstream.body?.cancel().catch(() => {});
      return notFound();
    }
    res.writeHead(200, {
      'Content-Type': type,
      ...(length ? { 'Content-Length': length } : {}),
      'Cache-Control': 'public, max-age=604800'
    });
    if (req.method === 'HEAD') {
      upstream.body.cancel().catch(() => {});
      return res.end();
    }
    Readable.fromWeb(upstream.body).on('error', () => res.destroy()).pipe(res);
  }

  const resolveCache = new Map(); // code -> { expires, value | promise }
  const RESOLVE_TTL = 30 * 60 * 1000;
  const FAIL_TTL = 5 * 60 * 1000;

  async function probe(url, referer) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 12000);
    try {
      const response = await fetch(url, {
        headers: { Range: 'bytes=0-1', 'User-Agent': UA, ...(referer ? { Referer: referer } : {}) },
        redirect: 'follow',
        signal: controller.signal
      });
      const type = response.headers.get('content-type') || '';
      response.body?.cancel().catch(() => {});
      if (response.status !== 200 && response.status !== 206) return null;
      const finalUrl = response.url || url;
      if (isHls(finalUrl, type)) return { kind: 'hls', url: finalUrl };
      if (/^(video\/|application\/octet-stream|binary\/)/i.test(type) || /\.(mp4|m4v|webm|mov|mkv)(\?|$)/i.test(finalUrl)) {
        return { kind: 'file', url: finalUrl };
      }
      return null; // HTML sahifa, xato sahifasi va h.k.
    } catch {
      return null;
    } finally {
      clearTimeout(timer);
    }
  }

  async function resolveMovie(movie, quality = '') {
    const q = PLAY_QUALITIES.includes(quality) ? quality : '';
    const cacheKey = `${movie.code}|${q}`;
    const cached = resolveCache.get(cacheKey);
    if (cached && cached.expires > Date.now()) return cached.value;

    const referer = refererFor(movie);
    const value = (async () => {
      for (const url of candidateUrls(movie)) {
        // sifatli manba: so'ralgan sifat → pastrog'i → yuqorirog'i
        const variants = hasQualities(url) ? qualityOrder(q || url.match(QUALITY_RE)[2]).map((v) => ({ url: withQuality(url, v), quality: v })) : [{ url, quality: '' }];
        for (const variant of variants) {
          const found = await probe(variant.url, referer);
          if (found) return { ...found, referer, quality: variant.quality, qualities: hasQualities(url) ? PLAY_QUALITIES : [] };
        }
      }
      return null;
    })();
    resolveCache.set(cacheKey, { expires: Date.now() + RESOLVE_TTL, value });
    const result = await value;
    if (!result) resolveCache.set(cacheKey, { expires: Date.now() + FAIL_TTL, value: Promise.resolve(null) });
    if (resolveCache.size > 3000) resolveCache.delete(resolveCache.keys().next().value);
    return result;
  }

  // ---------- video proxy (imzolangan havolalar bilan, ochiq proxy emas) ----------
  async function handleProxy(req, res, token) {
    const data = openToken(token);
    if (!data) {
      res.writeHead(403);
      return res.end('Forbidden');
    }
    const target = data.u;
    const referer = data.r || '';

    const controller = new AbortController();
    res.on('close', () => controller.abort());
    const headers = { 'User-Agent': UA };
    if (referer) headers.Referer = referer;
    if (req.headers.range) headers.Range = req.headers.range;

    let upstream;
    try {
      upstream = await fetch(target, { headers, redirect: 'follow', signal: controller.signal });
    } catch {
      if (!res.headersSent) res.writeHead(502);
      return res.end();
    }

    const type = upstream.headers.get('content-type') || '';
    const finalUrl = upstream.url || target;

    // HLS pleylist: ichidagi barcha havolalarni ham proxy orqali o'tkazamiz
    if (isHls(finalUrl, type) && upstream.ok) {
      const text = await upstream.text();
      const rewrite = (ref) => proxyUrl(new URL(ref, finalUrl).href, referer);
      const body = text.split(/\r?\n/).map((line) => {
        const trimmed = line.trim();
        if (!trimmed) return line;
        if (trimmed.startsWith('#')) return line.replace(/URI="([^"]+)"/g, (_, ref) => `URI="${rewrite(ref)}"`);
        return rewrite(trimmed);
      }).join('\n');
      res.writeHead(200, {
        'Content-Type': 'application/vnd.apple.mpegurl',
        'Cache-Control': 'no-cache'
      });
      return res.end(body);
    }

    const out = { 'Cache-Control': 'no-cache' };
    for (const name of ['content-type', 'content-length', 'content-range', 'accept-ranges', 'last-modified', 'etag']) {
      const value = upstream.headers.get(name);
      if (value) out[name] = value;
    }
    if (!out['accept-ranges'] && upstream.status === 206) out['accept-ranges'] = 'bytes';
    res.writeHead(upstream.status, out);
    if (req.method === 'HEAD' || !upstream.body) {
      upstream.body?.cancel().catch(() => {});
      return res.end();
    }
    Readable.fromWeb(upstream.body).on('error', () => res.destroy()).pipe(res);
  }

  // Qidiruv va saralash uchun oldindan hisoblangan maydonlar
  const indexMovie = (movie) => ({
    movie,
    title: normalizeText(movie.title),
    genres: String(movie.genre || '').split(',').map((g) => g.trim().toLocaleLowerCase('uz')).filter(Boolean),
    created: String(movie.createdTime || '')
  });
  let indexed = movies.map(indexMovie);
  let genres = getGenres();
  // Admin kino qo'shsa/o'chirsa — qidiruv indeksini va janrlarni yangilaymiz
  function reindex() {
    indexed = movies.map(indexMovie);
    genres = getGenres();
    search.rebuild();
    aiSearch.clearCache();
  }
  const sorters = {
    new: (a, b) => b.created.localeCompare(a.created),
    rating: (a, b) => (Number(b.movie.rating) || 0) - (Number(a.movie.rating) || 0),
    year: (a, b) => (Number(b.movie.year) || 0) - (Number(a.movie.year) || 0)
  };

  const admin = createAdmin({
    movies,
    adminIds,
    movieStore,
    reindex,
    findByCode,
    probe,
    forgetResolved: (code) => resolveCache.delete(code),
    toDetail,
    storage,
    onMovieAdded
  });

  function authUser(req) {
    return verifyInitData(req.headers['x-telegram-init-data'], botToken);
  }

  async function handleApi(req, res, url) {
    const parts = url.pathname.split('/').filter(Boolean); // ['api', ...]

    // Kinolar soni kabi ichki ma'lumotlar faqat adminlarga
    const viewerIsAdmin = admin.isAdmin(authUser(req));

    if (req.method === 'GET' && parts[1] === 'meta') {
      return sendJson(res, 200, { genres, qualities: QUALITIES, ...(viewerIsAdmin ? { total: movies.length } : {}) });
    }

    if (req.method === 'GET' && parts[1] === 'movies' && parts.length === 2) {
      const q = String(url.searchParams.get('q') || '').trim().slice(0, 200);
      const genre = String(url.searchParams.get('genre') || '').toLocaleLowerCase('uz');
      const sort = sorters[url.searchParams.get('sort')] ? url.searchParams.get('sort') : 'new';
      const offset = Math.max(0, Number(url.searchParams.get('offset')) || 0);
      const limit = Math.min(60, Math.max(1, Number(url.searchParams.get('limit')) || 30));

      let list;
      let topScore = 0;
      if (q) {
        // Xatolarga chidamli qidiruv — eng mos natija birinchi (saralash tab'i e'tiborga olinmaydi)
        const byCode = new Map(indexed.map((item) => [item.movie.code, item]));
        const found = search.search(q, { limit: 500 });
        topScore = found[0] ? found[0].score : 0;
        list = found.map((r) => byCode.get(r.movie.code)).filter(Boolean);
      } else {
        list = [...indexed].sort(sorters[sort]);
      }
      if (genre) list = list.filter((item) => item.genres.includes(genre));

      return sendJson(res, 200, {
        hasMore: offset + limit < list.length,
        ...(viewerIsAdmin ? { total: list.length } : {}),
        topScore, // Mini App: past bo'lsa — AI qidiruvni avtomatik ishga tushiradi
        items: list.slice(offset, offset + limit).map((item) => toListItem(item.movie))
      });
    }

    // Gemini AI qidiruv
    if (req.method === 'GET' && parts[1] === 'ai-search') {
      const q = String(url.searchParams.get('q') || '').trim().slice(0, 200);
      if (!q) return sendJson(res, 400, { error: 'So‘rov bo‘sh' });
      const user = authUser(req);
      const userKey = user ? `u${user.id}` : `ip${req.socket.remoteAddress}`;
      const result = await aiSearch.aiSearch(q, { userKey, limit: 24 });
      return sendJson(res, 200, {
        ai: result.ai,
        aiEnabled: aiSearch.enabled,
        note: result.note || '',
        aiError: result.aiError || '',
        ...(viewerIsAdmin ? { total: result.movies.length } : {}),
        items: result.movies.map(toListItem)
      });
    }

    if (req.method === 'GET' && parts[1] === 'random') {
      const movie = movies[Math.floor(Math.random() * movies.length)];
      return sendJson(res, 200, toDetail(movie));
    }

    if (req.method === 'GET' && parts[1] === 'play' && parts[2]) {
      const movie = findByCode(decodeURIComponent(parts[2]));
      if (!movie) return sendJson(res, 404, { error: 'Kino topilmadi' });
      const found = await resolveMovie(movie, url.searchParams.get('q') || '');
      if (!found) return sendJson(res, 404, { error: 'Bu kinoning video manbasi hozir ishlamayapti' });
      return sendJson(res, 200, {
        kind: found.kind,
        quality: found.quality || '', // haqiqatda berilgan sifat (so'ralgani ishlamasa — yaqini)
        qualities: found.qualities || [], // tanlash mumkin bo'lganlar
        // manba havolasi berilmaydi — video faqat server orqali (shifrlangan, vaqtinchalik havola)
        src: proxyUrl(found.url, found.referer),
        // VIDEO_DIRECT=1: trafikni tejash uchun to'g'ridan-to'g'ri ham (bunda manba havolasi ko'rinadi)
        ...(process.env.VIDEO_DIRECT === '1' ? { direct: found.url } : {})
      });
    }

    if (req.method === 'GET' && parts[1] === 'movies' && parts[2]) {
      const movie = findByCode(decodeURIComponent(parts[2]));
      if (!movie) return sendJson(res, 404, { error: 'Kino topilmadi' });
      return sendJson(res, 200, toDetail(movie));
    }

    // Quyidagilar faqat Telegram ichidan (imzolangan initData bilan) ishlaydi
    const user = authUser(req);
    if (!user) return sendJson(res, 401, { error: 'Telegram orqali oching' });
    const userId = String(user.id);

    if (await admin.handle(req, res, parts, user, sendJson)) return;

    if (req.method === 'GET' && parts[1] === 'favorites') {
      const codes = (await storage.getFavorites(userId)).filter((code) => findByCode(code));
      return sendJson(res, 200, {
        codes,
        items: codes.map(findByCode).filter(Boolean).map(toListItem)
      });
    }

    if (req.method === 'POST' && parts[1] === 'favorites' && parts[2]) {
      const movie = findByCode(decodeURIComponent(parts[2]));
      if (!movie) return sendJson(res, 404, { error: 'Kino topilmadi' });
      const favorite = await storage.toggleFavorite(userId, movie.code);
      return sendJson(res, 200, { favorite });
    }

    if (req.method === 'POST' && parts[1] === 'send' && parts[2]) {
      const movie = findByCode(decodeURIComponent(parts[2]));
      if (!movie) return sendJson(res, 404, { error: 'Kino topilmadi' });
      try {
        await sendMovieTo(telegram, user.id, movie);
        return sendJson(res, 200, { ok: true });
      } catch (error) {
        console.error('Mini app: yuborishda xato', error.message);
        return sendJson(res, 502, { error: 'Yuborib bo‘lmadi. Avval botga /start bosing.' });
      }
    }

    return sendJson(res, 404, { error: 'Not found' });
  }

  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://localhost');
    if (webhook && req.method === 'POST' && url.pathname === webhook.path) {
      Promise.resolve(webhook.handler(req, res)).catch((error) => {
        console.error('Webhook xatosi:', error.message);
        if (!res.headersSent) res.writeHead(500);
        res.end();
      });
      return;
    }
    if (extraRoute && extraRoute(req, res, url)) return;
    if (url.pathname.startsWith('/api/')) {
      handleApi(req, res, url).catch((error) => {
        console.error('API xatosi:', error);
        sendJson(res, 500, { error: 'Server xatosi' });
      });
      return;
    }
    // Bazada saqlangan posterlar
    if (url.pathname.startsWith('/posters/') && req.method === 'GET') {
      const id = url.pathname.slice('/posters/'.length);
      Promise.resolve(storage.getPoster ? storage.getPoster(id) : null).then((poster) => {
        if (!poster) {
          res.writeHead(404);
          return res.end();
        }
        res.writeHead(200, {
          'Content-Type': poster.type,
          'Content-Length': poster.data.length,
          'Cache-Control': 'public, max-age=31536000, immutable'
        });
        res.end(poster.data);
      }).catch(() => {
        res.writeHead(500);
        res.end();
      });
      return;
    }
    if (url.pathname.startsWith('/img/') && (req.method === 'GET' || req.method === 'HEAD')) {
      handleImage(req, res, decodeURIComponent(url.pathname.slice('/img/'.length))).catch(() => {
        if (!res.headersSent) res.writeHead(404);
        res.end();
      });
      return;
    }
    if (url.pathname.startsWith('/v/') && (req.method === 'GET' || req.method === 'HEAD')) {
      handleProxy(req, res, url.pathname.slice('/v/'.length)).catch((error) => {
        console.error('Proxy xatosi:', error.message);
        if (!res.headersSent) res.writeHead(502);
        res.end();
      });
      return;
    }
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      res.writeHead(405);
      return res.end();
    }
    serveStatic(req, res, url.pathname, url.search);
  });

  server.listen(port, () => {
    console.log(`Mini app server: http://localhost:${port}`);
  });
  return {
    close: (callback) => server.close(callback),
    reindex,
    admin,
    httpServer: server
  };
}

// Test/lokal uchun: sevimlilarni faqat xotirada saqlaydigan ombor
function memoryStorage() {
  const favorites = new Map();
  const posters = new Map();
  return {
    async savePoster(buffer, type = 'image/jpeg') {
      const ext = /png/.test(type) ? 'png' : /webp/.test(type) ? 'webp' : 'jpg';
      const id = `${crypto.randomBytes(8).toString('hex')}.${ext}`;
      posters.set(id, { type, data: buffer });
      return `/posters/${id}`;
    },
    async getPoster(id) { return posters.get(id) || null; },
    async getFavorites(userId) { return [...(favorites.get(String(userId)) || [])]; },
    async toggleFavorite(userId, code) {
      const list = favorites.get(String(userId)) || [];
      const index = list.indexOf(code);
      if (index >= 0) list.splice(index, 1); else list.push(code);
      favorites.set(String(userId), list);
      return index < 0;
    }
  };
}

module.exports = { startServer, verifyInitData, candidateUrls, publicText };
