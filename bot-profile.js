// Bot profili: nom, bio (qisqa tavsif) va tavsif.
// Bot har ishga tushganda Telegram'dagi qiymatlarni tekshiradi va farq qilsa qayta yozadi:
// token yangilansa yoki kimdir BotFather'da o'zgartirib yuborsa ham profil o'zi tiklanadi.

const OWNER = '@' + String(process.env.OWNER_USERNAME || 'habibullayev_28').replace(/^@/, '');

const PROFILE = {
  name: 'Kinochi Bot',
  // Bio: bot profilida va ulashilgan havolada ko'rinadi (≤120 belgi)
  shortDescription: `🎬 O‘zbek tilidagi kinolar: tezkor qidiruv, AI yordamchi va Mini App. 👤 Egasi: ${OWNER}`,
  // Tavsif: bo'sh chatda «Start»dan oldin ko'rinadi (≤512 belgi)
  description: [
    '🎬 Kinochi Bot — o‘zbek tilidagi kinolar olami!',
    '',
    '🔎 Kino nomini yoki kodini yozing — darhol topib beraman',
    '✨ AI qidiruv: syujetini tasvirlab bering, kinoni o‘zim topaman',
    '🤖 AI yordamchi: yozing yoki gapiring 🎤 — javob beraman, rasm chizaman 🎨, rasm va video parchadan kinoni topaman 🎞',
    '🎭 Janrlar, ⭐ reyting, 🆕 yangi kinolar, 🎲 tasodifiy kino',
    '📱 Mini App: qulay katalog va to‘g‘ridan-to‘g‘ri tomosha',
    '',
    `👤 Bot egasi: ${OWNER}`,
    '',
    '▶️ Boshlash uchun «Start» tugmasini bosing!'
  ].join('\n')
};

const FIELDS = [
  ['getMyName', 'setMyName', 'name', 'name'],
  ['getMyShortDescription', 'setMyShortDescription', 'short_description', 'shortDescription'],
  ['getMyDescription', 'setMyDescription', 'description', 'description']
];

async function syncBotProfile(telegram) {
  const changed = [];
  for (const [getter, setter, key, field] of FIELDS) {
    try {
      const current = await telegram.callApi(getter, {});
      if (current?.[key] === PROFILE[field]) continue;
      await telegram.callApi(setter, { [key]: PROFILE[field] });
      changed.push(key);
    } catch (error) {
      // setMyName'ning cheklovi qattiq (429) — keyingi ishga tushishda yana urinadi
      console.warn(`Bot profili (${key}) yangilanmadi:`, error.message);
    }
  }
  if (changed.length) console.log(`Bot profili yangilandi: ${changed.join(', ')}`);
}

module.exports = { PROFILE, OWNER, syncBotProfile };
