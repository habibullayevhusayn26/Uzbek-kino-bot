'use strict';

// Premium (custom) emoji — Bot API 9.4+: bot egasida Telegram Premium bo'lsa, bot shaxsiy chat va
// guruhlarga yuboradigan xabarlarda premium emoji ishlatishi mumkin. Tugmalarda esa emoji
// matn oldidagi ikonka (icon_custom_emoji_id) bo'lib chiqadi.
// Barcha API chaqiruvlariga avtomatik qo'llanadi: kodda oddiy emoji yozilaveradi.
// O'chirish: PREMIUM_EMOJI=off. Telegram rad etsa — xabar oddiy emoji bilan qayta yuboriladi.

const EMOJI_IDS = {
  '🎬': '5375464961822695044',
  '⭐': '5463289097336405244',
  '🎭': '5359441070201513074',
  '🔎': '5258396243666681152',
  '🤖': '5974286039718567531',
  '🎲': '5974411534367989550',
  '🆕': '5294524383279198295',
  '▶': '5974561351417212974',
  '📥': '5433811242135331842',
  '📩': '5271467139113464728',
  '🧹': '5974057212450967530',
  '⬅': '5274183869136939448',
  '➡': '5271489614677324421',
  '🎤': '5391155671355910111',
  '🖼': '5971957540378910955',
  '🎨': '5431456208487716895',
  '🎞': '5262752659059779383',
  '🍿': '5190444913241634592',
  '📅': '5271549546650973164',
  '📺': '5373330964372004748',
  '🔗': '5393243708361567810',
  '👇': '5470177992950946662',
  '✨': '5463297803235113601',
  '💡': '5422439311196834318',
  '🌐': '5272014528400373501',
  'ℹ': '5974375834599825576',
  '👤': '5271733122143135315',
  '🛠': '5215392879320505675',
  '➕': '5397916757333654639',
  '✏': '5395444784611480792',
  '🗑': '5976383044615934151',
  '📊': '5231476153159546957',
  '🔄': '5264727218734524899',
  '🔁': '5391007718322487744',
  '🖥': '5274274806479502755',
  '👁': '5424892643760937442',
  '👀': '5424885441100782420',
  '📝': '5370546867786523009',
  '🔑': '5330115548900501467',
  '✅': '5212932275376759608',
  '❌': '5391126096211110962',
  '❗': '5274099962655816924',
  '⚠': '5420323339723881652',
  '⏳': '5213452215527677338',
  '⌛': '5386367538735104399',
  '😅': '5373015670822804395',
  '😔': '6008047819854712233',
  '🙂': '5026477415661045056',
  '😊': '5388743385794228775',
  '😤': '5451703324271191168',
  '🙄': '5370669532052461802',
  '🙅': '5456423381660343251',
  '🤔': '5465211563352792504',
  '😄': '5373330410321223066',
  '😂': '5026505238459189084',
  '🎉': '5461151367559141950',
  '🔥': '5424972470023104089',
  '🥳': '5328273248448686763',
  '🤗': '5373192254108211756',
  '❤': '5192703086786788601',
  '😡': '5327924389730066439',
  '🤬': '5192693981456121442'
};

// Shu metodlardagi matn/izoh/tugmalar o'zgartiriladi (profil, menyu tugmasi, toast'lar — yo'q)
const METHODS = new Set([
  'sendMessage', 'editMessageText', 'sendPhoto', 'sendVideo', 'sendAnimation', 'sendDocument',
  'sendAudio', 'sendVoice', 'editMessageCaption', 'editMessageReplyMarkup', 'copyMessage', 'sendMediaGroup'
]);

const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const keys = Object.keys(EMOJI_IDS).sort((a, b) => b.length - a.length);
// emoji + ixtiyoriy variation selector (U+FE0F)
const EMOJI_RE = keys.length ? new RegExp(`(${keys.map(escapeRe).join('|')})\\uFE0F?`, 'gu') : null;
const LEAD_RE = keys.length ? new RegExp(`^(${keys.map(escapeRe).join('|')})\\uFE0F?\\s*`, 'u') : null;

let enabled = String(process.env.PREMIUM_EMOJI || '').toLowerCase() !== 'off' && keys.length > 0;

// Tugma matnidan emoji olib tashlanadi (ikonka bo'lib chiqadi) — foydalanuvchi bosganda bot
// emojisiz matnni oladi. Shu xarita orqali asl matn tiklanadi, bot.hears('🎬 ...') buzilmaydi.
const labels = new Map(); // emojisiz matn → asl matn

// Oddiy matn → custom_emoji entity'lar (offset/length — UTF-16 birliklarida, JS satri bilan bir xil)
function plainEntities(text) {
  const out = [];
  if (!EMOJI_RE) return out;
  for (const m of String(text).matchAll(EMOJI_RE)) {
    out.push({ type: 'custom_emoji', offset: m.index, length: m[0].length, custom_emoji_id: EMOJI_IDS[m[1]] });
  }
  return out;
}

// HTML → <tg-emoji>. Teglar ichiga, <code>/<pre> ichiga va mavjud <tg-emoji> ichiga tegmaydi.
function htmlWithEmoji(html) {
  let skip = 0;
  return String(html).split(/(<[^>]*>)/).map((part) => {
    if (part.startsWith('<')) {
      const tag = part.match(/^<\s*(\/)?\s*(code|pre|tg-emoji)\b/i);
      if (tag) skip += tag[1] ? -1 : 1;
      if (skip < 0) skip = 0;
      return part;
    }
    if (skip) return part;
    return part.replace(EMOJI_RE, (all, e) => `<tg-emoji emoji-id="${EMOJI_IDS[e]}">${all}</tg-emoji>`);
  }).join('');
}

function premiumText(payload, field, entitiesField) {
  const text = payload[field];
  if (typeof text !== 'string' || !text) return payload;
  const mode = String(payload.parse_mode || '');
  if (/^html$/i.test(mode)) {
    const html = htmlWithEmoji(text);
    return html === text ? payload : { ...payload, [field]: html };
  }
  if (mode) return payload; // Markdown — botda ishlatilmaydi, tegmaymiz
  const extra = plainEntities(text);
  if (!extra.length) return payload;
  const existing = Array.isArray(payload[entitiesField]) ? payload[entitiesField] : [];
  // ichma-ich bo'lish mumkin (masalan, qalin matn ichida emoji); faqat qisman kesishganlari o'tkazib yuboriladi
  const crosses = (e, x) => e.offset < x.offset + x.length && x.offset < e.offset + e.length &&
    !(e.offset >= x.offset && e.offset + e.length <= x.offset + x.length) && !(x.offset >= e.offset && x.offset + x.length <= e.offset + e.length);
  const free = extra.filter((e) => !existing.some((x) => crosses(e, x) || (x.type === 'custom_emoji' && x.offset === e.offset)));
  if (!free.length) return payload;
  return { ...payload, [entitiesField]: [...existing, ...free].sort((a, b) => a.offset - b.offset) };
}

function premiumButton(button) {
  if (button == null) return button;
  const obj = typeof button === 'string' ? { text: button } : button;
  if (typeof obj !== 'object' || obj.icon_custom_emoji_id || typeof obj.text !== 'string') return button;
  const m = obj.text.match(LEAD_RE);
  if (!m) return button;
  const rest = obj.text.slice(m[0].length).trim();
  if (!rest) return button; // faqat emojidan iborat tugma — o'zgartirmaymiz
  if (typeof button === 'string' || !('callback_data' in obj || 'url' in obj || 'web_app' in obj)) labels.set(rest, obj.text);
  return { ...obj, text: rest, icon_custom_emoji_id: EMOJI_IDS[m[1]] };
}

function premiumMarkup(markup) {
  if (!markup || typeof markup !== 'object') return markup;
  if (Array.isArray(markup.inline_keyboard)) {
    return { ...markup, inline_keyboard: markup.inline_keyboard.map((row) => row.map(premiumButton)) };
  }
  if (Array.isArray(markup.keyboard)) {
    return { ...markup, keyboard: markup.keyboard.map((row) => row.map(premiumButton)) };
  }
  return markup;
}

/** API so'rovi parametrlarini premium emoji bilan qaytaradi (asl obyekt o'zgarmaydi) */
function premiumize(method, payload) {
  if (!enabled || !EMOJI_RE || !payload || typeof payload !== 'object' || !METHODS.has(method)) return payload;
  let p = payload;
  p = premiumText(p, 'text', 'entities');
  p = premiumText(p, 'caption', 'caption_entities');
  if (p.reply_markup) {
    let markup = p.reply_markup;
    if (typeof markup === 'string') { try { markup = JSON.parse(markup); } catch { markup = null; } }
    if (markup) {
      const next = premiumMarkup(markup);
      if (next !== markup) p = { ...p, reply_markup: next };
    }
  }
  return p;
}

// 400 — premium emoji sabab bo'lishi mumkin. Aniq bilish uchun oddiy variant bilan qayta yuboriladi:
// u o'tsa — aybdor premium emoji (o'chiriladi), u ham yiqilsa — boshqa xato (masalan, HTML buzilgan).
const isEmojiError = (error) => error?.response?.error_code === 400;

function disable(reason) {
  if (!enabled) return;
  enabled = false;
  console.warn(`Premium emoji o‘chirildi (Telegram rad etdi: ${reason}). Bot egasida Telegram Premium borligini tekshiring.`);
}

// Telegraf telegram obyektiga ulanadi. installButtonColors'dan OLDIN chaqiring:
// shunda avval rang (emoji bo'yicha) qo'yiladi, keyin emoji ikonkaga aylanadi.
function installPremiumEmoji(telegram) {
  if (!telegram || telegram.__premiumEmoji) return;
  const original = telegram.callApi.bind(telegram);
  telegram.callApi = async (method, payload = {}, ...rest) => {
    const changed = premiumize(method, payload);
    if (changed === payload) return original(method, payload, ...rest);
    try {
      return await original(method, changed, ...rest);
    } catch (error) {
      if (!isEmojiError(error)) throw error;
      const result = await original(method, payload, ...rest); // oddiy emoji bilan qayta (yiqilsa — o'z xatosi chiqadi)
      disable(error.response?.description || error.message);
      return result;
    }
  };
  telegram.__premiumEmoji = true;
}

// Ishga tushishda ma'lum reply-tugmalarni ro'yxatga olish (server qayta ishga tushsa ham eski klaviatura ishlasin)
function registerLabels(texts) {
  for (const t of texts) premiumButton(String(t));
}

// Kelgan matnni asl tugma matniga qaytaradi ("Tasodifiy kino" → "🎲 Tasodifiy kino")
function restoreLabel(text) {
  return labels.get(text) || null;
}

module.exports = { EMOJI_IDS, premiumize, installPremiumEmoji, restoreLabel, registerLabels, isEmojiError, disable, htmlWithEmoji, plainEntities };
