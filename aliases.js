// Fon vazifasi: har bir kino uchun muqobil nomlarni (inglizcha, ruscha, boshqa yozilishlar)
// Gemini bilan BIR MARTA yaratib, bazaga saqlaydi. Shundan keyin "Мстители", "Avengers"
// kabi qidiruvlar AI chaqirmasdan, lokal indeks orqali bir zumda topiladi.

const BATCH = 60; // bitta so'rovda nechta kino
// 2-o'tish: birinchi marta bo'sh ([]) qolgan kinolar — kichikroq paket, to'liqroq tavsif.
// Avval AI paketdagi ba'zi kinolarni tashlab ketsa ham ularga [] yozilib, qayta so'ralmay qolardi.
const RETRY_BATCH = 25;
const VERSION = 2;
const PAUSE_MS = Number(process.env.ALIASES_PAUSE_MS) || 4500; // so'rovlar orasida (bepul limitlar uchun)

function createAliasWorker({ gemini, storage, movies, onUpdated }) {
  let running = false;
  const queue = []; // admin yangi qo'shgan kinolar
  let stopped = false;

  const skipped = new Map(); // code -> AI javobida necha marta tushib qolgan
  const needsRetry = (m) => Array.isArray(m.aliases) && !m.aliases.length && (m.aliasesV || 1) < VERSION;
  const pending = () => movies.filter((m) => !Array.isArray(m.aliases) || needsRetry(m));

  async function processBatch(batch, detailed) {
    const result = await gemini.generateAliases(batch, { detailed });
    const updates = [];
    for (const movie of batch) {
      if (!result.has(movie.code)) {
        // AI bu kinoni javobda tashlab ketdi — keyinroq yana so'raymiz (2 martadan keyin [] bilan yopamiz)
        const n = (skipped.get(movie.code) || 0) + 1;
        skipped.set(movie.code, n);
        if (n < 3) continue;
      }
      const title = String(movie.title).toLowerCase();
      updates.push({ movie, aliases: (result.get(movie.code) || []).filter((x) => x.toLowerCase() !== title) });
    }
    if (!updates.length) return { written: 0, named: 0 };
    await storage.updateMovies(updates.map(({ movie, aliases }) => ({ code: movie.code, fields: { aliases, aliasesV: VERSION } })));
    for (const { movie, aliases } of updates) { movie.aliases = aliases; movie.aliasesV = VERSION; }
    onUpdated();
    return { written: updates.length, named: updates.filter((u) => u.aliases.length).length };
  }

  async function run() {
    if (running || !gemini?.enabled) return;
    running = true;
    try {
      let list = pending();
      if (list.length) console.log(`Muqobil nomlar: ${list.length} ta kino uchun AI ishga tushdi (fonda)...`);
      let done = 0;
      let found = 0; // qayta urinishda nom topilganlar
      let failures = 0;
      while (!stopped && (list = [...queue.splice(0), ...pending()]).length) {
        // yangi kinolar (aliases yo'q) — katta paket; qayta urinish — kichik va batafsil
        const fresh = list.filter((m) => !Array.isArray(m.aliases));
        const detailed = !fresh.length;
        const batch = [...new Map((detailed ? list : fresh).map((m) => [m.code, m])).values()].slice(0, detailed ? RETRY_BATCH : BATCH);
        try {
          const { written, named } = await processBatch(batch, detailed);
          if (detailed) found += named;
          done += written;
          failures = 0;
          if (done % 600 < BATCH) console.log(`Muqobil nomlar: ${done} ta tayyor, ${pending().length} ta qoldi`);
        } catch (error) {
          failures++;
          console.warn(`Muqobil nomlar xatosi (${error.status || ''} ${error.message}). Keyinroq davom etadi.`);
          if (error.status === 401 || error.status === 403 || failures >= 5) break;
          await new Promise((r) => setTimeout(r, error.status === 429 ? 60000 : 15000));
          continue;
        }
        await new Promise((r) => setTimeout(r, PAUSE_MS));
      }
      if (!pending().length && done) console.log(`Muqobil nomlar: barcha kinolar tayyor ✅${found ? ` (qayta urinishda yana ${found} ta kino nom oldi)` : ''}`);
    } finally {
      running = false;
    }
  }

  return {
    start() {
      setTimeout(() => run().catch((e) => console.warn('Alias worker:', e.message)), 5000);
    },
    // Admin yangi kino qo'shganda
    add(movie) {
      queue.push(movie);
      run().catch((e) => console.warn('Alias worker:', e.message));
    },
    stop() {
      stopped = true;
    },
    stats: () => ({ pending: pending().length, total: movies.length, running })
  };
}

module.exports = { createAliasWorker };
