// Ma'lumotlar ombori: MongoDB (MONGODB_URI bo'lsa) yoki JSON fayllar (zaxira/lokal rejim).
// Ikkala rejim bir xil interfeysga ega:
//   init(), loadMovies(), insertMovie(movie), deleteMovie(code), updateMovie(code, fields),
//   savePoster(buffer, type), getPoster(id),
//   getFavorites(userId), toggleFavorite(userId, code), saveUser(user), stats(), close()
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const POSTER_EXT = { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp' };
const EXT_TYPE = { jpg: 'image/jpeg', png: 'image/png', webp: 'image/webp' };
const newPosterId = (type) => `${Date.now().toString(36)}${crypto.randomBytes(6).toString('hex')}.${POSTER_EXT[type] || 'jpg'}`;
const UPLOADS_DIR = path.join(__dirname, 'uploads');

const MOVIES_JSON = path.join(__dirname, 'movies.json');
const FAVORITES_JSON = path.join(__dirname, 'favorites.json');
// Bot sozlamalari (masalan, admin panelda qo'shilgan Gemini kalitlari) — .gitignore'da, maxfiy
const SETTINGS_JSON = path.join(__dirname, 'settings.json');
// Kalit-qiymat ombori (AI xotirasi, AI qidiruv keshi) — lokal rejimda; .gitignore'da
const KV_JSON = path.join(__dirname, 'kv.json');
const kvId = (ns, id) => `${ns}:${id}`;

function normalizeMovie(movie) {
  const { _id, _localIndex, ...rest } = movie;
  return { ...rest, code: String(rest.code || '').trim().toUpperCase() };
}

function readJson(file, fallback) {
  if (!fs.existsSync(file)) return fallback;
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

// ---------------- MongoDB ----------------
function createMongoStorage({ uri, dbName }) {
  // Drayver faqat MongoDB rejimida kerak
  const { MongoClient } = require('mongodb');
  const client = new MongoClient(uri, {
    serverSelectionTimeoutMS: 15000,
    appName: 'kinobot'
  });
  let db;
  let moviesCol;
  let favoritesCol;
  let usersCol;
  let postersCol;
  let settingsCol;
  let kvCol;

  async function init() {
    await client.connect();
    db = client.db(dbName);
    moviesCol = db.collection('movies');
    favoritesCol = db.collection('favorites');
    usersCol = db.collection('users');
    postersCol = db.collection('posters');
    settingsCol = db.collection('settings');
    kvCol = db.collection('kv');

    await Promise.all([
      moviesCol.createIndex({ code: 1 }, { unique: true }),
      moviesCol.createIndex({ createdTime: -1 }),
      favoritesCol.createIndex({ userId: 1, code: 1 }, { unique: true }),
      favoritesCol.createIndex({ userId: 1, createdAt: 1 }),
      usersCol.createIndex({ userId: 1 }, { unique: true }),
      kvCol.createIndex({ expiresAt: 1 }, { expireAfterSeconds: 0 }) // muddati o'tganlar o'zi o'chadi
    ]);

    await importFromJsonIfEmpty();
    console.log(`MongoDB ulandi: ${dbName}`);
  }

  // Birinchi ishga tushishda: movies.json va favorites.json ni bazaga ko'chirish
  async function importFromJsonIfEmpty() {
    if ((await moviesCol.estimatedDocumentCount()) === 0) {
      const movies = readJson(MOVIES_JSON, []);
      if (movies.length) {
        console.log(`movies.json → MongoDB: ${movies.length} ta kino ko‘chirilmoqda...`);
        const seen = new Set();
        const docs = [];
        for (const movie of movies.map(normalizeMovie)) {
          if (!movie.code || seen.has(movie.code)) continue; // takror kodlar unique indeksni buzmasin
          seen.add(movie.code);
          docs.push(movie);
        }
        for (let i = 0; i < docs.length; i += 1000) {
          try {
            await moviesCol.insertMany(docs.slice(i, i + 1000), { ordered: false });
          } catch (error) {
            if (error.code !== 11000) throw error; // takroriy kalit — boshqa nusxa allaqachon yozgan
          }
        }
        console.log(`Ko‘chirildi: ${await moviesCol.countDocuments()} ta kino`);
      }
    }

    if ((await favoritesCol.estimatedDocumentCount()) === 0) {
      const favorites = readJson(FAVORITES_JSON, {});
      const docs = [];
      const base = Date.now();
      for (const [userId, codes] of Object.entries(favorites)) {
        (Array.isArray(codes) ? codes : []).forEach((code, i) => {
          docs.push({ userId: String(userId), code: String(code).toUpperCase(), createdAt: new Date(base + i) });
        });
      }
      if (docs.length) {
        try {
          await favoritesCol.insertMany(docs, { ordered: false });
        } catch (error) {
          if (error.code !== 11000) throw error;
        }
        console.log(`favorites.json → MongoDB: ${docs.length} ta sevimli`);
      }
    }
  }

  return {
    kind: 'mongodb',
    async getSetting(key) {
      const doc = await settingsCol.findOne({ _id: String(key) });
      return doc ? doc.value : undefined;
    },
    async setSetting(key, value) {
      await settingsCol.updateOne({ _id: String(key) }, { $set: { value, updatedAt: new Date() } }, { upsert: true });
    },
    // ttlMs — ixtiyoriy: shuncha vaqtdan keyin o'chadi; value === null — o'chirish
    async kvGet(ns, id) {
      const doc = await kvCol.findOne({ _id: kvId(ns, id) });
      if (!doc || (doc.expiresAt && doc.expiresAt < new Date())) return undefined;
      return doc.value;
    },
    async kvSet(ns, id, value, ttlMs = 0) {
      if (value === null) return void (await kvCol.deleteOne({ _id: kvId(ns, id) }));
      const $set = { value, updatedAt: new Date(), ...(ttlMs ? { expiresAt: new Date(Date.now() + ttlMs) } : {}) };
      await kvCol.updateOne({ _id: kvId(ns, id) }, { $set, ...(ttlMs ? {} : { $unset: { expiresAt: '' } }) }, { upsert: true });
    },
    init,
    async loadMovies() {
      return (await moviesCol.find({}, { projection: { _id: 0 } }).toArray()).map(normalizeMovie);
    },
    async insertMovie(movie) {
      await moviesCol.insertOne(normalizeMovie(movie));
    },
    async deleteMovie(code) {
      const upper = String(code).toUpperCase();
      await moviesCol.deleteOne({ code: upper });
      await favoritesCol.deleteMany({ code: upper });
    },
    async updateMovie(code, fields) {
      await moviesCol.updateOne({ code: String(code).toUpperCase() }, { $set: fields });
    },
    // Ko'p kinoni bitta so'rovda yangilash: [{ code, fields }]
    async updateMovies(updates) {
      if (!updates.length) return;
      await moviesCol.bulkWrite(updates.map(({ code, fields }) => ({
        updateOne: { filter: { code: String(code).toUpperCase() }, update: { $set: fields } }
      })), { ordered: false });
    },
    // Posterlar bazada saqlanadi — hosting diski tozalansa ham yo'qolmaydi
    async savePoster(buffer, type) {
      const id = newPosterId(type);
      await postersCol.insertOne({ _id: id, type, data: buffer, size: buffer.length, createdAt: new Date() });
      return `/posters/${id}`;
    },
    async getPoster(id) {
      const doc = await postersCol.findOne({ _id: String(id) });
      return doc ? { type: doc.type, data: Buffer.from(doc.data.buffer || doc.data) } : null;
    },
    async getFavorites(userId) {
      const docs = await favoritesCol.find({ userId: String(userId) }).sort({ createdAt: 1 }).toArray();
      return docs.map((d) => d.code);
    },
    async toggleFavorite(userId, code) {
      const filter = { userId: String(userId), code: String(code).toUpperCase() };
      const removed = await favoritesCol.deleteOne(filter);
      if (removed.deletedCount) return false;
      try {
        await favoritesCol.insertOne({ ...filter, createdAt: new Date() });
      } catch (error) {
        if (error.code !== 11000) throw error; // parallel bosilgan — baribir sevimlida
      }
      return true;
    },
    async saveUser(user) {
      if (!user || !user.id) return;
      const now = new Date();
      await usersCol.updateOne(
        { userId: String(user.id) },
        {
          $set: { firstName: user.first_name || '', username: user.username || '', lastSeen: now },
          $setOnInsert: { userId: String(user.id), createdAt: now }
        },
        { upsert: true }
      );
    },
    async stats() {
      const [movies, users, favorites] = await Promise.all([
        moviesCol.estimatedDocumentCount(),
        usersCol.estimatedDocumentCount(),
        favoritesCol.estimatedDocumentCount()
      ]);
      return { movies, users, favorites };
    },
    async close() {
      await client.close();
    }
  };
}

// ---------------- JSON fayllar (MongoDB'siz) ----------------
function createJsonStorage() {
  let movies = [];
  let favorites = {};
  let settings = {};
  let kv = {};
  const users = new Map();
  let queue = Promise.resolve();

  // Atomik yozish: vaqtinchalik fayl → almashtirish; yozuvlar navbat bilan
  function writeAtomic(file, data, crlf = false) {
    queue = queue.catch(() => {}).then(async () => {
      let json = JSON.stringify(data, null, 2);
      if (crlf) json = json.replace(/\n/g, '\r\n');
      await fs.promises.writeFile(`${file}.tmp`, json);
      await fs.promises.rename(`${file}.tmp`, file);
    });
    return queue;
  }

  return {
    kind: 'json',
    async init() {
      movies = readJson(MOVIES_JSON, []).map(normalizeMovie);
      favorites = readJson(FAVORITES_JSON, {});
      settings = readJson(SETTINGS_JSON, {});
      kv = readJson(KV_JSON, {});
    },
    async kvGet(ns, id) {
      const doc = kv[kvId(ns, id)];
      if (!doc || (doc.expiresAt && doc.expiresAt < Date.now())) return undefined;
      return doc.value;
    },
    async kvSet(ns, id, value, ttlMs = 0) {
      if (value === null) delete kv[kvId(ns, id)];
      else kv[kvId(ns, id)] = { value, ...(ttlMs ? { expiresAt: Date.now() + ttlMs } : {}) };
      await writeAtomic(KV_JSON, kv);
    },
    async getSetting(key) {
      return settings[String(key)];
    },
    async setSetting(key, value) {
      settings[String(key)] = value;
      await writeAtomic(SETTINGS_JSON, settings);
    },
    async loadMovies() {
      return movies.map((m) => ({ ...m }));
    },
    async insertMovie(movie) {
      movies.push(normalizeMovie(movie));
      await writeAtomic(MOVIES_JSON, movies, true);
    },
    async deleteMovie(code) {
      const upper = String(code).toUpperCase();
      movies = movies.filter((m) => m.code !== upper);
      await writeAtomic(MOVIES_JSON, movies, true);
    },
    async updateMovie(code, fields) {
      return this.updateMovies([{ code, fields }]);
    },
    async updateMovies(updates) {
      const byCode = new Map(movies.map((m) => [m.code, m]));
      for (const { code, fields } of updates) {
        const movie = byCode.get(String(code).toUpperCase());
        if (movie) Object.assign(movie, fields);
      }
      await writeAtomic(MOVIES_JSON, movies, true);
    },
    async savePoster(buffer, type) {
      const id = newPosterId(type);
      await fs.promises.mkdir(UPLOADS_DIR, { recursive: true });
      await fs.promises.writeFile(path.join(UPLOADS_DIR, id), buffer);
      return `/posters/${id}`;
    },
    async getPoster(id) {
      if (!/^[\w.-]+$/.test(String(id))) return null;
      try {
        const data = await fs.promises.readFile(path.join(UPLOADS_DIR, id));
        return { type: EXT_TYPE[String(id).split('.').pop()] || 'image/jpeg', data };
      } catch {
        return null;
      }
    },
    async getFavorites(userId) {
      return [...(favorites[String(userId)] || [])];
    },
    async toggleFavorite(userId, code) {
      const key = String(userId);
      const upper = String(code).toUpperCase();
      const list = (favorites[key] = favorites[key] || []);
      const index = list.indexOf(upper);
      if (index >= 0) list.splice(index, 1);
      else list.push(upper);
      await writeAtomic(FAVORITES_JSON, favorites);
      return index < 0;
    },
    async saveUser(user) {
      if (user && user.id) users.set(String(user.id), true);
    },
    async stats() {
      return { movies: movies.length, users: users.size, favorites: Object.values(favorites).reduce((n, l) => n + l.length, 0) };
    },
    async close() {
      await queue.catch(() => {});
    }
  };
}

function createStorage() {
  const uri = String(process.env.MONGODB_URI || '').trim();
  if (uri) {
    return createMongoStorage({ uri, dbName: String(process.env.MONGODB_DB || '').trim() || 'kinobot' });
  }
  console.warn('MONGODB_URI yo‘q — ma’lumotlar JSON fayllarda saqlanadi (movies.json, favorites.json).');
  return createJsonStorage();
}

module.exports = { createStorage, createMongoStorage, createJsonStorage, normalizeMovie };
