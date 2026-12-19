// Fon vazifasi: har bir kino uchun muqobil nomlarni (inglizcha, ruscha, boshqa yozilishlar)
// Gemini bilan BIR MARTA yaratib, bazaga saqlaydi. Shundan keyin "Мстители", "Avengers"
// kabi qidiruvlar AI chaqirmasdan, lokal indeks orqali bir zumda topiladi.

const BATCH = 60; // bitta so'rovda nechta kino
const PAUSE_MS = Number(process.env.ALIASES_PAUSE_MS) || 4500; // so'rovlar orasida (bepul limitlar uchun)

function createAliasWorker({ gemini, storage, movies, onUpdated }) {
  let running = false;
  const queue = []; // admin yangi qo'shgan kinolar
  let stopped = false;

  const pending = () => movies.filter((m) => !Array.isArray(m.aliases));

  async function processBatch(batch) {
    const result = await gemini.generateAliases(batch);
    // AI javob bermagan kinoga ham [] yozamiz — qayta-qayta so'ralmasin
    const updates = batch.map((movie) => ({
      movie,
      aliases: (result.get(movie.code) || []).filter((x) => x.toLowerCase() !== String(movie.title).toLowerCase())
    }));
    await storage.updateMovies(updates.map(({ movie, aliases }) => ({ code: movie.code, fields: { aliases } })));
    for (const { movie, aliases } of updates) movie.aliases = aliases;
    onUpdated();
  }

  async function run() {
    if (running || !gemini) return;
    running = true;
    try {
      let list = pending();
      if (list.length) console.log(`Muqobil nomlar: ${list.length} ta kino uchun AI ishga tushdi (fonda)...`);
      let done = 0;
      let failures = 0;
      while (!stopped && (list = [...queue.splice(0), ...pending()]).length) {
        const batch = [...new Map(list.map((m) => [m.code, m])).values()].slice(0, BATCH);
        try {
          await processBatch(batch);
          done += batch.length;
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
      if (!pending().length && done) console.log('Muqobil nomlar: barcha kinolar tayyor ✅');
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
