/* HomeWatcher — интерфейс: библиотека, плеер, настройки */
(() => {
  'use strict';

  const $ = (id) => document.getElementById(id);
  const SVG_NS = 'http://www.w3.org/2000/svg';

  const STORE = {
    get(key, fallback) {
      try {
        const raw = localStorage.getItem(key);
        return raw === null ? fallback : JSON.parse(raw);
      } catch (e) { return fallback; }
    },
    set(key, value) {
      try { localStorage.setItem(key, JSON.stringify(value)); } catch (e) { /* приватный режим */ }
    },
    remove(key) {
      try { localStorage.removeItem(key); } catch (e) { /* ignore */ }
    },
  };

  const state = {
    library: null,
    items: [],
    byId: new Map(),
    search: '',
    sort: STORE.get('hw:sort', 'name'),
    settings: null,
    scanTimer: null,
    pendingWatchId: null,
    currentView: 'library',
  };
  if (!['name', 'date', 'size', 'duration'].includes(state.sort)) state.sort = 'name';

  window.addEventListener('hashchange', route);

  // ------------------------------------------------------------------ утилиты

  function icon(name) {
    const svg = document.createElementNS(SVG_NS, 'svg');
    const use = document.createElementNS(SVG_NS, 'use');
    use.setAttribute('href', '#i-' + name);
    svg.appendChild(use);
    return svg;
  }

  function fmtTime(value) {
    if (value === null || value === undefined || !isFinite(value) || value < 0) return '0:00';
    const total = Math.floor(value + 1e-6);
    const h = Math.floor(total / 3600);
    const m = Math.floor((total % 3600) / 60);
    const s = total % 60;
    const ss = String(s).padStart(2, '0');
    return h > 0 ? `${h}:${String(m).padStart(2, '0')}:${ss}` : `${m}:${ss}`;
  }

  function fmtSize(bytes) {
    if (!bytes) return '';
    const units = ['Б', 'КБ', 'МБ', 'ГБ', 'ТБ'];
    let value = bytes;
    let index = 0;
    while (value >= 1024 && index < units.length - 1) { value /= 1024; index += 1; }
    const text = index === 0 ? String(Math.round(value)) : value.toFixed(value >= 100 ? 0 : 1).replace('.', ',');
    return text + '\u00a0' + units[index];
  }

  function fmtRes(item) {
    const w = item.width, h = item.height;
    if (!w || !h) return (item.ext || '').toUpperCase() || 'ВИДЕО';
    const short = Math.min(w, h);
    if (short >= 2100) return '4K';
    if (short >= 1400) return '1440p';
    if (short >= 1000) return '1080p';
    if (short >= 700) return '720p';
    if (short >= 460) return '480p';
    return short + 'p';
  }

  function plural(n) {
    const mod10 = n % 10, mod100 = n % 100;
    let word = 'фильмов';
    if (mod10 === 1 && mod100 !== 11) word = 'фильм';
    else if (mod10 >= 2 && mod10 <= 4 && (mod100 < 10 || mod100 >= 20)) word = 'фильма';
    return n + '\u00a0' + word;
  }

  function describeItem(item) {
    return [
      fmtRes(item),
      item.duration ? fmtTime(item.duration) : null,
      fmtSize(item.size),
      (item.ext || '').toUpperCase(),
    ].filter(Boolean).join(' · ');
  }

  function debounce(fn, delay) {
    let timer = null;
    return (...args) => {
      clearTimeout(timer);
      timer = setTimeout(() => fn(...args), delay);
    };
  }

  async function api(url, options) {
    const response = await fetch(url, options);
    let data = null;
    const text = await response.text();
    if (text) { try { data = JSON.parse(text); } catch (e) { data = null; } }
    if (!response.ok) {
      const message = (data && data.error) || `Ошибка сервера (${response.status})`;
      throw new Error(message);
    }
    return data;
  }

  let toastTimer = null;
  function toast(message, isError = false) {
    const box = $('toast');
    box.textContent = message;
    box.classList.toggle('error', !!isError);
    box.classList.remove('hidden');
    requestAnimationFrame(() => box.classList.add('show'));
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => {
      box.classList.remove('show');
      setTimeout(() => box.classList.add('hidden'), 260);
    }, 4000);
  }

  function copyText(text) {
    const fallback = () => {
      const area = document.createElement('textarea');
      area.value = text;
      area.style.position = 'fixed';
      area.style.opacity = '0';
      document.body.appendChild(area);
      area.select();
      let ok = false;
      try { ok = document.execCommand('copy'); } catch (e) { ok = false; }
      area.remove();
      toast(ok ? 'Адрес скопирован' : 'Не удалось скопировать', !ok);
    };
    if (navigator.clipboard && window.isSecureContext) {
      navigator.clipboard.writeText(text).then(() => toast('Адрес скопирован')).catch(fallback);
    } else {
      fallback();
    }
  }

  // ------------------------------------------------------------------ библиотека

  function applyLibrary(data) {
    state.library = data;
    state.items = data.items || [];
    state.byId = new Map(state.items.map((item) => [item.id, item]));
    renderLibrary();
    if (state.currentView === 'settings') renderSettings();
    clearTimeout(state.scanTimer);
    if (data.scanning) scheduleScanPoll();
    if (state.pendingWatchId) {
      if (state.byId.has(state.pendingWatchId)) {
        const id = state.pendingWatchId;
        state.pendingWatchId = null;
        if (location.hash.startsWith('#/watch/')) openWatch(id);
      } else if (!data.scanning) {
        const id = state.pendingWatchId;
        state.pendingWatchId = null;
        openWatch(id);
      }
    }
  }

  function scheduleScanPoll() {
    clearTimeout(state.scanTimer);
    state.scanTimer = setTimeout(async () => {
      try {
        const data = await api('/api/library');
        applyLibrary(data);
      } catch (e) { /* попробуем ещё раз при следующем действии */ }
    }, 1200);
  }

  async function refreshLibrary() {
    try {
      applyLibrary(await api('/api/library'));
    } catch (err) {
      toast(err.message, true);
    }
  }

  async function triggerRescan() {
    try {
      await api('/api/rescan', { method: 'POST' });
      toast('Сканирую библиотеку…');
      await refreshLibrary();
    } catch (err) {
      toast(err.message, true);
    }
  }

  function filterAndSort() {
    const query = state.search.trim().toLowerCase();
    let list = state.items.slice();
    if (query) {
      list = list.filter((item) =>
        item.title.toLowerCase().includes(query) || item.name.toLowerCase().includes(query));
    }
    return sortItems(list);
  }

  function sortItems(list) {
    const sort = state.sort;
    return list.sort((a, b) => {
      if (sort === 'date') return b.mtime - a.mtime || a.title.localeCompare(b.title, 'ru');
      if (sort === 'size') return b.size - a.size || a.title.localeCompare(b.title, 'ru');
      if (sort === 'duration') return (b.duration || 0) - (a.duration || 0) || a.title.localeCompare(b.title, 'ru');
      return a.title.localeCompare(b.title, 'ru', { numeric: true, sensitivity: 'base' });
    });
  }

  function clearGrid(grid) {
    grid.dataset.skeleton = '';
    grid.textContent = '';
  }

  function renderSkeletonInto(grid) {
    if (grid.dataset.skeleton === '1') return;
    grid.dataset.skeleton = '1';
    grid.textContent = '';
    const fragment = document.createDocumentFragment();
    for (let i = 0; i < 12; i += 1) {
      const card = document.createElement('div');
      card.className = 'card skeleton';
      const thumb = document.createElement('div');
      thumb.className = 'card-thumb';
      const line1 = document.createElement('div');
      line1.className = 'sk-line';
      const line2 = document.createElement('div');
      line2.className = 'sk-line short';
      card.append(thumb, line1, line2);
      fragment.appendChild(card);
    }
    grid.appendChild(fragment);
  }

  function makeBadge(text, className) {
    const badge = document.createElement('span');
    badge.className = 'badge ' + className;
    badge.textContent = text;
    return badge;
  }

  function makeCard(item) {
    const card = document.createElement('a');
    card.className = 'card';
    card.href = '#/watch/' + item.id;
    card.title = item.name;
    card.setAttribute('aria-label', item.title);

    const thumb = document.createElement('div');
    thumb.className = 'card-thumb';

    if (state.library && state.library.has_ffmpeg) {
      const img = document.createElement('img');
      img.alt = '';
      img.loading = 'lazy';
      img.decoding = 'async';
      img.addEventListener('load', () => img.classList.add('loaded'));
      img.addEventListener('error', () => { img.remove(); thumb.classList.add('no-thumb'); });
      img.src = '/api/thumb/' + item.id + '?v=' + item.mtime;
      thumb.appendChild(img);
    } else {
      thumb.classList.add('no-thumb');
    }

    const shade = document.createElement('div');
    shade.className = 'card-shade';
    const play = document.createElement('div');
    play.className = 'card-play';
    play.appendChild(icon('play'));
    thumb.append(shade, play);

    thumb.appendChild(makeBadge(fmtRes(item), 'res'));
    if (item.duration) thumb.appendChild(makeBadge(fmtTime(item.duration), 'dur'));
    if (!item.playable && item.transcode_mode !== 'none' && item.transcode_mode !== 'unavailable') {
      const tc = makeBadge('', 'tc');
      tc.title = 'Браузер не играет этот формат напрямую — включится конвертация на лету';
      tc.appendChild(icon('zap'));
      tc.appendChild(document.createTextNode('конвертация'));
      thumb.appendChild(tc);
    }

    const title = document.createElement('div');
    title.className = 'card-title';
    title.textContent = item.title;
    const meta = document.createElement('div');
    meta.className = 'card-meta';
    meta.textContent = [fmtSize(item.size), (item.ext || '').toUpperCase(), fmtRes(item)]
      .filter(Boolean).join(' · ');

    card.append(thumb, title, meta);
    return card;
  }

  function setEmpty({ title, text, actions }) {
    $('empty-title').textContent = title;
    $('empty-text').textContent = text || '';
    const box = $('empty-actions');
    box.textContent = '';
    (actions || []).forEach((action) => {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'btn' + (action.primary ? ' btn-primary' : '');
      btn.textContent = action.label;
      btn.addEventListener('click', action.onClick);
      box.appendChild(btn);
    });
    $('empty').classList.remove('hidden');
  }

  function renderLibrary() {
    const lib = state.library;
    if (!lib) return;

    const banner = $('scan-banner');
    const bannerText = $('scan-banner-text');
    const mini = banner.querySelector('.mini-spinner');
    banner.classList.toggle('error', !!lib.scan_error && !lib.scanning);
    if (lib.scanning) {
      banner.classList.remove('hidden');
      mini.classList.remove('hidden');
      bannerText.textContent = state.items.length
        ? `Сканирую папку… уже найдено: ${state.items.length}`
        : 'Сканирую папку…';
    } else if (lib.scan_error) {
      banner.classList.remove('hidden');
      mini.classList.add('hidden');
      bannerText.textContent = lib.scan_error;
    } else {
      banner.classList.add('hidden');
    }

    const meta = $('library-meta');
    const grid = $('library');
    const empty = $('empty');

    if (lib.scanning && !state.items.length) {
      meta.classList.add('hidden');
      empty.classList.add('hidden');
      renderSkeletonInto(grid);
      return;
    }

    if (!state.items.length) {
      clearGrid(grid);
      meta.classList.add('hidden');
      const local = state.settings && state.settings.is_local;
      if (!lib.configured) {
        setEmpty({
          title: 'Папка с фильмами не выбрана',
          text: local
            ? 'Выберите папку с фильмами и сериалами на этом компьютере — HomeWatcher найдёт видео и покажет его в плеере.'
            : 'Папка ещё не выбрана. Откройте HomeWatcher на компьютере, где он запущен, и укажите папку в настройках.',
          actions: local ? [{ label: 'Выбрать папку…', primary: true, onClick: pickFolder }] : [],
        });
      } else if (lib.scan_error) {
        setEmpty({
          title: 'Не удалось прочитать папку',
          text: lib.scan_error,
          actions: [{ label: 'Повторить', onClick: triggerRescan }],
        });
      } else if (!lib.scanning) {
        setEmpty({
          title: 'В папке нет видео',
          text: 'HomeWatcher не нашёл видеофайлов в выбранной папке и вложенных папках. Поддерживаются MP4, MKV, AVI, MOV, WebM, TS и другие форматы.',
          actions: local ? [{ label: 'Выбрать другую папку…', primary: true, onClick: pickFolder }] : [],
        });
      }
      return;
    }

    const list = filterAndSort();
    if (!list.length) {
      clearGrid(grid);
      meta.classList.add('hidden');
      setEmpty({
        title: 'Ничего не найдено',
        text: `По запросу «${state.search.trim()}» ничего нет.`,
        actions: [{
          label: 'Сбросить поиск',
          onClick: () => {
            $('search').value = '';
            state.search = '';
            renderLibrary();
            $('search').focus();
          },
        }],
      });
      return;
    }

    empty.classList.add('hidden');
    meta.classList.remove('hidden');
    const query = state.search.trim();
    $('library-count').textContent = query
      ? `Найдено: ${list.length} из ${state.items.length}`
      : plural(list.length);
    $('library-folder').textContent = lib.media_dir || '';

    clearGrid(grid);
    const fragment = document.createDocumentFragment();
    list.forEach((item) => fragment.appendChild(makeCard(item)));
    grid.appendChild(fragment);
  }

  function showFatal(message) {
    clearGrid($('library'));
    $('library-meta').classList.add('hidden');
    $('scan-banner').classList.add('hidden');
    setEmpty({
      title: 'Нет связи с сервером',
      text: message,
      actions: [{ label: 'Обновить страницу', primary: true, onClick: () => location.reload() }],
    });
  }

  async function pickFolder() {
    if (location.hash !== '#/settings') location.hash = '#/settings';
    await openBrowse(null);
  }

  // ------------------------------------------------------------------ настройки

  function addFact(term, value) {
    const dl = $('settings-facts');
    const dt = document.createElement('dt');
    dt.textContent = term;
    const dd = document.createElement('dd');
    if (value instanceof Node) dd.appendChild(value);
    else dd.textContent = value;
    dl.append(dt, dd);
  }

  function statusSpan(text, className) {
    const span = document.createElement('span');
    span.className = className;
    span.textContent = text;
    return span;
  }

  async function renderSettings() {
    if (state.currentView !== 'settings') return;
    try {
      state.settings = await api('/api/settings');
    } catch (err) {
      toast(err.message, true);
      return;
    }
    const settings = state.settings;
    const lib = state.library || {};

    const folder = $('settings-folder');
    if (settings.media_dir) {
      folder.textContent = settings.media_dir;
      folder.classList.remove('unset');
    } else {
      folder.textContent = 'Папка не выбрана';
      folder.classList.add('unset');
    }
    const folderHint = $('settings-folder-hint');
    if (!settings.configured) {
      folderHint.textContent = 'Выберите папку — HomeWatcher просканирует её и все вложенные папки.';
    } else if (lib.scanning) {
      folderHint.textContent = 'Идёт сканирование папки…';
    } else if (lib.scan_error) {
      folderHint.textContent = lib.scan_error;
    } else {
      folderHint.textContent = `Найдено видеофайлов: ${(lib.items || []).length}.`;
    }

    const local = !!settings.is_local;
    $('btn-pick').classList.toggle('hidden', !local);
    $('btn-pick').disabled = !local;
    $('btn-rescan2').disabled = !settings.media_dir;
    $('settings-local-hint').textContent = local
      ? 'Вы открыли HomeWatcher на этом компьютере: папку можно сменить здесь или параметром --dir при запуске.'
      : 'Вы подключились из локальной сети. Сменить папку можно только на компьютере, где запущен HomeWatcher.';

    const urls = $('settings-urls');
    urls.textContent = '';
    const addUrl = (url, tag) => {
      const li = document.createElement('li');
      const code = document.createElement('code');
      code.textContent = url;
      const right = document.createElement('span');
      right.style.display = 'flex';
      right.style.alignItems = 'center';
      right.style.gap = '10px';
      const tagEl = document.createElement('span');
      tagEl.className = 'tag';
      tagEl.textContent = tag;
      const copyBtn = document.createElement('button');
      copyBtn.type = 'button';
      copyBtn.className = 'btn btn-small';
      copyBtn.textContent = 'Копировать';
      copyBtn.addEventListener('click', () => copyText(url));
      right.append(tagEl, copyBtn);
      li.append(code, right);
      urls.appendChild(li);
    };
    if (settings.urls.local) addUrl(settings.urls.local, 'этот компьютер');
    (settings.urls.lan || []).forEach((url) => addUrl(url, 'локальная сеть'));

    const facts = $('settings-facts');
    facts.textContent = '';
    addFact('Версия', `${settings.app} ${settings.version}`);
    addFact('ffmpeg', settings.has_ffmpeg
      ? statusSpan('найден — обложки, субтитры ASS и конвертация на лету работают', 'ok')
      : statusSpan('не найден — играют только форматы, которые понимает браузер', 'warn'));
    addFact('ffprobe', settings.has_ffprobe
      ? statusSpan('найден — длительность и разрешение определяются точно', 'ok')
      : statusSpan('не найден — метаданные определяются по расширению', 'warn'));
    addFact('Имя компьютера', settings.hostname);
    addFact('Порт', String(settings.port));
    addFact('Python', settings.python);
  }

  // ------------------------------------------------------------------ выбор папки

  const browse = { current: null, parent: null };

  async function openBrowse(startPath) {
    if (!state.settings || !state.settings.is_local) {
      toast('Выбор папки доступен только с компьютера, где запущен HomeWatcher', true);
      return;
    }
    $('modal-browse').classList.remove('hidden');
    await loadBrowse(startPath || (state.settings && state.settings.media_dir) || '');
  }

  function closeBrowse() {
    $('modal-browse').classList.add('hidden');
  }

  async function loadBrowse(path) {
    const list = $('browse-list');
    list.textContent = '';
    const loading = document.createElement('div');
    loading.className = 'browse-empty';
    loading.textContent = 'Загрузка…';
    list.appendChild(loading);
    $('browse-info').textContent = '';
    try {
      const url = '/api/browse' + (path ? '?path=' + encodeURIComponent(path) : '');
      const data = await api(url);
      browse.current = data.path;
      browse.parent = data.parent;
      $('browse-current').value = data.path;
      $('browse-up').disabled = !data.parent;
      $('browse-select').disabled = false;
      list.textContent = '';
      if (!data.dirs.length) {
        const empty = document.createElement('div');
        empty.className = 'browse-empty';
        empty.textContent = 'Вложенных папок нет';
        list.appendChild(empty);
      }
      data.dirs.forEach((dir) => {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'browse-item';
        btn.title = dir.path;
        btn.appendChild(icon('folder'));
        const span = document.createElement('span');
        span.textContent = dir.name;
        btn.appendChild(span);
        btn.addEventListener('click', () => loadBrowse(dir.path));
        list.appendChild(btn);
      });
      $('browse-info').textContent = `Видеофайлов в этой папке: ${data.video_count} (вложенные папки — при выборе)`;
    } catch (err) {
      list.textContent = '';
      const error = document.createElement('div');
      error.className = 'browse-empty';
      error.textContent = err.message;
      list.appendChild(error);
      $('browse-current').value = path || '';
    }
  }

  async function selectBrowseFolder() {
    if (!browse.current) return;
    const btn = $('browse-select');
    btn.disabled = true;
    try {
      const settings = await api('/api/settings', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ media_dir: browse.current }),
      });
      state.settings = settings;
      closeBrowse();
      toast('Папка выбрана — сканирую библиотеку…');
      await refreshLibrary();
      if (location.hash !== '#/' && location.hash !== '') location.hash = '#/';
      else renderLibrary();
    } catch (err) {
      toast(err.message, true);
    } finally {
      btn.disabled = false;
    }
  }

  // ------------------------------------------------------------------ плеер

  const watch = {
    item: null,
    active: false,
    mode: 'direct',
    transcodeMode: null,
    offset: 0,
    directBase: 0,
    duration: 0,
    playingIntent: false,
    fallbackFull: false,
    switching: false,
    controlsTimer: null,
    saveTimer: null,
    seekTimer: null,
    pendingSeek: null,
    dragging: false,
    dragPos: 0,
    initialSeek: 0,
    selectedSub: -1,
    cues: null,
    cueCache: {},
    subToken: 0,
    subStatus: null,
    subScale: 1,
    audioPos: -1,
    rafId: null,
    transcodeToken: 0,
    rate: 1,
    clickTimer: null,
  };

  function posKey(id) { return 'hw:pos:' + id; }

  function currentTime() {
    const video = $('video');
    if (watch.mode === 'transcode') return watch.offset + (video.currentTime || 0);
    return Math.max(0, (video.currentTime || 0) - watch.directBase);
  }

  function setSpinner(show) {
    $('spinner').classList.toggle('hidden', !show);
  }

  function updatePlayIcon() {
    const video = $('video');
    const paused = video.paused || video.ended;
    $('btn-play').querySelector('use').setAttribute('href', paused ? '#i-play' : '#i-pause');
    $('btn-play').title = paused ? 'Воспроизведение (Пробел)' : 'Пауза (Пробел)';
  }

  function showBigPlay(show) {
    $('big-play').classList.toggle('hidden', !show);
  }

  function updateDuration() {
    const video = $('video');
    if (!watch.item) return;
    if (watch.mode === 'direct' && isFinite(video.duration) && video.duration > 0) {
      watch.duration = Math.max(watch.duration || 0, video.duration);
    }
    $('time-dur').textContent = fmtTime(watch.duration);
  }

  function updateProgressUI() {
    const video = $('video');
    const duration = watch.duration || (isFinite(video.duration) ? video.duration : 0) || 0;
    let time;
    if (watch.dragging) time = watch.dragPos;
    else if (watch.pendingSeek != null) time = watch.pendingSeek;
    else time = currentTime();
    if (duration > 0) time = Math.min(Math.max(time, 0), duration);
    if (!isFinite(time)) time = 0;
    const pct = duration > 0 ? (time / duration) * 100 : 0;
    $('progress-played').style.width = pct.toFixed(3) + '%';
    $('progress-thumb').style.left = pct.toFixed(3) + '%';
    $('time-cur').textContent = fmtTime(time);
    if (watch.dragging) {
      const tip = $('progress-tip');
      tip.textContent = fmtTime(time);
      tip.style.left = pct.toFixed(3) + '%';
    }
  }

  function updateBuffered() {
    const video = $('video');
    const duration = watch.duration || 0;
    const bar = $('progress-buffered');
    if (watch.mode !== 'direct' || !duration) { bar.style.width = '0%'; return; }
    let end = 0;
    try {
      for (let i = 0; i < video.buffered.length; i += 1) {
        end = Math.max(end, video.buffered.end(i));
      }
    } catch (e) { end = 0; }
    bar.style.width = Math.min(100, (end / duration) * 100).toFixed(3) + '%';
  }

  function savePosition() {
    const item = watch.item;
    if (!item) return;
    const time = currentTime();
    if (!isFinite(time) || time < 1) return;
    const duration = watch.duration || 0;
    if (duration && (time > duration - 15 || time > duration * 0.97)) {
      STORE.remove(posKey(item.id));
      return;
    }
    STORE.set(posKey(item.id), Math.floor(time));
  }

  function modeLabel(mode) {
    return mode === 'copy' ? 'конвертация звука' : 'конвертация на лету';
  }

  function setModeChip(text) {
    const chip = $('mode-chip');
    if (!text) {
      chip.classList.add('hidden');
      chip.textContent = '';
      return;
    }
    chip.textContent = text;
    chip.title = 'Файл не воспроизводится браузером напрямую — сервер перекодирует его потоком. Это нагружает процессор компьютера.';
    chip.classList.remove('hidden');
  }

  function showWatchError(message) {
    $('watch-error-text').textContent = message;
    $('watch-error').classList.remove('hidden');
    $('watch-controls').classList.add('hidden');
    setSpinner(false);
    showBigPlay(false);
    hideResumeBar();
    $('watch').classList.remove('idle');
    $('stage').classList.remove('idle');
  }

  function hideWatchError() {
    $('watch-error').classList.add('hidden');
    $('watch-controls').classList.remove('hidden');
  }

  function showResumeBar(position) {
    $('resume-text').textContent = `Вы остановились на ${fmtTime(position)}`;
    $('resume-bar').classList.remove('hidden');
  }

  function hideResumeBar() {
    $('resume-bar').classList.add('hidden');
  }

  function transcodeUrl(item, offset) {
    const parts = ['t=' + (offset || 0).toFixed(2)];
    if (watch.audioPos >= 0) parts.push('a=' + watch.audioPos);
    if (watch.transcodeMode === 'full') parts.push('mode=full');
    return '/api/transcode/' + item.id + '?' + parts.join('&');
  }

  function attachDirect(startPos, autoplay) {
    const video = $('video');
    watch.mode = 'direct';
    watch.offset = 0;
    watch.directBase = 0;
    watch.initialSeek = startPos || 0;
    watch.pendingSeek = null;
    setSpinner(false);
    video.preload = 'metadata';
    video.src = '/api/stream/' + watch.item.id;
    video.load();
    if (autoplay) requestPlay();
    else updatePlayIcon();
  }

  async function resolveSeekOffset(requested) {
    const item = watch.item;
    if (!item || requested <= 0.05 || watch.transcodeMode === 'full') return requested;
    try {
      const data = await api('/api/seekpoint/' + item.id + '?t=' + requested.toFixed(3));
      if (data && typeof data.t === 'number' && isFinite(data.t) && data.t >= 0) {
        return Math.min(data.t, requested);
      }
    } catch (e) { /* используем запрошенное время */ }
    return requested;
  }

  async function attachTranscode(requested, autoplay, forcedMode) {
    if (forcedMode) watch.transcodeMode = forcedMode;
    const item = watch.item;
    if (!item) return;
    const token = ++watch.transcodeToken;
    const target = requested || 0;
    watch.mode = 'transcode';
    watch.offset = target;
    watch.initialSeek = 0;
    watch.pendingSeek = target;
    if (autoplay) setSpinner(true);
    updateProgressUI();
    // При копировании видео поток начинается с ключевого кадра раньше
    // запрошенного времени — узнаём его, чтобы синхронизировать субтитры и прогресс.
    let contentOffset = target;
    if (target > 0.05 && watch.transcodeMode !== 'full') {
      contentOffset = await resolveSeekOffset(target);
    }
    if (token !== watch.transcodeToken || watch.item !== item) return;
    const video = $('video');
    watch.offset = contentOffset;
    watch.pendingSeek = null;
    setSpinner(!!autoplay);
    video.preload = 'none';
    watch.switching = true;
    video.src = transcodeUrl(item, target);
    video.load();
    watch.switching = false;
    updateProgressUI();
    if (autoplay || watch.playingIntent) requestPlay();
    else { updatePlayIcon(); updateProgressUI(); }
  }

  function requestPlay() {
    const video = $('video');
    if (!watch.item || watch.mode === 'unavailable') return;
    hideResumeBar();
    showBigPlay(false);
    watch.playingIntent = true;
    setSpinner(video.readyState < 3);
    const promise = video.play();
    if (promise && promise.catch) {
      promise.catch((err) => {
        if (!err || err.name === 'AbortError') return;
        if (err.name === 'NotAllowedError') {
          watch.playingIntent = false;
          setSpinner(false);
          showBigPlay(true);
          updatePlayIcon();
        }
      });
    }
    wakeControls();
  }

  function togglePlay() {
    const video = $('video');
    if (!watch.item || watch.mode === 'unavailable') return;
    if (!$('watch-error').classList.contains('hidden')) return;
    if (video.paused || video.ended) requestPlay();
    else {
      watch.playingIntent = false;
      video.pause();
    }
  }

  function handleMediaError() {
    const video = $('video');
    const item = watch.item;
    if (!watch.active || !item || watch.switching) return;
    if (!video.getAttribute('src')) return;
    const position = currentTime();
    if (watch.mode === 'direct' && item.transcode_mode !== 'unavailable') {
      watch.switching = true;
      toast('Браузер не воспроизводит этот файл — включаю конвертацию на лету');
      watch.transcodeMode = item.transcode_mode === 'copy' ? 'copy' : 'full';
      setModeChip(modeLabel(watch.transcodeMode));
      attachTranscode(position, true);
      watch.switching = false;
      return;
    }
    if (watch.mode === 'transcode' && watch.transcodeMode === 'copy' && !watch.fallbackFull) {
      watch.fallbackFull = true;
      watch.switching = true;
      toast('Копирование потока не подошло — включаю полную конвертацию');
      attachTranscode(position, true, 'full');
      setModeChip(modeLabel('full'));
      watch.switching = false;
      return;
    }
    showWatchError('Не удалось воспроизвести файл. Проверьте, что он не повреждён и доступен на компьютере.');
  }

  function clampTarget(target) {
    const duration = watch.duration || 0;
    let value = target;
    if (!isFinite(value) || value < 0) value = 0;
    if (duration > 0 && value > duration - 0.25) value = Math.max(0, duration - 0.25);
    return value;
  }

  function seekTo(target) {
    const video = $('video');
    if (!watch.item || watch.mode === 'unavailable') return;
    const value = clampTarget(target);
    hideResumeBar();
    if (watch.mode === 'direct') {
      try { video.currentTime = value + watch.directBase; } catch (e) { /* ignore */ }
      updateProgressUI();
    } else {
      watch.pendingSeek = value;
      updateProgressUI();
      clearTimeout(watch.seekTimer);
      watch.seekTimer = setTimeout(() => {
        const pending = watch.pendingSeek;
        watch.pendingSeek = null;
        if (pending != null) restartTranscode(pending);
      }, 140);
    }
  }

  function restartTranscode(time) {
    const video = $('video');
    if (!watch.item) return;
    const wasPlaying = watch.playingIntent || !video.paused;
    watch.pendingSeek = null;
    attachTranscode(time, wasPlaying);
    updatePlayIcon();
  }

  function seekBy(delta) {
    if (!watch.item) return;
    seekTo(currentTime() + delta);
    wakeControls();
  }

  // ---- скорость ----
  const SPEEDS = [0.5, 0.75, 1, 1.25, 1.5, 2];

  function formatRate(rate) {
    return String(rate).replace('.', ',') + '×';
  }

  function applyRate() {
    const video = $('video');
    try {
      video.defaultPlaybackRate = watch.rate;
      video.playbackRate = watch.rate;
    } catch (e) { /* ignore */ }
    $('btn-speed').textContent = formatRate(watch.rate);
  }

  function buildSpeedMenu() {
    const menu = $('menu-speed');
    menu.textContent = '';
    SPEEDS.forEach((rate) => {
      const btn = document.createElement('button');
      btn.type = 'button';
      const label = document.createElement('span');
      label.textContent = formatRate(rate);
      btn.appendChild(label);
      if (rate === watch.rate) {
        btn.classList.add('active');
        btn.appendChild(icon('check'));
      }
      btn.addEventListener('click', (ev) => {
        ev.stopPropagation();
        watch.rate = rate;
        STORE.set('hw:rate', rate);
        applyRate();
        buildSpeedMenu();
        closeMenus();
        wakeControls();
      });
      menu.appendChild(btn);
    });
  }

  // ---- субтитры (собственный слой, синхронизированный по логическому времени) ----
  function parseVttTime(raw) {
    const match = /^(?:(\d+):)?(\d{1,2}):(\d{2})(?:[.,](\d{1,3}))?$/.exec((raw || '').trim());
    if (!match) return null;
    const hours = match[1] ? parseInt(match[1], 10) : 0;
    const minutes = parseInt(match[2], 10);
    const seconds = parseInt(match[3], 10);
    const millis = match[4] ? parseInt(match[4].padEnd(3, '0'), 10) : 0;
    return hours * 3600 + minutes * 60 + seconds + millis / 1000;
  }

  function cuePlainText(raw) {
    return raw
      .replace(/<[^>]*>/g, '')
      .replace(/&nbsp;/gi, ' ')
      .replace(/&lt;/gi, '<')
      .replace(/&gt;/gi, '>')
      .replace(/&quot;/gi, '"')
      .replace(/&#39;|&apos;/gi, "'")
      .replace(/&amp;/gi, '&')
      .trim();
  }

  function parseVtt(text) {
    const clean = String(text || '').replace(/^\ufeff/, '').replace(/\r\n?/g, '\n');
    const blocks = clean.split(/\n{2,}/);
    const cues = [];
    for (const block of blocks) {
      const lines = block.split('\n');
      let first = 0;
      while (first < lines.length && !lines[first].trim()) first += 1;
      if (first >= lines.length) continue;
      const head = lines[first].trim();
      if (/^WEBVTT/.test(head) && !block.includes('-->')) continue;
      if (/^(NOTE|STYLE|REGION)\b/.test(head)) continue;
      let timeIndex = -1;
      for (let i = first; i < Math.min(lines.length, first + 2); i += 1) {
        if (lines[i].includes('-->')) { timeIndex = i; break; }
      }
      if (timeIndex < 0) continue;
      const parts = lines[timeIndex].split('-->');
      if (parts.length < 2) continue;
      const start = parseVttTime(parts[0]);
      const end = parseVttTime(parts[1].trim().split(/\s+/)[0]);
      if (start == null || end == null || end <= start) continue;
      const cueText = cuePlainText(lines.slice(timeIndex + 1).join('\n'));
      if (!cueText) continue;
      cues.push({ start, end, text: cueText });
    }
    cues.sort((a, b) => a.start - b.start);
    return cues;
  }

  function showSubtitleStatus(text) {
    watch.subStatus = text;
    const overlay = $('subtitle-overlay');
    overlay.textContent = text;
    overlay.classList.add('subtitle-status');
    overlay.classList.remove('hidden');
  }

  function hideSubtitleOverlay() {
    const overlay = $('subtitle-overlay');
    overlay.classList.add('hidden');
    overlay.classList.remove('subtitle-status');
    overlay.textContent = '';
  }

  function setSubtitle(index) {
    const item = watch.item;
    if (!item) return;
    watch.selectedSub = index;
    updateCcButton();
    if (index < 0) {
      watch.subToken += 1;
      watch.cues = null;
      watch.subStatus = null;
      hideSubtitleOverlay();
      return;
    }
    const cached = watch.cueCache[index];
    if (cached) {
      watch.cues = cached;
      watch.subStatus = null;
      hideSubtitleOverlay();
      updateSubtitle();
      return;
    }
    const token = ++watch.subToken;
    watch.cues = null;
    showSubtitleStatus('Загрузка субтитров…');
    fetch('/api/sub/' + item.id + '/' + index)
      .then((response) => {
        if (!response.ok) throw new Error('HTTP ' + response.status);
        return response.text();
      })
      .then((text) => {
        if (token !== watch.subToken || !watch.item || watch.item.id !== item.id) return;
        const cues = parseVtt(text);
        watch.cueCache[index] = cues;
        watch.cues = cues;
        watch.subStatus = null;
        hideSubtitleOverlay();
        updateSubtitle();
      })
      .catch(() => {
        if (token !== watch.subToken) return;
        watch.cues = null;
        showSubtitleStatus('Не удалось загрузить субтитры');
        setTimeout(() => {
          if (token !== watch.subToken) return;
          watch.subStatus = null;
          hideSubtitleOverlay();
        }, 2600);
      });
  }

  function updateSubtitle() {
    if (!watch.active || !watch.item) return;
    if (watch.subStatus) return; // уже показываем «Загрузка…» или ошибку
    const overlay = $('subtitle-overlay');
    if (watch.selectedSub < 0 || !watch.cues || !watch.cues.length) {
      if (!overlay.classList.contains('hidden')) hideSubtitleOverlay();
      return;
    }
    const time = currentTime();
    const parts = [];
    for (const cue of watch.cues) {
      if (cue.start > time) break;
      if (time <= cue.end) parts.push(cue.text);
    }
    if (!parts.length) {
      if (!overlay.classList.contains('hidden')) hideSubtitleOverlay();
      return;
    }
    const text = parts.join('\n');
    if (overlay.textContent !== text) overlay.textContent = text;
    overlay.classList.remove('subtitle-status');
    overlay.classList.remove('hidden');
  }

  function subtitleLoop() {
    if (!watch.active) return;
    updateSubtitle();
    watch.rafId = requestAnimationFrame(subtitleLoop);
  }

  function updateCcButton() {
    const hasSubs = !!(watch.item && (watch.item.subtitles || []).length);
    const off = !hasSubs || watch.selectedSub < 0;
    $('btn-cc').classList.toggle('off', off);
    $('btn-cc').title = hasSubs
      ? 'Субтитры'
      : 'Субтитров нет — положите .srt рядом с видео или проверьте встроенные дорожки';
  }

  function buildSubtitleMenu() {
    const menu = $('menu-cc');
    menu.textContent = '';
    const subs = (watch.item && watch.item.subtitles) || [];
    const entries = [{ index: -1, label: 'Выключены' }]
      .concat(subs.map((sub) => ({ index: sub.index, label: sub.label })));
    entries.forEach((entry) => {
      const btn = document.createElement('button');
      btn.type = 'button';
      const label = document.createElement('span');
      label.textContent = entry.label;
      btn.appendChild(label);
      if (entry.index === watch.selectedSub) {
        btn.classList.add('active');
        btn.appendChild(icon('check'));
      }
      btn.addEventListener('click', (ev) => {
        ev.stopPropagation();
        setSubtitle(entry.index);
        buildSubtitleMenu();
        closeMenus();
        wakeControls();
      });
      menu.appendChild(btn);
    });
    if (!subs.length) {
      const note = document.createElement('button');
      note.type = 'button';
      note.disabled = true;
      note.textContent = 'Субтитров нет';
      note.style.color = 'var(--muted)';
      note.style.cursor = 'default';
      menu.appendChild(note);
    }
  }

  // ---- размер субтитров ----
  const SUB_SCALES = [0.8, 1, 1.25, 1.5, 1.75, 2];

  function normalizeSubScale(value) {
    const num = Number(value);
    if (!isFinite(num) || num < 0.5 || num > 3) return 1;
    return num;
  }

  function applySubtitleScale() {
    $('watch').style.setProperty('--sub-scale', String(watch.subScale));
    $('btn-subscale').title = 'Размер субтитров: ' + Math.round(watch.subScale * 100) + '%';
  }

  function buildSubscaleMenu() {
    const menu = $('menu-subscale');
    menu.textContent = '';
    SUB_SCALES.forEach((scale) => {
      const btn = document.createElement('button');
      btn.type = 'button';
      const label = document.createElement('span');
      label.textContent = Math.round(scale * 100) + '%';
      btn.appendChild(label);
      if (Math.abs(scale - watch.subScale) < 0.001) {
        btn.classList.add('active');
        btn.appendChild(icon('check'));
      }
      btn.addEventListener('click', (ev) => {
        ev.stopPropagation();
        watch.subScale = scale;
        STORE.set('hw:subscale', scale);
        applySubtitleScale();
        buildSubscaleMenu();
        closeMenus();
        wakeControls();
      });
      menu.appendChild(btn);
    });
  }

  // ---- озвучка ----
  function defaultAudioPos(item) {
    const list = (item && item.audio_streams) || [];
    if (!list.length) return null;
    const idx = list.findIndex((track) => track.default);
    return idx >= 0 ? idx : 0;
  }

  function transcodeModeFor(item) {
    if (item.transcode_mode === 'copy' || item.transcode_mode === 'full') return item.transcode_mode;
    if (item.vcodec === 'h264' &&
        (!item.pix_fmt || item.pix_fmt === 'yuv420p' || item.pix_fmt === 'yuvj420p')) {
      return 'copy';
    }
    return 'full';
  }

  function buildAudioMenu() {
    const menu = $('menu-audio');
    menu.textContent = '';
    const list = (watch.item && watch.item.audio_streams) || [];
    if (!list.length) {
      const note = document.createElement('button');
      note.type = 'button';
      note.disabled = true;
      note.textContent = 'Аудиодорожек нет';
      note.style.color = 'var(--muted)';
      note.style.cursor = 'default';
      menu.appendChild(note);
      return;
    }
    list.forEach((track) => {
      const btn = document.createElement('button');
      btn.type = 'button';
      const label = document.createElement('span');
      label.textContent = track.label;
      btn.appendChild(label);
      if (track.index === watch.audioPos) {
        btn.classList.add('active');
        btn.appendChild(icon('check'));
      }
      btn.addEventListener('click', (ev) => {
        ev.stopPropagation();
        selectAudio(track.index);
      });
      menu.appendChild(btn);
    });
  }

  function selectAudio(pos) {
    closeMenus();
    const item = watch.item;
    if (!item) return;
    if (pos === watch.audioPos) { wakeControls(); return; }
    const list = item.audio_streams || [];
    if (pos < 0 || pos >= list.length) return;
    const time = currentTime();
    const video = $('video');
    const wasPlaying = watch.playingIntent || !video.paused;
    watch.audioPos = pos;
    STORE.set('hw:audio:' + item.id, pos);
    buildAudioMenu();
    const defaultAudio = defaultAudioPos(item);
    watch.switching = true;
    if (item.playable && pos === defaultAudio) {
      watch.mode = 'direct';
      watch.transcodeMode = null;
      setModeChip(null);
      attachDirect(time, wasPlaying);
    } else {
      watch.mode = 'transcode';
      watch.transcodeMode = transcodeModeFor(item);
      setModeChip(modeLabel(watch.transcodeMode));
      attachTranscode(time, wasPlaying);
    }
    watch.switching = false;
    toast('Озвучка: ' + list[pos].label);
    wakeControls();
  }

  // ---- меню и автoскрытие контролов ----
  function anyMenuOpen() {
    return !!document.querySelector('.watch-controls .menu:not(.hidden)');
  }

  function closeMenus() {
    document.querySelectorAll('.watch-controls .menu').forEach((menu) => menu.classList.add('hidden'));
  }

  function toggleMenu(id) {
    const menu = $(id);
    const wasHidden = menu.classList.contains('hidden');
    closeMenus();
    if (wasHidden) {
      menu.classList.remove('hidden');
      wakeControls();
    }
  }

  function wakeControls() {
    $('watch').classList.remove('idle');
    $('stage').classList.remove('idle');
    clearTimeout(watch.controlsTimer);
    watch.controlsTimer = null;
    const video = $('video');
    const playing = watch.active && !video.paused && !video.ended;
    if (!playing || watch.dragging || anyMenuOpen()) return;
    watch.controlsTimer = setTimeout(() => {
      const v = $('video');
      if (watch.active && !v.paused && !v.ended && !watch.dragging && !anyMenuOpen()) {
        $('watch').classList.add('idle');
        $('stage').classList.add('idle');
      }
    }, 2800);
  }

  // ---- звук ----
  function updateVolumeUI() {
    const video = $('video');
    const muted = video.muted || video.volume === 0;
    $('btn-mute').querySelector('use').setAttribute('href', muted ? '#i-mute' : '#i-volume');
    $('btn-mute').title = muted ? 'Включить звук (m)' : 'Выключить звук (m)';
    $('volume').value = String(video.muted ? 0 : video.volume);
  }

  function applyAudioPrefs() {
    const video = $('video');
    const savedVolume = STORE.get('hw:volume', 1);
    const savedMuted = STORE.get('hw:muted', false);
    video.volume = typeof savedVolume === 'number' ? Math.min(1, Math.max(0, savedVolume)) : 1;
    video.muted = !!savedMuted;
    const savedRate = STORE.get('hw:rate', 1);
    watch.rate = typeof savedRate === 'number' && savedRate > 0 ? savedRate : 1;
    watch.subScale = normalizeSubScale(STORE.get('hw:subscale', 1));
    applyRate();
    applySubtitleScale();
    buildSubscaleMenu();
    updateVolumeUI();
  }

  function toggleMute() {
    const video = $('video');
    video.muted = !video.muted;
    if (!video.muted && video.volume === 0) video.volume = 0.5;
    STORE.set('hw:muted', video.muted);
    STORE.set('hw:volume', video.volume);
    updateVolumeUI();
    wakeControls();
  }

  function changeVolume(delta) {
    const video = $('video');
    const next = Math.min(1, Math.max(0, Math.round((video.volume + delta) * 100) / 100));
    video.volume = next;
    video.muted = next === 0;
    STORE.set('hw:volume', next);
    STORE.set('hw:muted', video.muted);
    updateVolumeUI();
    wakeControls();
  }

  // ---- полноэкранный режим ----
  function updateFsIcon() {
    const active = !!document.fullscreenElement;
    $('btn-fs').querySelector('use').setAttribute('href', active ? '#i-exit-fullscreen' : '#i-fullscreen');
    $('btn-fs').title = active ? 'Выйти из полноэкранного режима (f)' : 'Во весь экран (f)';
  }

  function toggleFullscreen() {
    if (document.fullscreenElement) {
      document.exitFullscreen().catch(() => {});
      return;
    }
    const root = document.documentElement;
    if (root.requestFullscreen) {
      root.requestFullscreen().catch(() => {});
    } else if (root.webkitRequestFullscreen) {
      root.webkitRequestFullscreen();
    } else if ($('video').webkitEnterFullscreen) {
      $('video').webkitEnterFullscreen();
    }
  }

  // ---- переходы между фильмами и запуск просмотра ----
  function watchList() {
    let list = filterAndSort();
    if (watch.item && !list.some((item) => item.id === watch.item.id)) {
      list = sortItems(state.items.slice());
    }
    return list;
  }

  function navigateWatch(delta) {
    if (!watch.item) return;
    const list = watchList();
    const index = list.findIndex((item) => item.id === watch.item.id);
    const target = index >= 0 ? list[index + delta] : null;
    if (!target) {
      toast(delta > 0 ? 'Это последний фильм в списке' : 'Это первый фильм в списке');
      return;
    }
    location.hash = '#/watch/' + target.id;
  }

  function startWatch(item) {
    const video = $('video');
    watch.item = item;
    watch.active = true;
    watch.offset = 0;
    watch.directBase = 0;
    watch.duration = item.duration || 0;
    watch.playingIntent = false;
    watch.fallbackFull = false;
    watch.switching = false;
    watch.pendingSeek = null;
    watch.dragging = false;
    watch.selectedSub = -1;
    watch.cues = null;
    watch.cueCache = {};
    watch.subStatus = null;
    watch.subToken += 1;
    watch.initialSeek = 0;
    watch.audioPos = -1;
    cancelAnimationFrame(watch.rafId);
    watch.rafId = null;

    const audioTracks = item.audio_streams || [];
    const defaultAudio = defaultAudioPos(item);
    let audioPos = defaultAudio === null ? -1 : defaultAudio;
    const savedAudio = Number(STORE.get('hw:audio:' + item.id, NaN));
    if (audioTracks.length && Number.isInteger(savedAudio) &&
        savedAudio >= 0 && savedAudio < audioTracks.length) {
      audioPos = savedAudio;
    }
    const hasFfmpeg = !!(state.library && state.library.has_ffmpeg);
    if (!hasFfmpeg && item.playable && audioPos !== defaultAudio) {
      audioPos = defaultAudio === null ? -1 : defaultAudio;
    }
    watch.audioPos = audioPos;
    const useDirect = item.playable && (audioPos === defaultAudio || audioPos === -1);

    hideWatchError();
    hideResumeBar();
    hideSubtitleOverlay();
    closeMenus();
    setSpinner(false);
    setModeChip(null);
    $('watch').classList.remove('idle');
    $('stage').classList.remove('idle');
    $('watch-name').textContent = item.title;
    $('watch-sub').textContent = describeItem(item);
    document.title = item.title + ' — HomeWatcher';
    $('time-cur').textContent = '0:00';
    $('time-dur').textContent = fmtTime(watch.duration);
    $('progress-played').style.width = '0%';
    $('progress-buffered').style.width = '0%';
    $('progress-thumb').style.left = '0%';

    buildSubtitleMenu();
    updateCcButton();
    buildAudioMenu();
    buildSubscaleMenu();
    applySubtitleScale();
    buildSpeedMenu();
    applyRate();
    updateVolumeUI();

    const saved = Number(STORE.get(posKey(item.id), 0)) || 0;
    const canResume = saved > 15 && (!watch.duration || saved < watch.duration - 30);
    const startPos = canResume ? saved : 0;

    if (useDirect) {
      watch.mode = 'direct';
      watch.transcodeMode = null;
      attachDirect(startPos, false);
    } else if (hasFfmpeg && item.transcode_mode !== 'unavailable') {
      watch.mode = 'transcode';
      watch.transcodeMode = transcodeModeFor(item);
      setModeChip(modeLabel(watch.transcodeMode));
      attachTranscode(startPos, false);
    } else {
      watch.mode = 'unavailable';
      showBigPlay(false);
      showWatchError('Этот формат браузер не воспроизводит, а ffmpeg на компьютере не установлен. Установите ffmpeg, чтобы включить конвертацию на лету.');
      return;
    }

    showBigPlay(true);
    updatePlayIcon();
    updateProgressUI();
    if (canResume) showResumeBar(saved);

    clearInterval(watch.saveTimer);
    watch.saveTimer = setInterval(() => {
      if (watch.active && watch.item && !$('video').paused) savePosition();
    }, 4000);
    watch.rafId = requestAnimationFrame(subtitleLoop);
  }

  function teardownWatch() {
    if (!watch.item && !watch.active) return;
    savePosition();
    watch.active = false;
    watch.transcodeToken += 1;
    clearTimeout(watch.controlsTimer);
    clearTimeout(watch.seekTimer);
    clearInterval(watch.saveTimer);
    watch.controlsTimer = null;
    watch.seekTimer = null;
    watch.saveTimer = null;
    watch.pendingSeek = null;
    watch.dragging = false;
    cancelAnimationFrame(watch.rafId);
    watch.rafId = null;
    watch.subToken += 1;
    watch.cues = null;
    watch.cueCache = {};
    watch.subStatus = null;
    watch.selectedSub = -1;
    watch.audioPos = -1;
    closeMenus();
    const video = $('video');
    try { video.pause(); } catch (e) { /* ignore */ }
    video.removeAttribute('src');
    video.load();
    hideSubtitleOverlay();
    $('watch').classList.remove('idle');
    $('stage').classList.remove('idle');
    $('progress').classList.remove('dragging');
    setSpinner(false);
    showBigPlay(false);
    hideResumeBar();
    hideWatchError();
    setModeChip(null);
    watch.item = null;
    watch.playingIntent = false;
    watch.duration = 0;
    watch.mode = 'direct';
    if (document.fullscreenElement) document.exitFullscreen().catch(() => {});
  }

  function openWatch(id) {
    if (!state.library) return;
    if (watch.item && watch.item.id === id) return;
    if (watch.item || watch.active) teardownWatch();
    const item = state.byId.get(id);
    if (!item) {
      if (state.library.scanning) {
        state.pendingWatchId = id;
        toast('Сканирую библиотеку — фильм появится через несколько секунд…');
        return;
      }
      toast('Фильм не найден в библиотеке — возможно, файл удалён или перемещён', true);
      location.hash = '#/';
      return;
    }
    startWatch(item);
  }

  function showView(name) {
    state.currentView = name;
    $('view-library').classList.toggle('hidden', name !== 'library');
    $('view-settings').classList.toggle('hidden', name !== 'settings');
    $('topbar').classList.toggle('hidden', name === 'watch');
    $('watch').classList.toggle('hidden', name !== 'watch');
    document.body.classList.toggle('watch-open', name === 'watch');
    if (name !== 'watch') document.title = 'HomeWatcher — домашний кинотеатр';
  }

  function route() {
    const hash = location.hash || '#/';
    if (hash.startsWith('#/watch/')) {
      const id = hash.slice('#/watch/'.length).split('?')[0];
      showView('watch');
      openWatch(id);
    } else if (hash === '#/settings') {
      teardownWatch();
      showView('settings');
      renderSettings();
    } else {
      teardownWatch();
      showView('library');
      renderLibrary();
    }
  }

  // ------------------------------------------------------------------ события

  function isInteractiveTarget(target) {
    return !!(target && target.closest &&
      target.closest('button, input, select, textarea, a, .watch-controls, .watch-top, .resume-bar, .menu, .watch-error'));
  }

  function onStageClick(ev) {
    if (isInteractiveTarget(ev.target)) return;
    if (watch.clickTimer) return;
    watch.clickTimer = setTimeout(() => {
      watch.clickTimer = null;
      wakeControls();
      togglePlay();
    }, 220);
  }

  function onStageDblClick(ev) {
    if (isInteractiveTarget(ev.target)) return;
    clearTimeout(watch.clickTimer);
    watch.clickTimer = null;
    toggleFullscreen();
  }

  function bindEvents() {
    // --- библиотека ---
    $('search').addEventListener('input', debounce((ev) => {
      state.search = ev.target.value;
      if (state.currentView === 'library') renderLibrary();
    }, 90));
    $('sort').addEventListener('change', (ev) => {
      state.sort = ev.target.value;
      STORE.set('hw:sort', state.sort);
      renderLibrary();
    });
    $('btn-rescan').addEventListener('click', triggerRescan);
    $('btn-rescan2').addEventListener('click', triggerRescan);
    $('btn-pick').addEventListener('click', () => openBrowse(null));

    // --- выбор папки ---
    $('browse-close').addEventListener('click', closeBrowse);
    $('browse-up').addEventListener('click', () => { if (browse.parent) loadBrowse(browse.parent); });
    $('browse-go').addEventListener('click', () => {
      const value = $('browse-current').value.trim();
      if (value) loadBrowse(value);
    });
    $('browse-current').addEventListener('keydown', (ev) => {
      if (ev.key === 'Enter') {
        ev.preventDefault();
        const value = ev.target.value.trim();
        if (value) loadBrowse(value);
      }
    });
    $('browse-select').addEventListener('click', selectBrowseFolder);
    $('modal-browse').addEventListener('pointerdown', (ev) => {
      if (ev.target === $('modal-browse')) closeBrowse();
    });

    // --- плеер: кнопки ---
    $('btn-back').addEventListener('click', () => { location.hash = '#/'; });
    $('watch-error-back').addEventListener('click', () => { location.hash = '#/'; });
    $('btn-prev').addEventListener('click', () => navigateWatch(-1));
    $('btn-next').addEventListener('click', () => navigateWatch(1));
    $('big-play').addEventListener('click', requestPlay);
    $('btn-play').addEventListener('click', () => { togglePlay(); wakeControls(); });
    $('btn-mute').addEventListener('click', toggleMute);
    $('btn-fs').addEventListener('click', toggleFullscreen);
    $('btn-audio').addEventListener('click', (ev) => { ev.stopPropagation(); toggleMenu('menu-audio'); });
    $('btn-cc').addEventListener('click', (ev) => { ev.stopPropagation(); toggleMenu('menu-cc'); });
    $('btn-subscale').addEventListener('click', (ev) => { ev.stopPropagation(); toggleMenu('menu-subscale'); });
    $('btn-speed').addEventListener('click', (ev) => { ev.stopPropagation(); toggleMenu('menu-speed'); });
    $('resume-yes').addEventListener('click', () => { hideResumeBar(); requestPlay(); });
    $('resume-no').addEventListener('click', () => {
      hideResumeBar();
      watch.initialSeek = 0;
      if (watch.mode === 'direct') {
        const video = $('video');
        if (video.readyState >= 1) {
          try { video.currentTime = watch.directBase; } catch (e) { /* ignore */ }
        }
      } else if (watch.mode === 'transcode') {
        restartTranscode(0);
      }
      requestPlay();
    });

    $('volume').addEventListener('input', (ev) => {
      const video = $('video');
      const value = parseFloat(ev.target.value);
      video.volume = value;
      video.muted = value === 0;
      STORE.set('hw:volume', value);
      STORE.set('hw:muted', video.muted);
      wakeControls();
    });

    // --- плеер: сцена ---
    const stage = $('stage');
    stage.addEventListener('pointermove', wakeControls);
    stage.addEventListener('pointerdown', wakeControls);
    stage.addEventListener('click', onStageClick);
    stage.addEventListener('dblclick', onStageDblClick);
    document.addEventListener('fullscreenchange', updateFsIcon);
    document.addEventListener('pointerdown', (ev) => {
      if (ev.target && ev.target.closest && ev.target.closest('.menu-wrap')) return;
      closeMenus();
    });

    // --- плеер: прогресс-бар ---
    const progress = $('progress');
    const ratio = (ev) => {
      const rect = progress.getBoundingClientRect();
      if (!rect.width) return 0;
      return Math.min(1, Math.max(0, (ev.clientX - rect.left) / rect.width));
    };
    progress.addEventListener('pointerdown', (ev) => {
      if (!watch.item || watch.mode === 'unavailable' || !watch.duration) return;
      try { progress.setPointerCapture(ev.pointerId); } catch (e) { /* ignore */ }
      watch.dragging = true;
      progress.classList.add('dragging');
      watch.dragPos = ratio(ev) * watch.duration;
      updateProgressUI();
      wakeControls();
      ev.preventDefault();
    });
    progress.addEventListener('pointermove', (ev) => {
      if (!watch.duration) return;
      const time = ratio(ev) * watch.duration;
      const tip = $('progress-tip');
      if (watch.dragging) {
        watch.dragPos = time;
        updateProgressUI();
      } else if (ev.pointerType !== 'touch') {
        tip.textContent = fmtTime(time);
        tip.style.left = (time / watch.duration * 100).toFixed(2) + '%';
      }
    });
    const finishDrag = (ev) => {
      if (!watch.dragging) return;
      watch.dragPos = ratio(ev) * watch.duration;
      watch.dragging = false;
      progress.classList.remove('dragging');
      seekTo(watch.dragPos);
      wakeControls();
    };
    progress.addEventListener('pointerup', finishDrag);
    progress.addEventListener('pointercancel', () => {
      if (!watch.dragging) return;
      watch.dragging = false;
      progress.classList.remove('dragging');
      updateProgressUI();
    });

    // --- плеер: события видео ---
    const video = $('video');
    video.addEventListener('loadedmetadata', () => {
      if (!watch.item) return;
      if (watch.mode === 'direct') {
        // Часть браузеров/контейнеров (например MKV с ненулевым start_time)
        // отсчитывает currentTime от абсолютной метки контейнера, а не от 0.
        // Субтитры и позиции в приложении — от начала содержимого.
        const declared = Number(watch.item.start_time);
        const cur = video.currentTime || 0;
        const base = isFinite(declared) && declared > 0.05 ? declared : 0;
        watch.directBase = base > 0 && Math.abs(cur - base) < Math.max(1, base * 0.5)
          ? base : 0;
      }
      updateDuration();
      applyRate();
      if (watch.mode === 'direct' && watch.initialSeek > 0) {
        const target = clampTarget(watch.initialSeek);
        watch.initialSeek = 0;
        try { video.currentTime = target + watch.directBase; } catch (e) { /* ignore */ }
      }
      updateProgressUI();
    });
    video.addEventListener('durationchange', updateDuration);
    video.addEventListener('timeupdate', () => {
      if (!watch.active) return;
      if (!watch.dragging) updateProgressUI();
    });
    video.addEventListener('progress', updateBuffered);
    video.addEventListener('volumechange', updateVolumeUI);
    video.addEventListener('play', () => {
      if (!watch.active) return;
      watch.playingIntent = true;
      hideResumeBar();
      showBigPlay(false);
      updatePlayIcon();
      wakeControls();
    });
    video.addEventListener('playing', () => {
      if (!watch.active) return;
      setSpinner(false);
      showBigPlay(false);
      updatePlayIcon();
      wakeControls();
    });
    video.addEventListener('waiting', () => {
      if (watch.active && watch.playingIntent) setSpinner(true);
    });
    video.addEventListener('canplay', () => {
      if (!watch.active) return;
      if (watch.playingIntent && video.paused) {
        const promise = video.play();
        if (promise && promise.catch) promise.catch(() => {});
      } else if (!watch.playingIntent) {
        setSpinner(false);
      }
    });
    video.addEventListener('pause', () => {
      if (!watch.active || watch.switching) return;
      if (!video.ended) {
        watch.playingIntent = false;
        showBigPlay(true);
        savePosition();
      }
      updatePlayIcon();
      wakeControls();
    });
    video.addEventListener('ended', () => {
      if (!watch.active || !watch.item) return;
      watch.playingIntent = false;
      STORE.remove(posKey(watch.item.id));
      setSpinner(false);
      showBigPlay(true);
      updatePlayIcon();
      updateProgressUI();
      wakeControls();
    });
    video.addEventListener('error', () => {
      if (!watch.active || !watch.item) return;
      handleMediaError();
    });

    // --- клавиатура ---
    document.addEventListener('keydown', (ev) => {
      if (ev.key === 'Escape') {
        if (!$('modal-browse').classList.contains('hidden')) { closeBrowse(); return; }
        if (anyMenuOpen()) { closeMenus(); return; }
      }
      if (state.currentView !== 'watch' || !watch.item) return;
      const tag = ((ev.target && ev.target.tagName) || '').toLowerCase();
      if (tag === 'input' || tag === 'textarea' || tag === 'select') return;
      if (ev.ctrlKey || ev.metaKey || ev.altKey) return;
      switch (ev.key) {
        case ' ':
        case 'k':
        case 'K':
          ev.preventDefault();
          togglePlay();
          wakeControls();
          break;
        case 'ArrowLeft':
          ev.preventDefault();
          seekBy(ev.shiftKey ? -60 : -10);
          break;
        case 'ArrowRight':
          ev.preventDefault();
          seekBy(ev.shiftKey ? 60 : 10);
          break;
        case 'ArrowUp':
          ev.preventDefault();
          changeVolume(0.05);
          break;
        case 'ArrowDown':
          ev.preventDefault();
          changeVolume(-0.05);
          break;
        case 'f':
        case 'F':
          ev.preventDefault();
          toggleFullscreen();
          break;
        case 'm':
        case 'M':
          ev.preventDefault();
          toggleMute();
          break;
        case 'Escape':
          if (!document.fullscreenElement) location.hash = '#/';
          break;
        default:
          break;
      }
    });

    // --- сохранение позиции при уходе со страницы ---
    window.addEventListener('pagehide', () => { if (watch.active) savePosition(); });
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'hidden' && watch.active) savePosition();
    });
  }

  // ------------------------------------------------------------------ запуск

  async function init() {
    $('sort').value = state.sort;
    bindEvents();
    applyAudioPrefs();
    renderSkeletonInto($('library'));
    try {
      const [settings, library] = await Promise.all([api('/api/settings'), api('/api/library')]);
      state.settings = settings;
      applyLibrary(library);
    } catch (err) {
      showFatal('Не удалось связаться с сервером HomeWatcher: ' + err.message);
      return;
    }
    if (state.library && state.library.scanning) scheduleScanPoll();
    route();
  }

  init();
})();
