'use strict';

// Bot API 9.4+: tugmalarga rang (style). Eski Telegram ilovalari bu maydonni e'tiborsiz qoldiradi.
// primary = ko'k, success = yashil, danger = qizil.
const RULES = [
  [/^(🗑|❌)/u, 'danger'],
  [/^(⭐|➕|✅|➡️ Baribir|🎲|🎭)/u, 'success'],
  [/^(🤖|🎬|▶️|🖥|📥|🔎|🆕|✏️|➡️|🔁|👁|📊|🔄|⬅️|⏭|🧹|🛠)/u, 'primary']
];

function styleFor(text) {
  const value = String(text || '').trim();
  for (const [re, style] of RULES) if (re.test(value)) return style;
  return null;
}

function paint(button, fallback) {
  if (button == null) return button;
  if (typeof button === 'string') { // reply-klaviatura matni
    const style = styleFor(button) || fallback;
    return style ? { text: button, style } : button;
  }
  if (typeof button !== 'object' || button.style) return button;
  const style = styleFor(button.text) || (button.web_app ? 'primary' : fallback);
  return style ? { ...button, style } : button;
}

// reply_markup ichidagi barcha tugmalarni ranglaydi (asl obyektni o'zgartirmaydi)
function colorize(markup) {
  if (!markup || typeof markup !== 'object') return markup;
  if (Array.isArray(markup.inline_keyboard)) {
    // kino ro'yxati (movie:KOD) tugmalari ko'k bo'ladi
    return {
      ...markup,
      inline_keyboard: markup.inline_keyboard.map((row) => row.map((b) =>
        paint(b, b && /^movie:/.test(String(b.callback_data || '')) ? 'primary' : null)))
    };
  }
  if (Array.isArray(markup.keyboard)) {
    return { ...markup, keyboard: markup.keyboard.map((row) => row.map((b) => paint(b, null))) };
  }
  return markup;
}

// Telegraf'ning barcha API chaqiruvlariga ulanadi: ctx.reply, telegram.sendVideo, editMessageReplyMarkup...
function installButtonColors(telegram) {
  if (!telegram || telegram.__buttonColors) return;
  const original = telegram.callApi.bind(telegram);
  telegram.callApi = (method, payload = {}, ...rest) => {
    if (payload && payload.reply_markup) {
      let markup = payload.reply_markup;
      if (typeof markup === 'string') { try { markup = JSON.parse(markup); } catch { markup = null; } }
      if (markup) payload = { ...payload, reply_markup: colorize(markup) };
    }
    return original(method, payload, ...rest);
  };
  telegram.__buttonColors = true;
}

module.exports = { styleFor, colorize, installButtonColors };
