'use strict';
// ============================================================================
// FolderStore — общий модуль хранения (папка на диске через File System Access API).
//
//   - picker вызывается строго из user gesture (без await перед вызовом);
//   - permission всегда перепроверяется (queryPermission) — сохранённый handle
//     не гарантирует доступ после перезапуска браузера;
//   - запись — через createWritable.
//
// Сценарии подключения:
//   - первый запуск:  баннер «Папка не подключена» → клик → диалог выбора;
//   - та же сессия:   queryPermission → 'granted' → молчаливое автоподключение;
//   - перезапуск:     баннер с именем папки → одно нажатие (если при первом
//     выборе доступ разрешён «навсегда» — и это нажатие не понадобится).
//
// Chromium-only (Chrome/Edge). Без фолбэка: если API нет — баннер «не поддерживается»,
// данные без папки при перезагрузке теряются.
const FolderStore = (() => {
  const DB_NAME = 'ba-toolkit';
  const DB_VERSION = 1;
  const HANDLE_KEY = 'folder';
  const BAR_ID = 'fsBar';
  const BAR_STYLE_ID = 'fsBarStyle';

  let _db = null;
  let _handle = null;   // FileSystemDirectoryHandle подключённой папки
  let _state = 'boot';  // boot | unsupported | none | reconnect | connected

  const _listeners = {};

  // ---------- события (для страниц, которые появятся в следующих тикетах) ----------
  function on(event, fn) {
    (_listeners[event] = _listeners[event] || []).push(fn);
    return () => { _listeners[event] = (_listeners[event] || []).filter(f => f !== fn); };
  }
  function emit(event, detail) {
    (_listeners[event] || []).forEach(fn => { try { fn(detail); } catch (e) { console.error(e); } });
  }

  // ---------- IndexedDB: только handle папки ----------
  function openDb() {
    if (_db) return Promise.resolve(_db);
    return new Promise((resolve, reject) => {
      const req = indexedDB.open(DB_NAME, DB_VERSION);
      req.onupgradeneeded = e => {
        const db = e.target.result;
        if (!db.objectStoreNames.contains('handles')) db.createObjectStore('handles', { keyPath: 'key' });
      };
      req.onsuccess = e => { _db = e.target.result; resolve(_db); };
      req.onerror = e => reject(e.target.error);
    });
  }
  function dbTx(mode, fn) {
    return openDb().then(db => new Promise((resolve, reject) => {
      const t = db.transaction('handles', mode);
      const req = fn(t.objectStore('handles'));
      t.oncomplete = () => resolve(req ? req.result : undefined);
      t.onerror = e => reject(e.target.error);
    }));
  }
  function saveHandle(handle) {
    return dbTx('readwrite', s => s.put({ key: HANDLE_KEY, name: handle.name, handle }));
  }
  function loadHandle() {
    return dbTx('readonly', s => s.get(HANDLE_KEY)).then(r => r ? r.handle : null);
  }

  // ---------- File System Access API ----------
  function supported() {
    return typeof window !== 'undefined' && typeof window.showDirectoryPicker === 'function';
  }
  // Тихая проверка (без промпта).
  async function queryPermission(handle) {
    if (!handle.queryPermission) return 'granted';
    return await handle.queryPermission({ mode: 'readwrite' });
  }
  // Промпт — только из user gesture.
  async function requestPermission(handle) {
    if (!handle.requestPermission) return 'granted';
    return await handle.requestPermission({ mode: 'readwrite' });
  }
  async function statHandle(fh) {
    if (typeof fh.stat === 'function') return await fh.stat({ fresh: true });
    const file = await fh.getFile();
    return { lastModified: file.lastModified, size: file.size };
  }

  // ---------- файловые операции (используются страницами со следующего тикета) ----------
  async function statFile(name) {
    try {
      const fh = await _handle.getFileHandle(name);
      return await statHandle(fh);
    } catch { return null; } // файла нет
  }
  async function _readFileRaw(name) {
    const fh = await _handle.getFileHandle(name);
    const file = await fh.getFile();
    return { text: await file.text(), lastModified: file.lastModified };
  }
  async function _writeFileRaw(name, text) {
    const fh = await _handle.getFileHandle(name, { create: true });
    const w = await fh.createWritable();
    await w.write(text);
    await w.close();
    const file = await fh.getFile();
    return { lastModified: file.lastModified };
  }

  // ---------- защита от внешних изменений файла ----------
  // Паттерн zettelium: при чтении файла запоминаем его lastModified, перед
  // записью — stat. При расхождении файл меняли вне страницы (ручная правка,
  // вторая вкладка, синхронизация): автосохранение останавливается, пользователю
  // предлагается «перечитать файл» или «перезаписать моим».
  const _baseline = {};   // name -> lastModified из последнего чтения/записи
  const _conflicts = {};  // name -> true, пока конфликт не разрешён
  const _resolvers = {};  // name -> { reload(), overwrite() } — действия страниц
  function setConflictResolver(name, resolvers) { _resolvers[name] = resolvers; }
  function hasConflict(name) { return !!_conflicts[name]; }
  async function _checkExternal(name) {
    const cur = await statFile(name);
    if (!cur) return false;              // файла нет/удалили — (пере)создадим
    if (_baseline[name] == null) return true; // файл появился на диске, пока страница открыта
    return cur.lastModified !== _baseline[name];
  }
  // «Перечитать файл»: базовая линия = текущее содержимое диска.
  async function conflictReload(name) {
    try {
      const r = await _readFileRaw(name);
      _baseline[name] = r.lastModified;
    } catch { _baseline[name] = null; } // файла нет — (пере)создадим при записи
    _resolveConflict(name, 'reload');
  }
  // «Перезаписать моим»: разрешаем следующую запись поверх внешнего состояния.
  async function conflictOverwrite(name) {
    const cur = await statFile(name);
    if (cur) _baseline[name] = cur.lastModified;
    _resolveConflict(name, 'overwrite');
  }
  function _resolveConflict(name, action) {
    delete _conflicts[name];
    renderConflict();
    emit('conflict-resolved', { name, action });
    const r = _resolvers[name];
    if (r && typeof r[action] === 'function') {
      try { r[action](); } catch (e) { console.error(`конфликт ${name}: ${action}`, e); }
    }
  }
  async function readFile(name) {
    const r = await _readFileRaw(name);
    _baseline[name] = r.lastModified;
    return r;
  }
  async function writeFile(name, text) {
    if (await _checkExternal(name)) {
      if (!_conflicts[name]) {
        _conflicts[name] = true;
        renderConflict();
        emit('conflict', { name });
        const err = new Error(`Файл ${name} изменён вне страницы — автосохранение остановлено`);
        err.code = 'EXTERNAL_CHANGE';
        throw err;
      }
      return { lastModified: null, skipped: true }; // пока не разрешили — диск не трогаем
    }
    const r = await _writeFileRaw(name, text);
    _baseline[name] = r.lastModified;
    return r;
  }

  // ---------- UI: баннер / индикатор ----------
  function barCss() {
    return `
#fsBar {
  position: sticky; top: 0; z-index: 300;
  display: flex; align-items: center; gap: 10px;
  width: fit-content; max-width: calc(100vw - 32px);
  margin: 0 auto;
  padding: 8px 16px;
  border-radius: 12px;
  font: 500 13px/1.4 'Inter', system-ui, sans-serif;
  /* фон — как у .card.card-req на index.html (стекло) */
  background: rgba(255, 255, 255, 0.52); color: #17172A;
  border: 1px solid rgba(255, 255, 255, 0.80);
  box-shadow: 0 2px 0 rgba(255,255,255,0.90) inset, 0 1px 0 rgba(255,255,255,0.60) inset, 0 4px 16px rgba(80,80,160,0.08), 0 1px 4px rgba(0,0,0,0.05);
  backdrop-filter: blur(24px) saturate(170%);
  -webkit-backdrop-filter: blur(24px) saturate(170%);
}
#fsBar.fs-ok { background: rgba(233, 255, 240, 0.96); color: #0c5a2d; border-color: rgba(20, 140, 60, 0.22); }
#fsBar.fs-none, #fsBar.fs-reconnect { cursor: default; }
#fsBar .fs-dot { width: 8px; height: 8px; border-radius: 50%; flex-shrink: 0; }
#fsBar.fs-ok .fs-dot { background: #16a34a; }
#fsBar:not(.fs-ok) .fs-dot { background: #d97706; }
#fsBar .fs-name { font-weight: 700; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
#fsBar button {
  margin-left: auto; flex-shrink: 0;
  padding: 6px 14px; border-radius: 8px; border: none; cursor: pointer;
  font: 600 12.5px 'Inter', system-ui, sans-serif;
  background: #4f46e5; color: #fff;
  transition: background .15s;
}
#fsBar button:hover { background: #4338ca; }
body.dark #fsBar {
  background: rgba(255, 255, 255, 0.055); color: #E6EDF3;
  border-color: rgba(255, 255, 255, 0.10);
  box-shadow: 0 1px 0 rgba(255,255,255,0.07) inset, 0 4px 20px rgba(0,0,0,0.35), 0 1px 4px rgba(0,0,0,0.25);
}
body.dark #fsBar.fs-ok { background: rgba(10, 44, 22, 0.92); color: #86efac; border-bottom-color: rgba(34, 197, 94, 0.3); }
body.dark #fsBar .fs-dot { background: #f59e0b; }
body.dark #fsBar.fs-ok .fs-dot { background: #22c55e; }
`;
  }
  function render() {
    let bar = document.getElementById(BAR_ID);
    if (!bar) {
      const st = document.createElement('style');
      st.id = BAR_STYLE_ID;
      st.textContent = barCss();
      document.head.appendChild(st);
      bar = document.createElement('div');
      bar.id = BAR_ID;
      document.body.insertBefore(bar, document.body.firstChild);
    }
    bar.className = _state === 'connected' ? 'fs-ok' : _state;
    bar.textContent = '';
    const dot = document.createElement('span');
    dot.className = 'fs-dot';
    bar.appendChild(dot);
    const label = document.createElement('span');
    label.className = 'fs-name';
    if (_state === 'unsupported') {
      label.textContent = 'Браузер не поддерживает сохранение в папку (нужен Chrome/Edge) — данные не будут сохранены';
    } else if (_state === 'connected') {
      label.textContent = 'Папка: ' + _handle.name + ' — автосохранение включено';
    } else if (_state === 'reconnect') {
      label.textContent = 'Папка «' + _handle.name + '» не подключена — данные не будут сохранены';
    } else {
      label.textContent = 'Папка не подключена — данные не будут сохранены';
    }
    bar.appendChild(label);
    if (_state === 'none' || _state === 'reconnect') {
      const btn = document.createElement('button');
      btn.textContent = _state === 'reconnect' ? (_reselect ? 'Выбрать папку заново' : 'Подключить') : 'Выбрать папку';
      btn.onclick = () => {
        // строго из user gesture: сразу вызываем, без предварительных await
        if (_state === 'none') _pick(); else _reconnect();
      };
      bar.appendChild(btn);
    }
  }

  // ---------- UI: панель внешнего конфликта ----------
  const CONFLICT_ID = 'fsConflict';
  const CONFLICT_STYLE_ID = 'fsConflictStyle';
  function conflictCss() {
    return `
#fsConflict {
  position: sticky; top: 0; z-index: 301;
  display: flex; align-items: center; gap: 10px; flex-wrap: wrap;
  padding: 8px 16px;
  font: 500 13px/1.4 'Inter', system-ui, sans-serif;
  background: #fef3c7; color: #92400e;
  border-bottom: 1px solid rgba(180, 83, 9, 0.35);
}
#fsConflict .fs-conflict-name { font-weight: 700; }
#fsConflict button {
  margin-left: auto; flex-shrink: 0;
  padding: 5px 12px; border-radius: 7px; border: 1px solid rgba(180, 83, 9, 0.4);
  font: 600 12px 'Inter', system-ui, sans-serif; cursor: pointer;
  background: #fff; color: #92400e; transition: background .15s;
}
#fsConflict button + button { margin-left: 6px; }
#fsConflict button:hover { background: #fde68a; }
#fsConflict button.fs-primary { background: #b45309; border-color: #b45309; color: #fff; }
#fsConflict button.fs-primary:hover { background: #92400e; }
body.dark #fsConflict { background: rgba(69, 26, 3, 0.94); color: #fcd34d; border-bottom-color: rgba(217, 119, 6, 0.4); }
body.dark #fsConflict button { background: transparent; color: #fcd34d; border-color: rgba(252, 211, 77, 0.4); }
body.dark #fsConflict button:hover { background: rgba(252, 211, 77, 0.15); }
body.dark #fsConflict button.fs-primary { background: #b45309; color: #fff; }
`;
  }
  // Что сдвигать под панель: обёртку плашки (index), если есть, иначе саму плашку.
  function _shiftTarget() {
    return document.getElementById('fsBarWrap') || document.getElementById(BAR_ID);
  }
  function renderConflict() {
    let bar = document.getElementById(CONFLICT_ID);
    const shiftEl = _shiftTarget();
    const names = Object.keys(_conflicts);
    if (!names.length) {
      if (bar) bar.remove();
      if (shiftEl) shiftEl.style.top = '';
      return;
    }
    if (!bar) {
      if (!document.getElementById(CONFLICT_STYLE_ID)) {
        const st = document.createElement('style');
        st.id = CONFLICT_STYLE_ID;
        st.textContent = conflictCss();
        document.head.appendChild(st);
      }
      bar = document.createElement('div');
      bar.id = CONFLICT_ID;
      document.body.insertBefore(bar, document.body.firstChild);
    }
    const name = names[0]; // обычно конфликт один (у страницы один файл)
    bar.textContent = '';
    const lead = document.createElement('span');
    lead.textContent = '⚠ Файл ';
    const nm = document.createElement('span');
    nm.className = 'fs-conflict-name';
    nm.textContent = name;
    const tail = document.createElement('span');
    tail.textContent = ' изменён вне страницы — автосохранение остановлено:';
    const bReload = document.createElement('button');
    bReload.className = 'fs-primary';
    bReload.textContent = 'Перечитать файл';
    bReload.onclick = () => conflictReload(name);
    const bOverwrite = document.createElement('button');
    bOverwrite.textContent = 'Перезаписать моим';
    bOverwrite.onclick = () => conflictOverwrite(name);
    bar.append(lead, nm, tail, bReload, bOverwrite);
    if (shiftEl) shiftEl.style.top = (bar.offsetHeight + 'px'); // плашка папки поднимается под панель
  }

  // ---------- сценарии подключения ----------
  async function _pick() {
    let h;
    try {
      h = await window.showDirectoryPicker({ mode: 'readwrite' });
    } catch (e) {
      if (e && (e.name === 'AbortError' || e.name === 'NotAllowedError')) return; // отмена выбора
      throw e;
    }
    await saveHandle(h);
    _connect(h);
  }
  let _reselect = false; // отказ в разрешении → повторный клик открывает picker сразу
  async function _reconnect() {
    if (_handle && !_reselect) {
      try {
        const perm = await requestPermission(_handle);
        if (perm === 'granted') { _connect(_handle); return; }
      } catch (e) { /* переходим к повторному выбору */ }
      // picker строго из user gesture (PLAN.md): после await его не вызываем.
      _reselect = true;
      render(); // кнопка «Выбрать папку заново» — свежий клик откроет picker
      return;
    }
    _reselect = false;
    try { _pick(); } catch (e) { /* отмена выбора */ }
  }
  function _connect(h) {
    _handle = h;
    _state = 'connected';
    _reselect = false;
    render();
    emit('connected', { name: h.name });
    _applyTheme(); // тема из settings.json (и при автоподключении, и при выборе папки)
  }
  function disconnect() {
    _handle = null;
    _state = 'none';
    render();
    emit('disconnected');
  }
  // Смена папки: открывает диалог выбора (строго из user gesture) и
  // заменяет подключённую папку выбранной.
  function changeFolder() {
    _pick();
  }

  // ---------- общие настройки (settings.json): тема и т.д. ----------
  // Файл = единственный источник истины; при смене темы на одной странице
  // все остальные страницы (та же папка) подхватят её при открытии.
  const SETTINGS_FILE = 'settings.json';
  function getTheme() {
    return init().then(() => {
      if (!_handle) return null;
      return readFile(SETTINGS_FILE).then(f => {
        const d = JSON.parse(f.text);
        return d && (d.theme === 'dark' || d.theme === 'light') ? d.theme : null;
      }).catch(() => null); // файла нет или он битый
    });
  }
  function setTheme(theme) {
    if (!_handle) return Promise.resolve();
    let d = {};
    return readFile(SETTINGS_FILE)
      .then(f => { const p = JSON.parse(f.text); if (p && typeof p === 'object') d = p; })
      .catch(() => {})
      .then(() => {
        d.theme = theme; // прочие ключи settings.json сохраняются
        return writeFile(SETTINGS_FILE, JSON.stringify(d, null, 2));
      });
  }
  // Переключение темы: класс на body + запись в settings.json + событие 'theme'
  // (страницы с JS-иконками синхронизируют их по этому событию).
  function toggleTheme() {
    if (!document.body) return;
    document.body.classList.toggle('dark');
    const t = document.body.classList.contains('dark') ? 'dark' : 'light';
    emit('theme', { theme: t });
    setTheme(t).catch(() => { /* конфликт — жёлтая панель сообщает пользователю */ });
  }
  // Применяет тему из settings.json к body (класс + событие 'theme' —
  // страницы с JS-иконками синхронизируют их по этому событию).
  async function _applyTheme() {
    if (!_handle || !document.body) return;
    const t = await getTheme();
    if (t === 'dark') {
      document.body.classList.add('dark');
      emit('theme', { theme: t });
    }
  }
  // settings.json — «страница» для него сам модуль:
  // «перечитать» — применить тему из файла; «перезаписать» — сохранить текущую тему.
  _resolvers[SETTINGS_FILE] = {
    reload: () => {
      if (!document.body) return;
      getTheme().then(t => {
        const dark = t === 'dark';
        document.body.classList.toggle('dark', dark);
        emit('theme', { theme: dark ? 'dark' : 'light' });
      });
    },
    overwrite: () => {
      if (!document.body) return;
      setTheme(document.body.classList.contains('dark') ? 'dark' : 'light');
    }
  };

  // ---------- фабрика страницы: общий каркас персистентности ----------
  // Один дом для: чтения файла (readFile + JSON.parse), дебаунса ~1 с,
  // immediate-flush, pagehide-flush, конфликт-резолвера («перечитать» =
  // перезагрузка страницы, «перезаписать» = immediate-flush) и per-file
  // hasConflict. Страница передаёт только build (собрать сырой объект) и
  // apply (применить разобранный файл к экрану; null — файла нет/битый).
  function bindPageFile(name, { build, apply }) {
    let timer = null;
    function write(text) {
      return writeFile(name, text).catch(e => console.error(name + ': не удалось сохранить', e));
    }
    function flushNow() {
      if (timer) { clearTimeout(timer); timer = null; }
      if (!_handle) return Promise.resolve();
      return write(JSON.stringify(build(), null, 2));
    }
    function flush() { if (timer) flushNow(); }
    function save() {
      if (!_handle) return;
      if (timer) clearTimeout(timer);
      timer = setTimeout(flush, 1000);
    }
    async function load() {
      let raw = null;
      if (_handle) {
        try { raw = JSON.parse((await readFile(name)).text); } catch { raw = null; } // файла нет или он битый
      }
      apply(raw);
    }
    async function start() {
      await whenReady();
      setConflictResolver(name, { reload: () => location.reload(), overwrite: flushNow });
      await load();
    }
    // Best-effort: не терять последние секунды при закрытии/переходе вкладки.
    window.addEventListener('pagehide', flush);
    return { name, save, flushNow, start, hasConflict: () => hasConflict(name) };
  }

  // ---------- инициализация ----------
  // Страницы ждут готовности (handle из IDB + результат queryPermission)
  // через whenReady(), прежде чем читать/писать файлы.
  let _initPromise = null;
  function init() {
    if (!_initPromise) _initPromise = _doInit();
    return _initPromise;
  }
  async function _doInit() {
    if (!supported()) { _state = 'unsupported'; render(); return; }
    const saved = await loadHandle();
    if (saved) {
      _handle = saved;
      const perm = await queryPermission(saved);
      if (perm === 'granted') { _connect(saved); return; } // молчаливое автоподключение в сессии
      _state = 'reconnect'; // после перезапуска браузера — одно нажатие
    } else {
      _state = 'none';
    }
    render();
  }
  function whenReady() { return init(); }

  document.addEventListener('DOMContentLoaded', () => { init(); });

  // Публичный API — только то, что используют страницы. Внутренние члены
  // (supported, state, disconnect, statFile, getTheme/setTheme, конфликт-
  // резолверы) остаются в замыкании: модуль вызывает их сам.
  return {
    on,
    get handle() { return _handle; },
    whenReady,
    readFile, writeFile,
    toggleTheme,
    changeFolder,
    bindPageFile,
  };
})();
