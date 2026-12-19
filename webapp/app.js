(() => {
  const tg = window.Telegram && window.Telegram.WebApp;
  const initData = (tg && tg.initData) || '';
  const inTelegram = Boolean(initData);

  const DESKTOP_PLATFORMS = ['tdesktop', 'macos', 'web', 'weba', 'webk', 'unigram'];
  const isDesktop = Boolean(tg && DESKTOP_PLATFORMS.includes(tg.platform));
  const canFullscreen = Boolean(tg && tg.isVersionAtLeast && tg.isVersionAtLeast('8.0') && tg.requestFullscreen);

  if (tg) {
    tg.ready();
    tg.expand();
    try { tg.setHeaderColor('bg_color'); } catch {}
    // Telefonda pastga surilganda ilova yopilib ketmasin (ro'yxatni aylantirishga xalaqit beradi)
    try { if (tg.isVersionAtLeast('7.7')) tg.disableVerticalSwipes(); } catch {}
  }

  // ---------- fullscreen (desktop'da avtomatik) ----------
  function updateFullscreenButton() {
    const btn = document.getElementById('fullscreen');
    if (!btn) return;
    btn.hidden = !canFullscreen;
    btn.textContent = tg && tg.isFullscreen ? '🗗' : '⛶';
    btn.title = tg && tg.isFullscreen ? 'Fullscreen’dan chiqish' : 'Fullscreen';
  }

  let fullscreenByUser = false;
  if (canFullscreen) {
    tg.onEvent('fullscreenChanged', updateFullscreenButton);
    tg.onEvent('fullscreenFailed', (event) => {
      // Desktop'da xato bo'lsa jim o'tamiz, foydalanuvchi o'zi bossa xabar ko'rsatamiz
      if (fullscreenByUser) toast('Fullscreen bu qurilmada ishlamadi');
      fullscreenByUser = false;
      console.warn('fullscreenFailed', event && event.error);
    });
    if (isDesktop && !tg.isFullscreen) {
      try { tg.requestFullscreen(); } catch {}
    }
  }

  // ---------- kino ko'rayotganda ekran o'chmasin / qulflanmasin ----------
  // Ekran yoniq tursa, telefon uxlamaydi va Telegram fonga o'tmaydi —
  // shuning uchun Telegram'ning avtoqulfi (passcode) ham ishga tushmaydi.
  const keepAwake = {
    sentinel: null,
    wanted: false,
    async on() {
      this.wanted = true;
      if (this.sentinel || !('wakeLock' in navigator) || document.visibilityState !== 'visible') return;
      try {
        this.sentinel = await navigator.wakeLock.request('screen');
        this.sentinel.addEventListener('release', () => { this.sentinel = null; });
        if (!this.wanted) this.off(); // so'rov paytida video to'xtagan bo'lsa
      } catch (error) {
        console.warn('Wake Lock olinmadi:', error && error.message);
      }
    },
    off() {
      this.wanted = false;
      if (this.sentinel) {
        this.sentinel.release().catch(() => {});
        this.sentinel = null;
      }
    }
  };
  // Ilova qayta ochilganda (masalan, boshqa oynadan qaytganda) qulfni tiklaymiz
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible' && keepAwake.wanted) keepAwake.on();
  });
  if (tg) tg.onEvent('activated', () => { if (keepAwake.wanted) keepAwake.on(); });

  const $ = (id) => document.getElementById(id);
  const grid = $('grid');
  const statusEl = $('status');
  const countEl = $('count');
  const searchEl = $('search');
  const sheet = $('sheet');
  const backdrop = $('backdrop');
  const detailEl = $('detail');
  const toastEl = $('toast');

  const PAGE = 30;
  const state = {
    tab: 'new',
    genre: '',
    q: '',
    offset: 0,
    total: 0,
    loading: false,
    done: false,
    requestId: 0,
    favCodes: new Set(),
    isAdmin: false,
    ai: false // true — Gemini AI qidiruv rejimi
  };

  // ---------- yordamchilar ----------
  function haptic(type = 'light') {
    try { tg && tg.HapticFeedback.impactOccurred(type); } catch {}
  }

  let toastTimer;
  function toast(text) {
    toastEl.textContent = text;
    toastEl.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { toastEl.hidden = true; }, 2200);
  }

  async function api(path, options = {}) {
    const res = await fetch(path, {
      ...options,
      headers: { 'X-Telegram-Init-Data': initData, ...(options.headers || {}) }
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || `Xato ${res.status}`);
    return data;
  }

  function el(tag, props = {}, children = []) {
    const node = document.createElement(tag);
    for (const [key, value] of Object.entries(props)) {
      if (key === 'class') node.className = value;
      else if (key === 'text') node.textContent = value;
      else if (key.startsWith('on')) node.addEventListener(key.slice(2), value);
      else node.setAttribute(key, value);
    }
    for (const child of [].concat(children)) if (child) node.append(child);
    return node;
  }

  function posterImg(src, alt) {
    const img = el('img', { alt: alt || '', loading: 'lazy', referrerpolicy: 'no-referrer' });
    if (src) img.src = src;
    img.addEventListener('error', () => { img.style.visibility = 'hidden'; }, { once: true });
    return img;
  }

  // ---------- ro'yxat ----------
  function card(movie) {
    const badges = [];
    if (movie.rating) badges.push(el('span', { class: 'badge', text: `★ ${movie.rating}` }));
    if (movie.quality) badges.push(el('span', { class: 'badge q', text: movie.quality }));
    return el('button', { class: 'card', onclick: () => openMovie(movie.code) }, [
      el('div', { class: 'poster' }, [posterImg(movie.poster, movie.title), ...badges]),
      el('div', { class: 'title', text: movie.title }),
      el('div', { class: 'meta', text: [movie.year, (movie.genre || '').split(',')[0]].filter(Boolean).join(' · ') })
    ]);
  }

  function skeletons(n = 9) {
    const frag = document.createDocumentFragment();
    for (let i = 0; i < n; i++) {
      frag.append(el('div', { class: 'card skeleton' }, [el('div', { class: 'poster' })]));
    }
    return frag;
  }

  function reset() {
    state.offset = 0;
    state.total = 0;
    state.done = false;
    state.requestId++;
    state.loading = false;
    grid.replaceChildren(skeletons());
    statusEl.textContent = state.ai && state.q ? '✨ AI qidirmoqda...' : '';
    countEl.textContent = '';
    updateAiButton();
    renderHero();
    load();
  }

  // AI natijalari keshi (bir xil so'rov qayta yozilsa — darhol)
  const aiCache = new Map();
  async function fetchAi(q) {
    const key = q.toLowerCase().replace(/\s+/g, ' ').trim();
    if (aiCache.has(key)) return aiCache.get(key);
    const data = await api(`/api/ai-search?q=${encodeURIComponent(q)}`);
    if (!data.aiError) {
      if (aiCache.size > 100) aiCache.delete(aiCache.keys().next().value);
      aiCache.set(key, data);
    }
    return data;
  }

  function renderAiCount(info) {
    countEl.textContent = info.aiError
      ? `⚠️ ${info.aiError} — oddiy qidiruv natijalari: ${state.total} ta`
      : `✨ AI natijalari: ${state.total} ta${info.note ? ' · ' + info.note : ''}`;
  }

  // Lokal natija ishonchsiz bo'lsa — AI fonda tekshiradi va topsa natijani almashtiradi
  async function upgradeWithAi(id, q) {
    try {
      const data = await fetchAi(q);
      if (id !== state.requestId || !data.ai || !data.items.length) {
        if (id === state.requestId) countEl.textContent = countEl.textContent.replace(' · ✨ AI tekshirmoqda…', '');
        return;
      }
      state.ai = true;
      state.done = true;
      state.total = data.total;
      state.aiInfo = data;
      grid.replaceChildren(...data.items.map(card));
      renderAiCount(data);
      statusEl.textContent = '';
      updateAiButton();
    } catch {
      if (id === state.requestId) countEl.textContent = countEl.textContent.replace(' · ✨ AI tekshirmoqda…', '');
    }
  }

  async function load() {
    if (state.loading || state.done) return;
    state.loading = true;
    const id = state.requestId;

    try {
      let items;
      if (state.tab === 'fav') {
        if (!inTelegram) throw new Error('Sevimlilar faqat Telegram ichida ishlaydi');
        const data = await api('/api/favorites');
        state.favCodes = new Set(data.codes);
        items = data.items.reverse();
        state.total = items.length;
        state.done = true;
      } else if (state.ai && state.q) {
        // Gemini AI qidiruv
        const data = await fetchAi(state.q);
        if (id !== state.requestId) return;
        items = data.items;
        state.total = data.total;
        state.done = true;
        state.aiInfo = data;
      } else {
        const params = new URLSearchParams({
          sort: state.tab,
          offset: state.offset,
          limit: PAGE
        });
        if (state.q) params.set('q', state.q);
        if (state.genre) params.set('genre', state.genre);
        const data = await api(`/api/movies?${params}`);
        items = data.items;
        state.total = data.total;
        const firstPage = state.offset === 0;
        state.offset += items.length;
        state.done = state.offset >= data.total || !items.length;
        // Topildi, lekin aniq emas (xato yozilgan, boshqa tilda...) — AI fonda yordam beradi
        state.needAi = Boolean(firstPage && data.total && state.q.length >= 3 && (data.topScore || 0) < 650);

        // Oddiy qidiruv hech narsa topmasa — avtomatik AI qidiruvga o'tamiz
        if (!data.total && state.q.length >= 3 && id === state.requestId) {
          state.ai = true;
          state.done = false;
          state.loading = false;
          statusEl.textContent = '✨ AI qidirmoqda...';
          updateAiButton();
          setTimeout(load, 0); // finally bloki tugagach
          return;
        }
      }

      if (id !== state.requestId) return;
      if (grid.querySelector('.skeleton')) grid.replaceChildren();
      grid.append(...items.map(card));
      const aiMode = state.ai && state.q && state.tab !== 'fav';
      if (aiMode) {
        renderAiCount(state.aiInfo || {});
      } else {
        countEl.textContent = state.total ? `${state.total.toLocaleString('uz')} ta kino` : '';
        if (state.needAi) {
          state.needAi = false;
          countEl.textContent += ' · ✨ AI tekshirmoqda…';
          upgradeWithAi(id, state.q);
        }
      }
      statusEl.textContent = !state.total
        ? (state.tab === 'fav' ? 'Sevimlilar ro‘yxati bo‘sh' : aiMode ? 'Bazadan mos kino topilmadi. Boshqacha yozib ko‘ring.' : 'Hech narsa topilmadi')
        : '';
    } catch (error) {
      if (id !== state.requestId) return;
      grid.querySelectorAll('.skeleton').forEach((n) => n.remove());
      statusEl.textContent = error.message;
      state.done = true;
    } finally {
      if (id === state.requestId) state.loading = false;
    }
  }

  new IntersectionObserver((entries) => {
    if (entries[0].isIntersecting) load();
  }, { rootMargin: '600px' }).observe($('sentinel'));

  // ---------- filtrlar ----------
  $('tabs').addEventListener('click', (event) => {
    const btn = event.target.closest('button[data-tab]');
    if (!btn || btn.dataset.tab === state.tab) return;
    haptic();
    document.querySelectorAll('#tabs button').forEach((b) => b.classList.toggle('active', b === btn));
    state.tab = btn.dataset.tab;
    $('genres').hidden = state.tab === 'fav';
    reset();
  });

  let searchTimer;
  searchEl.addEventListener('input', () => {
    clearTimeout(searchTimer);
    searchTimer = setTimeout(() => {
      const q = searchEl.value.trim();
      if (q === state.q) return;
      state.q = q;
      state.ai = false;
      if (state.tab === 'fav') {
        state.tab = 'new';
        document.querySelectorAll('#tabs button').forEach((b) => b.classList.toggle('active', b.dataset.tab === 'new'));
        $('genres').hidden = false;
      }
      reset();
    }, 350);
  });
  // Enter yoki ✨ — Gemini AI bilan qidirish
  function runAiSearch() {
    clearTimeout(searchTimer);
    const q = searchEl.value.trim();
    if (!q) return toast('Nimani qidirayotganingizni yozing');
    haptic('medium');
    state.q = q;
    state.ai = true;
    if (state.tab === 'fav') {
      state.tab = 'new';
      document.querySelectorAll('#tabs button').forEach((b) => b.classList.toggle('active', b.dataset.tab === 'new'));
      $('genres').hidden = false;
    }
    searchEl.blur();
    reset();
  }
  function updateAiButton() {
    const btn = $('aiSearch');
    btn.hidden = !searchEl.value.trim();
    btn.classList.toggle('active', state.ai && Boolean(state.q));
  }
  searchEl.addEventListener('input', updateAiButton);
  searchEl.addEventListener('keydown', (event) => {
    if (event.key === 'Enter') {
      event.preventDefault();
      runAiSearch();
    }
  });
  $('aiSearch').addEventListener('click', runAiSearch);

  async function loadGenres() {
    try {
      const meta = await api('/api/meta');
      const box = $('genres');
      const all = el('button', { class: 'active', text: 'Hammasi', 'data-genre': '' });
      box.replaceChildren(all, ...meta.genres.map((g) => el('button', { text: g, 'data-genre': g })));
      box.addEventListener('click', (event) => {
        const btn = event.target.closest('button');
        if (!btn) return;
        haptic();
        box.querySelectorAll('button').forEach((b) => b.classList.toggle('active', b === btn));
        state.genre = btn.dataset.genre;
        reset();
      });
    } catch {}
  }

  $('random').addEventListener('click', async () => {
    haptic('medium');
    try {
      const movie = await api('/api/random');
      showDetail(movie);
    } catch (error) {
      toast(error.message);
    }
  });

  // ---------- kino sahifasi ----------
  async function openMovie(code) {
    haptic();
    try {
      showDetail(await api(`/api/movies/${encodeURIComponent(code)}`));
    } catch (error) {
      toast(error.message);
    }
  }

  function showDetail(movie) {
    destroyPlayer();
    const facts = [movie.year, movie.quality, movie.rating && `★ ${movie.rating}`]
      .concat((movie.genre || '').split(',').map((g) => g.trim()))
      .filter(Boolean)
      .map((text) => el('span', { text: String(text) }));

    const player = el('div', { class: 'player' });

    const favBtn = el('button', {
      text: state.favCodes.has(movie.code) ? '★ Sevimlida' : '☆ Sevimli',
      onclick: async () => {
        if (!inTelegram) return toast('Telegram ichida oching');
        favBtn.disabled = true;
        try {
          const { favorite } = await api(`/api/favorites/${encodeURIComponent(movie.code)}`, { method: 'POST' });
          if (favorite) state.favCodes.add(movie.code); else state.favCodes.delete(movie.code);
          favBtn.textContent = favorite ? '★ Sevimlida' : '☆ Sevimli';
          try { tg.HapticFeedback.notificationOccurred('success'); } catch {}
          toast(favorite ? 'Sevimlilarga qo‘shildi' : 'Sevimlilardan olib tashlandi');
          if (state.tab === 'fav') reset();
        } catch (error) {
          toast(error.message);
        } finally {
          favBtn.disabled = false;
        }
      }
    });

    const sendBtn = el('button', {
      text: '📩 Botga yuborish',
      onclick: async () => {
        if (!inTelegram) return toast('Telegram ichida oching');
        sendBtn.disabled = true;
        try {
          await api(`/api/send/${encodeURIComponent(movie.code)}`, { method: 'POST' });
          try { tg.HapticFeedback.notificationOccurred('success'); } catch {}
          toast('Kino chatga yuborildi');
        } catch (error) {
          toast(error.message);
        } finally {
          sendBtn.disabled = false;
        }
      }
    });

    const playBtn = el('button', {
      class: 'primary',
      text: '▶️ Ko‘rish',
      onclick: () => playIn(player, movie, playBtn)
    });
    if (!movie.playable) {
      playBtn.disabled = true;
      playBtn.textContent = 'Video mavjud emas';
    }

    detailEl.replaceChildren(
      el('div', { class: 'detail-head' }, [
        posterImg(movie.poster, movie.title),
        el('div', {}, [
          el('h2', { text: movie.title }),
          el('div', { class: 'facts' }, facts),
          el('div', { class: 'code' }, ['Kod: ', el('b', { text: movie.code })])
        ])
      ]),
      player,
      el('div', { class: 'actions' }, [playBtn, favBtn, sendBtn, state.isAdmin ? deleteButton(movie) : null]),
      movie.description ? el('p', { class: 'desc', text: movie.description.replace(/\s+/g, ' ') }) : null
    );

    openSheet();
  }

  function openSheet() {
    sheet.hidden = false;
    backdrop.hidden = false;
    sheet.scrollTop = 0;
    document.body.style.overflow = 'hidden';
    if (tg) tg.BackButton.show();
  }

  function confirmDialog(text) {
    return new Promise((resolve) => {
      if (tg && tg.isVersionAtLeast && tg.isVersionAtLeast('6.2')) tg.showConfirm(text, resolve);
      else resolve(window.confirm(text));
    });
  }

  // ---------- admin panel ----------
  function deleteButton(movie) {
    const btn = el('button', {
      class: 'danger',
      text: '🗑 O‘chirish',
      onclick: async () => {
        if (!(await confirmDialog(`“${movie.title}” bazadan o‘chirilsinmi?`))) return;
        btn.disabled = true;
        try {
          await api(`/api/admin/movies/${encodeURIComponent(movie.code)}`, { method: 'DELETE' });
          try { tg.HapticFeedback.notificationOccurred('success'); } catch {}
          toast('Kino o‘chirildi');
          closeDetail();
          reset();
        } catch (error) {
          toast(error.message);
          btn.disabled = false;
        }
      }
    });
    return btn;
  }

  function readFileAsDataUrl(file) {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(reader.result);
      reader.onerror = () => reject(new Error('Faylni o‘qib bo‘lmadi'));
      reader.readAsDataURL(file);
    });
  }

  // Katta rasmni yuklashdan oldin kichraytiramiz (max 800px, JPEG)
  async function shrinkImage(file) {
    const dataUrl = await readFileAsDataUrl(file);
    const img = await new Promise((resolve, reject) => {
      const image = new Image();
      image.onload = () => resolve(image);
      image.onerror = () => reject(new Error('Rasm ochilmadi'));
      image.src = dataUrl;
    });
    const scale = Math.min(1, 800 / Math.max(img.width, img.height));
    const canvas = document.createElement('canvas');
    canvas.width = Math.round(img.width * scale);
    canvas.height = Math.round(img.height * scale);
    canvas.getContext('2d').drawImage(img, 0, 0, canvas.width, canvas.height);
    return canvas.toDataURL('image/jpeg', 0.85);
  }

  async function openAdmin() {
    if (!state.isAdmin) return toast('Siz admin emassiz');
    destroyPlayer();
    let meta = { genres: [], qualities: ['360P', '480P', '720P', '1080P', '2160P', 'HD'] };
    try { meta = await api('/api/meta'); } catch {}

    const field = (label, input, hint) => el('label', { class: 'field' }, [
      el('span', { text: label }), input, hint ? el('small', { text: hint }) : null
    ]);

    const title = el('input', { type: 'text', maxlength: '200', placeholder: 'Masalan: Qasoskorlar: Final' });
    const videoUrl = el('input', { type: 'url', placeholder: 'https://.../kino.mp4 yoki .m3u8' });
    const checkResult = el('small', { class: 'check' });
    const checkBtn = el('button', {
      type: 'button',
      class: 'mini',
      text: '🔍 Tekshirish',
      onclick: async () => {
        if (!videoUrl.value.trim()) return toast('Avval havolani kiriting');
        checkBtn.disabled = true;
        checkResult.className = 'check';
        checkResult.textContent = 'Tekshirilmoqda...';
        try {
          const r = await api('/api/admin/check', { method: 'POST', body: JSON.stringify({ url: videoUrl.value.trim() }) });
          checkResult.className = `check ${r.ok ? 'ok' : 'bad'}`;
          checkResult.textContent = r.ok ? `✅ Ishlayapti (${r.kind === 'hls' ? 'HLS' : 'video fayl'})` : '❌ Havola ochilmadi';
        } catch (error) {
          checkResult.className = 'check bad';
          checkResult.textContent = error.message;
        } finally {
          checkBtn.disabled = false;
        }
      }
    });

    const posterUrl = el('input', { type: 'url', placeholder: 'https://.../poster.jpg' });
    const posterPreview = posterImg('', '');
    posterPreview.className = 'poster-preview';
    const showPreview = () => {
      posterPreview.style.visibility = posterUrl.value ? 'visible' : 'hidden';
      if (posterUrl.value) posterPreview.src = posterUrl.value;
    };
    posterUrl.addEventListener('change', showPreview);
    showPreview();
    const posterFile = el('input', { type: 'file', accept: 'image/jpeg,image/png,image/webp', hidden: '' });
    posterFile.addEventListener('change', async () => {
      const file = posterFile.files[0];
      if (!file) return;
      uploadBtn.disabled = true;
      uploadBtn.textContent = '⏳';
      try {
        const data = await shrinkImage(file);
        const { url } = await api('/api/admin/upload', { method: 'POST', body: JSON.stringify({ data }) });
        posterUrl.value = url;
        showPreview();
      } catch (error) {
        toast(error.message);
      } finally {
        uploadBtn.disabled = false;
        uploadBtn.textContent = '📤 Yuklash';
        posterFile.value = '';
      }
    });
    const uploadBtn = el('button', { type: 'button', class: 'mini', text: '📤 Yuklash', onclick: () => posterFile.click() });

    const year = el('input', { type: 'number', min: '1900', max: '2100', inputmode: 'numeric', placeholder: String(new Date().getFullYear()) });
    const rating = el('input', { type: 'number', min: '0', max: '10', step: '0.1', inputmode: 'decimal', placeholder: '7.5' });
    const quality = el('select', {}, [
      el('option', { value: '', text: '—' }),
      ...meta.qualities.map((q) => el('option', { value: q, text: q }))
    ]);
    quality.value = '1080P';

    const selectedGenres = new Set();
    const genreBox = el('div', { class: 'chips wrap' });
    const renderGenres = (list) => {
      genreBox.replaceChildren(...list.map((g) => el('button', {
        type: 'button',
        class: selectedGenres.has(g) ? 'active' : '',
        text: g,
        onclick: (event) => {
          if (selectedGenres.has(g)) selectedGenres.delete(g); else selectedGenres.add(g);
          event.currentTarget.classList.toggle('active');
        }
      })));
    };
    const allGenres = [...meta.genres];
    renderGenres(allGenres);
    const newGenre = el('input', { type: 'text', maxlength: '40', placeholder: 'Yangi janr qo‘shish' });
    const addGenreBtn = el('button', {
      type: 'button',
      class: 'mini',
      text: '＋',
      onclick: () => {
        const g = newGenre.value.trim();
        if (!g) return;
        if (!allGenres.some((x) => x.toLowerCase() === g.toLowerCase())) allGenres.push(g);
        selectedGenres.add(allGenres.find((x) => x.toLowerCase() === g.toLowerCase()));
        newGenre.value = '';
        renderGenres(allGenres);
      }
    });

    const description = el('textarea', { rows: '4', maxlength: '4000', placeholder: 'Kino haqida qisqacha' });

    const saveBtn = el('button', { type: 'submit', class: 'primary', text: '💾 Kinoni qo‘shish' });

    async function submit(force = false) {
      const payload = {
        title: title.value,
        videoUrl: videoUrl.value.trim(),
        poster: posterUrl.value.trim(),
        year: year.value,
        rating: rating.value,
        quality: quality.value,
        genres: [...selectedGenres],
        description: description.value,
        force
      };
      if (!payload.title.trim()) return toast('Kino nomini kiriting');
      if (!payload.videoUrl) return toast('Video havolasini kiriting');

      saveBtn.disabled = true;
      saveBtn.textContent = force ? '⏳ Saqlanmoqda...' : '⏳ Video tekshirilmoqda...';
      try {
        const res = await fetch('/api/admin/movies', {
          method: 'POST',
          headers: { 'X-Telegram-Init-Data': initData, 'Content-Type': 'application/json' },
          body: JSON.stringify(payload)
        });
        const data = await res.json().catch(() => ({}));
        if (res.status === 422 && data.needConfirm) {
          saveBtn.disabled = false;
          saveBtn.textContent = '💾 Kinoni qo‘shish';
          if (await confirmDialog('Video havolasi hozir ochilmadi. Baribir saqlansinmi?')) return submit(true);
          return;
        }
        if (!res.ok) throw new Error(data.error || `Xato ${res.status}`);

        try { tg.HapticFeedback.notificationOccurred('success'); } catch {}
        toast(`✅ Qo‘shildi. Kod: ${data.code}`);
        state.tab = 'new';
        document.querySelectorAll('#tabs button').forEach((b) => b.classList.toggle('active', b.dataset.tab === 'new'));
        reset();
        showDetail(data);
      } catch (error) {
        toast(error.message);
        saveBtn.disabled = false;
        saveBtn.textContent = '💾 Kinoni qo‘shish';
      }
    }

    const form = el('form', { class: 'admin-form', novalidate: '' }, [
      el('h2', { text: '🛠 Yangi kino qo‘shish' }),
      field('Kino nomi *', title),
      field('Video havolasi *', el('div', { class: 'row' }, [videoUrl, checkBtn]), 'mp4 yoki m3u8 to‘g‘ridan-to‘g‘ri havola'),
      checkResult,
      field('Poster', el('div', { class: 'row' }, [posterUrl, uploadBtn, posterFile])),
      posterPreview,
      el('div', { class: 'grid3' }, [field('Yil', year), field('Reyting', rating), field('Sifat', quality)]),
      field('Janrlar', genreBox),
      el('div', { class: 'row' }, [newGenre, addGenreBtn]),
      field('Tavsif', description),
      el('div', { class: 'actions' }, [saveBtn])
    ]);
    form.addEventListener('submit', (event) => {
      event.preventDefault();
      submit(false);
    });

    detailEl.replaceChildren(form);
    openSheet();
    setTimeout(() => title.focus(), 250);
  }

  // ---------- pleyer ----------
  // Tartib: 1) to'g'ridan-to'g'ri manba  2) xato bo'lsa — server proxy orqali
  let activeHls = null;

  function destroyPlayer() {
    keepAwake.off();
    if (activeHls) {
      activeHls.destroy();
      activeHls = null;
    }
    detailEl.querySelectorAll('video').forEach((v) => {
      v.pause();
      v.removeAttribute('src');
      v.load();
    });
  }

  const nativeHls = () => document.createElement('video').canPlayType('application/vnd.apple.mpegurl') !== '';

  async function playIn(container, movie, playBtn) {
    playBtn.disabled = true;
    playBtn.textContent = '⏳ Yuklanmoqda...';

    let source;
    try {
      source = await api(`/api/play/${encodeURIComponent(movie.code)}`);
    } catch (error) {
      playBtn.disabled = false;
      playBtn.textContent = '▶️ Qayta urinish';
      container.replaceChildren(el('div', { class: 'err', text: error.message }));
      return;
    }
    playBtn.hidden = true;

    const video = el('video', {
      controls: '',
      playsinline: '',
      'webkit-playsinline': '',
      preload: 'auto',
      poster: movie.poster || ''
    });
    const info = el('div', { class: 'err' });
    const audioBox = el('div', { class: 'chips audio' });
    container.replaceChildren(video, audioBox, info);

    const attempts = [source.direct, location.origin + source.proxy];
    let attempt = -1;

    function fail() {
      destroyPlayer();
      container.replaceChildren(
        el('div', { class: 'err', text: 'Video ochilmadi. Internetni tekshirib, qayta urinib ko‘ring.' }),
        el('div', { class: 'actions' }, [
          el('button', { class: 'primary', text: '🔄 Qayta urinish', onclick: () => { attempt = -1; container.replaceChildren(video, audioBox, info); next(); } })
        ])
      );
    }

    function next() {
      attempt += 1;
      if (attempt >= attempts.length) return fail();
      const src = attempts[attempt];
      if (attempt > 0) info.textContent = 'Zaxira server orqali ochilmoqda...';

      if (activeHls) {
        activeHls.destroy();
        activeHls = null;
      }

      if (source.kind === 'hls' && window.Hls && Hls.isSupported()) {
        const hls = new Hls({ enableWorker: true, maxBufferLength: 60 });
        activeHls = hls;
        let recovered = false;
        hls.on(Hls.Events.MANIFEST_PARSED, () => {
          info.textContent = '';
          video.play().catch(() => {});
        });
        hls.on(Hls.Events.AUDIO_TRACKS_UPDATED, () => renderAudioTracks(hls, audioBox));
        hls.on(Hls.Events.ERROR, (_, data) => {
          if (!data.fatal) return;
          if (data.type === Hls.ErrorTypes.MEDIA_ERROR && !recovered) {
            recovered = true;
            hls.recoverMediaError();
            return;
          }
          next();
        });
        hls.loadSource(src);
        hls.attachMedia(video);
        return;
      }

      if (source.kind === 'hls' && !nativeHls()) return fail();

      video.src = src;
      video.load();
      video.play().catch(() => {});
    }

    video.addEventListener('error', () => {
      if (!activeHls) next();
    });
    video.addEventListener('playing', () => {
      info.textContent = '';
      keepAwake.on();
    });
    video.addEventListener('pause', () => keepAwake.off());
    video.addEventListener('ended', () => keepAwake.off());
    video.addEventListener('waiting', () => {
      if (!info.textContent) info.textContent = 'Yuklanmoqda...';
    });

    next();
  }

  function renderAudioTracks(hls, box) {
    const tracks = hls.audioTracks || [];
    if (tracks.length < 2) return box.replaceChildren();
    box.replaceChildren(
      ...tracks.map((track, index) => el('button', {
        class: index === hls.audioTrack ? 'active' : '',
        text: `🔊 ${track.name || track.lang || `Audio ${index + 1}`}`,
        onclick: () => {
          hls.audioTrack = index;
          box.querySelectorAll('button').forEach((b, i) => b.classList.toggle('active', i === index));
        }
      }))
    );
  }

  function closeDetail() {
    destroyPlayer();
    sheet.hidden = true;
    backdrop.hidden = true;
    document.body.style.overflow = '';
    if (tg) tg.BackButton.hide();
  }

  backdrop.addEventListener('click', closeDetail);
  if (tg) tg.BackButton.onClick(closeDetail);

  // ---------- hero banner (kompyuterda) ----------
  const desktopMq = window.matchMedia('(min-width: 900px)');
  let heroMovie = null;

  async function loadHero() {
    if (!desktopMq.matches || heroMovie) return renderHero();
    try {
      const data = await api('/api/movies?sort=new&limit=60');
      const pool = data.items.filter((m) => m.poster && Number(m.rating) >= 7);
      const pick = (pool.length ? pool : data.items)[Math.floor(Math.random() * Math.min(pool.length || data.items.length, 25))];
      if (pick) heroMovie = await api(`/api/movies/${encodeURIComponent(pick.code)}`);
    } catch {}
    renderHero();
  }

  function renderHero() {
    const hero = $('hero');
    const show = Boolean(desktopMq.matches && heroMovie && !state.q && !state.genre && state.tab !== 'fav');
    hero.hidden = !show;
    if (!show || hero.dataset.code === heroMovie.code) return;
    const m = heroMovie;
    hero.dataset.code = m.code;
    const bg = el('div', { class: 'hero-bg' });
    if (m.poster) bg.style.backgroundImage = `url("${m.poster.replace(/"/g, '%22')}")`;
    const facts = [m.year, m.quality, m.rating && `★ ${m.rating}`, ...(m.genre || '').split(',').map((g) => g.trim())]
      .filter(Boolean).map((t) => el('span', { text: String(t) }));
    hero.replaceChildren(
      bg,
      posterImg(m.poster, m.title),
      el('div', { class: 'hero-info' }, [
        el('div', { class: 'hero-label', text: '🔥 Tavsiya etamiz' }),
        el('h1', { text: m.title }),
        el('div', { class: 'facts' }, facts),
        m.description ? el('p', { text: m.description.replace(/\s+/g, ' ') }) : null,
        el('div', { class: 'hero-actions' }, [
          el('button', { class: 'primary', text: '▶️ Ko‘rish', onclick: () => { showDetail(m); setTimeout(() => detailEl.querySelector('.actions .primary')?.click(), 50); } }),
          el('button', { text: 'ℹ️ Batafsil', onclick: () => showDetail(m) })
        ])
      ])
    );
  }
  desktopMq.addEventListener('change', loadHero);

  // ---------- start ----------
  async function init() {
    $('sheetClose').addEventListener('click', closeDetail);
    document.addEventListener('keydown', (event) => {
      if (event.key === 'Escape' && !sheet.hidden) closeDetail();
      // "/" — qidiruvga o'tish (saytlardagidek)
      if (event.key === '/' && document.activeElement !== searchEl && sheet.hidden) {
        event.preventDefault();
        searchEl.focus();
      }
    });
    $('brand').addEventListener('click', (event) => {
      event.preventDefault();
      searchEl.value = '';
      state.q = '';
      state.ai = false;
      state.genre = '';
      state.tab = 'new';
      document.querySelectorAll('#tabs button').forEach((b) => b.classList.toggle('active', b.dataset.tab === 'new'));
      document.querySelectorAll('#genres button').forEach((b, i) => b.classList.toggle('active', i === 0));
      $('genres').hidden = false;
      window.scrollTo({ top: 0, behavior: 'smooth' });
      reset();
    });
    loadHero();
    updateFullscreenButton();
    $('fullscreen').addEventListener('click', () => {
      if (!canFullscreen) return;
      haptic();
      if (tg.isFullscreen) {
        tg.exitFullscreen();
      } else {
        fullscreenByUser = true;
        tg.requestFullscreen();
      }
    });
    loadGenres();
    if (inTelegram) {
      api('/api/favorites').then((d) => { state.favCodes = new Set(d.codes); }).catch(() => {});
    }
    reset();

    // t.me/bot/app?startapp=KOD yoki ?code=KOD orqali to'g'ridan-to'g'ri kino ochish
    const startCode = (tg && tg.initDataUnsafe && tg.initDataUnsafe.start_param)
      || new URLSearchParams(location.search).get('code');
    if (startCode) openMovie(startCode);

    // Admin tekshiruvi (server Telegram imzosi orqali tasdiqlaydi)
    $('admin').addEventListener('click', () => { haptic(); openAdmin(); });
    if (inTelegram) {
      try {
        const { admin } = await api('/api/admin/me');
        state.isAdmin = admin;
        $('admin').hidden = !admin;
        if (admin && new URLSearchParams(location.search).get('admin') === '1' && !startCode) openAdmin();
      } catch {}
    }
  }

  init();
})();
