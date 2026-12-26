(() => {
  'use strict';

  const $ = (id) => document.getElementById(id);

  const LOADER_LABELS = { vanilla: 'Vanilla', fabric: 'Fabric', quilt: 'Quilt', forge: 'Forge', neoforge: 'NeoForge' };
  const ACCOUNT_LABEL = { ely: 'Ely.by', msa: 'Microsoft', offline: 'Офлайн-аккаунт' };
  const ACCOUNT_SUB = {
    ely: 'Ely.by · вход подтверждён',
    msa: 'Microsoft · вход подтверждён',
    offline: 'Офлайн-аккаунт · без входа',
  };
  const TYPE_LABEL = { release: 'Релиз', snapshot: 'Снапшот', old_beta: 'Beta', old_alpha: 'Alpha' };
  const INSTANCE_COLORS = ['#8f7ff7', '#7cc4ff', '#7ee2a8', '#f3c46b', '#ff9f7c', '#ff8fb1', '#9be3e0', '#c7a6ff'];
  const TABS = ['overview', 'mods', 'worlds', 'notes', 'settings'];

  const state = {
    account: null,
    settings: null,
    appVersion: '',
    totalMemMb: 8192,
    instances: [],
    activeId: '',
    runningId: '',
    tab: 'overview',
    // раздел сайдбара: 'instances' | 'versions' | 'account'
    side: 'instances',
    // выбор и загрузка скина в разделе «Аккаунт и скин»
    accountSkin: { picked: null, model: 'classic', busy: false, error: '' },
    // общий список версий Minecraft (раздел «Версии» и диалог нового инстанса)
    versions: [],
    versionsError: '',
    versionsLoaded: false,
    latest: null,
    installed: new Set(),
    javaItems: null,
    mojangOnline: null,
    ver: { filter: 'release', search: '', selected: '', details: {} },
    // диалог создания инстанса
    creating: {
      selected: '',
      snapshots: false,
      search: '',
      loader: 'vanilla',
      loaderVersion: '',
      loaderData: {},
      loaderLoading: false,
      loaderReqId: 0,
      busy: false,
    },
    // данные открытых вкладок активного инстанса
    panel: { id: '', mods: null, worlds: null, modsLoading: false, worldsLoading: false },
    notes: { dirty: false, timer: null, saveTimer: null },
    launch: { active: false, running: false, detail: '', percent: null, indeterminate: false, stateClass: '', percentText: '', show: false },
    device: null,
    loggingIn: null,
    authError: '',
  };

  let toastTimer = null;
  let memoryTimer = null;
  let instMemoryTimer = null;
  const confirmState = { key: '', timer: null };

  /* ---------------- helpers ---------------- */

  const esc = (value) =>
    String(value == null ? '' : value).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

  const dateFmt = new Intl.DateTimeFormat('ru-RU', { day: 'numeric', month: 'short', year: 'numeric' });
  const timeFmt = new Intl.DateTimeFormat('ru-RU', { hour: '2-digit', minute: '2-digit' });
  const fmtDate = (value) => {
    if (!value) return '';
    try {
      return dateFmt.format(new Date(value)).replace(' г.', '');
    } catch {
      return '';
    }
  };
  const fmtDateMs = (ms) => (ms ? fmtDate(ms) : '');
  const dateLongFmt = new Intl.DateTimeFormat('ru-RU', { day: 'numeric', month: 'long', year: 'numeric' });
  const fmtDateLong = (value) => {
    if (!value) return '';
    try {
      return dateLongFmt.format(new Date(value));
    } catch {
      return '';
    }
  };
  /** 7936 → «7,8 ГБ», 256 → «256 МБ» */
  function fmtMemory(mb) {
    const n = Number(mb) || 0;
    if (n >= 1024) {
      const gb = (Math.round((n / 1024) * 10) / 10).toFixed(1).replace('.', ',').replace(',0', '');
      return `${gb} ГБ`;
    }
    return `${n} МБ`;
  }
  const wikiPageUrl = (versionId) => `https://ru.minecraft.wiki/${encodeURIComponent(String(versionId || ''))}`;

  function fmtSize(bytes) {
    const n = Number(bytes) || 0;
    if (n < 1024) return `${n} Б`;
    if (n < 1024 * 1024) return `${(n / 1024).toFixed(n < 10240 ? 1 : 0).replace('.', ',')} КБ`;
    if (n < 1024 * 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(1).replace('.', ',')} МБ`;
    return `${(n / (1024 * 1024 * 1024)).toFixed(2).replace('.', ',')} ГБ`;
  }

  function toast(message) {
    const el = $('toast');
    el.textContent = message;
    el.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => {
      el.hidden = true;
    }, 2800);
  }

  function openOverlay(id) {
    const overlay = $(id);
    overlay.hidden = false;
    const focusable = overlay.querySelector('button:not([data-close]), input, textarea');
    if (focusable) setTimeout(() => focusable.focus(), 30);
  }

  function closeOverlay(id) {
    $(id).hidden = true;
  }

  /* ---------------- avatar ---------------- */

  function fillAvatar(container, account) {
    container.replaceChildren();
    if (account && account.type !== 'offline' && account.skinDataUrl) {
      const canvas = document.createElement('canvas');
      canvas.width = 64;
      canvas.height = 64;
      const img = new Image();
      img.onload = () => {
        const ctx = canvas.getContext('2d');
        ctx.imageSmoothingEnabled = false;
        try {
          ctx.drawImage(img, 8, 8, 8, 8, 0, 0, 64, 64);
          if (img.naturalHeight >= 64) ctx.drawImage(img, 40, 8, 8, 8, 0, 0, 64, 64);
        } catch {
          // оставляем пустой квадрат
        }
      };
      img.src = account.skinDataUrl;
      container.appendChild(canvas);
      return;
    }
    const span = document.createElement('span');
    span.textContent = (account && account.name ? account.name[0] : '?').toUpperCase();
    container.appendChild(span);
  }

  /* ---------------- инстансы: данные ---------------- */

  const activeInstance = () => state.instances.find((i) => i.id === state.activeId) || null;

  function loaderLabel(inst) {
    const loader = inst && inst.loader ? inst.loader : 'vanilla';
    if (loader === 'vanilla') return LOADER_LABELS.vanilla;
    const base = LOADER_LABELS[loader] || loader;
    return inst.loaderVersion ? `${base} ${inst.loaderVersion}` : base;
  }

  function instanceColor(name) {
    let hash = 0;
    const s = String(name || '');
    for (let i = 0; i < s.length; i++) hash = (hash * 31 + s.charCodeAt(i)) >>> 0;
    return INSTANCE_COLORS[hash % INSTANCE_COLORS.length];
  }

  function fillInstIcon(el, inst) {
    if (!inst) return;
    el.textContent = (inst.name || '?').trim().charAt(0).toUpperCase() || '?';
    el.style.background = instanceColor(inst.name || inst.id);
  }

  function resetPanelCache() {
    state.panel = { id: '', mods: null, worlds: null, modsLoading: false, worldsLoading: false };
  }

  async function loadInstances() {
    let res;
    try {
      res = await window.api.invoke('instances:list');
    } catch (err) {
      res = { ok: false, error: (err && err.message) || 'Ошибка' };
    }
    if (!res || !res.ok) {
      toast((res && res.error) || 'Не удалось получить список инстансов');
      return;
    }
    const prevId = state.activeId;
    const wasTab = state.tab;
    state.instances = Array.isArray(res.instances) ? res.instances : [];
    state.runningId = res.running || '';
    const ids = state.instances.map((i) => i.id);
    if (!ids.includes(state.activeId)) {
      const saved = localStorage.getItem('ml.activeInstance') || '';
      state.activeId = ids.includes(saved) ? saved : ids[0] || '';
      if (state.activeId !== prevId) {
        state.tab = 'overview';
        resetPanelCache();
      }
    }
    if (state.activeId) localStorage.setItem('ml.activeInstance', state.activeId);
    renderSidebar();
    if (state.activeId !== prevId || state.tab !== wasTab) {
      renderContent();
    } else {
      renderHeader();
      if (state.tab === 'overview') renderOverviewInfo();
      updateToolbar();
      updatePlayState();
      renderCounts();
    }
  }

  function selectInstance(id) {
    if (!id || id === state.activeId) return;
    flushNotes();
    state.activeId = id;
    state.tab = 'overview';
    resetPanelCache();
    localStorage.setItem('ml.activeInstance', id);
    renderSidebar();
    renderContent();
  }

  async function reloadInstancesQuiet() {
    // обновляет список без сброса открытой вкладки
    try {
      const res = await window.api.invoke('instances:list');
      if (res && res.ok) {
        state.instances = res.instances || [];
        state.runningId = res.running || '';
        renderSidebar();
        renderHeader();
        if (state.tab === 'overview') renderOverviewInfo();
        updateToolbar();
        updatePlayState();
      }
    } catch {
      // не критично
    }
  }

  /* ---------------- инстансы: отрисовка ---------------- */

  function renderSidebar() {
    const list = $('instanceList');
    $('instanceCount').textContent = String(state.instances.length);
    if (!state.instances.length) {
      list.innerHTML = '<div class="instance-empty">Инстансов пока нет. Нажмите «Добавить инстанс», чтобы создать первый.</div>';
      return;
    }
    const frag = document.createDocumentFragment();
    for (const inst of state.instances) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'instance-item';
      btn.setAttribute('role', 'option');
      btn.setAttribute('aria-selected', inst.id === state.activeId ? 'true' : 'false');
      btn.dataset.instanceId = inst.id;
      const running = inst.id === state.runningId;
      btn.innerHTML =
        `<span class="inst-icon" style="background:${instanceColor(inst.name || inst.id)}" aria-hidden="true">${esc((inst.name || '?').trim().charAt(0).toUpperCase() || '?')}</span>` +
        `<span class="instance-item-main">` +
        `<span class="instance-item-name">${esc(inst.name)}</span>` +
        `<span class="instance-item-sub">${esc(inst.mcVersion)} · ${esc(loaderLabel(inst))}</span>` +
        `</span>` +
        `<span class="instance-item-dot${running ? ' is-running' : ''}" title="${running ? 'Игра запущена' : ''}"></span>`;
      frag.appendChild(btn);
    }
    list.replaceChildren(frag);
  }

  function renderHeader() {
    const inst = activeInstance();
    if (!inst) return;
    fillInstIcon($('instIcon'), inst);
    $('instName').textContent = inst.name;
    const played = inst.lastPlayed ? `последний запуск ${fmtDateMs(inst.lastPlayed)}` : 'ещё не запускался';
    $('instSubtitle').textContent = `Minecraft ${inst.mcVersion} · ${loaderLabel(inst)} · ${played}`;
  }

  function renderTabs() {
    document.querySelectorAll('.tab').forEach((btn) => {
      btn.setAttribute('aria-selected', btn.dataset.tab === state.tab ? 'true' : 'false');
    });
    for (const tab of TABS) {
      const panel = $(`tab-${tab}`);
      if (panel) panel.hidden = tab !== state.tab;
    }
  }

  function renderOverviewInfo() {
    const inst = activeInstance();
    if (!inst) return;
    const s = state.settings || {};
    $('infoMc').textContent = inst.mcVersion;
    $('infoLoader').textContent = loaderLabel(inst);
    $('infoMemory').textContent = inst.memoryMb
      ? `${inst.memoryMb} МБ · своя`
      : `как в общих настройках (${Number(s.memoryMb) || 2048} МБ)`;
    $('infoLastPlayed').textContent = inst.lastPlayed ? fmtDateMs(inst.lastPlayed) : 'ещё не запускался';
    $('infoDir').textContent = inst.gameDir || '';
    $('infoDir').title = inst.gameDir || '';
  }

  function renderCounts() {
    const id = state.activeId;
    const mods = state.panel.id === id ? state.panel.mods : null;
    const worlds = state.panel.id === id ? state.panel.worlds : null;
    const mEl = $('modsCount');
    const wEl = $('worldsCount');
    if (mods) {
      mEl.hidden = false;
      mEl.textContent = String(mods.length);
    } else {
      mEl.hidden = true;
    }
    if (worlds) {
      wEl.hidden = false;
      wEl.textContent = String(worlds.length);
    } else {
      wEl.hidden = true;
    }
  }

  function renderContent() {
    if (state.side === 'versions' || state.side === 'account') {
      const isVersions = state.side === 'versions';
      $('emptyState').hidden = true;
      $('instanceView').hidden = true;
      $('versionsView').hidden = !isVersions;
      $('accountView').hidden = isVersions;
      updateToolbar();
      if (isVersions) {
        renderVerSide();
        renderVersionDetail();
        renderStatus();
      } else {
        renderAccountView();
      }
      return;
    }
    $('versionsView').hidden = true;
    $('accountView').hidden = true;
    const inst = activeInstance();
    updateToolbar();
    if (!inst) {
      $('emptyState').hidden = false;
      $('instanceView').hidden = true;
      updatePlayState();
      renderCounts();
      return;
    }
    $('emptyState').hidden = true;
    $('instanceView').hidden = false;
    renderHeader();
    renderTabs();
    renderOverviewInfo();
    renderNotesArea();
    renderInstSettings();
    renderCounts();
    updatePlayState();
    if (state.tab === 'mods') loadMods();
    else if (state.tab === 'worlds') loadWorlds();
  }

  function setTab(tab) {
    if (!TABS.includes(tab) || tab === state.tab) return;
    if (state.tab === 'notes') flushNotes();
    state.tab = tab;
    renderTabs();
    if (tab === 'overview') renderOverviewInfo();
    if (tab === 'notes') renderNotesArea();
    if (tab === 'settings') renderInstSettings();
    if (tab === 'mods') loadMods();
    if (tab === 'worlds') loadWorlds();
  }

  /* ---------------- моды ---------------- */

  async function loadMods(force = false) {
    const id = state.activeId;
    const inst = activeInstance();
    if (!id || !inst) return;
    if (!force && state.panel.id === id && state.panel.mods !== null) {
      renderMods();
      renderCounts();
      return;
    }
    if (state.panel.modsLoading) return;
    state.panel.modsLoading = true;
    if (state.panel.id !== id) state.panel = { id, mods: null, worlds: null, modsLoading: true, worldsLoading: false };
    $('modsList').innerHTML = '<div class="list-empty">Загружаю список модов…</div>';
    let res;
    try {
      res = await window.api.invoke('mods:list', id);
    } catch (err) {
      res = { ok: false, error: (err && err.message) || 'Ошибка' };
    }
    if (state.panel.id !== id || state.activeId !== id) return;
    state.panel.modsLoading = false;
    if (!res || !res.ok) {
      $('modsList').innerHTML = `<div class="list-empty"><strong>Не удалось прочитать моды</strong>${esc((res && res.error) || '')}</div>`;
      return;
    }
    state.panel.mods = res.mods || [];
    renderMods();
    renderCounts();
  }

  function renderMods() {
    const id = state.activeId;
    const inst = activeInstance();
    if (!id || !inst) return;
    const mods = state.panel.id === id ? state.panel.mods || [] : [];
    const enabled = mods.filter((m) => m.enabled).length;

    const notice = $('modsNotice');
    if (inst.loader === 'vanilla') {
      notice.hidden = false;
      notice.textContent = 'У инстанса загрузчик Vanilla — игра не загрузит моды. Для модов создайте инстанс с Fabric, Quilt, Forge или NeoForge.';
    } else {
      notice.hidden = true;
    }
    $('modsHint').textContent = mods.length
      ? `Файлов: ${mods.length} · включено: ${enabled}${inst.loader === 'vanilla' ? '' : ` · ${loaderLabel(inst)}`}`
      : `Папка mods инстанса «${inst.name}»`;
    $('addModsBtn').disabled = false;

    const list = $('modsList');
    if (!mods.length) {
      list.innerHTML =
        '<div class="list-empty"><strong>Модов пока нет</strong>Нажмите «Добавить моды…» или скопируйте .jar в папку mods инстанса.</div>';
      return;
    }
    const rows = mods.map((mod) => {
      const meta = [mod.authors, fmtSize(mod.size), mod.fileName].filter(Boolean).join(' · ');
      const off = mod.enabled ? '' : ' is-off';
      return (
        `<div class="item-row${off}">` +
        `<label class="check" title="${mod.enabled ? 'Выключить мод' : 'Включить мод'}">` +
        `<input type="checkbox" data-mod-toggle="${esc(mod.file)}"${mod.enabled ? ' checked' : ''} />` +
        `<span class="check-box" aria-hidden="true"></span>` +
        `</label>` +
        `<div class="item-main">` +
        `<div class="item-name"><span class="item-name-text">${esc(mod.name)}</span>${mod.version ? `<span class="item-version">${esc(mod.version)}</span>` : ''}${mod.enabled ? '' : '<span class="badge">выключен</span>'}</div>` +
        `<div class="item-meta" title="${esc(meta)}">${esc(meta)}</div>` +
        `</div>` +
        `<button class="item-del" type="button" data-mod-delete="${esc(mod.file)}" data-confirm-key="mod:${esc(mod.file)}" data-confirm-text="Удалить?" title="Удалить мод" aria-label="Удалить мод ${esc(mod.name)}">×</button>` +
        `</div>`
      );
    });
    list.innerHTML = rows.join('');
    rerenderConfirm();
  }

  async function addMods() {
    const id = state.activeId;
    if (!id) return;
    try {
      const res = await window.api.invoke('mods:add', id);
      if (!res || !res.ok) {
        toast((res && res.error) || 'Не удалось добавить моды');
        return;
      }
      if (res.canceled) return;
      if (state.panel.id === id) state.panel.mods = res.mods || [];
      renderMods();
      renderCounts();
      const added = (res.added || []).length;
      const skipped = (res.skipped || []).length;
      if (added || skipped) {
        toast(`Добавлено модов: ${added}${skipped ? `, пропущено: ${skipped} (уже есть или не .jar)` : ''}`);
      }
    } catch (err) {
      toast((err && err.message) || 'Не удалось добавить моды');
    }
  }

  async function toggleMod(file, enabled) {
    const id = state.activeId;
    if (!id) return;
    try {
      const res = await window.api.invoke('mods:setEnabled', id, file, enabled);
      if (state.panel.id === id && res && res.mods) state.panel.mods = res.mods;
      if (!res || !res.ok) toast((res && res.error) || 'Не удалось изменить мод');
      renderMods();
    } catch (err) {
      toast((err && err.message) || 'Не удалось изменить мод');
      renderMods();
    }
  }

  async function deleteMod(file) {
    const id = state.activeId;
    if (!id) return;
    try {
      const res = await window.api.invoke('mods:delete', id, file);
      if (state.panel.id === id && res && res.mods) state.panel.mods = res.mods;
      if (!res || !res.ok) {
        toast((res && res.error) || 'Не удалось удалить мод');
        return;
      }
      renderMods();
      renderCounts();
      toast('Мод удалён');
    } catch (err) {
      toast((err && err.message) || 'Не удалось удалить мод');
    }
  }

  /* ---------------- миры ---------------- */

  async function loadWorlds(force = false) {
    const id = state.activeId;
    const inst = activeInstance();
    if (!id || !inst) return;
    if (!force && state.panel.id === id && state.panel.worlds !== null) {
      renderWorlds();
      renderCounts();
      return;
    }
    if (state.panel.worldsLoading) return;
    state.panel.worldsLoading = true;
    if (state.panel.id !== id) state.panel = { id, mods: null, worlds: null, modsLoading: false, worldsLoading: true };
    $('worldsList').innerHTML = '<div class="list-empty">Загружаю список миров…</div>';
    let res;
    try {
      res = await window.api.invoke('worlds:list', id);
    } catch (err) {
      res = { ok: false, error: (err && err.message) || 'Ошибка' };
    }
    if (state.panel.id !== id || state.activeId !== id) return;
    state.panel.worldsLoading = false;
    if (!res || !res.ok) {
      $('worldsList').innerHTML = `<div class="list-empty"><strong>Не удалось прочитать миры</strong>${esc((res && res.error) || '')}</div>`;
      return;
    }
    state.panel.worlds = res.worlds || [];
    renderWorlds();
    renderCounts();
  }

  function renderWorlds() {
    const id = state.activeId;
    if (!id) return;
    const worlds = state.panel.id === id ? state.panel.worlds || [] : [];
    const list = $('worldsList');
    if (!worlds.length) {
      list.innerHTML = '<div class="list-empty"><strong>Миров пока нет</strong>Создайте мир в игре — он появится здесь.</div>';
      return;
    }
    const rows = worlds.map((world) => {
      const meta = [
        world.gameMode || '',
        world.size ? fmtSize(world.size) : '',
        world.lastPlayed ? `изменён ${fmtDateMs(world.lastPlayed)}` : '',
      ]
        .filter(Boolean)
        .join(' · ');
      return (
        `<div class="item-row">` +
        `<div class="item-main">` +
        `<div class="item-name"><span class="item-name-text">${esc(world.name)}</span>${world.hardcore ? '<span class="badge warn">хардкор</span>' : ''}</div>` +
        `<div class="item-meta" title="${esc(meta)}">${esc(meta || world.folder)}</div>` +
        `</div>` +
        `<button class="item-del" type="button" data-world-delete="${esc(world.folder)}" data-confirm-key="world:${esc(world.folder)}" data-confirm-text="Удалить?" title="Удалить мир" aria-label="Удалить мир ${esc(world.name)}">×</button>` +
        `</div>`
      );
    });
    list.innerHTML = rows.join('');
    rerenderConfirm();
  }

  async function deleteWorld(folder) {
    const id = state.activeId;
    if (!id) return;
    try {
      const res = await window.api.invoke('worlds:delete', id, folder);
      if (state.panel.id === id && res && res.worlds) state.panel.worlds = res.worlds;
      if (!res || !res.ok) {
        toast((res && res.error) || 'Не удалось удалить мир');
        return;
      }
      renderWorlds();
      renderCounts();
      toast('Мир удалён');
    } catch (err) {
      toast((err && err.message) || 'Не удалось удалить мир');
    }
  }

  /* ---------------- заметки ---------------- */

  function renderNotesArea() {
    const inst = activeInstance();
    if (!inst) return;
    const area = $('notesArea');
    area.value = inst.notes || '';
    state.notes.dirty = false;
    clearTimeout(state.notes.timer);
    $('notesStatus').textContent = '';
  }

  function onNotesInput() {
    state.notes.dirty = true;
    $('notesStatus').textContent = 'Не сохранено';
    $('notesStatus').style.color = 'var(--muted)';
    clearTimeout(state.notes.timer);
    state.notes.timer = setTimeout(() => {
      saveNotes();
    }, 900);
  }

  async function saveNotes() {
    const id = state.activeId;
    const inst = activeInstance();
    if (!id || !inst) return;
    clearTimeout(state.notes.timer);
    if (!state.notes.dirty) return;
    const notes = $('notesArea').value;
    state.notes.dirty = false;
    try {
      const res = await window.api.invoke('instances:update', id, { notes });
      if (res && res.ok && res.instance) {
        inst.notes = res.instance.notes;
        $('notesStatus').textContent = `Сохранено в ${timeFmt.format(new Date())}`;
        $('notesStatus').style.color = '';
      } else {
        state.notes.dirty = true;
        $('notesStatus').textContent = 'Ошибка сохранения';
        $('notesStatus').style.color = 'var(--err)';
        toast((res && res.error) || 'Не удалось сохранить заметки');
      }
    } catch (err) {
      state.notes.dirty = true;
      $('notesStatus').textContent = 'Ошибка сохранения';
      $('notesStatus').style.color = 'var(--err)';
      toast((err && err.message) || 'Не удалось сохранить заметки');
    }
  }

  function flushNotes() {
    if (state.notes.dirty) saveNotes();
  }

  /* ---------------- настройки инстанса ---------------- */

  function maxMemoryMb() {
    return Math.max(2048, Math.min(32768, Math.floor(state.totalMemMb / 512) * 512));
  }

  function renderInstSettings() {
    const inst = activeInstance();
    if (!inst) return;
    const s = state.settings || {};
    $('instNameInput').value = inst.name;
    $('renameInstanceBtn').disabled = true;

    const range = $('instMemoryRange');
    const max = Math.max(maxMemoryMb(), inst.memoryMb || 0);
    range.max = String(max);
    const own = inst.memoryMb > 0;
    const value = own ? inst.memoryMb : Math.min(max, Math.max(512, Number(s.memoryMb) || 2048));
    range.value = String(value);
    $('instMemoryValue').textContent = `${value} МБ`;
    $('instMemoryHint').textContent = own
      ? 'Своя память для этого инстанса.'
      : `Сейчас используется общая настройка (${Number(s.memoryMb) || 2048} МБ). Сдвиньте ползунок, чтобы задать свою.`;
    $('instMemoryReset').hidden = !own;

    $('instJavaInput').value = inst.javaPath || '';
    $('deleteInstanceBtn').textContent = 'Удалить инстанс';
    $('deleteInstanceBtn').classList.remove('confirm');
    rerenderConfirm();
  }

  async function updateInstance(id, patch) {
    try {
      const res = await window.api.invoke('instances:update', id, patch);
      if (!res || !res.ok) {
        toast((res && res.error) || 'Не удалось сохранить');
        return null;
      }
      return res.instance;
    } catch (err) {
      toast((err && err.message) || 'Не удалось сохранить');
      return null;
    }
  }

  async function renameInstance() {
    const inst = activeInstance();
    if (!inst) return;
    const name = $('instNameInput').value.trim();
    if (!name) {
      toast('Название не может быть пустым');
      return;
    }
    if (name === inst.name) return;
    flushNotes();
    const updated = await updateInstance(inst.id, { name });
    if (!updated) {
      $('instNameInput').value = inst.name;
      return;
    }
    const oldId = state.activeId;
    state.activeId = updated.id;
    if (!state.panel.id || state.panel.id === oldId) state.panel.id = updated.id;
    localStorage.setItem('ml.activeInstance', updated.id);
    if (oldId !== updated.id) {
      // id (имя папки) изменился — данные вкладок нужно перечитать
      resetPanelCache();
    }
    await loadInstances();
    renderContent();
    toast(`Инстанс переименован в «${updated.name}»`);
  }

  async function onInstMemoryInput(final) {
    const inst = activeInstance();
    if (!inst) return;
    const value = Number($('instMemoryRange').value) || 512;
    $('instMemoryValue').textContent = `${value} МБ`;
    clearTimeout(instMemoryTimer);
    const apply = async () => {
      const cur = activeInstance();
      if (!cur) return;
      const updated = await updateInstance(cur.id, { memoryMb: value });
      if (updated && cur.id === state.activeId) {
        cur.memoryMb = updated.memoryMb;
        renderInstSettings();
        if (state.tab === 'overview') renderOverviewInfo();
      }
    };
    if (final) apply();
    else instMemoryTimer = setTimeout(apply, 300);
  }

  async function resetInstMemory() {
    const inst = activeInstance();
    if (!inst) return;
    const updated = await updateInstance(inst.id, { memoryMb: 0 });
    if (updated) {
      inst.memoryMb = 0;
      renderInstSettings();
      if (state.tab === 'overview') renderOverviewInfo();
    }
  }

  async function pickInstJava() {
    const inst = activeInstance();
    if (!inst) return;
    const res = await window.api.invoke('dialog:pickJava');
    if (!res || !res.path) return;
    const updated = await updateInstance(inst.id, { javaPath: res.path });
    if (updated) {
      inst.javaPath = updated.javaPath;
      $('instJavaInput').value = updated.javaPath;
    }
  }

  async function resetInstJava() {
    const inst = activeInstance();
    if (!inst) return;
    const updated = await updateInstance(inst.id, { javaPath: '' });
    if (updated) {
      inst.javaPath = '';
      $('instJavaInput').value = '';
    }
  }

  async function deleteInstance() {
    const inst = activeInstance();
    if (!inst) return;
    const id = inst.id;
    flushNotes();
    try {
      const res = await window.api.invoke('instances:delete', id);
      if (!res || !res.ok) {
        toast((res && res.error) || 'Не удалось удалить инстанс');
        return;
      }
      state.instances = state.instances.filter((i) => i.id !== id);
      if (localStorage.getItem('ml.activeInstance') === id) localStorage.removeItem('ml.activeInstance');
      state.activeId = '';
      state.tab = 'overview';
      resetPanelCache();
      await loadInstances();
      toast(`Инстанс «${inst.name}» удалён`);
    } catch (err) {
      toast((err && err.message) || 'Не удалось удалить инстанс');
    }
  }

  /* ---------------- подтверждение опасных действий ---------------- */

  function armConfirm(key) {
    if (confirmState.key === key) {
      clearTimeout(confirmState.timer);
      confirmState.key = '';
      return true;
    }
    confirmState.key = key;
    clearTimeout(confirmState.timer);
    confirmState.timer = setTimeout(() => {
      confirmState.key = '';
      rerenderConfirm();
    }, 3000);
    rerenderConfirm();
    return false;
  }

  function rerenderConfirm() {
    const key = confirmState.key;
    document.querySelectorAll('[data-confirm-key]').forEach((el) => {
      const on = Boolean(key) && el.dataset.confirmKey === key;
      if (!el.dataset.label) el.dataset.label = el.textContent;
      const hasText = Boolean(el.dataset.confirmText);
      if (hasText) {
        el.textContent = on ? el.dataset.confirmText : el.dataset.label;
      }
      el.classList.toggle('confirm', on);
    });
  }

  /* ---------------- версии Minecraft (раздел «Версии» и диалог) ---------------- */

  async function loadVersions(force = false) {
    if (state.versionsLoaded && !force) return;
    if (force) {
      state.versions = [];
      state.ver.details = {};
    }
    state.versionsLoaded = true;
    state.versionsError = '';
    renderNewVersions();
    renderVerSide();
    try {
      const res = await window.api.invoke('versions:list');
      if (!res || !res.ok) throw new Error((res && res.error) || 'Не удалось получить список версий');
      state.versions = Array.isArray(res.versions) ? res.versions : [];
      state.latest = res.latest || null;
      state.installed = new Set(Array.isArray(res.installed) ? res.installed : []);
      state.mojangOnline = true;
      const has = (id) => state.versions.some((v) => v.id === id);
      const latestRelease = state.latest && state.latest.release;
      const preferred = state.settings && state.settings.lastVersion;
      const c = state.creating;
      if (!c.selected || !has(c.selected)) {
        c.selected =
          preferred && has(preferred)
            ? preferred
            : latestRelease && has(latestRelease)
              ? latestRelease
              : (state.versions[0] && state.versions[0].id) || '';
      }
      const v = state.ver;
      if (!v.selected || !has(v.selected)) {
        v.selected =
          latestRelease && has(latestRelease)
            ? latestRelease
            : preferred && has(preferred)
              ? preferred
              : ((state.versions.find((x) => x.type === 'release') || state.versions[0] || {}).id || '');
      }
    } catch (err) {
      state.versionsError = (err && err.message) || 'Ошибка загрузки версий';
      state.versionsLoaded = false;
      state.mojangOnline = false;
    }
    renderNewVersions();
    refreshNewLoaders();
    renderVerSide();
    renderVersionDetail();
    renderStatus();
    if (state.mojangOnline) {
      if (state.ver.selected) ensureVersionDetails(state.ver.selected);
      refreshJavaStatus();
    }
  }

  /* ---------------- раздел «Версии» ---------------- */

  function setSide(side) {
    if (side !== 'instances' && side !== 'versions' && side !== 'account') return;
    if (state.tab === 'notes') flushNotes();
    state.side = side;
    localStorage.setItem('ml.side', side);
    renderSideSwitch();
    renderContent();
    if (side === 'versions') {
      if (!state.versionsLoaded) {
        loadVersions();
      } else {
        refreshInstalled();
        renderVerSide();
        renderVersionDetail();
        renderStatus();
      }
    } else if (side === 'account') {
      renderAccountView();
    }
  }

  function renderSideSwitch() {
    document.querySelectorAll('.side-tab').forEach((btn) => {
      btn.setAttribute('aria-selected', btn.dataset.side === state.side ? 'true' : 'false');
    });
    $('sideInstances').hidden = state.side !== 'instances';
    $('sideVersions').hidden = state.side !== 'versions';
    $('sideAccount').hidden = state.side !== 'account';
    if (state.side === 'account') renderSidebarAccount();
  }

  function renderSidebarAccount() {
    const card = $('sideAccountCard');
    if (!card) return;
    const acc = state.account;
    if (!acc) {
      card.innerHTML = '<div class="side-account-empty">Аккаунт не выбран.<br />Войдите через Microsoft, Ely.by или как офлайн-игрок.</div>';
      return;
    }
    card.innerHTML =
      `<div class="side-account-head">` +
      `<span id="sideAccAvatar" class="acc-avatar acc-avatar-sm" aria-hidden="true"></span>` +
      `<span class="side-account-text">` +
      `<span class="side-account-name">${esc(acc.name)}</span>` +
      `<span class="side-account-type">${esc(ACCOUNT_LABEL[acc.type] || acc.type)}</span>` +
      `</span></div>` +
      `<div class="side-account-note">${acc.type === 'msa' ? 'Скин меняется здесь, в разделе «Аккаунт и скин».' : acc.type === 'ely' ? 'Скин Ely.by меняется на сайте ely.by/skins.' : 'Офлайн-аккаунт: скин не используется.'}</div>`;
    fillAvatar($('sideAccAvatar'), acc);
  }

  function panelFilterMatch(version, filter) {
    switch (filter) {
      case 'release':
        return version.type === 'release';
      case 'snapshot':
        return version.type === 'snapshot';
      case 'old':
        return version.type === 'old_beta' || version.type === 'old_alpha';
      case 'installed':
        return state.installed.has(version.id);
      default:
        return true;
    }
  }

  function filteredPanelVersions() {
    const v = state.ver;
    const query = v.search.trim().toLowerCase();
    return state.versions.filter((ver) => {
      if (!panelFilterMatch(ver, v.filter)) return false;
      if (query && !String(ver.id).toLowerCase().includes(query)) return false;
      return true;
    });
  }

  function verFilterCounts() {
    const counts = { release: 0, snapshot: 0, old: 0, all: 0, installed: 0 };
    for (const ver of state.versions) {
      counts.all += 1;
      if (ver.type === 'release') counts.release += 1;
      else if (ver.type === 'snapshot') counts.snapshot += 1;
      else counts.old += 1;
      if (state.installed.has(ver.id)) counts.installed += 1;
    }
    return counts;
  }

  function renderVerSide() {
    const counts = verFilterCounts();
    document.querySelectorAll('#verFilters .vfilter').forEach((btn) => {
      btn.setAttribute('aria-pressed', btn.dataset.filter === state.ver.filter ? 'true' : 'false');
      const c = btn.querySelector('.vcount');
      if (c) {
        const n = counts[btn.dataset.filter];
        c.textContent = state.versions.length ? String(n == null ? 0 : n) : '';
      }
    });
    const input = $('verSearch');
    if (input.value !== state.ver.search) input.value = state.ver.search;

    const list = $('verList');
    if (state.versionsError) {
      list.innerHTML = `<div class="ver-empty">${esc(state.versionsError)}<br />Нажмите ⟳, чтобы повторить.</div>`;
      return;
    }
    if (!state.versionsLoaded || !state.versions.length) {
      list.innerHTML = '<div class="ver-empty">Загружаю список версий…</div>';
      return;
    }
    const items = filteredPanelVersions();
    if (!items.length) {
      let msg = 'Ничего не найдено';
      if (state.ver.filter === 'installed' && !state.ver.search.trim()) msg = 'Установленных версий пока нет — создайте инстанс и запустите игру.';
      list.innerHTML = `<div class="ver-empty">${esc(msg)}</div>`;
      return;
    }
    const latestRelease = state.latest && state.latest.release;
    const frag = document.createDocumentFragment();
    for (const ver of items) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'ver-item';
      btn.setAttribute('role', 'option');
      btn.setAttribute('aria-selected', ver.id === state.ver.selected ? 'true' : 'false');
      btn.dataset.id = ver.id;
      const typeLabel = TYPE_LABEL[ver.type] || ver.type || '';
      const badges = [];
      if (state.installed.has(ver.id)) badges.push('<span class="badge ok">Установлена</span>');
      const subText =
        ver.id === latestRelease
          ? [typeLabel, 'последний релиз'].filter(Boolean).join(' · ')
          : [typeLabel, fmtDateLong(ver.releaseTime)].filter(Boolean).join(' · ');
      btn.title = `${ver.id} · ${typeLabel}${ver.releaseTime ? ` · ${fmtDateLong(ver.releaseTime)}` : ''}`;
      btn.innerHTML =
        `<span class="ver-cube" aria-hidden="true"><svg width="15" height="15" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linejoin="round"><path d="M8 1.8l5.4 3v6.4L8 14.2 2.6 11.2V4.8L8 1.8z"/><path d="M2.6 4.8L8 7.9l5.4-3.1M8 7.9v6.3"/></svg></span>` +
        `<span class="ver-main"><span class="ver-id">${esc(ver.id)}</span><span class="ver-sub">${esc(subText)}</span></span>` +
        (badges.length ? `<span class="ver-badges">${badges.join('')}</span>` : '');
      frag.appendChild(btn);
    }
    list.replaceChildren(frag);
  }

  function instanceForVersion(mcVersion) {
    const list = state.instances.filter((i) => i.mcVersion === mcVersion);
    if (!list.length) return null;
    const running = list.find((i) => i.id === state.runningId);
    if (running) return running;
    return list.sort((a, b) => (b.lastPlayed || 0) - (a.lastPlayed || 0) || (b.created || 0) - (a.created || 0))[0];
  }

  function selectPanelVersion(id) {
    if (!id) return;
    if (state.ver.selected !== id) {
      state.ver.selected = id;
      renderVerSide();
    }
    renderVersionDetail();
    ensureVersionDetails(id);
  }

  async function ensureVersionDetails(id) {
    if (!id) return;
    const cached = state.ver.details[id];
    if (cached && (cached.ok || cached.error)) return;
    state.ver.details[id] = { loading: true };
    let res;
    try {
      res = await window.api.invoke('versions:details', id);
    } catch (err) {
      res = { ok: false, error: (err && err.message) || 'Ошибка' };
    }
    if (!res || !res.ok) {
      state.ver.details[id] = { ok: false, error: (res && res.error) || 'Не удалось получить сведения о версии' };
    } else {
      state.ver.details[id] = res;
      if (res.details && res.details.installed) state.installed.add(id);
    }
    if (state.ver.selected === id) {
      renderVersionDetail();
      renderVerSide();
      renderStatus();
    }
  }

  function renderVersionDetail() {
    if (state.side !== 'versions') return;
    const id = state.ver.selected;
    const ver = state.versions.find((v) => v.id === id) || null;
    const latestRelease = state.latest && state.latest.release;
    if (!ver) {
      $('vvId').textContent = state.versionsError ? '—' : 'Загрузка…';
      $('vvBadges').innerHTML = '';
      $('vvDate').textContent = '—';
      $('vvDateSub').textContent = '';
      $('vvJava').textContent = '—';
      $('vvJavaSub').textContent = '';
      $('vvSize').textContent = '—';
      $('vvSizeSub').textContent = '';
      $('vvAssets').textContent = '—';
      $('vvAssetsSub').textContent = '';
      $('vvPlay').disabled = true;
      $('vvPlayLabel').textContent = 'Играть';
      $('vvSecondary').hidden = true;
      $('vvCaption').textContent = '';
      $('vvChangelog').disabled = true;
      $('vvLoaderLink').disabled = true;
      $('vvNote').hidden = true;
      return;
    }

    $('vvId').textContent = ver.id;
    const badges = [`<span class="badge outline">${esc(TYPE_LABEL[ver.type] || ver.type || '')}</span>`];
    if (ver.id === latestRelease) badges.push('<span class="badge accent">Последний релиз</span>');
    if (state.installed.has(ver.id)) badges.push('<span class="badge ok">Установлена</span>');
    $('vvBadges').innerHTML = badges.join('');

    $('vvDate').textContent = fmtDateLong(ver.releaseTime) || '—';
    $('vvDateSub').textContent = TYPE_LABEL[ver.type] || '';

    const det = state.ver.details[ver.id];
    if (det && det.ok && det.details) {
      const d = det.details;
      $('vvJava').textContent = d.javaMajor ? `Java ${d.javaMajor}` : '—';
      $('vvJavaSub').textContent = d.javaComponent || (d.javaMajor ? `мажорная версия ${d.javaMajor}` : 'не указана');
      $('vvSize').textContent = d.totalSize ? `≈ ${fmtSize(d.totalSize)}` : '—';
      $('vvSizeSub').textContent = d.clientSize
        ? `клиент ${fmtSize(d.clientSize)}${d.librariesSize ? ` + библиотеки ${fmtSize(d.librariesSize)}` : ''}`
        : '';
      $('vvAssets').textContent = d.assetsSize ? fmtSize(d.assetsSize) : '—';
      $('vvAssetsSub').textContent = `индекс ${d.assetIndexId || '—'} · библиотек ${d.libraries}`;
    } else {
      const loading = !det || det.loading;
      $('vvJava').textContent = '…';
      $('vvJavaSub').textContent = loading ? 'Загружаю…' : 'нет данных';
      $('vvSize').textContent = '…';
      $('vvSizeSub').textContent = loading ? 'Загружаю…' : (det && det.error) || '';
      $('vvAssets').textContent = '…';
      $('vvAssetsSub').textContent = loading ? 'Загружаю…' : '';
    }

    const inst = instanceForVersion(ver.id);
    const busy = state.launch.active || state.launch.running;
    $('vvPlay').disabled = busy;
    $('vvPlayLabel').textContent = state.launch.active
      ? 'Подготовка…'
      : state.launch.running
        ? 'Игра запущена'
        : inst
          ? 'Играть'
          : 'Создать инстанс';
    $('vvSecondary').hidden = !inst;
    $('vvSecondary').textContent = 'Открыть инстанс';

    // Подпись под кнопкой
    const s = state.settings || {};
    const javaMajor = det && det.ok && det.details ? det.details.javaMajor : null;
    let javaText = 'Java';
    if (javaMajor) {
      javaText = s.javaPath ? `Java ${javaMajor} (своя)` : `Java ${javaMajor} (Temurin)`;
    }
    const acc = state.account;
    const accText = acc ? `${ACCOUNT_LABEL[acc.type] || acc.type} · ${acc.name}` : 'аккаунт не выбран';
    const memMb = (inst && inst.memoryMb) || Number(s.memoryMb) || 2048;
    $('vvCaption').textContent = `${javaText} · ${accText} · ${fmtMemory(memMb)} памяти`;

    $('vvChangelog').disabled = false;
    $('vvLoaderLink').disabled = false;
    $('vvLoaderLink').textContent = inst ? 'Создать ещё один инстанс с загрузчиком…' : 'Создать инстанс с загрузчиком…';

    const note = $('vvNote');
    if (state.launch.running && state.runningId && (!inst || inst.id !== state.runningId)) {
      note.hidden = false;
      note.textContent = 'Сейчас запущена другая игра. Закройте её, чтобы запустить или создать этот инстанс.';
    } else if (!inst) {
      note.hidden = false;
      note.textContent = 'Инстанса для этой версии ещё нет. «Создать инстанс» заведёт ванильный инстанс и откроет его — останется нажать «Играть».';
    } else {
      note.hidden = true;
      note.textContent = '';
    }
    updateToolbar();
  }

  async function onVersionPrimary() {
    if (state.launch.active || state.launch.running) return;
    const id = state.ver.selected;
    if (!id) return;
    const inst = instanceForVersion(id);
    if (inst) {
      // открываем инстанс и запускаем его
      if (state.activeId !== inst.id) {
        flushNotes();
        state.activeId = inst.id;
        state.tab = 'overview';
        resetPanelCache();
        localStorage.setItem('ml.activeInstance', inst.id);
      }
      state.side = 'instances';
      localStorage.setItem('ml.side', 'instances');
      renderSideSwitch();
      renderSidebar();
      renderContent();
      onPlay();
      return;
    }
    // инстанса нет — создаём ванильный инстанс этой версии
    try {
      const res = await window.api.invoke('instances:create', { name: id, mcVersion: id, loader: 'vanilla', loaderVersion: '' });
      if (!res || !res.ok) {
        toast((res && res.error) || 'Не удалось создать инстанс');
        return;
      }
      flushNotes();
      state.activeId = res.instance.id;
      state.tab = 'overview';
      resetPanelCache();
      localStorage.setItem('ml.activeInstance', res.instance.id);
      state.side = 'instances';
      localStorage.setItem('ml.side', 'instances');
      await loadInstances();
      renderSideSwitch();
      renderContent();
      toast(`Инстанс «${res.instance.name}» создан`);
    } catch (err) {
      toast((err && err.message) || 'Не удалось создать инстанс');
    }
  }

  function openVersionInstance() {
    const id = state.ver.selected;
    const inst = instanceForVersion(id);
    if (!inst) return;
    if (state.activeId !== inst.id) {
      flushNotes();
      state.activeId = inst.id;
      state.tab = 'overview';
      resetPanelCache();
      localStorage.setItem('ml.activeInstance', inst.id);
    }
    setSide('instances');
    renderSidebar();
    renderContent();
  }

  async function refreshInstalled() {
    try {
      const res = await window.api.invoke('versions:installed');
      if (res && res.ok) {
        state.installed = new Set(Array.isArray(res.installed) ? res.installed : []);
        renderVerSide();
        if (state.side === 'versions') renderVersionDetail();
      }
    } catch {
      // не критично
    }
  }

  /* ---------------- статусы в сайдбаре (Java, Mojang) ---------------- */

  async function refreshJavaStatus() {
    try {
      const res = await window.api.invoke('java:available');
      state.javaItems = res && res.ok && Array.isArray(res.items) ? res.items : [];
    } catch {
      state.javaItems = [];
    }
    renderStatus();
  }

  function renderStatus() {
    // Mojang
    const mDot = $('mojangDot');
    const mVal = $('mojangStatus');
    mDot.className = `status-dot${state.mojangOnline === true ? ' ok' : state.mojangOnline === false ? ' err' : ''}`;
    mVal.textContent = state.mojangOnline === true ? 'на связи' : state.mojangOnline === false ? 'нет связи' : 'проверка…';

    // Java
    const jDot = $('javaDot');
    const jVal = $('javaStatus');
    const items = state.javaItems;
    if (!Array.isArray(items)) {
      jDot.className = 'status-dot';
      jVal.textContent = 'проверка…';
      jDot.title = '';
      return;
    }
    const det = state.ver.selected ? state.ver.details[state.ver.selected] : null;
    const need = det && det.ok && det.details ? det.details.javaMajor : null;
    const max = items.length ? Math.max(...items.map((i) => Number(i.major) || 0)) : null;
    if (need) {
      const hit = items.find((i) => Number(i.major) === Number(need));
      jDot.className = `status-dot${hit ? ' ok' : ' warn'}`;
      jVal.textContent = hit ? `Java ${need}` : `Java ${need} · скачается`;
      jDot.title = hit
        ? `Java ${need}: ${hit.source === 'runtime' ? 'скачана ранее' : hit.source === 'custom' ? 'своя (из настроек)' : 'системная'}`
        : `Java ${need} будет скачана (Temurin) при первом запуске`;
      return;
    }
    if (max) {
      const item = items.find((i) => Number(i.major) === max);
      jDot.className = 'status-dot ok';
      jVal.textContent = `Java ${max}`;
      jDot.title = `Java ${max}: ${item.source === 'runtime' ? 'скачана ранее' : item.source === 'custom' ? 'своя (из настроек)' : 'системная'}`;
    } else {
      jDot.className = 'status-dot warn';
      jVal.textContent = 'не найдена';
      jDot.title = 'Java будет скачана (Temurin) при первом запуске';
    }
  }

  function visibleNewVersions() {
    const c = state.creating;
    const query = c.search.trim().toLowerCase();
    return state.versions.filter((v) => {
      if (!c.snapshots && v.type !== 'release') return false;
      if (query && !String(v.id).toLowerCase().includes(query)) return false;
      return true;
    });
  }

  function renderNewVersions() {
    const list = $('newVersionList');
    const c = state.creating;
    if ($('newSnapshots').checked !== c.snapshots) $('newSnapshots').checked = c.snapshots;
    if (state.versionsError) {
      list.innerHTML = `<div class="version-empty">${esc(state.versionsError)}</div>`;
      updateCreateButton();
      return;
    }
    if (!state.versions.length) {
      list.innerHTML = '<div class="version-empty">Загружаю список версий…</div>';
      updateCreateButton();
      return;
    }
    const items = visibleNewVersions();
    if (!items.length) {
      list.innerHTML = '<div class="version-empty">Ничего не найдено</div>';
      updateCreateButton();
      return;
    }
    const frag = document.createDocumentFragment();
    for (const version of items) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'version-item';
      btn.setAttribute('role', 'option');
      btn.setAttribute('aria-selected', version.id === c.selected ? 'true' : 'false');
      btn.dataset.id = version.id;
      const badge = version.type === 'release' ? '' : `<span class="badge">${esc(TYPE_LABEL[version.type] || version.type)}</span>`;
      btn.innerHTML =
        `<span class="version-item-id">${esc(version.id)}</span>` +
        `<span class="version-item-side">${badge}<span class="version-item-date">${esc(fmtDate(version.releaseTime))}</span></span>`;
      frag.appendChild(btn);
    }
    list.replaceChildren(frag);
    updateCreateButton();
  }

  function selectNewVersion(id) {
    const c = state.creating;
    if (!id || id === c.selected) return;
    c.selected = id;
    c.loaderVersion = '';
    renderNewVersions();
    refreshNewLoaders();
  }

  function applyNewLoaders() {
    const c = state.creating;
    const data = c.loaderData[c.selected];
    if (c.loader !== 'vanilla') {
      const list = (data && data[c.loader]) || [];
      if (!list.length) {
        c.loader = 'vanilla';
        c.loaderVersion = '';
      } else if (!list.some((v) => v.version === c.loaderVersion)) {
        c.loaderVersion = list[0].version;
      }
    } else {
      c.loaderVersion = '';
    }
    renderNewLoaders();
  }

  function renderNewLoaders() {
    const c = state.creating;
    const data = c.loaderData[c.selected];
    $('newLoaderChips').querySelectorAll('.chip').forEach((chip) => {
      const loader = chip.dataset.loader;
      chip.setAttribute('aria-pressed', loader === c.loader ? 'true' : 'false');
      if (loader === 'vanilla') {
        chip.disabled = false;
      } else {
        const list = (data && data[loader]) || [];
        chip.disabled = c.loaderLoading || list.length === 0;
        chip.title = !c.loaderLoading && list.length === 0 ? `Нет версий ${LOADER_LABELS[loader]} для ${c.selected || 'этой версии'}` : '';
      }
    });
    const select = $('newLoaderVersion');
    if (c.loader !== 'vanilla' && data && data[c.loader] && data[c.loader].length) {
      const list = data[c.loader];
      select.replaceChildren();
      list.forEach((item, index) => {
        const option = document.createElement('option');
        option.value = item.version;
        option.textContent = item.recommended || index === 0 ? `${item.version} · рекомендуемая` : item.version;
        select.appendChild(option);
      });
      select.value = c.loaderVersion || list[0].version;
      select.hidden = false;
    } else {
      select.hidden = true;
    }
    updateCreateButton();
  }

  async function refreshNewLoaders() {
    const c = state.creating;
    const mc = c.selected;
    const requestId = ++c.loaderReqId;
    if (!mc) {
      renderNewLoaders();
      return;
    }
    if (c.loaderData[mc]) {
      c.loaderLoading = false;
      applyNewLoaders();
      return;
    }
    c.loaderLoading = true;
    renderNewLoaders();
    let data = { fabric: [], quilt: [], forge: [], neoforge: [] };
    try {
      const res = await window.api.invoke('loaders:list', mc);
      data = {
        fabric: (res && res.fabric) || [],
        quilt: (res && res.quilt) || [],
        forge: (res && res.forge) || [],
        neoforge: (res && res.neoforge) || [],
      };
    } catch {
      // оставляем пустые списки
    }
    c.loaderData[mc] = data;
    if (requestId !== c.loaderReqId) return;
    c.loaderLoading = false;
    applyNewLoaders();
  }

  function onNewLoaderChip(loader) {
    const c = state.creating;
    if (!loader || loader === c.loader) return;
    const data = c.loaderData[c.selected];
    if (loader !== 'vanilla' && (!data || !(data[loader] || []).length)) return;
    c.loader = loader;
    c.loaderVersion = loader === 'vanilla' ? '' : (data[loader][0] && data[loader][0].version) || '';
    renderNewLoaders();
  }

  function updateCreateButton() {
    const c = state.creating;
    $('createInstanceBtn').disabled = c.busy || !c.selected;
  }

  function openAddInstance(presetVersion) {
    const c = state.creating;
    const preset = typeof presetVersion === 'string' ? presetVersion.trim() : '';
    const presetVer = preset ? state.versions.find((v) => v.id === preset) : null;
    c.selected = preset;
    c.snapshots = Boolean(presetVer && presetVer.type !== 'release');
    c.search = '';
    c.loader = 'vanilla';
    c.loaderVersion = '';
    c.busy = false;
    $('newName').value = '';
    $('newVersionSearch').value = '';
    $('newSnapshots').checked = c.snapshots;
    $('newInstanceError').hidden = true;
    renderNewLoaders();
    renderNewVersions();
    openOverlay('addInstanceOverlay');
    loadVersions().then(() => {
      renderNewVersions();
      refreshNewLoaders();
    });
  }

  async function createInstance() {
    const c = state.creating;
    if (c.busy || !c.selected) return;
    c.busy = true;
    updateCreateButton();
    $('newInstanceError').hidden = true;
    try {
      const res = await window.api.invoke('instances:create', {
        name: $('newName').value.trim(),
        mcVersion: c.selected,
        loader: c.loader,
        loaderVersion: c.loader === 'vanilla' ? '' : c.loaderVersion,
      });
      if (!res || !res.ok) {
        $('newInstanceError').textContent = (res && res.error) || 'Не удалось создать инстанс';
        $('newInstanceError').hidden = false;
        return;
      }
      closeOverlay('addInstanceOverlay');
      state.activeId = res.instance.id;
      state.tab = 'overview';
      resetPanelCache();
      localStorage.setItem('ml.activeInstance', res.instance.id);
      await loadInstances();
      renderContent();
      toast(`Инстанс «${res.instance.name}» создан`);
    } catch (err) {
      $('newInstanceError').textContent = (err && err.message) || 'Не удалось создать инстанс';
      $('newInstanceError').hidden = false;
    } finally {
      c.busy = false;
      updateCreateButton();
    }
  }

  /* ---------------- аккаунт ---------------- */

  function renderAccount() {
    const acc = state.account;
    fillAvatar($('avatar'), acc);
    $('accountName').textContent = acc ? acc.name : 'Войти в аккаунт';
    renderSidebarAccount();
    if (state.side === 'account') renderAccountView();
    if (state.side === 'versions') renderVersionDetail();
  }

  /* ---------------- смена скина ---------------- */

  function skinPanelHtml(acc) {
    const sk = state.accountSkin;
    const preview = (src) => `<img class="skin-full" src="${esc(src)}" alt="Скин" draggable="false" />`;
    const current = acc.skinDataUrl ? preview(acc.skinDataUrl) : '<div class="skin-none">Скин не установлен</div>';

    if (acc.type === 'offline') {
      return (
        '<p class="hint">Офлайн-аккаунт не поддерживает скины: скин привязывается к аккаунту Microsoft или Ely.by. ' +
        'Войдите через Microsoft, чтобы менять скин прямо здесь, или через Ely.by — скин меняется на сайте.</p>'
      );
    }

    if (acc.type === 'ely') {
      return `
        <div class="skin-grid">
          <div class="skin-box">
            <div class="skin-box-label">Текущий скин (Ely.by)</div>
            ${current}
          </div>
        </div>
        <p class="hint">Ely.by не предоставляет API загрузки скина, поэтому сменить его из лаунчера нельзя. Откройте ely.by/skins и загрузите PNG 64×64 — новый скин появится в лаунчере после повторного входа.</p>
        <div class="skin-actions">
          <button class="btn primary" id="skinOpenElyBtn" type="button">Открыть ely.by/skins</button>
        </div>
      `;
    }

    // Microsoft: загрузка через официальный API Minecraft Services
    const picked = sk.picked;
    return `
      <div class="skin-grid">
        <div class="skin-box">
          <div class="skin-box-label">Текущий скин</div>
          ${current}
        </div>
        ${
          picked
            ? `<div class="skin-box">
                 <div class="skin-box-label">Новый скин</div>
                 ${preview(picked.dataUrl)}
                 <div class="skin-file" title="${esc(picked.path)}">${esc(picked.name)} · ${picked.width}×${picked.height} · ${fmtSize(picked.size)}</div>
               </div>`
            : ''
        }
      </div>
      <div class="setting">
        <div class="field-label">Модель скина</div>
        <div class="model-chips" role="group" aria-label="Модель скина">
          <button class="chip" type="button" data-model="classic" aria-pressed="${sk.model === 'classic' ? 'true' : 'false'}">Классическая (Steve)</button>
          <button class="chip" type="button" data-model="slim" aria-pressed="${sk.model === 'slim' ? 'true' : 'false'}">Тонкие руки (Alex)</button>
        </div>
      </div>
      ${sk.error ? `<p class="error-text">${esc(sk.error)}</p>` : ''}
      <div class="skin-actions">
        ${
          picked
            ? `<button class="btn primary" id="skinUploadBtn" type="button"${sk.busy ? ' disabled' : ''}>${sk.busy ? 'Загружаю…' : 'Загрузить скин'}</button>
               <button class="btn" id="skinCancelBtn" type="button"${sk.busy ? ' disabled' : ''}>Отмена</button>`
            : `<button class="btn primary" id="skinPickBtn" type="button"${sk.busy ? ' disabled' : ''}>Выбрать PNG…</button>
               ${
                 acc.skinDataUrl
                   ? '<button class="btn danger" id="skinResetBtn" type="button" data-confirm-key="skin:reset" data-confirm-text="Сбросить скин?">Сбросить скин</button>'
                   : ''
               }`
        }
      </div>
      <p class="hint">PNG 64×64 (или 64×32 для классической модели), до 1 МБ, с прозрачностью. «Сбросить скин» вернёт стандартный скин аккаунта. В игре новый скин появится после следующего входа, в лаунчере — сразу.</p>
    `;
  }

  function renderAccountView() {
    const body = $('accPane');
    if (!body) return;
    const acc = state.account;
    renderSidebarAccount();

    if (!acc) {
      if (state.device) {
        const isMsa = state.device.provider === 'msa';
        const url = state.device.verificationUriComplete || state.device.verificationUri;
        body.innerHTML = `
          <section class="acc-card">
            <div class="device-login">
              <p class="hint">${
                isMsa
                  ? 'Откройте <span class="mono">microsoft.com/link</span> и введите код:'
                  : 'Откройте страницу <span class="mono">account.ely.by/code</span> и введите код:'
              }</p>
              <div class="device-code">${esc(state.device.userCode)}</div>
              <button class="btn primary wide" id="openLoginPageBtn" type="button">${
                isMsa ? 'Открыть страницу Microsoft' : 'Открыть страницу Ely.by'
              }</button>
              <div class="waiting"><span class="pulse"></span>Ожидаем подтверждение…</div>
              <button class="link-btn" id="cancelLoginBtn" type="button" style="align-self: center">Отмена</button>
            </div>
          </section>
        `;
        $('openLoginPageBtn').addEventListener('click', () => window.api.invoke('shell:open', url));
        $('cancelLoginBtn').addEventListener('click', onCancelLogin);
        return;
      }

      if (state.loggingIn) {
        body.innerHTML = `
          <section class="acc-card">
            <div class="waiting" style="padding: 18px 0"><span class="pulse"></span>Подключаюсь к ${
              state.loggingIn === 'msa' ? 'Microsoft' : 'Ely.by'
            }…</div>
            <button class="link-btn" id="cancelLoginBtn" type="button" style="align-self: center">Отмена</button>
          </section>
        `;
        $('cancelLoginBtn').addEventListener('click', onCancelLogin);
        return;
      }

      body.innerHTML = `
        <section class="acc-card">
          <div class="acc-actions">
            <button class="btn primary wide" id="msaLoginBtn" type="button">Войти через Microsoft</button>
            <button class="btn wide" id="elyLoginBtn" type="button">Войти через Ely.by</button>
            <p class="hint">Вход открывается в браузере с кодом подтверждения — пароль вводится только на сайте Microsoft или Ely.by. Для аккаунта Microsoft скин можно менять прямо в этом разделе.</p>
          </div>
          ${state.authError ? `<p class="error-text">${esc(state.authError)}</p>` : ''}
          <div class="divider">или</div>
          <form class="offline-form" id="offlineForm" autocomplete="off">
            <label class="field-label" for="offlineNick">Никнейм для офлайн-игры</label>
            <div class="row">
              <input id="offlineNick" class="input" type="text" maxlength="16" placeholder="Например, Steve" spellcheck="false" />
              <button class="btn" type="submit">Войти</button>
            </div>
            <p class="hint">3–16 символов: латинские буквы, цифры и «_». Подходит для одиночной игры и серверов без онлайн-проверки.</p>
          </form>
        </section>
      `;
      $('msaLoginBtn').addEventListener('click', () => startLogin('msa'));
      $('elyLoginBtn').addEventListener('click', () => startLogin('ely'));
      $('offlineForm').addEventListener('submit', (e) => {
        e.preventDefault();
        onOfflineLogin();
      });
      return;
    }

    body.innerHTML = `
      <section class="acc-card">
        <div class="acc-head">
          <div class="acc-avatar acc-avatar-xl" id="accViewAvatar"></div>
          <div class="acc-head-text">
            <div class="acc-name">${esc(acc.name)}</div>
            <div class="acc-sub">${esc(ACCOUNT_SUB[acc.type] || ACCOUNT_LABEL[acc.type] || '')}</div>
          </div>
          <button class="btn" id="logoutBtn" type="button">Выйти</button>
        </div>
        <dl class="acc-meta">
          <dt>Тип аккаунта</dt><dd>${esc(ACCOUNT_LABEL[acc.type] || acc.type)}</dd>
          <dt>UUID профиля</dt><dd class="mono">${esc(acc.id || '—')}</dd>
        </dl>
      </section>
      <section class="acc-card">
        <div class="card-title">Скин</div>
        ${skinPanelHtml(acc)}
      </section>
      ${state.authError ? `<p class="error-text">${esc(state.authError)}</p>` : ''}
    `;
    fillAvatar($('accViewAvatar'), acc);
    $('logoutBtn').addEventListener('click', onLogout);
    bindSkinEvents(body);
    rerenderConfirm();
  }

  function bindSkinEvents(scope) {
    const on = (id, fn) => {
      const el = scope.querySelector('#' + id);
      if (el) el.addEventListener('click', fn);
    };
    on('skinPickBtn', pickSkin);
    on('skinUploadBtn', uploadSkin);
    on('skinCancelBtn', cancelSkin);
    on('skinResetBtn', () => {
      if (armConfirm('skin:reset')) resetSkin();
    });
    on('skinOpenElyBtn', () => window.api.invoke('shell:open', 'https://ely.by/skins'));
    scope.querySelectorAll('.model-chips .chip').forEach((chip) => {
      chip.addEventListener('click', () => {
        if (state.accountSkin.model === chip.dataset.model) return;
        state.accountSkin.model = chip.dataset.model;
        renderAccountView();
      });
    });
  }

  async function pickSkin() {
    state.accountSkin.error = '';
    let res;
    try {
      res = await window.api.invoke('skin:pick');
    } catch (err) {
      res = { ok: false, error: (err && err.message) || 'Ошибка' };
    }
    if (!res || res.canceled) return;
    if (!res.ok) {
      state.accountSkin.picked = null;
      state.accountSkin.error = res.error || 'Не удалось открыть файл';
      renderAccountView();
      return;
    }
    state.accountSkin.picked = res;
    renderAccountView();
  }

  async function uploadSkin() {
    const sk = state.accountSkin;
    const picked = sk.picked;
    if (!picked || sk.busy) return;
    sk.busy = true;
    sk.error = '';
    renderAccountView();
    let res;
    try {
      res = await window.api.invoke('skin:upload', { path: picked.path, model: sk.model });
    } catch (err) {
      res = { ok: false, error: (err && err.message) || 'Не удалось загрузить скин' };
    }
    sk.busy = false;
    if (!res || !res.ok) {
      sk.error = (res && res.error) || 'Не удалось загрузить скин';
      renderAccountView();
      return;
    }
    sk.picked = null;
    state.account = res.account || state.account;
    renderAccount();
    toast('Скин обновлён');
  }

  function cancelSkin() {
    state.accountSkin.picked = null;
    state.accountSkin.error = '';
    renderAccountView();
  }

  async function resetSkin() {
    const sk = state.accountSkin;
    if (sk.busy) return;
    sk.busy = true;
    sk.error = '';
    renderAccountView();
    let res;
    try {
      res = await window.api.invoke('skin:reset');
    } catch (err) {
      res = { ok: false, error: (err && err.message) || 'Не удалось сбросить скин' };
    }
    sk.busy = false;
    if (!res || !res.ok) {
      sk.error = (res && res.error) || 'Не удалось сбросить скин';
      renderAccountView();
      return;
    }
    sk.picked = null;
    state.account = res.account || state.account;
    renderAccount();
    toast('Скин сброшен');
  }

  async function startLogin(provider) {
    state.authError = '';
    state.loggingIn = provider;
    renderAccountView();
    try {
      const res = await window.api.invoke(`auth:${provider}:start`);
      if (!res || !res.ok) {
        state.loggingIn = null;
        state.authError = (res && res.error) || 'Не удалось начать вход';
        renderAccountView();
      }
    } catch (err) {
      state.loggingIn = null;
      state.authError = (err && err.message) || 'Не удалось начать вход';
      renderAccountView();
    }
  }

  async function onCancelLogin() {
    const provider = (state.device && state.device.provider) || state.loggingIn || 'ely';
    state.loggingIn = null;
    state.device = null;
    state.authError = '';
    await window.api.invoke(`auth:${provider}:cancel`).catch(() => {});
    if (state.side === 'account') renderAccountView();
  }

  async function onOfflineLogin() {
    const input = $('offlineNick');
    if (!input) return;
    const name = input.value.trim();
    state.authError = '';
    try {
      const res = await window.api.invoke('auth:offline', name);
      if (!res || !res.ok) {
        state.authError = (res && res.error) || 'Некорректный никнейм';
        renderAccountView();
        return;
      }
      state.account = res.account;
      state.accountSkin.picked = null;
      renderAccount();
      toast(`Офлайн-аккаунт: ${res.account.name}`);
    } catch (err) {
      state.authError = (err && err.message) || 'Ошибка';
      renderAccountView();
    }
  }

  async function onLogout() {
    state.authError = '';
    state.accountSkin.picked = null;
    state.accountSkin.error = '';
    await window.api.invoke('auth:logout').catch(() => {});
    state.account = null;
    renderAccount();
    toast('Вы вышли из аккаунта');
  }

  /* ---------------- запуск и прогресс ---------------- */

  function setProgress({ detail = '', percent = null, indeterminate = false, stateClass = '', show = true, percentText }) {
    Object.assign(state.launch, { detail, percent, indeterminate, stateClass, show: show && (detail || indeterminate || percent !== null) });
    const wrap = $('progressWrap');
    wrap.hidden = !state.launch.show;
    const status = document.querySelector('.status-progress');

    const text = percentText !== undefined ? percentText : indeterminate || percent === null ? '' : `${Math.round(Number(percent) || 0)}%`;

    if (state.launch.show) {
      wrap.classList.toggle('indeterminate', Boolean(indeterminate));
      wrap.classList.toggle('error', stateClass === 'error');
      wrap.classList.toggle('ok', stateClass === 'ok');
      $('progressDetail').textContent = detail;
      $('progressPercent').textContent = text;
      if (indeterminate) {
        $('progressFill').style.width = '';
      } else {
        $('progressFill').style.width = `${Math.max(0, Math.min(100, Number(percent) || 0))}%`;
      }
      status.classList.toggle('indeterminate', Boolean(indeterminate));
      status.classList.toggle('error', stateClass === 'error');
      status.classList.toggle('ok', stateClass === 'ok');
      $('statusText').textContent = detail || 'Готово';
      $('statusPercent').textContent = text;
      if (indeterminate) {
        $('statusFill').style.width = '';
      } else {
        $('statusFill').style.width = `${Math.max(0, Math.min(100, Number(percent) || 0))}%`;
      }
    } else {
      wrap.classList.remove('error', 'ok', 'indeterminate');
      status.classList.remove('error', 'ok', 'indeterminate');
      $('statusText').textContent = 'Готово';
      $('statusPercent').textContent = '';
      $('statusFill').style.width = '0%';
    }
  }

  function updateToolbar() {
    if (state.side === 'account') {
      $('launchBtn').disabled = true;
      $('folderBtn').disabled = true;
      $('newsBtn').disabled = true;
    } else if (state.side === 'versions') {
      const hasVer = Boolean(state.ver.selected);
      $('launchBtn').disabled = !hasVer || state.launch.active || state.launch.running;
      $('folderBtn').disabled = true;
      $('newsBtn').disabled = !hasVer;
    } else {
      const hasInst = Boolean(activeInstance());
      $('launchBtn').disabled = !hasInst || state.launch.active || state.launch.running;
      $('folderBtn').disabled = !hasInst;
      $('newsBtn').disabled = !hasInst;
    }
    $('launchBtnLabel').textContent = state.launch.running ? 'Запущена' : state.launch.active ? 'Подготовка…' : 'Запустить';
  }

  function updatePlayState() {
    const hasInst = Boolean(activeInstance());
    const disabled = !hasInst || state.launch.active || state.launch.running;
    const label = state.launch.running ? 'Игра запущена' : state.launch.active ? 'Подготовка…' : 'Играть';
    $('instPlayBtn').disabled = disabled;
    $('instPlayLabel').textContent = label;
    $('overviewPlay').disabled = disabled;
    $('overviewPlayLabel').textContent = label;
    $('changelogButton').disabled = !hasInst;
    updateToolbar();
    if (state.side === 'versions') renderVersionDetail();
  }

  async function onPlay() {
    const inst = activeInstance();
    if (!inst || state.launch.active || state.launch.running) return;
    if (!state.account) {
      state.authError = '';
      setSide('account');
      toast('Войдите в аккаунт, чтобы запустить игру');
      return;
    }
    flushNotes();
    state.launch.active = true;
    updatePlayState();
    setProgress({ detail: 'Подготовка к запуску…', percent: 0 });
    try {
      const res = await window.api.invoke('launch:start', { instanceId: inst.id });
      if (!res || !res.ok) {
        state.launch.active = false;
        updatePlayState();
        setProgress({
          detail: (res && res.error) || 'Не удалось запустить игру',
          percent: 100,
          stateClass: 'error',
          percentText: '',
        });
      }
    } catch (err) {
      state.launch.active = false;
      updatePlayState();
      setProgress({
        detail: (err && err.message) || 'Не удалось запустить игру',
        percent: 100,
        stateClass: 'error',
        percentText: '',
      });
    }
  }

  function onLaunchProgress(p) {
    if (!p) return;
    if (!state.launch.active) {
      state.launch.active = true;
      updatePlayState();
    }
    setProgress({ detail: p.detail || '', percent: p.percent, indeterminate: Boolean(p.indeterminate) });
  }

  function onLaunchStarted(info) {
    state.launch.active = false;
    state.launch.running = true;
    if (info && info.instanceId) state.runningId = info.instanceId;
    updatePlayState();
    setProgress({
      detail: `Minecraft ${info.versionId} запущен · PID ${info.pid}`,
      percent: 100,
      stateClass: 'ok',
      percentText: '',
    });
    renderSidebar();
    reloadInstancesQuiet();
    refreshInstalled();
  }

  function onLaunchExited(info) {
    state.launch.active = false;
    state.launch.running = false;
    state.runningId = '';
    updatePlayState();
    if (info && info.error) {
      setProgress({ detail: 'Не удалось запустить игру: ' + info.error, percent: 100, stateClass: 'error', percentText: '' });
    } else if (info && info.code === 0) {
      setProgress({ detail: 'Игра завершена', percent: 100, stateClass: 'ok', percentText: '' });
    } else {
      setProgress({
        detail: `Игра завершилась с кодом ${info && info.code != null ? info.code : '?'}`,
        percent: 100,
        stateClass: '',
        percentText: '',
      });
    }
    renderSidebar();
    reloadInstancesQuiet();
    refreshInstalled();
  }

  function onLaunchError(payload) {
    state.launch.active = false;
    state.launch.running = false;
    updatePlayState();
    setProgress({
      detail: (payload && payload.message) || 'Не удалось запустить игру',
      percent: 100,
      stateClass: 'error',
      percentText: '',
    });
  }

  /* ---------------- changelog («Что нового») ---------------- */

  function changelogHtml(data, versionId) {
    const parts = [];
    const source = data && data.source ? String(data.source) : 'ru.minecraft.wiki';
    const url = data && data.url ? String(data.url) : '';
    const stale = data && data.stale ? ' · сохранённая копия' : '';
    parts.push(
      `<p class="cl-source">По статье «${esc((data && data.title) || versionId)}»` +
        (url
          ? ` · <button type="button" class="link-inline" data-action="open-wiki" data-url="${esc(url)}">${esc(source)}</button>`
          : ` · ${esc(source)}`) +
        `${stale}</p>`
    );
    let contentCount = 0;
    if (data && data.summary) {
      parts.push(`<p class="cl-summary">${esc(data.summary)}</p>`);
      contentCount++;
    }
    for (const block of (data && data.blocks) || []) {
      if (!block || !block.type) continue;
      if (block.type === 'heading') {
        parts.push(`<div class="${block.level >= 3 ? 'cl-h3' : 'cl-h2'}">${esc(block.text)}</div>`);
      } else if (block.type === 'subheading') {
        parts.push(`<div class="cl-sub">${esc(block.text)}</div>`);
        contentCount++;
      } else if (block.type === 'item') {
        const depth = Math.max(0, Math.min(2, Number(block.depth) || 0));
        parts.push(`<div class="cl-item" data-depth="${depth}" style="--d:${depth}">${esc(block.text)}</div>`);
        contentCount++;
      } else if (block.type === 'text') {
        parts.push(`<p class="cl-text">${esc(block.text)}</p>`);
        contentCount++;
      } else if (block.type === 'more') {
        parts.push(`<p class="cl-more">…и ещё ${esc(block.omitted)} пунктов — полный список в статье на ru.minecraft.wiki.</p>`);
        contentCount++;
      }
    }
    if (!contentCount) parts.push('<p class="cl-empty">Не удалось разобрать содержимое статьи.</p>');
    parts.push(
      `<button type="button" class="link-btn cl-foot" data-action="open-wiki" data-url="${esc(url || 'https://ru.minecraft.wiki/')}">Открыть статью в браузере</button>`
    );
    return parts.join('');
  }

  async function openChangelog(versionIdArg) {
    const fromVersions = typeof versionIdArg === 'string' && versionIdArg.trim() !== '';
    const versionId = fromVersions ? versionIdArg.trim() : activeInstance() && activeInstance().mcVersion;
    if (!versionId) return;
    const title = $('changelogTitle');
    const body = $('changelogBody');
    title.textContent = `Что нового в ${versionId}`;
    body.innerHTML = '<div class="waiting cl-loading"><span class="pulse"></span>Загружаю описание изменений…</div>';
    openOverlay('changelogOverlay');

    let data;
    try {
      data = await window.api.invoke('changelog:get', versionId);
    } catch (err) {
      data = { ok: false, error: (err && err.message) || 'Ошибка' };
    }
    const cur = activeInstance();
    const currentId = fromVersions ? state.ver.selected : cur && cur.mcVersion;
    if (currentId !== versionId || $('changelogOverlay').hidden) return;

    if (data && data.ok) {
      title.textContent = `Что нового в ${versionId}`;
      body.innerHTML = changelogHtml(data, versionId);
    } else if (data && data.code === 'not_found') {
      body.innerHTML =
        `<p class="cl-empty">${esc(data.error || `В русской Minecraft Wiki нет статьи для версии ${versionId}`)}.</p>` +
        `<button type="button" class="link-btn cl-foot" data-action="open-wiki" data-url="${esc(wikiPageUrl(versionId))}">Найти на ru.minecraft.wiki</button>`;
    } else {
      const message = (data && data.error) || 'Не удалось загрузить описание изменений';
      body.innerHTML =
        `<p class="cl-empty">${esc(message)}.</p>` +
        '<button type="button" class="btn" id="changelogRetry" style="margin-top: 10px">Повторить</button>' +
        `<button type="button" class="link-btn cl-foot" data-action="open-wiki" data-url="${esc(wikiPageUrl(versionId))}">Открыть на ru.minecraft.wiki</button>`;
      const retry = $('changelogRetry');
      if (retry) retry.addEventListener('click', () => openChangelog(fromVersions ? versionId : undefined));
    }
  }

  /* ---------------- настройки лаунчера ---------------- */

  function openSettings() {
    const s = state.settings || {};
    $('gameDirInput').value = s.gameDir || '';
    $('javaPathInput').value = s.javaPath || '';
    const maxMem = Math.max(2048, Math.min(32768, Math.floor(state.totalMemMb / 512) * 512));
    const range = $('memoryRange');
    range.max = String(maxMem);
    const mem = Math.min(maxMem, Math.max(1024, Number(s.memoryMb) || 2048));
    range.value = String(mem);
    $('memoryValue').textContent = `${mem} МБ`;
    openOverlay('settingsOverlay');
  }

  async function applySettings(patch) {
    try {
      const saved = await window.api.invoke('settings:set', patch);
      if (saved) state.settings = saved;
    } catch {
      // ignore
    }
  }

  /* ---------------- привязка событий ---------------- */

  function bindUi() {
    $('btnMinimize').addEventListener('click', () => window.api.invoke('window:minimize'));
    $('btnClose').addEventListener('click', () => window.api.invoke('window:close'));

    // Тулбар
    $('addInstanceBtn').addEventListener('click', () => openAddInstance());
    $('emptyCreateBtn').addEventListener('click', () => openAddInstance());
    $('launchBtn').addEventListener('click', () => (state.side === 'versions' ? onVersionPrimary() : onPlay()));
    $('instPlayBtn').addEventListener('click', () => onPlay());
    $('overviewPlay').addEventListener('click', () => onPlay());
    const openActiveFolder = () => {
      const inst = activeInstance();
      if (inst) window.api.invoke('folder:openInstance', inst.id);
    };
    $('folderBtn').addEventListener('click', openActiveFolder);
    $('overviewFolderBtn').addEventListener('click', openActiveFolder);
    $('instOpenFolder').addEventListener('click', openActiveFolder);
    $('newsBtn').addEventListener('click', () => (state.side === 'versions' ? openChangelog(state.ver.selected) : openChangelog()));
    $('changelogButton').addEventListener('click', () => openChangelog());

    // Раздел «Версии»: переключатель, поиск, фильтры, список, панель выбранной версии
    $('sideTabInstances').addEventListener('click', () => setSide('instances'));
    $('sideTabVersions').addEventListener('click', () => setSide('versions'));
    $('verSearch').addEventListener('input', (e) => {
      state.ver.search = e.target.value;
      renderVerSide();
    });
    $('verRefresh').addEventListener('click', () => loadVersions(true));
    $('verFilters').addEventListener('click', (e) => {
      const btn = e.target.closest('.vfilter');
      if (!btn) return;
      state.ver.filter = btn.dataset.filter;
      renderVerSide();
    });
    $('verList').addEventListener('click', (e) => {
      const item = e.target.closest('.ver-item');
      if (item) selectPanelVersion(item.dataset.id);
    });
    $('vvPlay').addEventListener('click', () => onVersionPrimary());
    $('vvSecondary').addEventListener('click', () => openVersionInstance());
    $('vvChangelog').addEventListener('click', () => openChangelog(state.ver.selected));
    $('vvLoaderLink').addEventListener('click', () => openAddInstance(state.ver.selected));
    const openAccount = () => {
      state.authError = '';
      state.accountSkin.error = '';
      setSide('account');
    };
    $('accountButton').addEventListener('click', openAccount);
    $('statusAccount').addEventListener('click', openAccount);
    $('sideTabAccount').addEventListener('click', () => setSide('account'));
    $('settingsButton').addEventListener('click', openSettings);

    // Сайдбар
    $('instanceList').addEventListener('click', (e) => {
      const item = e.target.closest('.instance-item');
      if (item) selectInstance(item.dataset.instanceId);
    });

    // Вкладки
    document.querySelector('.tabs').addEventListener('click', (e) => {
      const btn = e.target.closest('.tab');
      if (btn) setTab(btn.dataset.tab);
    });
    $('overviewModsBtn').addEventListener('click', () => setTab('mods'));

    // Моды
    $('addModsBtn').addEventListener('click', addMods);
    $('refreshModsBtn').addEventListener('click', () => loadMods(true));
    $('modsList').addEventListener('change', (e) => {
      const cb = e.target.closest('[data-mod-toggle]');
      if (cb) toggleMod(cb.dataset.modToggle, cb.checked);
    });
    $('modsList').addEventListener('click', (e) => {
      const btn = e.target.closest('[data-mod-delete]');
      if (!btn) return;
      const file = btn.dataset.modDelete;
      if (armConfirm(`mod:${file}`)) deleteMod(file);
    });

    // Миры
    $('refreshWorldsBtn').addEventListener('click', () => loadWorlds(true));
    $('worldsList').addEventListener('click', (e) => {
      const btn = e.target.closest('[data-world-delete]');
      if (!btn) return;
      const folder = btn.dataset.worldDelete;
      if (armConfirm(`world:${folder}`)) deleteWorld(folder);
    });

    // Заметки
    $('notesArea').addEventListener('input', onNotesInput);
    $('saveNotesBtn').addEventListener('click', () => {
      state.notes.dirty = true;
      saveNotes();
    });

    // Настройки инстанса
    $('instNameInput').addEventListener('input', () => {
      const inst = activeInstance();
      $('renameInstanceBtn').disabled = !inst || $('instNameInput').value.trim() === inst.name;
    });
    $('instNameInput').addEventListener('keydown', (e) => {
      if (e.key === 'Enter') renameInstance();
    });
    $('renameInstanceBtn').addEventListener('click', renameInstance);
    $('instMemoryRange').addEventListener('input', () => onInstMemoryInput(false));
    $('instMemoryRange').addEventListener('change', () => onInstMemoryInput(true));
    $('instMemoryReset').addEventListener('click', resetInstMemory);
    $('instPickJava').addEventListener('click', pickInstJava);
    $('instResetJava').addEventListener('click', resetInstJava);
    $('deleteInstanceBtn').addEventListener('click', () => {
      const inst = activeInstance();
      if (!inst) return;
      const key = `instance:${inst.id}`;
      const btn = $('deleteInstanceBtn');
      btn.dataset.confirmKey = key;
      btn.dataset.confirmText = 'Нажмите ещё раз, чтобы удалить';
      if (armConfirm(key)) deleteInstance();
    });

    // Диалог создания инстанса
    $('newVersionSearch').addEventListener('input', (e) => {
      state.creating.search = e.target.value;
      renderNewVersions();
    });
    $('newSnapshots').addEventListener('change', (e) => {
      state.creating.snapshots = e.target.checked;
      renderNewVersions();
    });
    $('newVersionList').addEventListener('click', (e) => {
      const item = e.target.closest('.version-item');
      if (item) selectNewVersion(item.dataset.id);
    });
    $('newLoaderChips').addEventListener('click', (e) => {
      const chip = e.target.closest('.chip');
      if (!chip || chip.disabled) return;
      onNewLoaderChip(chip.dataset.loader);
    });
    $('newLoaderVersion').addEventListener('change', (e) => {
      state.creating.loaderVersion = e.target.value;
    });
    $('newName').addEventListener('keydown', (e) => {
      if (e.key === 'Enter') createInstance();
    });
    $('createInstanceBtn').addEventListener('click', createInstance);

    // Changelog
    $('changelogBody').addEventListener('click', (e) => {
      const btn = e.target.closest('[data-action="open-wiki"]');
      if (btn && btn.dataset.url) window.api.invoke('shell:open', btn.dataset.url).catch(() => {});
    });

    // Настройки лаунчера
    $('pickGameDir').addEventListener('click', async () => {
      const res = await window.api.invoke('dialog:pickDir');
      if (res && res.path) {
        $('gameDirInput').value = res.path;
        await applySettings({ gameDir: res.path });
        state.versionsLoaded = false;
        state.versions = [];
        state.activeId = '';
        resetPanelCache();
        toast('Папка данных изменена');
        await loadInstances();
        renderContent();
        if (!$('addInstanceOverlay').hidden) loadVersions(true);
      }
    });
    $('memoryRange').addEventListener('input', (e) => {
      const value = Number(e.target.value) || 2048;
      $('memoryValue').textContent = `${value} МБ`;
      clearTimeout(memoryTimer);
      memoryTimer = setTimeout(async () => {
        await applySettings({ memoryMb: value });
        renderOverviewInfo();
        if (state.tab === 'settings') renderInstSettings();
      }, 180);
    });
    $('pickJava').addEventListener('click', async () => {
      const res = await window.api.invoke('dialog:pickJava');
      if (res && res.path) {
        $('javaPathInput').value = res.path;
        await applySettings({ javaPath: res.path });
      }
    });
    $('resetJava').addEventListener('click', async () => {
      $('javaPathInput').value = '';
      await applySettings({ javaPath: '' });
    });
    $('openGameDir').addEventListener('click', () => window.api.invoke('folder:openGameDir'));

    // Закрытие оверлеев
    document.querySelectorAll('[data-close]').forEach((btn) => {
      btn.addEventListener('click', () => closeOverlay(btn.dataset.close));
    });
    document.querySelectorAll('.overlay').forEach((overlay) => {
      overlay.addEventListener('mousedown', (e) => {
        if (e.target !== overlay) return;
        closeOverlay(overlay.id);
      });
    });
    document.addEventListener('keydown', (e) => {
      if (e.key !== 'Escape') return;
      const openOverlayEl = document.querySelector('.overlay:not([hidden])');
      if (openOverlayEl) closeOverlay(openOverlayEl.id);
    });
    document.addEventListener('click', (e) => {
      if (!confirmState.key) return;
      const el = e.target.closest('[data-confirm-key]');
      if (!el || el.dataset.confirmKey !== confirmState.key) {
        confirmState.key = '';
        clearTimeout(confirmState.timer);
        rerenderConfirm();
      }
    });
  }

  function bindAuthEvents(provider) {
    window.api.on(`auth:${provider}:device`, (device) => {
      state.loggingIn = null;
      state.device = { ...device, provider };
      state.authError = '';
      if (state.side === 'account') renderAccountView();
    });
    window.api.on(`auth:${provider}:done`, ({ account }) => {
      state.device = null;
      state.loggingIn = null;
      state.authError = '';
      state.accountSkin.picked = null;
      state.accountSkin.error = '';
      state.account = account;
      renderAccount();
      toast(`Вы вошли как ${account.name}`);
    });
    window.api.on(`auth:${provider}:error`, ({ message }) => {
      state.device = null;
      state.loggingIn = null;
      state.authError = message || 'Ошибка входа';
      if (state.side === 'account') renderAccountView();
      else toast(state.authError);
    });
  }

  function bindEvents() {
    bindAuthEvents('ely');
    bindAuthEvents('msa');

    window.api.on('auth:changed', ({ account }) => {
      const prevId = state.account && state.account.id;
      state.account = account || null;
      if (!account) state.authError = '';
      if (!account || account.id !== prevId) {
        state.accountSkin.picked = null;
        state.accountSkin.error = '';
      }
      renderAccount();
    });

    window.api.on('launch:progress', onLaunchProgress);
    window.api.on('launch:started', onLaunchStarted);
    window.api.on('launch:exited', onLaunchExited);
    window.api.on('launch:error', onLaunchError);
    window.api.on('instances:changed', () => {
      reloadInstancesQuiet();
    });
  }

  async function init() {
    bindUi();
    bindEvents();

    try {
      const [info, auth] = await Promise.all([window.api.invoke('app:info'), window.api.invoke('auth:state')]);
      state.appVersion = (info && info.version) || '';
      state.totalMemMb = (info && info.totalMemMb) || 8192;
      state.settings = (auth && auth.settings) || null;
      state.account = (auth && auth.account) || null;
      if (auth && auth.running) state.launch.running = true;
    } catch {
      state.settings = { gameDir: '', memoryMb: 2048, javaPath: '' };
    }
    $('statusVersion').textContent = state.appVersion ? `v${state.appVersion}` : '';
    $('newSnapshots').checked = false;
    const savedSide = localStorage.getItem('ml.side');
    state.side = savedSide === 'versions' || savedSide === 'account' ? savedSide : 'instances';
    renderSideSwitch();
    renderAccount();
    renderStatus();
    refreshJavaStatus();
    await loadInstances();
    renderContent();
    if (state.side === 'versions') loadVersions();
  }

  init();
})();
