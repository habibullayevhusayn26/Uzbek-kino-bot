// Admin panel API: yangi kino qo'shish, o'chirish, poster yuklash, videoni tekshirish
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const UPLOADS_DIR = path.join(__dirname, 'uploads');
const QUALITIES = ['360P', '480P', '720P', '1080P', '2160P', 'HD'];
const IMAGE_TYPES = { 'image/jpeg': '.jpg', 'image/png': '.png', 'image/webp': '.webp' };
const MAX_JSON = 8 * 1024 * 1024; // poster base64 bilan birga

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

function createAdmin({ movies, adminIds, saveMovies, reindex, findByCode, probe, forgetResolved, toDetail }) {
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
    if (poster && !isHttpUrl(poster) && !poster.startsWith('/uploads/')) errors.push('Poster havolasi noto‘g‘ri');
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

  async function savePoster(dataUrl) {
    const match = /^data:(image\/(?:jpeg|png|webp));base64,([A-Za-z0-9+/=]+)$/.exec(String(dataUrl || ''));
    if (!match) throw Object.assign(new Error('Faqat JPG, PNG yoki WEBP rasm'), { status: 400 });
    const buffer = Buffer.from(match[2], 'base64');
    if (buffer.length > 5 * 1024 * 1024) throw Object.assign(new Error('Rasm 5 MB dan oshmasin'), { status: 413 });
    await fs.promises.mkdir(UPLOADS_DIR, { recursive: true });
    const name = `${Date.now()}-${crypto.randomBytes(6).toString('hex')}${IMAGE_TYPES[match[1]]}`;
    await fs.promises.writeFile(path.join(UPLOADS_DIR, name), buffer);
    return `/uploads/${name}`;
  }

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
      // Video havolasi ishlashini tekshirish
      if (req.method === 'POST' && parts[2] === 'check') {
        const { url } = await readJson(req, 64 * 1024);
        if (!isHttpUrl(String(url || '').trim())) {
          sendJson(res, 400, { error: 'Havola noto‘g‘ri' });
          return true;
        }
        const found = await probe(String(url).trim(), '');
        sendJson(res, 200, found ? { ok: true, kind: found.kind } : { ok: false });
        return true;
      }

      if (req.method === 'POST' && parts[2] === 'upload') {
        const { data } = await readJson(req);
        sendJson(res, 200, { url: await savePoster(data) });
        return true;
      }

      // Yangi kino qo'shish
      if (req.method === 'POST' && parts[2] === 'movies' && !parts[3]) {
        const body = await readJson(req);
        const { errors, data } = validate(body);
        if (errors.length) {
          sendJson(res, 400, { error: errors.join('\n') });
          return true;
        }
        if (!body.force) {
          const found = await probe(data.videoUrl, '');
          if (!found) {
            sendJson(res, 422, { error: 'Video havolasi ochilmadi', needConfirm: true });
            return true;
          }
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
          addedBy: user.id
        };
        movies.push(movie);
        reindex();
        await saveMovies();
        console.log(`Admin ${user.id} kino qo‘shdi: ${movie.title} (${movie.code})`);
        sendJson(res, 201, toDetail(movie));
        return true;
      }

      // Kinoni o'chirish
      if (req.method === 'DELETE' && parts[2] === 'movies' && parts[3]) {
        const movie = findByCode(decodeURIComponent(parts[3]));
        const index = movie ? movies.indexOf(movie) : -1;
        if (index < 0) {
          sendJson(res, 404, { error: 'Kino topilmadi' });
          return true;
        }
        movies.splice(index, 1);
        forgetResolved(movie.code);
        reindex();
        await saveMovies();
        console.log(`Admin ${user.id} kinoni o‘chirdi: ${movie.title} (${movie.code})`);
        sendJson(res, 200, { ok: true });
        return true;
      }
    } catch (error) {
      sendJson(res, error.status || 500, { error: error.status ? error.message : 'Server xatosi' });
      if (!error.status) console.error('Admin API xatosi:', error);
      return true;
    }

    sendJson(res, 404, { error: 'Not found' });
    return true;
  }

  return { handle, isAdmin };
}

module.exports = { createAdmin, UPLOADS_DIR, QUALITIES };
