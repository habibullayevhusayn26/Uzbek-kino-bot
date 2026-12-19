require('dotenv').config();

const fs = require('fs');
const path = require('path');
const { Telegraf, Markup } = require('telegraf');
const { startServer, candidateUrls } = require('./server');

const token = process.env.BOT_TOKEN;
if (!token) {
  console.error('BOT_TOKEN topilmadi. .env.example dan .env yarating.');
  process.exit(1);
}

// Mini App manzili (Telegram faqat https qabul qiladi)
const WEBAPP_URL = String(process.env.WEBAPP_URL || '').trim().replace(/\/+$/, '');
const PORT = Number(process.env.PORT) || 3000;
const webAppEnabled = WEBAPP_URL.startsWith('https://');
if (WEBAPP_URL && !webAppEnabled) {
  console.warn('WEBAPP_URL https:// bilan boshlanishi kerak. Mini App tugmasi o‘chirildi.');
}

const moviesPath = path.join(__dirname, 'movies.json');
const favoritesPath = path.join(__dirname, 'favorites.json');

const movies = JSON.parse(fs.readFileSync(moviesPath, 'utf8')).map((movie, index) => ({
  ...movie,
  _localIndex: index,
  code: String(movie.code || '').trim().toUpperCase()
}));

const favorites = fs.existsSync(favoritesPath)
  ? JSON.parse(fs.readFileSync(favoritesPath, 'utf8'))
  : {};

function saveFavorites() {
  fs.writeFileSync(favoritesPath, JSON.stringify(favorites, null, 2));
}

// Adminlar: .env dagi ADMIN_IDS=123,456 (Telegram user ID)
const adminIds = new Set(
  String(process.env.ADMIN_IDS || '').split(/[,\s]+/).map((id) => id.trim()).filter((id) => /^\d+$/.test(id))
);
const isAdmin = (userId) => adminIds.has(String(userId));
if (!adminIds.size) console.warn('ADMIN_IDS bo‘sh — admin panel hech kimga ochilmaydi.');

// movies.json ni xavfsiz saqlash: avval vaqtinchalik faylga, keyin almashtirish.
// Bir vaqtda kelgan saqlashlar navbat bilan bajariladi.
let saveQueue = Promise.resolve();
function saveMovies() {
  saveQueue = saveQueue.catch(() => {}).then(async () => {
    const data = movies.map(({ _localIndex, ...movie }) => movie);
    const json = JSON.stringify(data, null, 2).replace(/\n/g, '\r\n');
    const tmp = `${moviesPath}.tmp`;
    await fs.promises.writeFile(tmp, json);
    await fs.promises.rename(tmp, moviesPath);
  });
  return saveQueue;
}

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
  if (webAppEnabled && isAdmin(userId)) bottom.push(Markup.button.webApp('🛠 Admin panel', `${WEBAPP_URL}/?admin=1`));
  return Markup.keyboard([
    ...rows,
    ['🔎 Kino qidirish', '🎲 Tasodifiy kino'],
    ['🆕 Yangi kinolar', '🎭 Janrlar'],
    bottom
  ]).resize();
}

function findByCode(code) {
  return movies.find((movie) => movie.code === String(code).trim().toUpperCase());
}

function searchMovies(query) {
  const normalized = normalizeText(query);
  if (!normalized) return [];
  return movies
    .filter((movie) => normalizeText(movie.title).includes(normalized))
    .slice(0, 60);
}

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
    const description = String(movie.description).replace(/\s+/g, ' ').slice(0, 350);
    parts.push(`\n${escapeHtml(description)}${String(movie.description).length > 350 ? '...' : ''}`);
  }
  return parts.join('\n');
}

function movieKeyboard(movie) {
  const url = candidateUrls(movie)[0];
  const rows = [];
  if (webAppEnabled) {
    rows.push([Markup.button.webApp('▶️ Mini App’da ko‘rish', `${WEBAPP_URL}/?code=${encodeURIComponent(movie.code)}`)]);
  }
  const buttons = [];
  if (url) buttons.push(Markup.button.url('🔗 Havola', url));
  buttons.push(Markup.button.callback('⭐ Sevimli', `fav:${movie.code}`));
  rows.push(buttons);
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
  const url = candidateUrls(movie)[0];
  const textOptions = { parse_mode: 'HTML', ...movieKeyboard(movie) };
  if (url) {
    return telegram.sendVideo(chatId, url, {
      caption: movieCaption(movie),
      parse_mode: 'HTML',
      reply_markup: movieKeyboard(movie).reply_markup
    }).catch(() => telegram.sendMessage(chatId, movieCaption(movie), textOptions));
  }
  return telegram.sendMessage(chatId, movieCaption(movie), textOptions);
}

function sendMovie(ctx, movie) {
  if (!movie) return ctx.reply('Kino topilmadi.');
  return sendMovieTo(ctx.telegram, ctx.chat.id, movie);
}

const bot = new Telegraf(token);
const pendingSearch = new Map();

bot.start(async (ctx) => {
  await ctx.reply(
    `Assalomu alaykum! ${movies.length.toLocaleString('uz')} ta kino bazasi bilan ishlayman.`,
    mainKeyboard(ctx.from.id)
  );
});

bot.command('admin', async (ctx) => {
  if (!isAdmin(ctx.from.id)) return ctx.reply(`Siz admin emassiz. Sizning ID: ${ctx.from.id}`);
  if (!webAppEnabled) return ctx.reply('Admin panel Mini App ichida. Avval .env ga WEBAPP_URL=https://... yozing.');
  await ctx.reply(
    `🛠 Admin panel\nBazada: ${movies.length.toLocaleString('uz')} ta kino`,
    Markup.inlineKeyboard([[Markup.button.webApp('🛠 Admin panelni ochish', `${WEBAPP_URL}/?admin=1`)]])
  );
});

bot.command('id', (ctx) => ctx.reply(`Sizning Telegram ID: ${ctx.from.id}`));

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
  const userId = String(ctx.from.id);
  const codes = favorites[userId] || [];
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

  const results = searchMovies(text);
  if (!results.length) return ctx.reply('Hech narsa topilmadi.');
  if (results.length === 1) return sendMovie(ctx, results[0]);

  const page = paginate(results, 0);
  await ctx.reply(`Topildi: ${page.total} ta kino`, listKeyboard(page.items, page.page, 'search', page.totalPages));
});

bot.action(/^movie:(.+)$/i, async (ctx) => {
  await ctx.answerCbQuery();
  await sendMovie(ctx, findByCode(ctx.match[1]));
});

bot.action(/^fav:(.+)$/i, async (ctx) => {
  const code = ctx.match[1].toUpperCase();
  const userId = String(ctx.from.id);
  favorites[userId] = favorites[userId] || [];
  const index = favorites[userId].indexOf(code);
  if (index >= 0) {
    favorites[userId].splice(index, 1);
    await ctx.answerCbQuery('Sevimlilardan olib tashlandi');
  } else {
    favorites[userId].push(code);
    await ctx.answerCbQuery('Sevimlilarga qo‘shildi');
  }
  saveFavorites();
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

bot.catch((error, ctx) => {
  console.error('Bot xatosi:', error);
  ctx?.reply('Xatolik yuz berdi. Keyinroq qayta urinib ko‘ring.').catch(() => {});
});

const server = startServer({
  movies,
  favorites,
  saveFavorites,
  findByCode,
  normalizeText,
  getGenres,
  sendMovieTo,
  telegram: bot.telegram,
  botToken: token,
  port: PORT,
  adminIds,
  saveMovies
});

if (webAppEnabled) {
  // Chat pastidagi "Menu" tugmasini Mini App'ga aylantirish
  bot.telegram.setChatMenuButton({
    menuButton: { type: 'web_app', text: '🎬 Kinolar', web_app: { url: WEBAPP_URL } }
  }).catch((error) => console.warn('Menu tugmasini o‘rnatib bo‘lmadi:', error.message));
}

// bot.launch() polling to'xtaguncha resolve bo'lmaydi, shuning uchun onLaunch ishlatamiz
bot.launch(() => {
  console.log(`Kino bot ishga tushdi. ${movies.length} ta kino yuklandi.`);
  if (webAppEnabled) console.log(`Mini App: ${WEBAPP_URL}`);
  else console.log('Mini App tugmasi o‘chiq: .env ga WEBAPP_URL=https://... qo‘shing.');
}).catch((error) => {
  console.error('Botni ishga tushirib bo‘lmadi:', error);
  process.exit(1);
});

function shutdown(signal) {
  server.close();
  bot.stop(signal);
}
process.once('SIGINT', () => shutdown('SIGINT'));
process.once('SIGTERM', () => shutdown('SIGTERM'));
