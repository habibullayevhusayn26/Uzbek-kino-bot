// Botning o'zidagi admin panel: /admin menyu, kino qo'shish (bosqichma-bosqich), o'chirish, statistika.
// Kino qo'shish/o'chirish Mini App admin paneli bilan bir xil funksiyalar orqali bajariladi (admin.js).
const { Markup } = require('telegraf');

const esc = (v) => String(v ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const STEPS = ['title', 'video', 'poster', 'year', 'rating', 'genres', 'quality', 'description', 'confirm'];
const TOTAL = STEPS.length - 1;

function registerAdminPanel(bot, deps) {
  const { isAdmin, getAdmin, storage, findByCode, getGenres, search, sendMovie, webApp, reloadMovies, qualities } = deps;
  const sessions = new Map(); // userId -> { mode: 'add'|'delete', step, data }

  const skipBtn = (step) => Markup.button.callback('⏭ O‘tkazib yuborish', `adm:skip:${step}`);
  const cancelBtn = Markup.button.callback('❌ Bekor qilish', 'adm:cancel');

  function menuKeyboard() {
    const rows = [
      [Markup.button.callback('➕ Kino qo‘shish', 'adm:add'), Markup.button.callback('🗑 Kino o‘chirish', 'adm:del')],
      [Markup.button.callback('📊 Statistika', 'adm:stats'), Markup.button.callback('🔄 Qayta yuklash', 'adm:reload')]
    ];
    if (webApp.enabled) rows.push([Markup.button.webApp('🖥 Mini App admin panel', `${webApp.url}/?admin=1`)]);
    return Markup.inlineKeyboard(rows);
  }

  async function showMenu(ctx) {
    sessions.delete(ctx.from.id);
    const s = await storage.stats().catch(() => null);
    await ctx.reply(
      `🛠 <b>Admin panel</b>\n🎬 Bazada: <b>${(s ? s.movies : 0).toLocaleString('uz')}</b> ta kino\n\nNima qilamiz?`,
      { parse_mode: 'HTML', ...menuKeyboard() }
    );
  }

  // ---------- kino qo'shish bosqichlari ----------
  function genresKeyboard(selected) {
    const all = [...new Set([...getGenres(), ...selected])];
    const rows = [];
    for (let i = 0; i < all.length; i += 3) {
      rows.push(all.slice(i, i + 3).map((g) => Markup.button.callback(`${selected.includes(g) ? '✅ ' : ''}${g}`, `adm:g:${all.indexOf(g)}`)));
    }
    rows.push([Markup.button.callback('➡️ Tayyor', 'adm:gdone'), cancelBtn]);
    return Markup.inlineKeyboard(rows);
  }

  async function ask(ctx, session) {
    const n = STEPS.indexOf(session.step) + 1;
    const head = `<b>${n}/${TOTAL}</b> `;
    switch (session.step) {
      case 'title':
        return ctx.reply(`${head}🎬 Kino nomini yuboring:`, { parse_mode: 'HTML', ...Markup.inlineKeyboard([[cancelBtn]]) });
      case 'video':
        return ctx.reply(`${head}🔗 Video havolasini yuboring (mp4 yoki m3u8, https://...):`, { parse_mode: 'HTML', ...Markup.inlineKeyboard([[cancelBtn]]) });
      case 'poster':
        return ctx.reply(`${head}🖼 Poster: <b>rasm yuboring</b> yoki rasm havolasini yozing:`, { parse_mode: 'HTML', ...Markup.inlineKeyboard([[skipBtn('poster')], [cancelBtn]]) });
      case 'year':
        return ctx.reply(`${head}📅 Chiqqan yili (masalan: 2024):`, { parse_mode: 'HTML', ...Markup.inlineKeyboard([[skipBtn('year')], [cancelBtn]]) });
      case 'rating':
        return ctx.reply(`${head}⭐ Reyting (0–10, masalan: 7.8):`, { parse_mode: 'HTML', ...Markup.inlineKeyboard([[skipBtn('rating')], [cancelBtn]]) });
      case 'genres':
        return ctx.reply(`${head}🎭 Janrlarni tanlang (yangi janr bo‘lsa — yozib yuboring):`, { parse_mode: 'HTML', ...genresKeyboard(session.data.genres) });
      case 'quality': {
        const rows = [];
        for (let i = 0; i < qualities.length; i += 3) rows.push(qualities.slice(i, i + 3).map((q) => Markup.button.callback(q, `adm:q:${q}`)));
        rows.push([skipBtn('quality'), cancelBtn]);
        return ctx.reply(`${head}📺 Sifatni tanlang:`, { parse_mode: 'HTML', ...Markup.inlineKeyboard(rows) });
      }
      case 'description':
        return ctx.reply(`${head}📝 Qisqacha tavsif yozing:`, { parse_mode: 'HTML', ...Markup.inlineKeyboard([[skipBtn('description')], [cancelBtn]]) });
      case 'confirm':
        return showPreview(ctx, session);
      default:
        return null;
    }
  }

  async function showPreview(ctx, session) {
    const d = session.data;
    const lines = [
      '👀 <b>Tekshirib chiqing:</b>',
      '',
      `🎬 <b>${esc(d.title)}</b>`,
      `🔗 ${esc(d.videoUrl)}${d.videoOk === false ? ' ⚠️ <i>ochilmadi</i>' : ' ✅'}`,
      `🖼 Poster: ${d.poster ? 'bor' : '—'}`,
      `📅 Yil: ${d.year || '—'}   ⭐ Reyting: ${d.rating ?? '—'}`,
      `🎭 Janr: ${esc(d.genres.join(', ')) || '—'}`,
      `📺 Sifat: ${d.quality || '—'}`,
      d.description ? `\n${esc(d.description.slice(0, 400))}` : ''
    ].filter((l) => l !== '');
    const keyboard = Markup.inlineKeyboard([[Markup.button.callback('✅ Saqlash', 'adm:save')], [cancelBtn]]);
    const caption = lines.join('\n');
    const photo = d.posterFileId || (/^https?:\/\//.test(d.poster) ? d.poster : null);
    if (photo && caption.length <= 1024) {
      try {
        return await ctx.replyWithPhoto(photo, { caption, parse_mode: 'HTML', ...keyboard });
      } catch {}
    }
    return ctx.reply(caption, { parse_mode: 'HTML', ...keyboard });
  }

  function next(session) {
    session.step = STEPS[STEPS.indexOf(session.step) + 1];
  }

  async function handleAddInput(ctx, session) {
    const msg = ctx.message;
    const text = (msg.text || '').trim();
    const d = session.data;

    switch (session.step) {
      case 'title':
        if (!text) return ctx.reply('Kino nomini matn ko‘rinishida yuboring.');
        d.title = text.slice(0, 200);
        break;

      case 'video': {
        if (!/^https?:\/\/\S+$/i.test(text)) return ctx.reply('❗ Havola https:// bilan boshlanishi kerak. Qayta yuboring:');
        d.videoUrl = text;
        const wait = await ctx.reply('⏳ Video tekshirilmoqda...');
        const check = await getAdmin().checkVideo(text).catch(() => ({ ok: false }));
        await ctx.telegram.deleteMessage(ctx.chat.id, wait.message_id).catch(() => {});
        if (!check.ok) {
          d.videoOk = false;
          return ctx.reply('⚠️ Bu havola hozir ochilmadi. Nima qilamiz?', Markup.inlineKeyboard([
            [Markup.button.callback('🔁 Boshqa havola yuboraman', 'adm:video:retry')],
            [Markup.button.callback('➡️ Baribir davom etish', 'adm:video:force')],
            [cancelBtn]
          ]));
        }
        d.videoOk = true;
        await ctx.reply(`✅ Video ishlayapti (${check.kind === 'hls' ? 'HLS' : 'video fayl'})`);
        break;
      }

      case 'poster': {
        const photo = msg.photo ? msg.photo[msg.photo.length - 1] : null;
        const doc = msg.document && /^image\/(jpeg|png|webp)$/.test(msg.document.mime_type || '') ? msg.document : null;
        if (photo || doc) {
          const fileId = (photo || doc).file_id;
          const wait = await ctx.reply('⏳ Poster saqlanmoqda...');
          try {
            const link = await ctx.telegram.getFileLink(fileId);
            const res = await fetch(link.href);
            if (!res.ok) throw new Error(`HTTP ${res.status}`);
            const buffer = Buffer.from(await res.arrayBuffer());
            const type = doc ? doc.mime_type : 'image/jpeg';
            d.poster = await getAdmin().savePosterBuffer(buffer, type);
            d.posterFileId = fileId;
          } catch (error) {
            await ctx.telegram.deleteMessage(ctx.chat.id, wait.message_id).catch(() => {});
            return ctx.reply(`❗ Posterni saqlab bo‘lmadi: ${error.message}. Boshqa rasm yuboring yoki o‘tkazib yuboring.`);
          }
          await ctx.telegram.deleteMessage(ctx.chat.id, wait.message_id).catch(() => {});
        } else if (/^https?:\/\/\S+$/i.test(text)) {
          d.poster = text;
          d.posterFileId = null;
        } else {
          return ctx.reply('Rasm yuboring yoki https:// bilan boshlanadigan havola yozing.');
        }
        break;
      }

      case 'year': {
        const year = Number(text);
        if (!Number.isInteger(year) || year < 1900 || year > 2100) return ctx.reply('❗ Yilni to‘g‘ri yozing (1900–2100):');
        d.year = year;
        break;
      }

      case 'rating': {
        const rating = Number(text.replace(',', '.'));
        if (!Number.isFinite(rating) || rating < 0 || rating > 10) return ctx.reply('❗ Reyting 0 dan 10 gacha bo‘lsin:');
        d.rating = Math.round(rating * 10) / 10;
        break;
      }

      case 'genres': {
        // Yangi janr nomi yozildi
        if (!text) return null;
        const name = text.slice(0, 40);
        const existing = getGenres().find((g) => g.toLowerCase() === name.toLowerCase());
        const value = existing || name;
        if (!d.genres.includes(value)) d.genres.push(value);
        return ctx.reply(`✅ “${value}” qo‘shildi. Yana tanlang yoki “Tayyor”ni bosing.`, genresKeyboard(d.genres));
      }

      case 'description':
        if (!text) return ctx.reply('Tavsifni matn ko‘rinishida yuboring.');
        d.description = text.slice(0, 4000);
        break;

      default:
        return ctx.reply('Tugmalardan birini bosing.');
    }
    next(session);
    return ask(ctx, session);
  }

  // ---------- o'chirish ----------
  async function handleDeleteInput(ctx) {
    const text = (ctx.message.text || '').trim();
    if (!text) return ctx.reply('Kino kodi yoki nomini yozing.');
    const exact = findByCode(text);
    const found = exact ? [exact] : search.search(text, { limit: 6 }).map((r) => r.movie);
    if (!found.length) return ctx.reply('Hech narsa topilmadi. Boshqacha yozib ko‘ring:');
    return ctx.reply('Qaysi kinoni o‘chiramiz?', Markup.inlineKeyboard([
      ...found.map((m) => [Markup.button.callback(`🗑 ${m.title.slice(0, 40)}${m.year ? ` (${m.year})` : ''}`, `adm:delask:${m.code}`)]),
      [cancelBtn]
    ]));
  }

  // ---------- buyruqlar va tugmalar ----------
  const adminOnly = (handler) => async (ctx, next2) => {
    if (!ctx.from || !isAdmin(ctx.from.id)) {
      if (ctx.callbackQuery) return ctx.answerCbQuery('Siz admin emassiz');
      return next2 ? next2() : null;
    }
    return handler(ctx, next2);
  };

  bot.command('admin', async (ctx) => {
    if (!isAdmin(ctx.from.id)) return ctx.reply(`Siz admin emassiz. Sizning ID: ${ctx.from.id}`);
    return showMenu(ctx);
  });
  bot.hears('🛠 Admin panel', adminOnly(showMenu));
  bot.command('cancel', adminOnly(async (ctx) => {
    sessions.delete(ctx.from.id);
    await ctx.reply('Bekor qilindi.');
  }));

  bot.action(/^adm:(.+)$/, adminOnly(async (ctx) => {
    const [action, arg] = [ctx.match[1].split(':')[0], ctx.match[1].split(':').slice(1).join(':')];
    const userId = ctx.from.id;
    const session = sessions.get(userId);
    await ctx.answerCbQuery().catch(() => {});

    switch (action) {
      case 'add': {
        const s = { mode: 'add', step: 'title', data: { genres: [], rating: null, year: null, quality: '', description: '', poster: '' } };
        sessions.set(userId, s);
        return ask(ctx, s);
      }
      case 'del':
        sessions.set(userId, { mode: 'delete' });
        return ctx.reply('🗑 O‘chiriladigan kino kodi yoki nomini yozing:', Markup.inlineKeyboard([[cancelBtn]]));
      case 'stats': {
        const s = await storage.stats();
        const a = deps.aliasWorker ? deps.aliasWorker.stats() : null; // ishga tushgandan keyin paydo bo'ladi
        return ctx.reply(
          `📊 <b>Statistika</b> (${storage.kind === 'mongodb' ? 'MongoDB' : 'JSON'})\n` +
          `🎬 Kinolar: <b>${s.movies.toLocaleString('uz')}</b>\n` +
          `👤 Foydalanuvchilar: <b>${s.users.toLocaleString('uz')}</b>\n` +
          `⭐ Sevimlilar: <b>${s.favorites.toLocaleString('uz')}</b>` +
          (a ? `\n🌐 Muqobil nomlar (AI): ${(a.total - a.pending).toLocaleString('uz')}/${a.total.toLocaleString('uz')}` : ''),
          { parse_mode: 'HTML' }
        );
      }
      case 'reload': {
        const count = await reloadMovies();
        return ctx.reply(`🔄 Qayta yuklandi: ${count.toLocaleString('uz')} ta kino`);
      }
      case 'cancel':
        sessions.delete(userId);
        return ctx.reply('❌ Bekor qilindi.', menuKeyboard());

      case 'skip':
        if (!session || session.mode !== 'add' || session.step !== arg) return null;
        next(session);
        return ask(ctx, session);
      case 'video':
        if (!session || session.step !== 'video') return null;
        if (arg === 'retry') return ctx.reply('🔗 Yangi havolani yuboring:');
        next(session);
        return ask(ctx, session);
      case 'g': {
        if (!session || session.step !== 'genres') return null;
        const all = [...new Set([...getGenres(), ...session.data.genres])];
        const genre = all[Number(arg)];
        if (!genre) return null;
        const list = session.data.genres;
        if (list.includes(genre)) list.splice(list.indexOf(genre), 1);
        else if (list.length < 6) list.push(genre);
        return ctx.editMessageReplyMarkup(genresKeyboard(list).reply_markup).catch(() => {});
      }
      case 'gdone':
        if (!session || session.step !== 'genres') return null;
        next(session);
        return ask(ctx, session);
      case 'q':
        if (!session || session.step !== 'quality') return null;
        session.data.quality = arg;
        next(session);
        return ask(ctx, session);
      case 'save': {
        if (!session || session.step !== 'confirm') return ctx.reply('Bu so‘rov eskirgan. /admin');
        sessions.delete(userId); // ikki marta bosilsa ikki kino bo'lmasin
        const d = session.data;
        try {
          const movie = await getAdmin().createMovie({
            title: d.title, videoUrl: d.videoUrl, poster: d.poster, year: d.year, rating: d.rating,
            quality: d.quality, genres: d.genres, description: d.description
          }, userId, { force: true });
          await ctx.reply(`✅ Kino qo‘shildi!\n🔑 Kod: <code>${movie.code}</code>`, { parse_mode: 'HTML', ...menuKeyboard() });
          return sendMovie(ctx, movie);
        } catch (error) {
          sessions.set(userId, session);
          return ctx.reply(`❗ Saqlab bo‘lmadi: ${error.message}`);
        }
      }
      case 'delask': {
        const movie = findByCode(arg);
        if (!movie) return ctx.reply('Kino topilmadi.');
        return ctx.reply(`“${movie.title}”${movie.year ? ` (${movie.year})` : ''} bazadan butunlay o‘chirilsinmi?`, Markup.inlineKeyboard([
          [Markup.button.callback('🗑 Ha, o‘chirish', `adm:delyes:${movie.code}`)],
          [cancelBtn]
        ]));
      }
      case 'delyes': {
        sessions.delete(userId);
        try {
          const movie = await getAdmin().deleteMovie(arg, userId);
          return ctx.reply(`✅ O‘chirildi: ${movie.title}`, menuKeyboard());
        } catch (error) {
          return ctx.reply(`❗ ${error.message}`);
        }
      }
      default:
        return null;
    }
  }));

  // Admin jarayonida yuborilgan matn/rasmlarni ushlab qolish (oddiy qidiruvdan oldin)
  bot.on(['text', 'photo', 'document'], async (ctx, next2) => {
    const session = ctx.from && sessions.get(ctx.from.id);
    if (!session || !isAdmin(ctx.from.id)) return next2();
    const text = ctx.message.text || '';
    if (text.startsWith('/')) return next2(); // buyruqlar (masalan /cancel) o'z joyida
    if (session.mode === 'add') return handleAddInput(ctx, session);
    if (session.mode === 'delete') return handleDeleteInput(ctx);
    return next2();
  });
}

module.exports = { registerAdminPanel };
