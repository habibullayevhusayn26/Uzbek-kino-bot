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
    // Yorug'/qorong'i ko'rinish — foydalanuvchining Telegram mavzusiga qarab
    const applyScheme = () => {
      document.documentElement.dataset.scheme = tg.colorScheme === 'light' ? 'light' : 'dark';
    };
    applyScheme();
    try { tg.onEvent('themeChanged', applyScheme); } catch {}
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
    const img = el('img', { alt: alt || '', loading: 'lazy', decoding: 'async', referrerpolicy: 'no-referrer' });
    // yuklangach silliq paydo bo'ladi (iOS uslubida)
    img.addEventListener('load', () => img.classList.add('loaded'), { once: true });
    img.addEventListener('error', () => { img.style.visibility = 'hidden'; }, { once: true });
    if (src) img.src = src;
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
    state.total = 0; // ko'rsatilgan kinolar
    state.count = undefined; // umumiy son — faqat admin uchun server beradi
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

  // Kinolar soni faqat adminlarga ko'rsatiladi (server faqat ularga total yuboradi)
  const countText = (n) => (typeof n === 'number' ? `: ${n.toLocaleString('uz')} ta` : '');
  function renderAiCount(info) {
    countEl.textContent = info.aiError
      ? `⚠️ ${info.aiError} — oddiy qidiruv natijalari${countText(state.count)}`
      : `✨ AI natijalari${countText(state.count)}${info.note ? ' · ' + info.note : ''}`;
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
      state.total = data.items.length;
      state.count = data.total;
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
        state.count = items.length; // o'zining sevimlilari soni
        state.done = true;
      } else if (state.ai && state.q) {
        // Gemini AI qidiruv
        const data = await fetchAi(state.q);
        if (id !== state.requestId) return;
        items = data.items;
        state.total = items.length;
        state.count = data.total;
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
        const firstPage = state.offset === 0;
        state.offset += items.length;
        state.total = state.offset;
        state.count = data.total;
        state.done = !data.hasMore || !items.length;
        // Topildi, lekin aniq emas (xato yozilgan, boshqa tilda...) — AI fonda yordam beradi
        state.needAi = Boolean(firstPage && items.length && state.q.length >= 3 && (data.topScore || 0) < 650);

        // Oddiy qidiruv hech narsa topmasa — avtomatik AI qidiruvga o'tamiz
        if (firstPage && !items.length && state.q.length >= 3 && id === state.requestId) {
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
        countEl.textContent = state.count ? `${state.count.toLocaleString('uz')} ta kino` : '';
        if (state.needAi) {
          state.needAi = false;
          countEl.textContent += ' · ✨ AI tekshirmoqda…';
          upgradeWithAi(id, state.q);
        }
      }
      statusEl.textContent = !state.total
        ? (state.tab === 'fav' ? 'Sevimlilar ro‘yxati bo‘sh' : aiMode ? 'Mos kino topilmadi. Boshqacha yozib ko‘ring.' : 'Hech narsa topilmadi')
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
      el('div', { class: 'actions' }, [
        playBtn, favBtn, sendBtn,
        state.isAdmin ? el('button', { text: '✏️ Tahrirlash', onclick: () => { haptic(); openAdmin(movie); } }) : null,
        state.isAdmin ? deleteButton(movie) : null
      ]),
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

  // editMovie berilsa — shu kinoni tahrirlash, aks holda yangi kino qo'shish
  async function openAdmin(editMovie = null) {
    if (!state.isAdmin) return toast('Siz admin emassiz');
    destroyPlayer();
    let meta = { genres: [], qualities: ['360P', '480P', '720P', '1080P', '2160P', 'HD'] };
    let orig = null; // tahrirlanayotgan kinoning hozirgi qiymatlari
    try {
      [meta, orig] = await Promise.all([
        api('/api/meta').catch(() => meta),
        editMovie ? api(`/api/admin/movies/${encodeURIComponent(editMovie.code)}`) : null
      ]);
    } catch (error) {
      return toast(error.message);
    }
    const editing = Boolean(orig);
    const saveText = editing ? '💾 Saqlash' : '💾 Kinoni qo‘shish';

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

    const selectedGenres = new Set(editing ? orig.genres : []);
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
    for (const g of selectedGenres) if (!allGenres.includes(g)) allGenres.push(g);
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

    const saveBtn = el('button', { type: 'submit', class: 'primary', text: saveText });

    // Tahrirlash: hozirgi qiymatlarni formaga joylash
    if (editing) {
      title.value = orig.title;
      videoUrl.value = orig.videoUrl;
      posterUrl.value = orig.poster;
      showPreview();
      year.value = orig.year ?? '';
      rating.value = orig.rating ?? '';
      if (orig.quality && !meta.qualities.includes(orig.quality)) quality.append(el('option', { value: orig.quality, text: orig.quality }));
      quality.value = orig.quality || '';
      description.value = orig.description;
    }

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
      // Eski kinolarda video havolasi bo'lmasligi mumkin — tahrirlashda bo'sh qoldirsa bo'ladi
      if (!payload.videoUrl && !(editing && !orig.videoUrl)) return toast('Video havolasini kiriting');
      const videoChanged = !editing || payload.videoUrl !== orig.videoUrl;

      saveBtn.disabled = true;
      saveBtn.textContent = force || !videoChanged ? '⏳ Saqlanmoqda...' : '⏳ Video tekshirilmoqda...';
      try {
        const res = await fetch(editing ? `/api/admin/movies/${encodeURIComponent(orig.code)}` : '/api/admin/movies', {
          method: editing ? 'PATCH' : 'POST',
          headers: { 'X-Telegram-Init-Data': initData, 'Content-Type': 'application/json' },
          body: JSON.stringify(payload)
        });
        const data = await res.json().catch(() => ({}));
        if (res.status === 422 && data.needConfirm) {
          saveBtn.disabled = false;
          saveBtn.textContent = saveText;
          if (await confirmDialog('Video havolasi hozir ochilmadi. Baribir saqlansinmi?')) return submit(true);
          return;
        }
        if (!res.ok) throw new Error(data.error || `Xato ${res.status}`);

        try { tg.HapticFeedback.notificationOccurred('success'); } catch {}
        if (editing) {
          toast(data.changed && data.changed.length ? '✅ Saqlandi' : 'O‘zgarish yo‘q');
          if (data.changed && data.changed.length) reset(); // ro'yxatdagi karta ham yangilansin
        } else {
          toast(`✅ Qo‘shildi. Kod: ${data.code}`);
          state.tab = 'new';
          document.querySelectorAll('#tabs button').forEach((b) => b.classList.toggle('active', b.dataset.tab === 'new'));
          reset();
        }
        showDetail(data);
      } catch (error) {
        toast(error.message);
        saveBtn.disabled = false;
        saveBtn.textContent = saveText;
      }
    }

    const form = el('form', { class: 'admin-form', novalidate: '' }, [
      el('h2', { text: editing ? '✏️ Kinoni tahrirlash' : '🛠 Yangi kino qo‘shish' }),
      editing ? el('div', { class: 'code' }, ['Kod: ', el('b', { text: orig.code })]) : null,
      field('Kino nomi *', title),
      field('Video havolasi *', el('div', { class: 'row' }, [videoUrl, checkBtn]), 'mp4 yoki m3u8 to‘g‘ridan-to‘g‘ri havola'),
      checkResult,
      field('Poster', el('div', { class: 'row' }, [posterUrl, uploadBtn, posterFile])),
      posterPreview,
      el('div', { class: 'grid3' }, [field('Yil', year), field('Reyting', rating), field('Sifat', quality)]),
      field('Janrlar', genreBox),
      el('div', { class: 'row' }, [newGenre, addGenreBtn]),
      field('Tavsif', description),
      el('div', { class: 'actions' }, [
        saveBtn,
        editing ? el('button', { type: 'button', text: '↩️ Orqaga', onclick: () => showDetail(editMovie) }) : null
      ])
    ]);
    form.addEventListener('submit', (event) => {
      event.preventDefault();
      submit(false);
    });

    detailEl.replaceChildren(form);
    openSheet();
    if (!editing) setTimeout(() => title.focus(), 250); // tahrirlashda klaviatura o'zi ochilmasin
  }

  // ---------- video: to'liq ekran (telefon va kompyuter) ----------
  // 1) Brauzer fullscreen (Android, kompyuter, iPad) + gorizontal holatga burish
  // 2) iPhone: iOS'ning o'z pleyeri (webkitEnterFullscreen)
  // 3) Zaxira: CSS orqali butun ekran; telefon tik turgan bo'lsa video 90° buriladi
  const videoFs = (() => {
    let wrap = null;     // joriy pleyer (.vwrap)
    let mode = null;     // 'native' | 'ios' | 'pseudo' | null
    let auto = false;    // telefon burilgani uchun avtomatik yoqilganmi
    let tgFsByUs = false;
    const fsElement = () => document.fullscreenElement || document.webkitFullscreenElement || null;
    const video = () => (wrap ? wrap.querySelector('video') : null);
    const landscapeVideo = () => {
      const v = video();
      return !v || !v.videoWidth || v.videoWidth >= v.videoHeight;
    };
    const deviceLandscape = () => (screen.orientation && screen.orientation.type
      ? screen.orientation.type.startsWith('landscape')
      : window.innerWidth > window.innerHeight);

    function syncButton() {
      if (!wrap) return;
      const btn = wrap.querySelector('.fs-btn');
      if (btn) {
        btn.textContent = mode ? '✕' : '⛶';
        btn.title = mode ? 'To‘liq ekrandan chiqish' : 'To‘liq ekran';
        btn.setAttribute('aria-label', btn.title);
      }
    }

    function layout() {
      if (mode !== 'pseudo' || !wrap) return;
      const w = window.innerWidth;
      const h = window.innerHeight;
      const rotate = h > w && landscapeVideo(); // telefon tik — videoni yonboshga buramiz
      wrap.classList.toggle('fs-rotated', rotate);
      wrap.style.width = rotate ? `${h}px` : '';
      wrap.style.height = rotate ? `${w}px` : '';
    }

    function setTgColors(color) {
      if (!tg) return;
      try { tg.setHeaderColor(color || 'bg_color'); } catch {}
      try { tg.setBackgroundColor(color || 'bg_color'); } catch {}
      try { if (tg.isVersionAtLeast('7.10')) tg.setBottomBarColor(color || 'bottom_bar_bg_color'); } catch {}
    }

    function cleanup() {
      if (mode === 'pseudo') setTgColors(null);
      mode = null;
      auto = false;
      try { screen.orientation.unlock(); } catch {}
      if (tgFsByUs) {
        tgFsByUs = false;
        try { tg.exitFullscreen(); } catch {}
      }
      if (wrap) {
        wrap.classList.remove('fs-on', 'fs-pseudo', 'fs-rotated');
        wrap.style.width = '';
        wrap.style.height = '';
      }
      document.body.classList.remove('video-fs');
      syncButton();
    }

    let entering = false;
    async function enter(options) {
      if (entering) return; // fullscreen javobini kutayotganda qayta bosilsa
      entering = true;
      try { await enterNow(options); } finally { entering = false; }
    }

    async function enterNow({ automatic = false } = {}) {
      if (mode || !wrap) return;
      const v = video();
      auto = automatic;
      const request = wrap.requestFullscreen || wrap.webkitRequestFullscreen;
      if (!automatic && request) {
        try {
          // navigationUI: 'hide' — Android'da tizim panellari (soat, zaryad) ham yashiriladi
          const result = request.call(wrap, { navigationUI: 'hide' });
          // eski WebKit promise qaytarmaydi; ba'zi WebView'lar umuman javob bermaydi — 1.5 s kutamiz
          await Promise.race([
            result && result.then ? result : new Promise((resolve) => {
              document.addEventListener('webkitfullscreenchange', resolve, { once: true });
            }),
            new Promise((resolve) => setTimeout(resolve, 1500))
          ]);
          if (fsElement()) {
            mode = 'native';
            wrap.classList.add('fs-on');
            if (landscapeVideo() && screen.orientation && screen.orientation.lock) {
              screen.orientation.lock('landscape').catch(() => {});
            }
            return syncButton();
          }
        } catch {}
      }
      // iPhone: oddiy elementlarni fullscreen qilib bo'lmaydi — iOS pleyeri
      const isIOS = (tg && tg.platform === 'ios') || /iP(hone|od|ad)/.test(navigator.userAgent);
      if (!automatic && isIOS && v && v.webkitEnterFullscreen && v.readyState >= 1) {
        try {
          v.webkitEnterFullscreen();
          mode = 'ios';
          v.addEventListener('webkitendfullscreen', cleanup, { once: true });
          return syncButton();
        } catch {}
      }
      mode = 'pseudo';
      wrap.classList.add('fs-on', 'fs-pseudo');
      document.body.classList.add('video-fs');
      // Telegram (Bot API 8.0): yuqoridagi panel ham yashirinsin
      if (canFullscreen && !tg.isFullscreen) {
        tgFsByUs = true;
        try { tg.requestFullscreen(); } catch {}
      }
      // Tizim paneli (soat, zaryad) veb-sahifadan butunlay yashirib bo'lmaydi —
      // hech bo'lmasa qora fonga singib ketsin
      setTgColors('#000000');
      layout();
      syncButton();
    }

    function exit() {
      if (!mode) return;
      if (mode === 'native' && fsElement()) {
        try {
          const p = (document.exitFullscreen || document.webkitExitFullscreen).call(document);
          if (p && p.catch) p.catch(() => {});
        } catch {}
      }
      if (mode === 'ios') {
        try { video().webkitExitFullscreen(); } catch {}
      }
      cleanup();
    }

    const onFsChange = () => {
      if (mode === 'native' && !fsElement()) cleanup(); // tizim tugmasi/Esc bilan chiqildi
      else if (mode === 'pseudo' && wrap && fsElement() === wrap) {
        // fullscreen kechikib bo'lsa ham ishladi — zaxira rejimdan haqiqiysiga o'tamiz
        setTgColors(null);
        if (tgFsByUs) { tgFsByUs = false; try { tg.exitFullscreen(); } catch {} }
        wrap.classList.remove('fs-pseudo', 'fs-rotated');
        wrap.style.width = '';
        wrap.style.height = '';
        document.body.classList.remove('video-fs');
        mode = 'native';
        syncButton();
      }
    };
    document.addEventListener('fullscreenchange', onFsChange);
    document.addEventListener('webkitfullscreenchange', onFsChange);
    window.addEventListener('resize', layout);

    // Telefon yonboshga burilsa — video o'zi to'liq ekranga o'tadi, tik qilinsa — chiqadi
    const onRotate = () => {
      setTimeout(() => {
        const v = video();
        if (isDesktop || !v) return;
        if (deviceLandscape() && !mode && !v.paused) enter({ automatic: true });
        else if (!deviceLandscape() && mode === 'pseudo' && auto) exit();
        layout();
      }, 150);
    };
    if (screen.orientation && screen.orientation.addEventListener) screen.orientation.addEventListener('change', onRotate);
    else window.addEventListener('orientationchange', onRotate);

    return {
      attach(node) { wrap = node; syncButton(); },
      detach() { exit(); wrap = null; },
      toggle() { if (mode) exit(); else enter(); },
      exit,
      get active() { return Boolean(mode); }
    };
  })();

  // ---------- pleyer ----------
  // Tartib: 1) to'g'ridan-to'g'ri manba  2) xato bo'lsa — server proxy orqali
  let activeHls = null;
  let activePlayer = null; // { video, seek } — klaviatura uchun

  // Kompyuter klaviaturasi: ←/→ yoki J/L — 10 soniya, F — to'liq ekran, K/probel — pauza
  window.addEventListener('keydown', (event) => {
    if (!activePlayer || event.altKey || event.ctrlKey || event.metaKey) return;
    const tag = (document.activeElement && document.activeElement.tagName) || '';
    if (/^(INPUT|TEXTAREA|SELECT)$/.test(tag)) return;
    const key = event.key.length === 1 ? event.key.toLowerCase() : event.key;
    const deltas = { ArrowLeft: -10, ArrowRight: 10, j: -10, l: 10 };
    let handled = true;
    if (key in deltas) activePlayer.seek(deltas[key]);
    else if (key === 'f') videoFs.toggle();
    else if (key === 'k' || (key === ' ' && tag !== 'BUTTON')) {
      const v = activePlayer.video;
      if (v.paused) v.play().catch(() => {}); else v.pause();
    } else handled = false;
    if (handled) {
      // brauzer pleyerining o'z tugmalari (masalan, 5 soniya) ishlab ketmasin
      event.preventDefault();
      event.stopPropagation();
    }
  }, true);

  function destroyPlayer() {
    activePlayer = null;
    videoFs.detach();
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

  // HLS pleyer (625 KB) faqat HLS kino ochilganda yuklanadi — sahifa yengil
  let hlsLoading = null;
  function loadHls() {
    if (window.Hls) return Promise.resolve();
    if (!hlsLoading) {
      hlsLoading = new Promise((resolve, reject) => {
        const script = document.createElement('script');
        script.src = '/vendor/hls.min.js';
        script.onload = resolve;
        script.onerror = () => { hlsLoading = null; reject(new Error('Pleyer yuklanmadi')); };
        document.head.append(script);
      });
    }
    return hlsLoading;
  }

  const nativeHls = () => document.createElement('video').canPlayType('application/vnd.apple.mpegurl') !== '';

  // ---------- video sifati ----------
  // 1080p ~3.4 Mbit/s, 720p ~1.8, 480p ~0.8 talab qiladi. Avto: internetga qarab boshlaydi,
  // qotsa — o'sha joyidan pastroq sifatga o'zi o'tadi. Tanlov eslab qolinadi.
  const QUALITY_KEY = 'kino_quality';
  const AUTO_CAP_KEY = 'kino_auto_cap';
  const storeGet = (key) => { try { return localStorage.getItem(key) || ''; } catch { return ''; } };
  const storeSet = (key, value) => { try { if (value) localStorage.setItem(key, value); else localStorage.removeItem(key); } catch {} };
  function autoQuality() {
    const c = navigator.connection || {};
    let q = '720';
    if (c.saveData || /2g|3g/.test(c.effectiveType || '') || (c.downlink && c.downlink < 2.5)) q = '480';
    // oldingi safar avto rejim qotib pasaygan bo'lsa (6 soat ichida) — darhol o'shandan boshlaymiz
    try {
      const cap = JSON.parse(storeGet(AUTO_CAP_KEY) || 'null');
      if (cap && Date.now() - cap.t < 6 * 3600 * 1000 && Number(cap.q) < Number(q)) q = cap.q;
    } catch {}
    return q;
  }

  async function playIn(container, movie, playBtn) {
    playBtn.disabled = true;
    playBtn.textContent = '⏳ Yuklanmoqda...';

    let mode = storeGet(QUALITY_KEY) || 'auto'; // 'auto' | '480' | '720' | '1080'
    if (!/^(auto|480|720|1080)$/.test(mode)) mode = 'auto';
    const wantedQuality = () => (mode === 'auto' ? autoQuality() : mode);
    const loadSource = (q) => api(`/api/play/${encodeURIComponent(movie.code)}?q=${q}`);

    let source;
    try {
      source = await loadSource(wantedQuality());
    } catch (error) {
      playBtn.disabled = false;
      playBtn.textContent = '▶️ Qayta urinish';
      container.replaceChildren(el('div', { class: 'err', text: error.message }));
      return;
    }
    if (source.kind === 'hls' && !window.Hls) await loadHls().catch(() => {}); // iPhone'da o'zi ham o'ynaydi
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
    const qualityBox = el('div', { class: 'chips quality' });
    const fsBtn = el('button', { type: 'button', class: 'fs-btn', text: '⛶', onclick: () => { haptic(); videoFs.toggle(); } });

    // ---------- 10 soniya orqaga / oldinga ----------
    const hintLeft = el('div', { class: 'seek-hint left' });
    const hintRight = el('div', { class: 'seek-hint right' });
    let hintSum = 0;
    let hintSide = 0;
    let hintTimer = null;
    function showSeekHint(delta) {
      const side = Math.sign(delta);
      if (side !== hintSide) hintSum = 0;
      hintSide = side;
      hintSum += Math.abs(delta);
      const node = side < 0 ? hintLeft : hintRight;
      (side < 0 ? hintRight : hintLeft).classList.remove('show');
      node.textContent = side < 0 ? `⏪ ${hintSum} s` : `${hintSum} s ⏩`;
      node.classList.remove('show');
      void node.offsetWidth; // animatsiyani qaytadan boshlash
      node.classList.add('show');
      clearTimeout(hintTimer);
      hintTimer = setTimeout(() => { node.classList.remove('show'); hintSum = 0; hintSide = 0; }, 800);
    }
    function seek(delta) {
      if (!Number.isFinite(video.duration) || !video.duration) return;
      video.currentTime = Math.max(0, Math.min(video.duration - 0.5, video.currentTime + delta));
      showSeekHint(delta);
      wake();
    }
    const seekBtn = (delta) => {
      const btn = el('button', {
        type: 'button',
        class: `seek-btn ${delta < 0 ? 'back' : 'fwd'}`,
        title: delta < 0 ? '10 soniya orqaga (←)' : '10 soniya oldinga (→)',
        'aria-label': delta < 0 ? '10 soniya orqaga' : '10 soniya oldinga',
        onclick: (event) => { event.stopPropagation(); haptic(); seek(delta); }
      });
      // aylana strelka (oldinga — ko'zgu aksi) va o'rtasida "10"
      const arrow = '<path fill="currentColor" d="M12 5V1L7 6l5 5V7c3.31 0 6 2.69 6 6s-2.69 6-6 6-6-2.69-6-6H4c0 4.42 3.58 8 8 8s8-3.58 8-8-3.58-8-8-8z"/>';
      btn.innerHTML = `<svg viewBox="0 0 24 24" aria-hidden="true">${delta < 0 ? arrow : `<g transform="translate(24 0) scale(-1 1)">${arrow}</g>`}`
        + '<text x="12" y="15.6" text-anchor="middle" font-size="7" font-weight="700" fill="currentColor" font-family="system-ui, sans-serif">10</text></svg>';
      return btn;
    };

    const wrap = el('div', { class: 'vwrap' }, [video, seekBtn(-10), seekBtn(10), hintLeft, hintRight, fsBtn]);
    container.replaceChildren(wrap, qualityBox, audioBox, info);
    videoFs.attach(wrap);
    activePlayer = { video, seek };

    // Tugmalar ko'rish paytida xalaqit bermasin: 2.5 soniya harakatsiz bo'lsa yashirinadi
    let idleTimer = null;
    function wake() {
      wrap.classList.remove('idle');
      clearTimeout(idleTimer);
      idleTimer = setTimeout(() => { if (!video.paused) wrap.classList.add('idle'); }, 2500);
    }
    ['pointermove', 'pointerdown'].forEach((type) => wrap.addEventListener(type, wake, { passive: true }));
    video.addEventListener('play', wake);
    video.addEventListener('pause', () => { clearTimeout(idleTimer); wrap.classList.remove('idle'); });

    // Telefonda: videoning chap/o'ng tomonini ikki marta bosish — 10 soniya (YouTube'dagidek)
    let lastTap = 0;
    let lastSide = 0;
    let tapStart = 0;
    let streakSide = 0;
    let streakUntil = 0;
    let nativeDoubleTap = false; // brauzer pleyerining o'zi ikki marta bosishda o'tkazadimi (Android Chrome)
    video.addEventListener('pointerup', (event) => {
      if (nativeDoubleTap || event.pointerType !== 'touch' || !video.clientWidth) return;
      // offsetX — videoning o'z koordinatasida (burilgan to'liq ekranda ham to'g'ri)
      if (event.offsetY > video.clientHeight * 0.78) return; // pastdagi boshqaruv paneli
      const x = event.offsetX / video.clientWidth;
      const side = x < 0.4 ? -1 : x > 0.6 ? 1 : 0;
      const now = performance.now();
      if (!side) { lastTap = 0; return; }
      if (side === streakSide && now < streakUntil) { // ketma-ket bosish: 20, 30... soniya
        seek(10 * side);
        streakUntil = now + 700;
        return;
      }
      if (side === lastSide && now - lastTap < 320) {
        lastTap = 0;
        const before = tapStart;
        setTimeout(() => {
          // brauzer pleyeri o'zi o'tkazgan bo'lsa — ikki baravar sakramasin va bundan keyin unga qoldiramiz
          if (Math.abs(video.currentTime - before) > 5) {
            nativeDoubleTap = true;
            return;
          }
          seek(10 * side);
          streakSide = side;
          streakUntil = performance.now() + 700;
        }, 250);
        return;
      }
      lastTap = now;
      lastSide = side;
      tapStart = video.currentTime;
    });
    // kompyuterda ikki marta bosish — to'liq ekran (telefonda bu oldinga/orqaga o'tkazish uchun band)
    if (isDesktop || !('ontouchstart' in window)) video.addEventListener('dblclick', (event) => { event.preventDefault(); videoFs.toggle(); });

    // manba havolasi brauzerga berilmaydi: video server orqali (shifrlangan, vaqtinchalik havola)
    const attemptsFor = (s) => [s.direct, s.src && location.origin + s.src].filter(Boolean);
    let attempts = attemptsFor(source);
    let attempt = -1;

    // ---------- sifat tugmalari va qotganda pasaytirish ----------
    let pendingSeek = 0; // sifat almashganda shu joydan davom etadi
    let switching = 0;
    let started = false;
    let stalls = [];
    let stallTimer = null;
    let lastSeek = 0;

    function renderQualities() {
      if (activeHls) return; // HLS — o'z sifatlari (renderHlsLevels)
      const list = source.qualities || [];
      if (list.length < 2) return qualityBox.replaceChildren();
      const chip = (value, label) => el('button', {
        type: 'button',
        class: value === mode ? 'active' : '',
        text: label,
        onclick: () => {
          if (value === mode) return;
          haptic();
          mode = value;
          storeSet(QUALITY_KEY, value === 'auto' ? '' : value);
          if (value !== 'auto') storeSet(AUTO_CAP_KEY, '');
          const q = wantedQuality();
          if (q === source.quality) return renderQualities();
          switchQuality(q, '');
        }
      });
      qualityBox.replaceChildren(
        chip('auto', `⚡ Avto${mode === 'auto' && source.quality ? ` (${source.quality}p)` : ''}`),
        ...list.map((q) => chip(q, `${q}p${q === '480' ? ' · tejamkor' : ''}`))
      );
    }

    async function switchQuality(q, note) {
      const token = ++switching;
      const at = video.currentTime || pendingSeek || 0;
      const wasPaused = video.paused && started;
      info.textContent = note || `⏳ ${q}p ga o‘tilmoqda...`;
      let next2;
      try {
        next2 = await loadSource(q);
      } catch {
        if (token === switching) info.textContent = 'Sifatni almashtirib bo‘lmadi — joriy sifatda davom etamiz.';
        return;
      }
      if (token !== switching) return;
      if (next2.kind !== 'file' || !next2.src) return;
      source = next2;
      attempts = attemptsFor(source);
      attempt = -1;
      pendingSeek = at;
      started = false;
      stalls = [];
      clearTimeout(stallTimer);
      renderQualities();
      next();
      if (wasPaused) video.addEventListener('loadedmetadata', () => video.pause(), { once: true });
      if (note) setTimeout(() => { if (info.textContent === note) info.textContent = ''; }, 6000);
    }

    // Avto rejimda: qisqa vaqtda 3 marta qotsa yoki 5 soniyadan ko'p qotib tursa — pastroq sifat
    function lowerQuality() {
      const list = source.qualities || [];
      const i = list.indexOf(source.quality);
      return i > 0 ? list[i - 1] : '';
    }
    function onStall() {
      if (!started || video.seeking || performance.now() - lastSeek < 3000 || activeHls) return;
      const now = performance.now();
      stalls = stalls.filter((t) => now - t < 90000);
      stalls.push(now);
      clearTimeout(stallTimer);
      const act = () => {
        const lower = lowerQuality();
        if (!lower) return;
        if (mode !== 'auto') {
          const hint = `🐢 Internet sekin. Qotmasligi uchun ${lower}p ni tanlang.`;
          info.textContent = hint;
          setTimeout(() => { if (info.textContent === hint) info.textContent = ''; }, 8000);
          return;
        }
        storeSet(AUTO_CAP_KEY, JSON.stringify({ q: lower, t: Date.now() }));
        switchQuality(lower, `🐢 Internet sekin — ${lower}p ga o‘tildi`);
      };
      if (stalls.length >= 3) return act();
      stallTimer = setTimeout(() => { if (video.readyState < 3 && !video.paused) act(); }, 5000);
    }
    video.addEventListener('seeking', () => { lastSeek = performance.now(); clearTimeout(stallTimer); });
    video.addEventListener('loadedmetadata', () => {
      if (pendingSeek > 1 && Number.isFinite(video.duration)) video.currentTime = Math.min(pendingSeek, video.duration - 1);
      pendingSeek = 0;
    });
    renderQualities();

    function fail() {
      destroyPlayer();
      container.replaceChildren(
        el('div', { class: 'err', text: 'Video ochilmadi. Internetni tekshirib, qayta urinib ko‘ring.' }),
        el('div', { class: 'actions' }, [
          el('button', { class: 'primary', text: '🔄 Qayta urinish', onclick: () => { attempt = -1; container.replaceChildren(wrap, qualityBox, audioBox, info); videoFs.attach(wrap); activePlayer = { video, seek }; next(); } })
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
        // ABR: internet tezligiga qarab sifatni o'zi tanlaydi; ekrandan katta sifat yuklanmaydi
        const hls = new Hls({ enableWorker: true, maxBufferLength: 60, capLevelToPlayerSize: true, startLevel: -1 });
        activeHls = hls;
        let recovered = false;
        hls.on(Hls.Events.MANIFEST_PARSED, () => {
          info.textContent = '';
          renderHlsLevels(hls, qualityBox);
          video.play().catch(() => {});
        });
        hls.on(Hls.Events.AUDIO_TRACKS_UPDATED, () => renderAudioTracks(hls, audioBox));
        hls.on(Hls.Events.LEVEL_SWITCHED, () => renderHlsLevels(hls, qualityBox));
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
      if (!/^🐢/.test(info.textContent)) info.textContent = '';
      started = true;
      clearTimeout(stallTimer);
      keepAwake.on();
    });
    video.addEventListener('pause', () => keepAwake.off());
    video.addEventListener('ended', () => keepAwake.off());
    video.addEventListener('waiting', () => {
      if (!info.textContent) info.textContent = 'Yuklanmoqda...';
      onStall();
    });

    next();
  }

  // HLS sifatlari: Avto (ABR) + mavjud darajalar
  function renderHlsLevels(hls, box) {
    const levels = hls.levels || [];
    if (levels.length < 2) return box.replaceChildren();
    const auto = hls.autoLevelEnabled;
    const current = levels[hls.currentLevel] || levels[hls.loadLevel];
    const label = (level) => (level && level.height ? `${level.height}p` : '');
    const order = levels.map((level, index) => ({ level, index })).sort((a, b) => (a.level.height || 0) - (b.level.height || 0));
    box.replaceChildren(
      el('button', {
        type: 'button',
        class: auto ? 'active' : '',
        text: `⚡ Avto${auto && label(current) ? ` (${label(current)})` : ''}`,
        onclick: () => { hls.currentLevel = -1; renderHlsLevels(hls, box); }
      }),
      ...order.map(({ level, index }) => el('button', {
        type: 'button',
        class: !auto && index === hls.currentLevel ? 'active' : '',
        text: label(level) || `#${index + 1}`,
        onclick: () => { hls.currentLevel = index; renderHlsLevels(hls, box); }
      }))
    );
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
  // "Orqaga": avval to'liq ekrandan chiqadi, keyin oynani yopadi
  if (tg) tg.BackButton.onClick(() => (videoFs.active ? videoFs.exit() : closeDetail()));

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
      if (event.key === 'Escape' && videoFs.active) videoFs.exit();
      else if (event.key === 'Escape' && !sheet.hidden) closeDetail();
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
    // Admin tekshiruvi (server Telegram imzosi orqali tasdiqlaydi)
    const adminReady = inTelegram
      ? api('/api/admin/me').then(({ admin }) => {
        state.isAdmin = Boolean(admin);
        $('admin').hidden = !admin;
        return state.isAdmin;
      }).catch(() => false)
      : Promise.resolve(false);
    $('admin').addEventListener('click', () => { haptic(); openAdmin(); });

    if (startCode) {
      // kino oynasi admin tekshiruvidan keyin chiziladi — aks holda admin tugmalari chiqmay qoladi
      Promise.all([api(`/api/movies/${encodeURIComponent(startCode)}`), adminReady])
        .then(([movie]) => showDetail(movie))
        .catch((error) => toast(error.message));
    }

    if ((await adminReady) && new URLSearchParams(location.search).get('admin') === '1' && !startCode) openAdmin();
  }

  init();
})();
