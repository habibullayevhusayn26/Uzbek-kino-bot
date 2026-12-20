// Botning o'zidagi admin panel: /admin menyu, kino qo'shish (bosqichma-bosqich), tahrirlash, o'chirish, statistika.
// Kino qo'shish/tahrirlash/o'chirish Mini App admin paneli bilan bir xil funksiyalar orqali bajariladi (admin.js).
const { Markup } = require('telegraf');

const esc = (v) => String(v ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const STEPS = ['title', 'video', 'poster', 'year', 'rating', 'genres', 'quality', 'description', 'confirm'];
const TOTAL = STEPS.length - 1;
// Bosqich nomi → admin.updateMovie maydoni
const FIELD_KEY = { title: 'title', video: 'videoUrl', poster: 'poster', year: 'year', rating: 'rating', genres: 'genres', quality: 'quality', description: 'description' };
const OPTIONAL = new Set(['poster', 'year', 'rating', 'genres', 'quality', 'description']);

function registerAdminPanel(bot, deps) {
  const { isAdmin, getAdmin, storage, findByCode, getGenres, search, sendMovie, webApp, reloadMovies, qualities, aiKeys, aiPrompt, aiVoice } = deps;
  const VOICE_INFO = {
    Zephyr: 'yorqin', Kore: 'qat’iy', Leda: 'yosh', Aoede: 'yengil', Callirrhoe: 'bosiq', Autonoe: 'yorqin', Despina: 'nozik',
    Erinome: 'tiniq', Laomedeia: 'quvnoq', Achernar: 'mayin', Gacrux: 'yetuk', Pulcherrima: 'dadil', Vindemiatrix: 'muloyim', Sulafat: 'iliq'
  };
  const VOICE_KIND = { normal: '🎙 Oddiy rejim', role: '💋 Sevgilim rejimi' };
  // userId -> { mode: 'add'|'edit'|'delete'|'editpick', step, data, code }
  const sessions = new Map();

  const cancelBtn = Markup.button.callback('❌ Bekor qilish', 'adm:cancel');
  const skipBtn = (session) => session.mode === 'edit'
    ? Markup.button.callback('🧹 Bo‘sh qoldirish', `adm:skip:${session.step}`)
    : Markup.button.callback('⏭ O‘tkazib yuborish', `adm:skip:${session.step}`);

  function menuKeyboard() {
    const rows = [
      [Markup.button.callback('➕ Kino qo‘shish', 'adm:add'), Markup.button.callback('✏️ Kino tahrirlash', 'adm:editpick')],
      [Markup.button.callback('🗑 Kino o‘chirish', 'adm:del'), Markup.button.callback('📊 Statistika', 'adm:stats')],
      [Markup.button.callback('🔄 Qayta yuklash', 'adm:reload')]
    ];
    if (aiKeys) rows[2].push(Markup.button.callback('🔑 Gemini kalitlari', 'adm:keys'));
    if (aiPrompt || aiVoice) {
      rows.push([
        ...(aiPrompt ? [Markup.button.callback('🧠 AI ko‘rsatmasi', 'adm:aiprompt')] : []),
        ...(aiVoice ? [Markup.button.callback('🔊 AI ovozi', 'adm:voice')] : [])
      ]);
    }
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

  // ---------- Gemini API kalitlari (soni cheklanmagan; biri limitga yetsa — keyingisi) ----------
  const bar = (pct) => '▓'.repeat(Math.round(pct / 10)) + '░'.repeat(10 - Math.round(pct / 10));
  const shortModel = (m) => String(m).replace(/^gemini-/, '');
  async function showKeys(ctx, note = '') {
    const list = aiKeys.list();
    const lines = list.map((k, i) => {
      const state = k.state === 'bad' ? '❌ ishlamayapti (yaroqsiz yoki bloklangan)'
        : k.state === 'limited' ? '⏳ limitda'
          : k.active ? '🟢 hozir ishlatilmoqda' : '✅ ishlayapti (zaxirada)';
      const rows = [`${i + 1}. <code>${esc(k.label)}</code> — ${state}${k.source === 'env' ? ' <i>(.env)</i>' : ''}`];
      // bugungi sarf: model bo'yicha, limit ma'lum bo'lsa — foiz va chiziq
      for (const u of k.used) {
        rows.push(u.limit
          ? `   • ${esc(shortModel(u.model))}: ${u.count}/${u.limit} — <b>${u.pct === 0 && u.count ? '&lt;1' : u.pct}%</b> ${bar(u.pct)}`
          : `   • ${esc(shortModel(u.model))}: ${u.count} ta so‘rov`);
      }
      if (!k.used.length && k.state !== 'bad') rows.push('   • bugun ishlatilmagan — 0%');
      for (const b of k.busy || []) rows.push(`   ⏳ ${esc(shortModel(b.model))}: limit tugagan, ~${b.hours} soatda tiklanadi`);
      return rows.join('\n');
    });
    const counts = { ok: list.filter((k) => k.state === 'ok').length, limited: list.filter((k) => k.state === 'limited').length, bad: list.filter((k) => k.state === 'bad').length };
    const text = `${note ? `${note}\n\n` : ''}🔑 <b>Gemini API kalitlari</b>: ${list.length} ta` +
      (list.length ? ` (✅ ${counts.ok} ishlayapti, ⏳ ${counts.limited} limitda, ❌ ${counts.bad} ishlamayapti)` : '') + '\n\n' +
      (lines.length ? lines.join('\n\n') : 'Hali kalit yo‘q — AI o‘chiq.') +
      '\n\nBitta kalitning kunlik limiti tugasa, bot avtomatik keyingisiga o‘tadi. Limitlar har kuni ~12:00–13:00 (Toshkent vaqti) yangilanadi.\n' +
      '📊 Foizlarni bot o‘zi sanaydi: kalit boshqa joyda ham ishlatilsa, haqiqiy sarf ko‘proq bo‘ladi.\n' +
      '💡 Har bir kalitni <b>alohida Google Cloud loyihasidan</b> oling: bitta loyihadagi kalitlar limitni bo‘lishadi.';
    const panel = list.filter((k) => k.source === 'panel');
    const rows = [];
    for (let i = 0; i < panel.length; i += 2) {
      rows.push(panel.slice(i, i + 2).map((k) => Markup.button.callback(`🗑 ${k.label}`, `adm:keydel:${k.id}`)));
    }
    rows.push([Markup.button.callback('➕ Kalit qo‘shish', 'adm:keyadd'), Markup.button.callback('🔄 Yangilash', 'adm:keys')]);
    rows.push([Markup.button.callback('⬅️ Admin menyu', 'adm:menu')]);
    return ctx.reply(text, { parse_mode: 'HTML', link_preview_options: { is_disabled: true }, ...Markup.inlineKeyboard(rows) });
  }

  // ---------- AI ko'rsatmasi (hamma foydalanuvchilar uchun) ----------
  async function showAiPrompt(ctx, note = '') {
    const current = aiPrompt.get();
    const body = current
      ? `Hozirgi ko‘rsatma (${current.length}/${aiPrompt.max} belgi):\n<blockquote expandable>${esc(current)}</blockquote>`
      : 'Hozircha ko‘rsatma yo‘q — AI odatiy uslubda ishlayapti.';
    const rows = [[Markup.button.callback(current ? '✏️ Almashtirish' : '✏️ Ko‘rsatma yozish', 'adm:aipromptset')]];
    if (current) {
      rows[0].push(Markup.button.callback('➕ Qo‘shimcha', 'adm:aipromptadd'));
      rows.push([Markup.button.callback('🗑 O‘chirish', 'adm:aipromptdel')]);
    }
    rows.push([Markup.button.callback('⬅️ Admin panel', 'adm:menu')]);
    return ctx.reply(
      `${note ? `${note}\n\n` : ''}🧠 <b>AI ko‘rsatmasi</b>\nBu yerda yozganingiz bo‘yicha AI <b>barcha foydalanuvchilarga</b> javob beradi: xarakteri, uslubi, nimani gapirishi, nimani qilmasligi.\n\n${body}`,
      { parse_mode: 'HTML', ...Markup.inlineKeyboard(rows) }
    );
  }

  // ---------- AI ovozi ----------
  function showVoices(ctx, note = '') {
    const line = (kind) => `${VOICE_KIND[kind]}: <b>${esc(aiVoice.get(kind))}</b>${VOICE_INFO[aiVoice.get(kind)] ? ` (${VOICE_INFO[aiVoice.get(kind)]})` : ''}`;
    return ctx.reply(
      `${note ? `${note}\n\n` : ''}🔊 <b>AI ovozi</b>\nAI ovozli javob berganda shu ovozlar ishlatiladi.\n\n${line('normal')}\n${line('role')}`,
      {
        parse_mode: 'HTML',
        ...Markup.inlineKeyboard([
          [Markup.button.callback('🎙 Oddiy rejim ovozi', 'adm:vpick:normal')],
          [Markup.button.callback('💋 Sevgilim ovozi', 'adm:vpick:role')],
          [Markup.button.callback('⬅️ Admin panel', 'adm:menu')]
        ])
      }
    );
  }
  function pickVoice(ctx, kind) {
    const list = aiVoice.lists[kind] || [];
    const current = aiVoice.get(kind);
    const buttons = list.map((v) => Markup.button.callback(`${v === current ? '✅ ' : ''}${v} — ${VOICE_INFO[v] || ''}`, `adm:vset:${kind}:${v}`));
    const rows = [];
    for (let i = 0; i < buttons.length; i += 2) rows.push(buttons.slice(i, i + 2));
    rows.push([Markup.button.callback('⬅️ Orqaga', 'adm:voice')]);
    return ctx.reply(`${VOICE_KIND[kind]} uchun ovozni tanlang — tanlaganingizdan keyin namuna yuboraman 🎧`, Markup.inlineKeyboard(rows));
  }

  async function handleAiPromptInput(ctx, session) {
    const text = String(ctx.message.text || '').trim();
    if (!text) return ctx.reply('❗ Ko‘rsatmani matn qilib yuboring.', Markup.inlineKeyboard([[cancelBtn]]));
    const next = session.append && aiPrompt.get() ? `${aiPrompt.get()}\n${text}` : text;
    if (next.length > aiPrompt.max) {
      return ctx.reply(`❗ Juda uzun: ${next.length} belgi. Eng ko‘pi ${aiPrompt.max} belgi — qisqartirib yuboring.`, Markup.inlineKeyboard([[cancelBtn]]));
    }
    sessions.delete(ctx.from.id);
    try {
      await aiPrompt.set(next);
    } catch (error) {
      return ctx.reply(`❗ Saqlanmadi: ${esc(error.message)}`, { parse_mode: 'HTML' });
    }
    return showAiPrompt(ctx, '✅ Saqlandi! Endi AI hamma foydalanuvchilarga shu ko‘rsatma bo‘yicha javob beradi.');
  }

  async function handleKeyInput(ctx) {
    const text = ctx.message.text || '';
    // kalit chatda ochiq qolmasin — admin xabarini o'chiramiz
    await ctx.deleteMessage().catch(() => {});
    const waiting = await ctx.reply('⏳ Kalit tekshirilmoqda...').catch(() => null);
    const results = await aiKeys.add(text).catch((error) => [{ label: '', ok: false, message: error.message }]);
    if (waiting) ctx.telegram.deleteMessage(ctx.chat.id, waiting.message_id).catch(() => {});
    if (!results.length) {
      return ctx.reply('❗ Kalit topilmadi. Google AI Studio’dan olingan kalitni yuboring (bir nechtasini har birini yangi qatorga).', Markup.inlineKeyboard([[cancelBtn]]));
    }
    sessions.delete(ctx.from.id);
    const note = results.map((r) => r.ok ? `✅ <code>${esc(r.label)}</code> qo‘shildi` : `❌ <code>${esc(r.label)}</code>: ${esc(r.message)}`).join('\n') +
      '\n🔒 Xabaringiz xavfsizlik uchun chatdan o‘chirildi.';
    return showKeys(ctx, note);
  }

  // ---------- kino qo'shish / tahrirlash bosqichlari ----------
  function genresKeyboard(selected) {
    const all = [...new Set([...getGenres(), ...selected])];
    const rows = [];
    for (let i = 0; i < all.length; i += 3) {
      rows.push(all.slice(i, i + 3).map((g) => Markup.button.callback(`${selected.includes(g) ? '✅ ' : ''}${g}`, `adm:g:${all.indexOf(g)}`)));
    }
    rows.push([Markup.button.callback('➡️ Tayyor', 'adm:gdone'), cancelBtn]);
    return Markup.inlineKeyboard(rows);
  }

  // Tahrirlashda maydonning hozirgi qiymatini ko'rsatish
  function currentHint(session) {
    if (session.mode !== 'edit') return '';
    const movie = findByCode(session.code);
    if (!movie) return '';
    const e = getAdmin().editable(movie);
    const value = {
      title: e.title, video: e.videoUrl, poster: e.poster, year: e.year, rating: e.rating,
      genres: e.genres.join(', '), quality: e.quality, description: e.description
    }[session.step];
    const text = value == null || value === '' ? '—' : String(value);
    return `\n\nHozirgi: <code>${esc(text.length > 300 ? `${text.slice(0, 300)}…` : text)}</code>`;
  }

  async function ask(ctx, session) {
    const editing = session.mode === 'edit';
    const head = editing ? '✏️ ' : `<b>${STEPS.indexOf(session.step) + 1}/${TOTAL}</b> `;
    const hint = currentHint(session);
    const optional = OPTIONAL.has(session.step) ? [[skipBtn(session)]] : [];
    const reply = (text, keyboard) => ctx.reply(`${head}${text}${hint}`, { parse_mode: 'HTML', ...keyboard });

    switch (session.step) {
      case 'title':
        return reply(editing ? '🎬 Yangi nomni yuboring:' : '🎬 Kino nomini yuboring:', Markup.inlineKeyboard([[cancelBtn]]));
      case 'video':
        return reply('🔗 Video havolasini yuboring (mp4 yoki m3u8, https://...):', Markup.inlineKeyboard([[cancelBtn]]));
      case 'poster':
        return reply('🖼 Poster: <b>rasm yuboring</b> yoki rasm havolasini yozing:', Markup.inlineKeyboard([...optional, [cancelBtn]]));
      case 'year':
        return reply('📅 Chiqqan yili (masalan: 2024):', Markup.inlineKeyboard([...optional, [cancelBtn]]));
      case 'rating':
        return reply('⭐ Reyting (0–10, masalan: 7.8):', Markup.inlineKeyboard([...optional, [cancelBtn]]));
      case 'genres':
        return reply('🎭 Janrlarni tanlang (yangi janr bo‘lsa — yozib yuboring):', genresKeyboard(session.data.genres));
      case 'quality': {
        const rows = [];
        for (let i = 0; i < qualities.length; i += 3) {
          rows.push(qualities.slice(i, i + 3).map((q) => Markup.button.callback(`${editing && session.data.quality === q ? '✅ ' : ''}${q}`, `adm:q:${q}`)));
        }
        rows.push([skipBtn(session), cancelBtn]);
        return reply('📺 Sifatni tanlang:', Markup.inlineKeyboard(rows));
      }
      case 'description':
        return reply('📝 Qisqacha tavsif yozing:', Markup.inlineKeyboard([...optional, [cancelBtn]]));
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

  // ---------- tahrirlash kartasi ----------
  function editKeyboard(code) {
    const b = (text, field) => Markup.button.callback(text, `adm:ef:${field}:${code}`);
    return Markup.inlineKeyboard([
      [b('🎬 Nom', 'title'), b('🔗 Video', 'video')],
      [b('🖼 Poster', 'poster'), b('📅 Yil', 'year')],
      [b('⭐ Reyting', 'rating'), b('🎭 Janr', 'genres')],
      [b('📺 Sifat', 'quality'), b('📝 Tavsif', 'description')],
      [Markup.button.callback('👁 Ko‘rish', `adm:view:${code}`), Markup.button.callback('🗑 O‘chirish', `adm:delask:${code}`)],
      [Markup.button.callback('⬅️ Admin menyu', 'adm:menu')]
    ]);
  }

  async function showEditCard(ctx, code, note = '') {
    const movie = findByCode(code);
    if (!movie) return ctx.reply('Kino topilmadi.');
    const e = getAdmin().editable(movie);
    const lines = [
      note,
      `✏️ <b>Tahrirlash</b> — qaysi maydonni o‘zgartiramiz?`,
      '',
      `🎬 <b>${esc(e.title)}</b>`,
      `🔑 Kod: <code>${esc(e.code)}</code>`,
      `🔗 Video: ${e.videoUrl ? esc(e.videoUrl.length > 80 ? `${e.videoUrl.slice(0, 80)}…` : e.videoUrl) : '—'}`,
      `🖼 Poster: ${e.poster ? 'bor' : '—'}`,
      `📅 Yil: ${e.year || '—'}   ⭐ Reyting: ${e.rating ?? '—'}   📺 ${e.quality || '—'}`,
      `🎭 Janr: ${esc(e.genres.join(', ')) || '—'}`,
      `📝 ${e.description ? esc(e.description.length > 200 ? `${e.description.slice(0, 200)}…` : e.description) : '—'}`
    ].filter((l, i) => i !== 0 || l);
    return ctx.reply(lines.join('\n'), { parse_mode: 'HTML', disable_web_page_preview: true, ...editKeyboard(e.code) });
  }

  function startEditField(ctx, code, step) {
    const movie = findByCode(code);
    if (!movie || !FIELD_KEY[step]) return ctx.reply('Kino topilmadi.');
    const e = getAdmin().editable(movie);
    const session = { mode: 'edit', code: e.code, step, data: { genres: [...e.genres], quality: e.quality } };
    sessions.set(ctx.from.id, session);
    return ask(ctx, session);
  }

  async function commitEdit(ctx, session) {
    const userId = ctx.from.id;
    const key = FIELD_KEY[session.step];
    const value = session.data[key];
    sessions.delete(userId);
    try {
      const { movie, changed } = await getAdmin().updateMovie(session.code, { [key]: value }, userId, { force: true });
      return showEditCard(ctx, movie.code, changed.length ? '✅ <b>Saqlandi</b>\n' : 'ℹ️ O‘zgarish yo‘q\n');
    } catch (error) {
      sessions.set(userId, session);
      return ctx.reply(`❗ Saqlab bo‘lmadi: ${error.message}`);
    }
  }

  // Qiymat qabul qilingandan keyin: qo'shishda — keyingi bosqich, tahrirlashda — saqlash
  function advance(ctx, session) {
    if (session.mode === 'edit') return commitEdit(ctx, session);
    session.step = STEPS[STEPS.indexOf(session.step) + 1];
    return ask(ctx, session);
  }

  async function handleStepInput(ctx, session) {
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
            [Markup.button.callback('➡️ Baribir saqlash', 'adm:video:force')],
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
            return ctx.reply(`❗ Posterni saqlab bo‘lmadi: ${error.message}. Boshqa rasm yuboring.`);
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
        if (!text || !Number.isFinite(rating) || rating < 0 || rating > 10) return ctx.reply('❗ Reyting 0 dan 10 gacha bo‘lsin:');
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
    return advance(ctx, session);
  }

  // ---------- kino tanlash (o'chirish yoki tahrirlash uchun) ----------
  async function handleFindInput(ctx, session) {
    const text = (ctx.message.text || '').trim();
    if (!text) return ctx.reply('Kino kodi yoki nomini yozing.');
    const exact = findByCode(text);
    const found = exact ? [exact] : search.search(text, { limit: 6 }).map((r) => r.movie);
    if (!found.length) return ctx.reply('Hech narsa topilmadi. Boshqacha yozib ko‘ring:');
    const editing = session.mode === 'editpick';
    return ctx.reply(editing ? 'Qaysi kinoni tahrirlaymiz?' : 'Qaysi kinoni o‘chiramiz?', Markup.inlineKeyboard([
      ...found.map((m) => [Markup.button.callback(
        `${editing ? '✏️' : '🗑'} ${m.title.slice(0, 40)}${m.year ? ` (${m.year})` : ''}`,
        `adm:${editing ? 'edit' : 'delask'}:${m.code}`
      )]),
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
  // /edit KOD — kinoni darhol tahrirlash
  bot.command('edit', adminOnly(async (ctx) => {
    const code = (ctx.message.text.split(/\s+/)[1] || '').trim();
    if (!code) {
      sessions.set(ctx.from.id, { mode: 'editpick' });
      return ctx.reply('✏️ Tahrirlanadigan kino kodi yoki nomini yozing:', Markup.inlineKeyboard([[cancelBtn]]));
    }
    sessions.delete(ctx.from.id);
    return showEditCard(ctx, code);
  }));

  bot.action(/^adm:(.+)$/, adminOnly(async (ctx) => {
    const [action, arg] = [ctx.match[1].split(':')[0], ctx.match[1].split(':').slice(1).join(':')];
    const userId = ctx.from.id;
    const session = sessions.get(userId);
    await ctx.answerCbQuery().catch(() => {});

    switch (action) {
      case 'menu':
        return showMenu(ctx);
      case 'keys':
        sessions.delete(userId);
        return aiKeys ? showKeys(ctx) : null;
      case 'voice':
        return aiVoice ? showVoices(ctx) : null;
      case 'vpick':
        return aiVoice && VOICE_KIND[arg] ? pickVoice(ctx, arg) : null;
      case 'vset': {
        if (!aiVoice) return null;
        const [kind, voice] = arg.split(':');
        try {
          await aiVoice.set(kind, voice);
        } catch (error) {
          return ctx.reply(`❗ ${esc(error.message)}`, { parse_mode: 'HTML' });
        }
        await ctx.reply(`✅ ${VOICE_KIND[kind]} ovozi: <b>${esc(voice)}</b>. Namuna tayyorlanmoqda...`, { parse_mode: 'HTML' });
        ctx.sendChatAction('record_voice').catch(() => {});
        const sent = await aiVoice.sample(ctx, kind).catch(() => false);
        return showVoices(ctx, sent ? '' : '⚠️ Namuna yuborilmadi (ovoz limiti tugagan bo‘lishi mumkin) — ovoz baribir saqlandi.');
      }
      case 'aiprompt':
        sessions.delete(userId);
        return aiPrompt ? showAiPrompt(ctx) : null;
      case 'aipromptset':
      case 'aipromptadd':
        if (!aiPrompt) return null;
        sessions.set(userId, { mode: 'aiprompt', append: action === 'aipromptadd' });
        return ctx.reply(
          action === 'aipromptadd'
            ? '➕ Ko‘rsatmaga qo‘shiladigan matnni yuboring.'
            : '✏️ AI qanday ishlashini yozing. Masalan:\n\n<i>«Sening isming Kinochi. Hammaga «sen» deb, do‘stona va hazil bilan gapir. Javoblar juda qisqa bo‘lsin. Har javob oxirida bitta kino tavsiya qil. Siyosat haqida gapirma.»</i>\n\n' + `Eng ko‘pi ${aiPrompt.max} belgi.`,
          { parse_mode: 'HTML', ...Markup.inlineKeyboard([[cancelBtn]]) }
        );
      case 'aipromptdel':
        if (!aiPrompt) return null;
        return ctx.reply('🗑 AI ko‘rsatmasini o‘chiraymi? AI odatiy uslubiga qaytadi.', Markup.inlineKeyboard([[Markup.button.callback('🗑 Ha, o‘chirish', 'adm:aipromptdelyes'), Markup.button.callback('⬅️ Yo‘q', 'adm:aiprompt')]]));
      case 'aipromptdelyes':
        if (!aiPrompt) return null;
        await aiPrompt.set('');
        return showAiPrompt(ctx, '🗑 Ko‘rsatma o‘chirildi.');
      case 'keyadd':
        if (!aiKeys) return null;
        sessions.set(userId, { mode: 'keyadd' });
        return ctx.reply(
          '🔑 Gemini API kalitini yuboring (bir nechtasini — har birini yangi qatorga).\n\n' +
          'Kalit olish: https://aistudio.google.com/apikey → «Create API key» → <b>yangi loyiha</b> tanlang.\n' +
          '🔒 Kalit tekshiriladi va xabaringiz chatdan o‘chiriladi.',
          { parse_mode: 'HTML', link_preview_options: { is_disabled: true }, ...Markup.inlineKeyboard([[cancelBtn]]) }
        );
      case 'keydel': {
        const k = aiKeys && aiKeys.list().find((x) => x.id === arg && x.source === 'panel');
        if (!k) return ctx.reply('Kalit topilmadi (allaqachon o‘chirilgan bo‘lishi mumkin).');
        return ctx.reply(`🗑 <code>${esc(k.label)}</code> kalitini o‘chiramizmi?`, {
          parse_mode: 'HTML',
          ...Markup.inlineKeyboard([[Markup.button.callback('🗑 Ha, o‘chirish', `adm:keydelyes:${arg}`), Markup.button.callback('⬅️ Yo‘q', 'adm:keys')]])
        });
      }
      case 'keydelyes': {
        const removed = aiKeys ? await aiKeys.remove(arg) : false;
        return showKeys(ctx, removed ? '✅ Kalit o‘chirildi.' : '❗ Kalit topilmadi.');
      }
      case 'add': {
        const s = { mode: 'add', step: 'title', data: { genres: [], rating: null, year: null, quality: '', description: '', poster: '' } };
        sessions.set(userId, s);
        return ask(ctx, s);
      }
      case 'del':
        sessions.set(userId, { mode: 'delete' });
        return ctx.reply('🗑 O‘chiriladigan kino kodi yoki nomini yozing:', Markup.inlineKeyboard([[cancelBtn]]));
      case 'editpick':
        sessions.set(userId, { mode: 'editpick' });
        return ctx.reply('✏️ Tahrirlanadigan kino kodi yoki nomini yozing:', Markup.inlineKeyboard([[cancelBtn]]));
      case 'edit':
        sessions.delete(userId);
        return showEditCard(ctx, arg);
      case 'ef': {
        const [field, code] = [arg.split(':')[0], arg.split(':').slice(1).join(':')];
        return startEditField(ctx, code, field);
      }
      case 'view':
        return sendMovie(ctx, findByCode(arg));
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
        // Tahrirlashdan chiqilsa — kino kartasiga qaytamiz
        if (session && session.mode === 'edit') return showEditCard(ctx, session.code, '❌ Bekor qilindi\n');
        return ctx.reply('❌ Bekor qilindi.', menuKeyboard());

      case 'skip': {
        if (!session || !['add', 'edit'].includes(session.mode) || session.step !== arg) return null;
        if (session.mode === 'edit') {
          // Tahrirlashda "bo'sh qoldirish" — maydonni tozalaydi
          const key = FIELD_KEY[session.step];
          session.data[key] = key === 'genres' ? [] : key === 'year' || key === 'rating' ? null : '';
        }
        return advance(ctx, session);
      }
      case 'video':
        if (!session || session.step !== 'video') return null;
        if (arg === 'retry') return ctx.reply('🔗 Yangi havolani yuboring:');
        return advance(ctx, session);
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
        return advance(ctx, session);
      case 'q':
        if (!session || session.step !== 'quality') return null;
        session.data.quality = arg;
        return advance(ctx, session);
      case 'save': {
        if (!session || session.mode !== 'add' || session.step !== 'confirm') return ctx.reply('Bu so‘rov eskirgan. /admin');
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
    if (session.mode === 'add' || session.mode === 'edit') return handleStepInput(ctx, session);
    if (session.mode === 'delete' || session.mode === 'editpick') return handleFindInput(ctx, session);
    if (session.mode === 'keyadd' && ctx.message.text) return handleKeyInput(ctx);
    if (session.mode === 'aiprompt' && ctx.message.text) return handleAiPromptInput(ctx, session);
    return next2();
  });
}

module.exports = { registerAdminPanel };
