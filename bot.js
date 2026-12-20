require('dotenv').config();

const { Telegraf, Markup } = require('telegraf');
const { createStorage } = require('./storage');
const { startServer, candidateUrls, publicText } = require('./server');
const { createSearch } = require('./search');
const { createGemini } = require('./gemini');
const { createAiSearch } = require('./ai-search');
const { createAliasWorker } = require('./aliases');
const { registerAdminPanel } = require('./bot-admin');
const { QUALITIES } = require('./admin');
const { installButtonColors } = require('./button-style');
const { installPremiumEmoji, restoreLabel, registerLabels } = require('./premium-emoji');
const { syncBotProfile, OWNER } = require('./bot-profile');
const { registerAiChat, BTN_OPEN: AI_BUTTON } = require('./ai-chat');
const { createImageGen } = require('./image-gen');

const token = process.env.BOT_TOKEN;
if (!token) {
  console.error('BOT_TOKEN topilmadi. .env.example dan .env yarating.');
  process.exit(1);
}

// Serverning ochiq manzili: WEBHOOK_URL yoki Render avtomatik beradigan RENDER_EXTERNAL_URL
const PUBLIC_URL = String(process.env.WEBHOOK_URL || process.env.RENDER_EXTERNAL_URL || '').trim().replace(/\/+$/, '');
// Rejim: webhook (serverda — 409 Conflict bo'lmaydi) yoki polling (kompyuterda)
const BOT_MODE = String(process.env.BOT_MODE || (PUBLIC_URL ? 'webhook' : 'polling')).trim().toLowerCase();
const WEBHOOK_PATH = '/telegram/webhook';
// Telegram har bir so'rovda shu maxfiy kalitni yuboradi — begona so'rovlar rad etiladi
const WEBHOOK_SECRET = require('crypto').createHash('sha256').update(`webhook:${token}`).digest('hex').slice(0, 48);

// Mini App manzili (Telegram faqat https qabul qiladi). Render'da avtomatik olinadi.
const WEBAPP_URL = String(process.env.WEBAPP_URL || process.env.RENDER_EXTERNAL_URL || '').trim().replace(/\/+$/, '');
const PORT = Number(process.env.PORT) || 3000;
const webAppEnabled = WEBAPP_URL.startsWith('https://');
if (WEBAPP_URL && !webAppEnabled) {
  console.warn('WEBAPP_URL https:// bilan boshlanishi kerak. Mini App tugmasi o‘chirildi.');
}

// Ma'lumotlar ombori: MongoDB (MONGODB_URI) yoki JSON fayllar
const storage = createStorage();

// Kinolar xotirada ham saqlanadi (tez qidiruv uchun); manba — storage
const movies = [];
let codeIndex = new Map();
function reindexCodes() {
  codeIndex = new Map(movies.map((movie) => [movie.code, movie]));
}

// Adminlar: .env dagi ADMIN_IDS=123,456 (Telegram user ID)
const adminIds = new Set(
  String(process.env.ADMIN_IDS || '').split(/[,\s]+/).map((id) => id.trim()).filter((id) => /^\d+$/.test(id))
);
const isAdmin = (userId) => adminIds.has(String(userId));
if (!adminIds.size) console.warn('ADMIN_IDS bo‘sh — admin panel hech kimga ochilmaydi.');

function escapeHtml(value) {
  return String(value || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function normalizeText(value) {
  return String(value || '')
    .toLocaleLowerCase('uz')
    .replace(/[^a-z0-9а-яёўқғҳ'oʻ‘’ -]/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function mainKeyboard(userId) {
  const rows = [];
  if (webAppEnabled) rows.push([Markup.button.webApp('🎬 Mini App', WEBAPP_URL)]);
  const bottom = ['⭐ Sevimlilar'];
  if (isAdmin(userId)) bottom.push('🛠 Admin panel'); // botdagi admin menyu (u yerda Mini App admin ham bor)
  return Markup.keyboard([
    ...rows,
    ['🔎 Kino qidirish', '🎲 Tasodifiy kino'],
    ['🆕 Yangi kinolar', '🎭 Janrlar'],
    ...(gemini.enabled ? [[AI_BUTTON]] : []), // AI yordamchi — faqat botda
    bottom
  ]).resize();
}

// eski klaviaturalar server qayta ishga tushgandan keyin ham tanilsin
registerLabels(['🎬 Mini App', '⭐ Sevimlilar', '🛠 Admin panel', '🔎 Kino qidirish', '🎲 Tasodifiy kino', '🆕 Yangi kinolar', '🎭 Janrlar']);

function findByCode(code) {
  return codeIndex.get(String(code || '').trim().toUpperCase());
}

// Qidiruv: lokal (xatolarga chidamli) + Gemini AI (agar GEMINI_API_KEY bo'lsa)
const search = createSearch(movies);
// 10 tagacha kalit: GEMINI_API_KEY (vergul bilan bir nechta ham bo'ladi) va GEMINI_API_KEY_2 ... GEMINI_API_KEY_10.
// Biri limitga yetsa — keyingisi. Kalitlar har xil Google Cloud loyihalaridan bo'lishi kerak (limit loyihaga beriladi).
const GEMINI_KEYS = [...new Set([
  ...String(process.env.GEMINI_API_KEY || '').split(/[\s,;]+/),
  ...Array.from({ length: 10 }, (_, i) => process.env[`GEMINI_API_KEY_${i + 1}`] || '')
].map((k) => k.trim()).filter(Boolean))].slice(0, 10);
// Kalit bo'lmasa ham yaratiladi: admin paneldan («🔑 Gemini kalitlari») qo'shilgan zahoti AI yonadi
const gemini = createGemini({ apiKeys: GEMINI_KEYS, model: String(process.env.GEMINI_MODEL || '').trim() || undefined, onUsageChange: () => saveUsageSoon() });

// Kalitlarning kunlik hisobi bazaga saqlanadi (30 soniyada ko'pi bilan bir marta) — qayta ishga tushsa yo'qolmasin
let usageTimer = null;
function saveUsageSoon() {
  if (usageTimer) return;
  usageTimer = setTimeout(() => {
    usageTimer = null;
    storage.setSetting('geminiUsage', gemini.exportUsage()).catch((e) => console.warn('Gemini hisobi saqlanmadi:', e.message));
  }, Number(process.env.GEMINI_USAGE_SAVE_MS) || 30000);
  usageTimer.unref?.();
}

// Admin panelda qo'shilgan kalitlar bazada (settings.geminiKeys) saqlanadi — soni cheklanmagan
const KEYS_SETTING = 'geminiKeys';
let panelKeys = [];
const keyId = (key) => require('crypto').createHash('sha256').update(key).digest('hex').slice(0, 12);
function applyKeys() {
  gemini.setKeys([...GEMINI_KEYS, ...panelKeys]);
  if (gemini.enabled && aliasWorker) aliasWorker.start(); // birinchi kalit qo'shilsa — fon ishi ham boshlanadi
}
async function loadPanelKeys() {
  const stored = await storage.getSetting(KEYS_SETTING).catch((e) => { console.warn('Gemini kalitlari o‘qilmadi:', e.message); return []; });
  panelKeys = Array.isArray(stored) ? stored.filter((k) => typeof k === 'string' && k.trim()) : [];
  gemini.importUsage(await storage.getSetting('geminiUsage').catch(() => null));
  applyKeys();
  if (gemini.keyCount > 1) console.log(`Gemini: ${gemini.keyCount} ta API kalit ulandi.`);
  if (!gemini.enabled) console.warn('Gemini kaliti yo‘q — qidiruv AI’siz ishlaydi. Admin panel → «🔑 Gemini kalitlari» orqali qo‘shing.');
}
// Admin panel → «🧠 AI ko‘rsatmasi»: AI barcha foydalanuvchilarga shu ko'rsatma bo'yicha ishlaydi
const AI_PROMPT_SETTING = 'aiPrompt';
const AI_PROMPT_MAX = 3000;
let aiCustomPrompt = '';
const aiPrompt = {
  max: AI_PROMPT_MAX,
  get: () => aiCustomPrompt,
  async set(text) {
    const value = String(text || '').trim().slice(0, AI_PROMPT_MAX);
    await storage.setSetting(AI_PROMPT_SETTING, value);
    aiCustomPrompt = value;
    return value;
  }
};

// Admin panel → «🔊 AI ovozi»: oddiy rejim va sevgilim rejimi uchun Gemini TTS ovozi
const AI_VOICE_SETTING = 'aiVoices';
const VOICE_LISTS = {
  normal: ['Zephyr', 'Kore', 'Leda', 'Aoede', 'Callirrhoe', 'Autonoe', 'Despina', 'Erinome', 'Laomedeia', 'Achernar', 'Gacrux', 'Pulcherrima', 'Vindemiatrix', 'Sulafat'],
  role: ['Leda', 'Achernar', 'Vindemiatrix', 'Despina']
};
let aiVoices = {};
const aiVoice = {
  lists: VOICE_LISTS,
  get: (kind) => aiVoices[kind] || (kind === 'role' ? 'Leda' : String(process.env.GEMINI_TTS_VOICE || 'Kore')),
  async set(kind, voice) {
    if (!VOICE_LISTS[kind]?.includes(voice)) throw new Error('Noma’lum ovoz');
    const next = { ...aiVoices, [kind]: voice };
    await storage.setSetting(AI_VOICE_SETTING, next);
    aiVoices = next;
  },
  sample: (ctx, kind) => aiChat.voiceSample(ctx, kind) // namuna ovozli xabar
};

const aiKeys = {
  list() {
    const fromEnv = new Set(GEMINI_KEYS);
    return gemini.keyStatus().map((k) => ({ id: keyId(k.key), label: k.label, state: k.state, busy: k.busy || [], used: k.used || [], total: k.total || 0, active: k.active, source: fromEnv.has(k.key) ? 'env' : 'panel' }));
  },
  async add(raw) {
    const found = [...new Set(String(raw || '').split(/[\s,;]+/).map((k) => k.trim()).filter((k) => k.length >= 20 && k.length <= 200))];
    const results = [];
    for (const key of found) {
      if (GEMINI_KEYS.includes(key) || panelKeys.includes(key)) { results.push({ label: `…${key.slice(-4)}`, ok: false, message: 'bu kalit allaqachon bor' }); continue; }
      const check = await gemini.checkKey(key);
      if (check.ok) panelKeys.push(key);
      results.push({ label: `…${key.slice(-4)}`, ok: check.ok, message: check.ok ? '' : check.message });
    }
    if (results.some((r) => r.ok)) { await storage.setSetting(KEYS_SETTING, panelKeys); applyKeys(); }
    return results;
  },
  async remove(id) {
    const key = panelKeys.find((k) => keyId(k) === id);
    if (!key) return false;
    panelKeys = panelKeys.filter((k) => k !== key);
    await storage.setSetting(KEYS_SETTING, panelKeys);
    applyKeys();
    return true;
  }
};
// AI qidiruv tahlillari bazada 14 kun saqlanadi — bir xil so'rov uchun Gemini qayta chaqirilmaydi (limit tejaladi)
const queryId = (q) => require('crypto').createHash('sha1').update(q).digest('hex').slice(0, 20);
const aiSearch = createAiSearch({
  search, gemini, getGenres, findByCode,
  store: {
    get: (q) => storage.kvGet?.('aiq', queryId(q)),
    set: (q, value) => storage.kvSet?.('aiq', queryId(q), value, 14 * 86400000)
  }
});

function getGenres() {
  const genres = new Map();
  for (const movie of movies) {
    for (const value of String(movie.genre || '').split(',')) {
      const name = value.trim();
      if (name) genres.set(normalizeText(name), name);
    }
  }
  return [...genres.values()].sort((a, b) => a.localeCompare(b, 'uz'));
}

function movieCaption(movie) {
  const parts = [`🎬 <b>${escapeHtml(movie.title)}</b>`];
  if (movie.year) parts.push(`📅 ${escapeHtml(movie.year)}`);
  if (movie.genre) parts.push(`🎭 ${escapeHtml(movie.genre)}`);
  if (movie.quality) parts.push(`📺 ${escapeHtml(movie.quality)}`);
  if (movie.rating) parts.push(`⭐ ${escapeHtml(movie.rating)}`);
  if (movie.code) parts.push(`🔑 Kod: <code>${escapeHtml(movie.code)}</code>`);
  if (movie.description) {
    const clean = publicText(movie.description).replace(/\s+/g, ' '); // havola va sayt nomlarisiz
    const description = clean.slice(0, 350);
    if (description) parts.push(`\n${escapeHtml(description)}${clean.length > 350 ? '...' : ''}`);
  }
  return parts.join('\n');
}

function movieKeyboard(movie, { admin = false } = {}) {
  const url = candidateUrls(movie)[0];
  const rows = [];
  if (webAppEnabled) {
    rows.push([Markup.button.webApp('▶️ Mini App’da ko‘rish', `${WEBAPP_URL}/?code=${encodeURIComponent(movie.code)}`)]);
  }
  const buttons = [];
  if (url && admin) buttons.push(Markup.button.url('🔗 Havola', url)); // manba havolasi faqat adminlarga
  buttons.push(Markup.button.callback('⭐ Sevimli', `fav:${movie.code}`));
  rows.push(buttons);
  if (admin) {
    rows.push([
      Markup.button.callback('✏️ Tahrirlash', `adm:edit:${movie.code}`),
      Markup.button.callback('🗑 O‘chirish', `adm:delask:${movie.code}`)
    ]);
  }
  return Markup.inlineKeyboard(rows);
}

function movieResultKeyboard(movie) {
  return Markup.inlineKeyboard([
    [Markup.button.callback('📥 Kino haqida', `movie:${movie.code}`)]
  ]);
}

function paginate(items, page = 0, pageSize = 8) {
  const totalPages = Math.max(1, Math.ceil(items.length / pageSize));
  const safePage = Math.max(0, Math.min(page, totalPages - 1));
  return {
    items: items.slice(safePage * pageSize, (safePage + 1) * pageSize),
    page: safePage,
    totalPages,
    total: items.length
  };
}

function listKeyboard(items, page, prefix, totalPages) {
  const rows = items.map((movie) =>
    [Markup.button.callback(movie.title.slice(0, 60), `movie:${movie.code}`)]
  );
  return Markup.inlineKeyboard(rows);
}

// ctx bo'lmagan joydan ham (Mini App API) kino yuborish uchun
function sendMovieTo(telegram, chatId, movie) {
  aiChat.noteWatched?.(chatId, movie); // AI shaxsiy tavsiyalar uchun
  const url = candidateUrls(movie)[0];
  const keyboard = movieKeyboard(movie, { admin: isAdmin(chatId) }); // shaxsiy chatda chatId = foydalanuvchi ID
  const textOptions = { parse_mode: 'HTML', ...keyboard };
  if (url) {
    return telegram.sendVideo(chatId, url, {
      caption: movieCaption(movie),
      parse_mode: 'HTML',
      reply_markup: keyboard.reply_markup
    }).catch(() => telegram.sendMessage(chatId, movieCaption(movie), textOptions));
  }
  return telegram.sendMessage(chatId, movieCaption(movie), textOptions);
}

function sendMovie(ctx, movie) {
  if (!movie) return ctx.reply('Kino topilmadi.');
  return sendMovieTo(ctx.telegram, ctx.chat.id, movie);
}

// TELEGRAM_API_ROOT — ixtiyoriy (o'z Bot API serveri yoki test uchun)
const bot = new Telegraf(token, process.env.TELEGRAM_API_ROOT ? { telegram: { apiRoot: process.env.TELEGRAM_API_ROOT } } : {});
// premium emoji AVVAL o'rnatiladi: tashqi qatlam (rang) emoji bo'yicha rang qo'yadi, keyin emoji ikonkaga aylanadi
installPremiumEmoji(bot.telegram);
installButtonColors(bot.telegram); // barcha tugmalar rangli (Bot API 9.4 style)
bot.use((ctx, next) => { // har update uchun yangi Telegram obyekti
  installPremiumEmoji(ctx.telegram);
  installButtonColors(ctx.telegram);
  // Guest mode (Bot API 10.0): bot a'zo bo'lmagan guruhda @zikr qilindi — AI bitta javob beradi
  if (ctx.update?.guest_message) {
    return aiChat.handleGuest(ctx.telegram, ctx.update.guest_message).catch((error) => console.warn('Guest javob xatosi:', error.message));
  }
  // premium ikonkali tugma bosilganda emojisiz matn keladi — asl matnni tiklaymiz ("🎲 Tasodifiy kino")
  const msg = ctx.update?.message;
  if (msg && typeof msg.text === 'string') {
    const original = restoreLabel(msg.text);
    if (original) msg.text = original;
  }
  return next();
});
const pendingSearch = new Map();

// Foydalanuvchilarni bazaga yozish (har bir foydalanuvchi uchun soatiga bir martadan ko'p emas)
const userSeen = new Map();
bot.use((ctx, next) => {
  const user = ctx.from;
  if (user && !user.is_bot) {
    const last = userSeen.get(user.id) || 0;
    if (Date.now() - last > 60 * 60 * 1000) {
      userSeen.set(user.id, Date.now());
      if (userSeen.size > 50000) userSeen.clear();
      storage.saveUser(user).catch((error) => console.warn('Foydalanuvchini saqlab bo‘lmadi:', error.message));
    }
  }
  return next();
});

bot.start(async (ctx) => {
  aiChat.stop(ctx.chat.id); // /start — AI suhbat rejimidan chiqaradi
  // t.me/bot?start=m_KOD — guruhdagi AI javobidagi kino tugmasi: kinoni darhol yuboramiz
  const deep = /^m_([A-Za-z0-9]+)$/.exec(String(ctx.payload || ''));
  if (deep && findByCode(deep[1])) {
    await ctx.reply('🎬 Mana siz so‘ragan kino:', mainKeyboard(ctx.from.id));
    return sendMovie(ctx, findByCode(deep[1]));
  }
  await ctx.reply(
    // kinolar soni va baza haqida foydalanuvchiga ma'lumot berilmaydi
    'Assalomu alaykum! 🎬 Kinochi Botga xush kelibsiz. Kino nomini, kodini yoki syujetini yozing — topib beraman.',
    mainKeyboard(ctx.from.id)
  );
});

// Botning o'zidagi admin panel (/admin) — Mini App admin paneli bilan bir xil amallar
registerAdminPanel(bot, {
  isAdmin,
  getAdmin: () => {
    if (!server) throw new Error('Server hali ishga tushmagan');
    return server.admin;
  },
  storage,
  findByCode,
  getGenres,
  search,
  sendMovie,
  webApp: { enabled: webAppEnabled, url: WEBAPP_URL },
  reloadMovies: () => reloadMovies(),
  get aliasWorker() { return aliasWorker; },
  qualities: QUALITIES,
  aiKeys, // «🔑 Gemini kalitlari» bo'limi
  aiPrompt, // «🧠 AI ko‘rsatmasi» bo'limi
  aiVoice // «🔊 AI ovozi» bo'limi
});

// AI yordamchi adminlarga botning ichki ma'lumotlarini ham aytadi (faqat shaxsiy chatda).
// Token, API kalitlar va baza paroli bu yerga HECH QACHON qo'shilmaydi.
let adminInfoCache = { at: 0, text: '' };
async function adminInfo() {
  if (Date.now() - adminInfoCache.at < 60000) return adminInfoCache.text;
  const top = (map, n) => [...map.entries()].sort((a, b) => b[1] - a[1]).slice(0, n).map(([k, v]) => `${k}: ${v}`).join(', ');
  const hosts = new Map();
  const genres = new Map();
  let noVideo = 0;
  let suspiciousYear = 0;
  const thisYear = new Date().getFullYear();
  for (const m of movies) {
    const url = candidateUrls(m)[0];
    if (!url) noVideo++;
    else {
      let host = 'boshqa';
      try { host = new URL(url).hostname.replace(/^www\./, ''); } catch {}
      hosts.set(host, (hosts.get(host) || 0) + 1);
    }
    for (const g of String(m.genre || '').split(',').map((x) => x.trim()).filter(Boolean)) genres.set(g, (genres.get(g) || 0) + 1);
    if (Number(m.year) >= thisYear) suspiciousYear++;
  }
  const s = await storage.stats().catch(() => null);
  const newest = [...movies].sort((a, b) => String(b.createdTime || '').localeCompare(String(a.createdTime || ''))).slice(0, 5)
    .map((m) => `${m.title} (${m.year || '?'}, kod ${m.code}, ${String(m.createdTime || '').slice(0, 10)})`).join('; ');
  const alias = aliasWorker ? aliasWorker.stats() : null;
  const text = [
    `Live stats: movies ${movies.length}${s ? `, users ${s.users}, favorites ${s.favorites}` : ''}.`,
    `Storage: ${storage.kind === 'mongodb' ? 'MongoDB' : 'JSON file'}. Bot mode: ${BOT_MODE}. Mini App: ${webAppEnabled ? WEBAPP_URL : 'off'}. AI model: ${gemini.enabled ? gemini.model : 'off'}. Gemini API keys: ${gemini.status()}. Admins: ${adminIds.size}.`,
    `Video sources (host: movies): ${top(hosts, 10)}${noVideo ? `; without a video link: ${noVideo}` : ''}.`,
    `Top genres: ${top(genres, 10)}.`,
    `Movies whose year is ${thisYear}+ (often the upload year, may be wrong): ${suspiciousYear}.`,
    alias ? `Alternative titles (AI aliases): ${alias.total - alias.pending}/${alias.total} done, ${alias.pending} pending${alias.running ? ', running now' : ''}.` : 'Alternative titles worker: off.',
    `Newest movies: ${newest}.`
  ].join('\n');
  adminInfoCache = { at: Date.now(), text };
  return text;
}

// AI yordamchi (Gemini): suhbat rejimi faqat botda, Mini App'da yo'q
const aiChat = registerAiChat(bot, {
  gemini,
  mainKeyboard,
  owner: OWNER,
  search, // AI tavsiya qilgan kinolarni katalogdan topish
  webApp: { enabled: webAppEnabled, url: WEBAPP_URL },
  isAdmin, // adminlarga AI admin panelni ham tushuntiradi
  adminInfo, // ... va botning ichki ma'lumotlarini aytadi
  // rasm chizish (Cloudflare Workers AI) — CF_ACCOUNT_ID va CF_AI_TOKEN bo'lsa
  publicUrl: BOT_MODE === 'webhook' ? PUBLIC_URL : '', // guest mode'da chizilgan rasm shu manzildan beriladi
  getCustomPrompt: () => aiCustomPrompt, // admin panelda yozilgan ko'rsatma
  getVoice: (kind) => aiVoice.get(kind), // admin panelda tanlangan ovoz
  storage, // uzoq muddatli xotira: ism, xarakter, iltimoslar, suhbat (server qayta ishga tushsa ham)
  // sevimlilar — shaxsiy tavsiyalar uchun
  getUserMovies: async (userId) => (await storage.getFavorites(userId)).map(findByCode).filter(Boolean).slice(-15).map((m) => `${m.title}${m.year ? ` (${m.year})` : ''}`),
  imageGen: createImageGen({ accountId: String(process.env.CF_ACCOUNT_ID || '').trim(), token: String(process.env.CF_AI_TOKEN || '').trim() }),
  menuButtons: ['🔎 Kino qidirish', '🎲 Tasodifiy kino', '🆕 Yangi kinolar', '🎭 Janrlar', '⭐ Sevimlilar', '🛠 Admin panel']
});

bot.command('id', (ctx) => ctx.reply(`Sizning Telegram ID: ${ctx.from.id}`));

// Admin: statistika
bot.command('stats', async (ctx) => {
  if (!isAdmin(ctx.from.id)) return;
  const s = await storage.stats();
  await ctx.reply(
    `📊 Statistika (${storage.kind === 'mongodb' ? 'MongoDB' : 'JSON'})\n` +
    `🎬 Kinolar: ${s.movies.toLocaleString('uz')}\n` +
    `👤 Foydalanuvchilar: ${s.users.toLocaleString('uz')}\n` +
    `⭐ Sevimlilar: ${s.favorites.toLocaleString('uz')}`
  );
});

// Admin: bazani qayta yuklash (MongoDB'da qo'lda o'zgartirish kiritilgan bo'lsa)
bot.command('reload', async (ctx) => {
  if (!isAdmin(ctx.from.id)) return;
  const count = await reloadMovies();
  await ctx.reply(`🔄 Qayta yuklandi: ${count.toLocaleString('uz')} ta kino`);
});

bot.hears('🔎 Kino qidirish', async (ctx) => {
  pendingSearch.set(ctx.chat.id, true);
  await ctx.reply('Kino nomini yoki qismini yuboring.');
});

bot.hears('🎲 Tasodifiy kino', async (ctx) => {
  await sendMovie(ctx, movies[Math.floor(Math.random() * movies.length)]);
});

bot.hears('🆕 Yangi kinolar', async (ctx) => {
  const newest = [...movies]
    .sort((a, b) => String(b.createdTime || '').localeCompare(String(a.createdTime || '')))
    .slice(0, 40);
  const page = paginate(newest, 0);
  await ctx.reply('🆕 Yangi kinolar:', listKeyboard(page.items, page.page, 'new', page.totalPages));
});

bot.hears('🎭 Janrlar', async (ctx) => {
  const genres = getGenres();
  const rows = genres.slice(0, 60).map((genre) =>
    [Markup.button.callback(genre, `genre:${genre}`)]
  );
  await ctx.reply('Janrni tanlang:', Markup.inlineKeyboard(rows));
});

bot.hears('⭐ Sevimlilar', async (ctx) => {
  const codes = await storage.getFavorites(ctx.from.id);
  const items = codes.map(findByCode).filter(Boolean);
  if (!items.length) return ctx.reply('Sevimlilar ro‘yxati bo‘sh.');
  const page = paginate(items, 0);
  await ctx.reply('⭐ Sevimlilar:', listKeyboard(page.items, page.page, 'fav', page.totalPages));
});

bot.command('code', async (ctx) => {
  const code = ctx.message.text.split(/\s+/).slice(1).join(' ');
  if (!code) return ctx.reply('Foydalanish: /code KOD');
  await sendMovie(ctx, findByCode(code));
});

bot.on('text', async (ctx) => {
  const text = ctx.message.text.trim();
  if (text.startsWith('/')) return;
  if (!pendingSearch.has(ctx.chat.id) && text.length < 3) return;
  pendingSearch.delete(ctx.chat.id);

  const exact = findByCode(text);
  if (exact) return sendMovie(ctx, exact);

  ctx.sendChatAction('typing').catch(() => {});
  const result = await aiSearch.smartSearch(text, { userKey: String(ctx.from.id) });
  const results = result.movies;
  if (!results.length) {
    return ctx.reply(result.ai ? '🤖 AI ham mos kino topa olmadi. Boshqacha yozib ko‘ring.' : 'Hech narsa topilmadi.');
  }
  if (results.length === 1) return sendMovie(ctx, results[0]);

  const page = paginate(results, 0, 10);
  const header = result.ai
    ? `✨ AI qidiruv natijalari:${result.note ? `\n💡 ${result.note}` : ''}`
    : '🔎 Topilgan kinolar:';
  await ctx.reply(header, listKeyboard(page.items, page.page, 'search', page.totalPages));
});

bot.action(/^movie:(.+)$/i, async (ctx) => {
  await ctx.answerCbQuery();
  await sendMovie(ctx, findByCode(ctx.match[1]));
});

bot.action(/^fav:(.+)$/i, async (ctx) => {
  const movie = findByCode(ctx.match[1]);
  if (!movie) return ctx.answerCbQuery('Kino topilmadi');
  const favorite = await storage.toggleFavorite(ctx.from.id, movie.code);
  await ctx.answerCbQuery(favorite ? 'Sevimlilarga qo‘shildi' : 'Sevimlilardan olib tashlandi');
});

bot.action(/^genre:(.+)$/i, async (ctx) => {
  await ctx.answerCbQuery();
  const genre = ctx.match[1];
  const results = movies.filter((movie) =>
    String(movie.genre || '').split(',').some((item) => item.trim().toLocaleLowerCase('uz') === genre.toLocaleLowerCase('uz'))
  ).slice(0, 40);
  if (!results.length) return ctx.reply('Bu janrda kino topilmadi.');
  const page = paginate(results, 0);
  await ctx.reply(`${genre} janri:`, listKeyboard(page.items, page.page, 'genre', page.totalPages));
});

// Telegram'ga darhol 200 qaytaramiz, update'ni fonda ishlaymiz. Aks holda uzoq javoblarda
// (AI, rasm chizish) Telegram kutmay xabarni qayta yuboradi → "Oldingi savolingizga javob yozyapman".
async function fastWebhook(req, res) {
  if (req.headers['x-telegram-bot-api-secret-token'] !== WEBHOOK_SECRET) {
    res.writeHead(403);
    return res.end();
  }
  let update;
  try {
    const chunks = [];
    let size = 0;
    for await (const chunk of req) {
      size += chunk.length;
      if (size > 1e6) throw new Error('juda katta');
      chunks.push(chunk);
    }
    update = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    res.writeHead(400);
    return res.end();
  }
  res.writeHead(200);
  res.end();
  bot.handleUpdate(update).catch((error) => console.error('Update xatosi:', error.message));
}

bot.catch((error, ctx) => {
  console.error('Bot xatosi:', error);
  ctx?.reply('Xatolik yuz berdi. Keyinroq qayta urinib ko‘ring.').catch(() => {});
});

let server;
let aliasWorker = null; // muqobil nomlar (AI) — fon jarayoni
let reindexServer = () => {};

// Kinolarni ombordan xotiraga (qayta) yuklash
async function reloadMovies() {
  const loaded = await storage.loadMovies();
  movies.splice(0, movies.length, ...loaded);
  reindexCodes();
  reindexServer(); // qidiruv indeksi, janrlar, AI kesh
  return movies.length;
}

// Admin panel shu funksiyalar orqali bazani o'zgartiradi:
// avval bazaga yoziladi, muvaffaqiyatli bo'lsa — xotiraga
const movieStore = {
  async add(movie) {
    await storage.insertMovie(movie);
    movies.push(movie);
    codeIndex.set(movie.code, movie);
  },
  async remove(movie) {
    await storage.deleteMovie(movie.code);
    const index = movies.indexOf(movie);
    if (index >= 0) movies.splice(index, 1);
    codeIndex.delete(movie.code);
  },
  async update(movie, fields) {
    await storage.updateMovie(movie.code, fields);
    Object.assign(movie, fields);
  }
};

async function main() {
  await storage.init();
  await loadPanelKeys();
  aiCustomPrompt = String((await storage.getSetting(AI_PROMPT_SETTING).catch(() => '')) || '');
  const savedVoices = await storage.getSetting(AI_VOICE_SETTING).catch(() => null);
  if (savedVoices && typeof savedVoices === 'object') aiVoices = savedVoices;
  await reloadMovies();
  search.rebuild();

  server = startServer({
    movies,
    storage,
    findByCode,
    normalizeText,
    getGenres,
    sendMovieTo,
    telegram: bot.telegram,
    botToken: token,
    port: PORT,
    adminIds,
    movieStore,
    onMovieAdded: (movie) => aliasWorker && aliasWorker.add(movie),
    search,
    aiSearch,
    webhook: BOT_MODE === 'webhook'
      ? { path: WEBHOOK_PATH, handler: fastWebhook }
      : null,
    extraRoute: (req, res, url) => aiChat.serveGuestImage(req, res, url) // /ai-img/… (guest mode rasmlari)
  });
  reindexServer = server.reindex;

  // Ruscha/inglizcha nomlar bilan ham topilishi uchun: AI bir marta muqobil nomlarni yaratadi (fonda)
  if (process.env.ALIASES !== 'off') {
    let timer = null;
    aliasWorker = createAliasWorker({
      gemini,
      storage,
      movies,
      // indeksni tez-tez qayta qurmaslik uchun — 3 soniyada bir marta
      onUpdated: () => { clearTimeout(timer); timer = setTimeout(() => server.reindex(), 3000); }
    });
    if (gemini.enabled) aliasWorker.start(); // kalit keyin qo'shilsa — applyKeys() boshlaydi
  }

  // Menu tugmasi va profil — Telegram bilan aloqa tiklangandan keyin (fonda)
  const afterConnected = () => {
    if (webAppEnabled) {
      // Chat pastidagi "Menu" tugmasini Mini App'ga aylantirish
      withTelegramRetry('Menu tugmasi', () => bot.telegram.setChatMenuButton({
        menuButton: { type: 'web_app', text: '🎬 Kinolar', web_app: { url: WEBAPP_URL } }
      }), 5).catch((error) => console.warn('Menu tugmasini o‘rnatib bo‘lmadi:', error.message));
    }
    // Nom, bio va tavsifni avtomatik tekshirib, farq qilsa qayta yozadi
    if (process.env.BOT_PROFILE !== 'off') syncBotProfile(bot.telegram).catch(() => {});
  };

  const ready = () => {
    console.log(`Kino bot ishga tushdi (${BOT_MODE}). ${movies.length} ta kino yuklandi (${storage.kind}).`);
    if (webAppEnabled) console.log(`Mini App: ${WEBAPP_URL}`);
    else console.log('Mini App tugmasi o‘chiq: .env ga WEBAPP_URL=https://... qo‘shing.');
    afterConnected();
  };

  if (BOT_MODE === 'webhook') {
    await startWebhook();
    ready();
  } else {
    await startPolling(ready);
  }
}

// Telegram'ga ulanish vaqtincha bo'lmasa (Render'da ishga tushish paytida bo'lib turadi:
// "request to api.telegram.org failed, reason: ") — o'chib qolmasdan kutib qayta urinamiz.
// Telegram aniq rad etsa (401 token xato va h.k.) — qayta urinish foydasiz, darhol xato.
async function withTelegramRetry(label, fn, maxAttempts = Infinity) {
  for (let attempt = 1; ; attempt++) {
    try {
      return await fn();
    } catch (error) {
      const code = error?.response?.error_code;
      const transient = !code || code >= 500 || code === 429;
      if (!transient || attempt >= maxAttempts) throw error;
      const wait = Math.min(30, 2 * attempt);
      console.warn(`${label}: Telegram’ga ulanib bo‘lmadi (${error.message.replace(/bot\d+:[^/\s]+/g, 'bot<token>')}). ${wait} s dan keyin qayta urinish (${attempt})...`);
      await new Promise((resolve) => setTimeout(resolve, wait * 1000));
    }
  }
}

// Webhook: Telegram yangilanishlarni serverga o'zi yuboradi.
// Bir nechta nusxa bo'lsa ham (masalan, Render deploy paytida) 409 Conflict bo'lmaydi.
async function startWebhook() {
  if (!PUBLIC_URL.startsWith('https://')) {
    throw new Error('Webhook uchun https:// manzil kerak (WEBHOOK_URL yoki RENDER_EXTERNAL_URL)');
  }
  bot.botInfo = await withTelegramRetry('getMe', () => bot.telegram.getMe());
  // Javoblarni webhook javobi ichida emas, oddiy API orqali yuboramiz:
  // aks holda sendVideo xatosini ushlab, matnli zaxira javobga o'tib bo'lmaydi
  bot.telegram.webhookReply = false;
  const url = `${PUBLIC_URL}${WEBHOOK_PATH}`;
  await withTelegramRetry('setWebhook', () => bot.telegram.setWebhook(url, { secret_token: WEBHOOK_SECRET, drop_pending_updates: false }));
  console.log(`Webhook o‘rnatildi: ${url} (@${bot.botInfo.username})`);
}

// Polling: kompyuterda ishlatish uchun
async function startPolling(onReady) {
  // Bot serverda webhook bilan ishlayotgan bo'lsa, polling uni o'chirib yuboradi —
  // production botni bexosdan to'xtatmaslik uchun ogohlantiramiz
  const info = await bot.telegram.getWebhookInfo();
  if (info.url && process.env.FORCE_POLLING !== '1') {
    console.error(
      `Bu bot hozir serverda webhook orqali ishlayapti: ${info.url}\n` +
      'Kompyuterda ishga tushirsangiz, serverdagi bot to‘xtaydi.\n' +
      'Baribir ishga tushirish uchun: FORCE_POLLING=1 npm start (keyin serverni qayta deploy qiling).'
    );
    process.exit(1);
  }

  // 409 Conflict (boshqa nusxa ishlayapti) — o'chib qolmasdan kutib qayta urinamiz
  for (let attempt = 1; ; attempt++) {
    try {
      await bot.launch(onReady); // polling to'xtaguncha davom etadi
      return;
    } catch (error) {
      if (error?.response?.error_code !== 409 || attempt >= 30) throw error;
      const wait = Math.min(30, 5 * attempt);
      console.warn(`409 Conflict: botning boshqa nusxasi ishlayapti. ${wait} soniyadan keyin qayta urinish (${attempt})...`);
      await new Promise((resolve) => setTimeout(resolve, wait * 1000));
    }
  }
}

main().catch((error) => {
  console.error('Ishga tushirishda xato:', error.message);
  if (storage.kind === 'mongodb' && /mongo|querySrv|ENOTFOUND|ECONNREFUSED|Server selection|authentication/i.test(`${error.name} ${error.message}`)) console.error('MONGODB_URI to‘g‘riligini va IP ruxsatini (Atlas → Network Access) tekshiring.');
  process.exit(1);
});

async function shutdown(signal) {
  if (server) server.close();
  // kalitlar hisobi saqlanib qolsin (Render deploy paytida SIGTERM yuboradi)
  await storage.setSetting('geminiUsage', gemini.exportUsage()).catch(() => {});
  try { bot.stop(signal); } catch {}
  await storage.close().catch(() => {});
  process.exit(0);
}
process.once('SIGINT', () => shutdown('SIGINT'));
process.once('SIGTERM', () => shutdown('SIGTERM'));
