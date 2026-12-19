// Admin amallari: kino qo'shish, o'chirish, poster saqlash, videoni tekshirish.
// Bu funksiyalar ham Mini App API (handle), ham botdagi admin panel tomonidan ishlatiladi.
const crypto = require('crypto');

const QUALITIES = ['360P', '480P', '720P', '1080P', '2160P', 'HD'];
const IMAGE_TYPES = ['image/jpeg', 'image/png', 'image/webp'];
const MAX_JSON = 8 * 1024 * 1024; // poster base64 bilan birga
const MAX_POSTER = 5 * 1024 * 1024;

function readJson(req, limit = MAX_JSON) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > limit) {
        reject(Object.assign(new Error('Fayl juda katta'), { status: 413 }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'));
      } catch {
        reject(Object.assign(new Error('Noto‘g‘ri so‘rov'), { status: 400 }));
      }
    });
    req.on('error', reject);
  });
}

const clean = (value, max) => String(value ?? '').replace(/\s+/g, ' ').trim().slice(0, max);
const isHttpUrl = (value) => /^https?:\/\/[^\s]+$/i.test(value);
const isLocalPoster = (value) => /^\/(posters|uploads)\/[\w.-]+$/.test(value);
const userError = (message, status = 400, extra = {}) => Object.assign(new Error(message), { status, ...extra });

function createAdmin({ adminIds, movieStore, reindex, findByCode, probe, forgetResolved, toDetail, storage, onMovieAdded }) {
  const isAdmin = (user) => Boolean(user && adminIds.has(String(user.id)));

  function newCode() {
    for (;;) {
      const hex = crypto.randomBytes(12).toString('hex');
      const code = hex.slice(0, 10).toUpperCase();
      if (!findByCode(code)) return { id: `admin-${hex}`, code };
    }
  }

  function validate(body) {
    const errors = [];
    const title = clean(body.title, 200);
    const videoUrl = clean(body.videoUrl, 2000);
    const poster = clean(body.poster, 2000);
    const year = body.year === '' || body.year == null ? null : Number(body.year);
    const rating = body.rating === '' || body.rating == null ? null : Number(body.rating);
    const quality = clean(body.quality, 10).toUpperCase();
    const genre = (Array.isArray(body.genres) ? body.genres : String(body.genre || '').split(','))
      .map((g) => clean(g, 40))
      .filter(Boolean)
      .filter((g, i, all) => all.findIndex((x) => x.toLowerCase() === g.toLowerCase()) === i)
      .slice(0, 6)
      .join(', ');

    if (!title) errors.push('Kino nomini kiriting');
    if (!isHttpUrl(videoUrl)) errors.push('Video havolasi http(s):// bilan boshlanishi kerak');
    if (poster && !isHttpUrl(poster) && !isLocalPoster(poster)) errors.push('Poster havolasi noto‘g‘ri');
    if (year !== null && (!Number.isInteger(year) || year < 1900 || year > 2100)) errors.push('Yil 1900–2100 oralig‘ida bo‘lsin');
    if (rating !== null && (!Number.isFinite(rating) || rating < 0 || rating > 10)) errors.push('Reyting 0–10 oralig‘ida bo‘lsin');
    if (quality && !QUALITIES.includes(quality)) errors.push('Sifat noto‘g‘ri');

    return {
      errors,
      data: {
        title,
        videoUrl,
        poster,
        year,
        rating: rating === null ? null : Math.round(rating * 10) / 10,
        quality,
        genre,
        description: String(body.description ?? '').trim().slice(0, 4000)
      }
    };
  }

  /** Video havolasi ishlaydimi: { ok, kind } */
  async function checkVideo(url) {
    const value = String(url || '').trim();
    if (!isHttpUrl(value)) throw userError('Havola noto‘g‘ri');
    const found = await probe(value, '');
    return found ? { ok: true, kind: found.kind } : { ok: false };
  }

  /** Poster rasmini bazaga saqlash; manzil qaytaradi (/posters/...) */
  async function savePosterBuffer(buffer, type) {
    if (!IMAGE_TYPES.includes(type)) throw userError('Faqat JPG, PNG yoki WEBP rasm');
    if (!buffer || !buffer.length) throw userError('Rasm bo‘sh');
    if (buffer.length > MAX_POSTER) throw userError('Rasm 5 MB dan oshmasin', 413);
    return storage.savePoster(buffer, type);
  }

  async function savePosterDataUrl(dataUrl) {
    const match = /^data:(image\/(?:jpeg|png|webp));base64,([A-Za-z0-9+/=]+)$/.exec(String(dataUrl || ''));
    if (!match) throw userError('Faqat JPG, PNG yoki WEBP rasm');
    return savePosterBuffer(Buffer.from(match[2], 'base64'), match[1]);
  }

  /**
   * Yangi kino. force=false bo'lsa video havolasi oldin tekshiriladi.
   * Xato: err.status (400 — validatsiya, 422 + needConfirm — video ochilmadi)
   */
  async function createMovie(body, userId, { force = false } = {}) {
    const { errors, data } = validate(body);
    if (errors.length) throw userError(errors.join('\n'));
    if (!force && !(await probe(data.videoUrl, ''))) {
      throw userError('Video havolasi ochilmadi', 422, { needConfirm: true });
    }

    const { id, code } = newCode();
    const now = new Date().toISOString();
    const movie = {
      id,
      code,
      fileId: id,
      driveFileId: '',
      fileName: '',
      sourceType: 'admin',
      title: data.title,
      description: data.description,
      year: data.year,
      genre: data.genre,
      rating: data.rating,
      quality: data.quality,
      hasCustomMetadata: true,
      isTop: false,
      isPremium: false,
      posterImage: data.poster,
      headerImage: '',
      showInHeader: false,
      poster: data.poster,
      heroPoster: '',
      heroFeatured: false,
      thumbnail: data.poster,
      headerCrop: null,
      likes: 0,
      dislikes: 0,
      streamUrl: data.videoUrl,
      videoUrl: data.videoUrl,
      cdnUrl: data.videoUrl,
      altUrls: [],
      needsReferer: false,
      sourceUrl: '',
      webViewLink: '',
      mimeType: /\.m3u8(\?|$)/i.test(data.videoUrl) ? 'application/vnd.apple.mpegurl' : 'video/mp4',
      size: 0,
      createdTime: now,
      modifiedTime: now,
      addedBy: userId
    };
    await movieStore.add(movie); // avval bazaga yoziladi, xato bo'lsa xotira o'zgarmaydi
    reindex();
    console.log(`Admin ${userId} kino qo‘shdi: ${movie.title} (${movie.code})`);
    if (onMovieAdded) onMovieAdded(movie); // masalan: muqobil nomlarni AI bilan yaratish
    return movie;
  }

  async function deleteMovie(code, userId) {
    const movie = findByCode(code);
    if (!movie) throw userError('Kino topilmadi', 404);
    await movieStore.remove(movie);
    forgetResolved(movie.code);
    reindex();
    console.log(`Admin ${userId} kinoni o‘chirdi: ${movie.title} (${movie.code})`);
    return movie;
  }

  // ---------- Mini App HTTP API ----------
  // true qaytarsa — so'rov shu yerda javob berildi
  async function handle(req, res, parts, user, sendJson) {
    if (parts[1] !== 'admin') return false;

    if (req.method === 'GET' && parts[2] === 'me') {
      sendJson(res, 200, { admin: isAdmin(user) });
      return true;
    }
    if (!isAdmin(user)) {
      sendJson(res, 403, { error: 'Siz admin emassiz' });
      return true;
    }

    try {
      if (req.method === 'POST' && parts[2] === 'check') {
        const { url } = await readJson(req, 64 * 1024);
        sendJson(res, 200, await checkVideo(url));
        return true;
      }

      if (req.method === 'POST' && parts[2] === 'upload') {
        const { data } = await readJson(req);
        sendJson(res, 200, { url: await savePosterDataUrl(data) });
        return true;
      }

      if (req.method === 'POST' && parts[2] === 'movies' && !parts[3]) {
        const body = await readJson(req);
        const movie = await createMovie(body, user.id, { force: Boolean(body.force) });
        sendJson(res, 201, toDetail(movie));
        return true;
      }

      if (req.method === 'DELETE' && parts[2] === 'movies' && parts[3]) {
        await deleteMovie(decodeURIComponent(parts[3]), user.id);
        sendJson(res, 200, { ok: true });
        return true;
      }
    } catch (error) {
      if (!error.status) console.error('Admin API xatosi:', error);
      sendJson(res, error.status || 500, {
        error: error.status ? error.message : 'Server xatosi',
        ...(error.needConfirm ? { needConfirm: true } : {})
      });
      return true;
    }

    sendJson(res, 404, { error: 'Not found' });
    return true;
  }

  return { handle, isAdmin, createMovie, deleteMovie, checkVideo, savePosterBuffer, QUALITIES };
}

module.exports = { createAdmin, QUALITIES };
