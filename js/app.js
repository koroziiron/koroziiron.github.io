// ============================================================
// ОСНОВНАЯ ЛОГИКА UI
// ============================================================
import { nickEl } from './nick.js';
import {
  login,
  getCharacters,
  getClasses,
  saveChanges,
  ping,
  getRaidsInRange,
  createRaid,
  updateRaid,
  deleteRaid,
  setRaidStatus,
  resetRaidsDone,
  signup,
  unsign,
  getRaidTypes,
  getMyTeams,
  getSession,
  setGoldCoin,
  saveCharacterOrder,
  getProgress,
  setProgress,
  clearProgress,
} from './api.js';
import { initProfile, renderProfile, openMemberProfile } from './profile.js';
import { apiRefreshStats, clearApiToken, setUnauthorizedHandler } from './server-api.js';

// ------------------------------------------------------------
// ГЛОБАЛЬНОЕ СОСТОЯНИЕ
// ------------------------------------------------------------
const state = {
  member: null,
  characters: [],
  classes: [],
  editMode: false,
  draft: {
    updated: {},
    inserted: [],
    deleted: new Set(),
  },
  pendingClass: null,
  editingRaidId: null,
  selectedRaidWeekday: 3,
  tempIdCounter: 0,

  // НОВОЕ:
  raids: [],              // все рейды расписания
  raidTypes: [],          // справочник рейдов из БД
  teams: [],              // команды (КП), в которых состоит участник
    draggingCharacter: null,// персонаж, которого тащат
    draggingRaid: null,     // рейд, который тащит создатель/лидер
};

// ------------------------------------------------------------
// ССЫЛКИ НА DOM
// ------------------------------------------------------------
const $ = id => document.getElementById(id);
const screens = {
  loading: $('screen-loading'),
  offline: $('screen-offline'),
  login:   $('screen-login'),
  main:    $('screen-main'),
};

// ------------------------------------------------------------
// УПРАВЛЕНИЕ ЭКРАНАМИ
// ------------------------------------------------------------
function showScreen(name) {
  Object.values(screens).forEach(s => s.classList.remove('active'));
  screens[name].classList.add('active');
}

// ------------------------------------------------------------
// ТОСТ
// ------------------------------------------------------------
let toastTimer = null;
function showToast(text, type = '') {
  const el = $('toast');
  el.textContent = text;
  el.className = 'toast show ' + type;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    el.classList.remove('show');
  }, 3000);
}

// ------------------------------------------------------------
// ИНИЦИАЛИЗАЦИЯ
// ------------------------------------------------------------
async function init() {
  showScreen('loading');
  // Проверяем доступность сервера
  const ok = await ping();
  if (!ok) {
    showScreen('offline');
    return;
  }
  // Проверяем сохранённую сессию: пароль в браузере не хранится, но версия сессии
  // должна совпадать с БД — после смены пароля старые входы перестают действовать.
  const savedMember = localStorage.getItem('kp_member');
  if (savedMember) {
    try {
      const saved = JSON.parse(savedMember);
      const r = await getSession(saved.id);
      if (r.error) { showScreen('offline'); return; }
      const fresh = r.member;
      if (fresh) {
        state.member = fresh;
        saveMember();
        await enterMain();
        return;
      }
      localStorage.removeItem('kp_member');
      if (fresh) showToast('Сессия завершена — войдите заново', 'error');
    } catch {
      localStorage.removeItem('kp_member');
    }
  }
  showScreen('login');
}

// ------------------------------------------------------------
// ЛОГИН
// ------------------------------------------------------------
$('login-form').addEventListener('submit', async e => {
  e.preventDefault();
  const input = $('login-key');
  const key = input.value.trim();
  if (!key) {
    shakeElement($('login-form'));
    return;
  }
  const result = await login(key);
  if (result.error === 'server') {
    showScreen('offline');
    return;
  }
  if (result.error === 'locked') {
    showToast(result.message || 'Слишком много попыток, попробуйте позже', 'error');
    shakeElement($('login-form'), true);
    return;
  }
  if (result.error === 'invalid_key') {
    shakeElement($('login-form'), true);
    input.value = '';
    input.focus();
    return;
  }
  // Успех
  state.member = result.member;
  saveMember();
  await enterMain();
});

function shakeElement(el, red = false) {
  el.classList.remove('shake', 'shake-red');
  // Force reflow
  void el.offsetWidth;
  el.classList.add(red ? 'shake-red' : 'shake');
  setTimeout(() => el.classList.remove('shake', 'shake-red'), 600);
}

// ------------------------------------------------------------
// ВХОД В ОСНОВНОЙ ЭКРАН
// ------------------------------------------------------------
async function enterMain() {
  $('header-nickname').textContent = state.member.nickname;
  showScreen('main');
  loadFilters();
  const teamsPromise = loadMyTeams();

  // Ничего не блокируем ожиданием справочников/расписания: сначала
  // показываем персонажей ровно в том виде, в котором они лежат в БД.
  const charactersPromise = loadCharacters();

  const classesPromise = (async () => {
    if (state.classes.length === 0) {
      const r = await getClasses();
      if (r.classes) state.classes = r.classes;
    }
  })();

  const raidTypesPromise = (async () => {
    if (state.raidTypes.length === 0) {
      const r = await getRaidTypes();
      if (r.raidTypes) state.raidTypes = r.raidTypes;
    }
  })();

  // Персонажи появляются сразу после ответа characters из БД.
  // Никакие запросы Оружейной/прокси к этому моменту не нужны.
  await charactersPromise;
  renderCharacters();

  // ГС/БС обновляются строго в фоне. Если источник недоступен,
  // значения из БД остаются как есть и пользователь ничего не замечает.
  void syncStatsViaApi();

  // Расписание и справочники догружаются независимо от списка персонажей.
  const raidsPromise = teamsPromise.then(() => loadRaids(true));
  await Promise.all([classesPromise, raidTypesPromise, raidsPromise]);
  renderSchedule();
  // Отметки прохождения нужны для иконок рейдов в списке персонажей
  void loadProgressMarks().then(refreshCharRaidIcons);
}

// ------------------------------------------------------------
// СИНХРОНИЗАЦИЯ ГС/БС ЧЕРЕЗ НАШ API
//   Сервер сам берёт ГС/БС с оружейки, сохраняет в БД (правило максимума)
//   и возвращает актуальные значения; сайт только обновляет карточки.
// Ошибки не блокируют вход: показываем то, что есть в базе.
// ------------------------------------------------------------
let statsSyncing = false;

async function syncStatsViaApi() {
  if (!state.member || state.characters.length === 0) return;
  if (statsSyncing) return;
  statsSyncing = true;
  try {
    const r = await apiRefreshStats();
    if (r.error) {
      console.warn('stats via API:', r.error);
      if (r.error === 'no_token' || r.error === 'unauthorized') {
        showToast('Чтобы обновлять ГС/БС, выйдите и войдите заново', 'info');
      }
      return;
    }
    const byId = new Map(r.characters.map(c => [String(c.id), c]));
    let n = 0;
    for (const ch of state.characters) {
      const fresh = byId.get(String(ch.id));
      if (!fresh) continue;
      if (fresh.item_level !== ch.item_level || fresh.combat_power !== ch.combat_power) {
        ch.item_level = fresh.item_level;
        ch.combat_power = fresh.combat_power;
        n++;
      }
    }
    if (n > 0) {
      showToast(`ГС/БС обновлены: ${n} шт.`, 'success');
      renderCharacters();
      syncRaidBoardWithCharacters();
    }
    return;
  } catch {
    // Фоновое обновление никогда не должно мешать уже загруженным данным.
  } finally {
    statsSyncing = false;
  }
}

function errorsTotal(characters) {
  return characters.filter(c => c.name && !String(c.id).startsWith('temp_')).length;
}

// ------------------------------------------------------------
// ВЫХОД
// ------------------------------------------------------------
function saveMember() {
  try { localStorage.setItem('kp_member', JSON.stringify(state.member)); } catch {}
}

function doLogout(message) {
  localStorage.removeItem('kp_member');
  clearApiToken();
  state.member = null;
  state.characters = [];
  state.teams = [];
  state.raids = [];
  state.editMode = false;
  collapsedRaids.clear();
  resetDraft();
  $('login-key').value = '';
  showScreen('login');
  if (message) showToast(message, 'success');
}
$('logout-btn').addEventListener('click', () => doLogout());
let unauthorizedShown = false;
setUnauthorizedHandler(() => {
  if (!state.member || unauthorizedShown) return;
  unauthorizedShown = true;
  doLogout();
  showToast('Сессия завершена — войдите заново', 'error');
  setTimeout(() => { unauthorizedShown = false; }, 3000);
});

// Проверка сессии при возвращении на вкладку: сменили пароль на другом устройстве — выходим
document.addEventListener('visibilitychange', async () => {
  if (document.visibilityState !== 'visible' || !state.member) return;
  const r = await getSession(state.member.id);
  if (r.error) return;
  if (!r.member) {
    doLogout();
    showToast('Сессия завершена — войдите заново', 'error');
  }
});

// ------------------------------------------------------------
// ЗАГРУЗКА ПЕРСОНАЖЕЙ
// ------------------------------------------------------------
async function loadCharacters() {
  const r = await getCharacters(state.member.id);
  if (r.error) {
    showToast('Не удалось загрузить персонажей', 'error');
    return;
  }
  state.characters = r.characters || [];
}

// ------------------------------------------------------------
// СБРОС ЧЕРНОВИКА
// ------------------------------------------------------------
function resetDraft() {
  state.draft = {
    updated: {},
    inserted: [],
    deleted: new Set(),
  };
  state.pendingClass = null;
}

// ------------------------------------------------------------
// ОБЩИЙ ПОРЯДОК ПЕРСОНАЖЕЙ
// Список «Мои персонажи» и табличка рейдов используют один и тот же
// порядок: sort_order из БД (ставится drag&drop в табличке рейдов).
// ------------------------------------------------------------
function compareBySortOrder(a, b) {
  const sa = Number(a.sort_order);
  const sb = Number(b.sort_order);
  const va = Number.isFinite(sa) && sa !== 0 ? sa : Infinity;
  const vb = Number.isFinite(sb) && sb !== 0 ? sb : Infinity;
  if (va !== vb) return va - vb;
  // стабильный тай-брейк: сначала по имени, затем по ГС —
  // так список и табличка всегда совпадают даже при равных sort_order
  const na = String(a.name || '').localeCompare(String(b.name || ''), 'ru');
  if (na !== 0) return na;
  return (Number(b.item_level) || 0) - (Number(a.item_level) || 0);
}

function sortedCharacters() {
  return [...state.characters].sort(compareBySortOrder);
}

// Максимальный текущий sort_order (для добавления новых персонажей в конец)
function maxSortOrder() {
  let m = 0;
  for (const ch of state.characters) {
    const v = Number(ch.sort_order);
    if (Number.isFinite(v) && v > m) m = v;
  }
  return m;
}

// ------------------------------------------------------------
// РЕНДЕР СПИСКА ПЕРСОНАЖЕЙ
// ------------------------------------------------------------
function renderCharacters(opts = {}) {
  const syncingStats = opts.syncingStats === true;
  const list = $('characters-list');
  list.innerHTML = '';
  // Существующие персонажи — в том же порядке, что и в табличке рейдов
  for (const ch of sortedCharacters()) {
    list.appendChild(buildCharCard(ch, false, syncingStats));
  }
  // Локально созданные (ещё не в БД)
  for (const ch of state.draft.inserted) {
    list.appendChild(buildCharCard(ch, true, syncingStats));
  }
  // Кнопка "+" в режиме редактирования
  const addBtn = $('add-character-btn');
  if (state.editMode) {
    addBtn.classList.remove('hidden');
  } else {
    addBtn.classList.add('hidden');
  }
  // Класс на панели
  const panel = document.querySelector('.characters-panel');
  panel.classList.toggle('edit-mode', state.editMode);
}

// ------------------------------------------------------------
// ПОСТРОЕНИЕ КАРТОЧКИ ПЕРСОНАЖА
// ------------------------------------------------------------
function buildCharCard(ch, isNew, syncingStats = false) {
  const card = document.createElement('div');
  card.className = 'char-card';
  card.dataset.charId = ch.id;
card.draggable = !state.editMode;   // при редактировании карточку не перетаскиваем (мешает правке имени)

  // НОВОЕ: drag
  card.addEventListener('dragstart', e => {
    if (state.editMode) { e.preventDefault(); return; }
    state.draggingCharacter = ch;
    e.dataTransfer.setData('text/character-id', ch.id);
    e.dataTransfer.effectAllowed = 'move';
    card.classList.add('dragging');
  });
  card.addEventListener('dragend', () => {
    state.draggingCharacter = null;
    card.classList.remove('dragging');
  });
  
  // Помечен на удаление?
  if (state.draft.deleted.has(ch.id)) {
    card.classList.add('marked-delete');
  }
  
  // Иконка
  const iconWrap = document.createElement('div');
  iconWrap.className = 'char-icon-wrap';
  
  // ПРАВКА 1: Блик для hover-эффекта
  const shine = document.createElement('span');
  shine.className = 'shine';
  iconWrap.appendChild(shine);
  
  const iconSvg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  iconSvg.setAttribute('class', 'char-icon');
  const iconId = ch.classes?.icon_id || ch.icon_id || 'berserker';
  const viewBox = getIconViewBox(iconId);
  iconSvg.setAttribute('viewBox', viewBox);
  const use = document.createElementNS('http://www.w3.org/2000/svg', 'use');
  use.setAttribute('href', '#' + iconId);
  iconSvg.appendChild(use);
  iconWrap.appendChild(iconSvg);
  
  // В режиме редактирования — клик удаления/восстановления
  if (state.editMode) {
    iconWrap.addEventListener('click', e => {
      e.stopPropagation();
      toggleDelete(ch.id);
    });
  }
  
  // Информация
  const info = document.createElement('div');
  info.className = 'char-info';

  // ИМЯ: в режиме редактирования — поле ввода (менять можно только его),
  // в обычном режиме — обычный текст. ГС/БС вручную менять нельзя:
  // они обновляются только автоматически через сайт статистики.
  let nameEl;
  if (state.editMode && !state.draft.deleted.has(ch.id)) {
    nameEl = document.createElement('input');
    nameEl.type = 'text';
    nameEl.className = 'char-name char-name-input';
    nameEl.value = ch.name || '';
    nameEl.placeholder = 'Имя персонажа';
    nameEl.maxLength = 30;
    // при набранном имени drag-перетаскивание карточки мешает выделению текста
    nameEl.addEventListener('mousedown', e => e.stopPropagation());
    nameEl.addEventListener('click', e => e.stopPropagation());
    nameEl.addEventListener('input', () => {
      const newName = nameEl.value.trim();
      if (isNew) {
        ch.name = newName;
      } else {
        state.draft.updated[ch.id] = state.draft.updated[ch.id] || {
          id: ch.id,
          name: ch.name,
        };
        state.draft.updated[ch.id].name = newName;
      }
    });
  } else {
    nameEl = document.createElement('div');
    nameEl.className = 'char-name';
    nameEl.appendChild(nickEl(ch.name, ch.item_level));
  }

  const stats = document.createElement('div');
  stats.className = 'char-stats';
  const role = ch.classes?.role || ch.role || 'DPS';

  // Пустые значения ГС/БС (null / undefined / '') показываем как пустое поле, а не 0
  const hasGs = ch.item_level !== null && ch.item_level !== undefined && String(ch.item_level).trim() !== '';
  const hasBs = ch.combat_power !== null && ch.combat_power !== undefined && String(ch.combat_power).trim() !== '';

  // GS (только для чтения)
  const gsWrap = document.createElement('span');
  if (syncingStats && !isNew) {
    // Пока воркер проверяет значения на сайте статистики — заглушка
    gsWrap.className = 'stat-syncing';
    gsWrap.textContent = '…';
    gsWrap.title = 'Обновление ГС через сайт статистики';
  } else {
    gsWrap.className = getGsClass(ch.item_level);
    gsWrap.textContent = hasGs ? ch.item_level : '';
  }

  // BS (только для чтения)
  const bsWrap = document.createElement('span');
  if (syncingStats && !isNew) {
    bsWrap.className = 'stat-syncing';
    bsWrap.textContent = '…';
    bsWrap.title = 'Обновление БС через сайт статистики';
  } else {
    bsWrap.className = role === 'SUPPORT' ? 'bs-support' : 'bs-dps';
    bsWrap.textContent = hasBs ? ch.combat_power : '';
  }

  stats.appendChild(gsWrap);
  stats.appendChild(bsWrap);
  info.appendChild(nameEl);
  info.appendChild(stats);
  
  card.appendChild(iconWrap);
  card.appendChild(info);

  // Справа — иконки рейдов: жёлтые — записан, зелёные — пройден (только показ)
  const raidsZone = document.createElement('div');
  raidsZone.className = 'char-raids';
  if (!isNew) fillCharRaids(raidsZone, ch);
  card.appendChild(raidsZone);
  return card;
}

// ------------------------------------------------------------
// ОПРЕДЕЛЕНИЕ КЛАССА GS ПО ЗНАЧЕНИЮ
// ------------------------------------------------------------
function getGsClass(gs) {
  const n = parseFloat(gs) || 0;
  if (n < 1700) return 'gs-grey';
  if (n < 1730) return 'gs-silver';
  if (n < 1750) return 'gs-gold';
  return 'gs-crystal';
}

// ------------------------------------------------------------
// VIEWBOX ДЛЯ ИКОНОК
// (берём из спрайта, но для ускорения — кэш)
// ------------------------------------------------------------
const VIEWBOX_CACHE = {};
function getIconViewBox(iconId) {
  if (VIEWBOX_CACHE[iconId]) return VIEWBOX_CACHE[iconId];
  const symbol = document.querySelector('#' + iconId);
  if (symbol) {
    const vb = symbol.getAttribute('viewBox') || '0 0 100 100';
    VIEWBOX_CACHE[iconId] = vb;
    return vb;
  }
  return '0 0 100 100';
}

// ------------------------------------------------------------
// УДАЛЕНИЕ / ВОССТАНОВЛЕНИЕ ПЕРСОНАЖА
// ------------------------------------------------------------
function toggleDelete(charId) {
  // Если это локально созданный — просто удаляем из inserted
  const isLocal = state.draft.inserted.some(c => c.id === charId);
  if (isLocal) {
    state.draft.inserted = state.draft.inserted.filter(c => c.id !== charId);
    renderCharacters();
    return;
  }
  // Иначе — переключаем в deleted
  if (state.draft.deleted.has(charId)) {
    state.draft.deleted.delete(charId);
  } else {
    state.draft.deleted.add(charId);
  }
  renderCharacters();
}

// ------------------------------------------------------------
// КНОПКА РЕДАКТИРОВАНИЯ
// ------------------------------------------------------------
$('edit-btn').addEventListener('click', () => {
  state.editMode = true;
  $('edit-btn').classList.add('hidden');
  $('cancel-btn').classList.remove('hidden');
  $('save-btn').classList.remove('hidden');
  renderCharacters();
});

// ------------------------------------------------------------
// КНОПКА ОТМЕНЫ
// ------------------------------------------------------------
$('cancel-btn').addEventListener('click', () => {
  state.editMode = false;
  resetDraft();
  $('edit-btn').classList.remove('hidden');
  $('cancel-btn').classList.add('hidden');
  $('save-btn').classList.add('hidden');
  renderCharacters();
});

// ------------------------------------------------------------
// КНОПКА СОХРАНЕНИЯ
// ------------------------------------------------------------
$('save-btn').addEventListener('click', async () => {
  // Проверка имён: пустые и дубликаты не сохраняем
  const nameErrors = [];
  for (const c of state.draft.inserted) {
    if (!c.name || !c.name.trim()) nameErrors.push('(пустое имя)');
  }
  for (const ch of state.characters) {
    if (state.draft.deleted.has(ch.id)) continue;
    const upd = state.draft.updated[ch.id];
    if (upd && 'name' in upd) {
      const newName = String(upd.name || '').trim();
      if (!newName) {
        nameErrors.push(ch.name);
        continue;
      }
      const dupeDb = state.characters.some(o =>
        o.id !== ch.id && !state.draft.deleted.has(o.id) && o.name === newName);
      const dupeNew = state.draft.inserted.some(c => c.name === newName);
      if (dupeDb || dupeNew) nameErrors.push(newName);
    }
  }
  if (nameErrors.length > 0) {
    showToast(`Имя пусто или уже занято: ${nameErrors.join(', ')}`, 'error');
    return;
  }

  const inserted = state.draft.inserted.map((c, i) => ({
    name: c.name,
    class_id: c.class_id,
    item_level: 0,   // у нового персонажа ГС и БС = 0 (обновляются автоматически)
    combat_power: 0,
    sort_order: (maxSortOrder() + 1 + i), // новые — в конец списка
  }));
  const updated = Object.values(state.draft.updated);
  const deleted = Array.from(state.draft.deleted);
  
  if (inserted.length === 0 && updated.length === 0 && deleted.length === 0) {
    // Ничего не изменилось — просто выходим
    state.editMode = false;
    resetDraft();
    $('edit-btn').classList.remove('hidden');
    $('cancel-btn').classList.add('hidden');
    $('save-btn').classList.add('hidden');
    renderCharacters();
    return;
  }
  
  const r = await saveChanges(state.member.id, { inserted, updated, deleted });
  if (r.error) {
    showToast('Ошибка сохранения', 'error');
    console.error(r.error);
    return;
  }
  
  showToast('Сохранено', 'success');
  if (inserted.length > 0) setTimeout(() => { void syncStatsViaApi(); }, 6000);
  state.editMode = false;
  resetDraft();
  $('edit-btn').classList.remove('hidden');
  $('cancel-btn').classList.add('hidden');
  $('save-btn').classList.add('hidden');
  await loadCharacters();
  renderCharacters();
  syncRaidBoardWithCharacters();
});

// ------------------------------------------------------------
// ОТКРЫТИЕ МОДАЛКИ ВЫБОРА КЛАССА
// ------------------------------------------------------------
$('add-character-btn').addEventListener('click', openClassModal);

function openClassModal() {
  state.pendingClass = null;
  $('modal-step-classes').classList.add('active');
  $('modal-step-name').classList.remove('active');
  $('modal-close').classList.remove('hidden');   // ← показать крестик
  $('new-char-name').value = '';
  $('name-error').textContent = '';
  renderClassGrid();
  $('modal-classes').classList.add('active');
}

// ------------------------------------------------------------
// ЗАКРЫТИЕ МОДАЛКИ
// ------------------------------------------------------------
$('modal-close').addEventListener('click', closeClassModal);
$('modal-classes').addEventListener('click', e => {
  if (e.target === $('modal-classes')) closeClassModal();
});

function closeClassModal() {
  $('modal-classes').classList.remove('active');
  state.pendingClass = null;
}

// ------------------------------------------------------------
// РЕНДЕР СЕТКИ КЛАССОВ
// ------------------------------------------------------------
function renderClassGrid() {
  const grid = $('class-grid');
  grid.innerHTML = '';
  // Группируем: для классов с двумя ролями (Паладин DPS/SUPPORT) — обе в списке
  for (const cls of state.classes) {
    const opt = document.createElement('div');
    opt.className = 'class-option ' + (cls.role === 'SUPPORT' ? 'support' : 'dps');
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.setAttribute('class', 'class-icon');
    svg.setAttribute('viewBox', getIconViewBox(cls.icon_id));
    const use = document.createElementNS('http://www.w3.org/2000/svg', 'use');
    use.setAttribute('href', '#' + cls.icon_id);
    svg.appendChild(use);
    
    const label = document.createElement('div');
    label.className = 'class-option-label';
    // Для классов с двумя ролями — добавляем пометку
    const hasBothRoles = state.classes.filter(c => c.name === cls.name).length > 1;
    label.textContent = hasBothRoles ? `${cls.name}` : cls.name;
    
    const roleTag = document.createElement('div');
    roleTag.className = 'class-option-role ' + (cls.role === 'SUPPORT' ? 'support' : 'dps');
    roleTag.textContent = cls.role;
    
    opt.appendChild(svg);
    opt.appendChild(label);
    if (hasBothRoles) opt.appendChild(roleTag);
    
    opt.addEventListener('click', () => selectClass(cls));
    grid.appendChild(opt);
  }
}

// ------------------------------------------------------------
// ВЫБОР КЛАССА → ПЕРЕХОД К ВВОДУ ИМЕНИ
// ------------------------------------------------------------
function selectClass(cls) {
  state.pendingClass = cls;
  $('modal-step-classes').classList.remove('active');
  $('modal-step-name').classList.add('active');
  $('modal-close').classList.add('hidden');   // ← скрыть крестик
  $('new-char-name').value = '';
  $('name-error').textContent = '';
  setTimeout(() => $('new-char-name').focus(), 100);
}

// ------------------------------------------------------------
// СОЗДАНИЕ ПЕРСОНАЖА (локально)
// ------------------------------------------------------------
function createCharacter() {
  const name = $('new-char-name').value.trim();
  if (!name) {
    shakeElement($('new-char-name'), true);
    return;
  }
  // Проверка дубликата в БД
  if (state.characters.some(c => c.name === name)) {
    showNameError('Имя уже зарегистрировано');
    return;
  }
  // Проверка дубликата в локальных
  if (state.draft.inserted.some(c => c.name === name)) {
    showNameError('Имя уже зарегистрировано');
    return;
  }
  
  state.tempIdCounter++;
  state.draft.inserted.push({
    id: 'temp_' + state.tempIdCounter,
    name: name,
    class_id: state.pendingClass.id,
    icon_id: state.pendingClass.icon_id,
    role: state.pendingClass.role,
    classes: {
      id: state.pendingClass.id,
      name: state.pendingClass.name,
      role: state.pendingClass.role,
      icon_id: state.pendingClass.icon_id,
    },
    item_level: 0,   // у нового персонажа ГС = 0 (обновляется автоматически)
    combat_power: 0, // и БС = 0 (обновляется автоматически)
  });
  
  closeClassModal();
  renderCharacters();
  showToast('Персонаж добавлен (не забудьте сохранить)', 'success');
}

function showNameError(text) {
  $('name-error').textContent = text;
  shakeElement($('new-char-name'), true);
}

$('name-send').addEventListener('click', createCharacter);
$('new-char-name').addEventListener('keydown', e => {
  if (e.key === 'Enter') {
    e.preventDefault();
    createCharacter();
  }
});

async function loadRaids(silent = false) {
  try {
    const r = await getRaidsInRange(state.teams.map(t => t.id));
    if (r.error) {
      if (!silent) showToast('Не удалось загрузить рейды', 'error');
      return false;
    }
    state.raids = r.raids || [];
    rebuildSignedChars();
    refreshCharRaidIcons();
    return true;
  } catch {
    if (!silent) showToast('Не удалось загрузить рейды', 'error');
    return false;
  }
}

// ------------------------------------------------------------
// РЕНДЕР РАСПИСАНИЯ
// ------------------------------------------------------------
// Права: лидер КП рейда или создатель рейда
function isRaidTeamLeader(raid) {
  return !!state.member && raid.teams?.leader_id === state.member.id;
}
function canEditRaid(raid) {
  return !!state.member && (isRaidTeamLeader(raid) || raid.created_by === state.member.id);
}

// ------------------------------------------------------------
// ФИЛЬТРЫ РАСПИСАНИЯ (по рейду — не по сложности — и по КП)
// Храним исключённые, чтобы новые рейды/КП по умолчанию были видны.
// ------------------------------------------------------------
const filters = { excludedRaids: new Set(), excludedTeams: new Set() };

function loadFilters() {
  try {
    const f = JSON.parse(localStorage.getItem('kp_filters') || '{}');
    filters.excludedRaids = new Set(f.raids || []);
    filters.excludedTeams = new Set(f.teams || []);
  } catch {}
}
function saveFilters() {
  try {
    localStorage.setItem('kp_filters', JSON.stringify({ raids: [...filters.excludedRaids], teams: [...filters.excludedTeams] }));
  } catch {}
}

function visibleRaids() {
  return state.raids.filter(r => !filters.excludedRaids.has(r.raid_types?.name) && !filters.excludedTeams.has(r.team_id));
}

function buildFilterPop(pop, options, excluded) {
  pop.replaceChildren();
  const row = (label, checked, onToggle) => {
    const l = document.createElement('label');
    l.className = 'filter-opt';
    const cb = document.createElement('input');
    cb.type = 'checkbox';
    cb.checked = checked;
    cb.addEventListener('change', () => onToggle(cb.checked));
    const t = document.createElement('span');
    t.textContent = label;
    l.append(cb, t);
    return l;
  };
  const changed = () => { saveFilters(); renderSchedule(); };
  pop.appendChild(row('Все', options.every(o => !excluded.has(o.key)), on => {
    if (on) excluded.clear(); else options.forEach(o => excluded.add(o.key));
    changed();
  }));
  for (const o of options) {
    pop.appendChild(row(o.label, !excluded.has(o.key), on => {
      if (on) excluded.delete(o.key); else excluded.add(o.key);
      changed();
    }));
  }
}

function updateScheduleToolbar() {
  const vis = visibleRaids();
  const ledTeams = state.teams.filter(t => state.member && t.leader_id === state.member.id);
  const resetBtn = $('reset-done-btn');
  resetBtn.classList.toggle('hidden', ledTeams.length === 0);
  resetBtn.disabled = !state.raids.some(r => r.status === 'done' && ledTeams.some(t => t.id === r.team_id));
  const allOpen = vis.length > 0 && vis.every(r => !collapsedRaids.has(String(r.id)));
  const exp = $('expand-all-btn');
  exp.textContent = allOpen ? 'Свернуть все' : 'Развернуть все';
  exp.disabled = vis.length === 0;

  const raidOpts = boardRaids().map(g => ({ key: g.name, label: g.name }));
  const raidSel = raidOpts.filter(o => !filters.excludedRaids.has(o.key)).length;
  $('filter-raids-btn').textContent = 'Рейды: ' + (raidSel === raidOpts.length ? 'все' : raidSel + '/' + raidOpts.length) + ' ▾';
  buildFilterPop($('filter-raids-pop'), raidOpts, filters.excludedRaids);

  const teamOpts = state.teams.map(t => ({ key: t.id, label: t.name }));
  const teamSel = teamOpts.filter(o => !filters.excludedTeams.has(o.key)).length;
  $('filter-teams-wrap').classList.toggle('hidden', teamOpts.length < 2);
  $('filter-teams-btn').textContent = 'КП: ' + (teamSel === teamOpts.length ? 'все' : teamSel + '/' + teamOpts.length) + ' ▾';
  buildFilterPop($('filter-teams-pop'), teamOpts, filters.excludedTeams);

  $('add-raid-btn').disabled = state.teams.length === 0;
}

$('reset-done-btn').addEventListener('click', async () => {
  const led = state.teams.filter(t => t.leader_id === state.member?.id);
  if (!led.length) return;
  if (!confirm('Снять отметки о прохождении со всех рейдов' + (led.length > 1 ? ' ваших КП' : ' «' + led[0].name + '»') + '?')) return;
  const r = await resetRaidsDone(led.map(t => t.id));
  if (r.error) { showToast('Не удалось снять отметки', 'error'); return; }
  showToast('Отметки о прохождении сняты', 'success');
  await loadRaids(true);
  renderSchedule();
});

$('expand-all-btn').addEventListener('click', () => {
  const vis = visibleRaids();
  const allOpen = vis.length > 0 && vis.every(r => !collapsedRaids.has(String(r.id)));
  for (const r of vis) { if (allOpen) collapsedRaids.add(String(r.id)); else collapsedRaids.delete(String(r.id)); }
  renderSchedule();
});
for (const [btn, pop] of [['filter-raids-btn', 'filter-raids-pop'], ['filter-teams-btn', 'filter-teams-pop']]) {
  $(btn).addEventListener('click', e => {
    e.stopPropagation();
    const other = pop === 'filter-raids-pop' ? 'filter-teams-pop' : 'filter-raids-pop';
    $(other).classList.add('hidden');
    $(pop).classList.toggle('hidden');
  });
}
document.addEventListener('click', e => {
  if (e.target.closest?.('.filter-wrap')) return;
  $('filter-raids-pop').classList.add('hidden');
  $('filter-teams-pop').classList.add('hidden');
});

// ------------------------------------------------------------
// КОМАНДЫ УЧАСТНИКА
// ------------------------------------------------------------
async function loadMyTeams() {
  const r = await getMyTeams(state.member.id);
  if (r.error) { showToast('Не удалось загрузить команды', 'error'); return false; }
  state.teams = r.teams;
  return true;
}

// Состав команд изменился (вступили/вышли/создали/распустили/изгнали)
async function onTeamsChanged() {
  await loadMyTeams();
  await loadRaids(true);
  renderSchedule();
  renderProfile();
  refreshRaidBoard();
}

// ------------------------------------------------------------
// РЕНДЕР РАСПИСАНИЯ
// ------------------------------------------------------------
function renderSchedule() {
  const root = $('schedule-timeline');
  if (!root) return;
  const days = [
    {v:3,n:'Среда'}, {v:4,n:'Четверг'}, {v:5,n:'Пятница'},
    {v:6,n:'Суббота'}, {v:7,n:'Воскресенье'},
    {v:1,n:'Понедельник'}, {v:2,n:'Вторник'}
  ];
  const vis = visibleRaids();
  const used = days.map(d => ({
    ...d,
    raids: vis.filter(r => Number(r.weekday) === d.v)
      // сначала по времени, при равном времени — кто создан раньше
      .sort((a,b) => (a.start_time || '').localeCompare(b.start_time || '')
        || String(a.created_at || '').localeCompare(String(b.created_at || '')))
  })).filter(d => d.raids.length);

  root.innerHTML = '';
  if (!state.teams.length) {
    root.innerHTML = '<div class="schedule-empty">Вы не состоите ни в одной команде. Откройте «Профиль», чтобы вступить в команду или создать свою.</div>';
  } else if (!state.raids.length) {
    root.innerHTML = '<div class="schedule-empty">Расписание пока пустое.</div>';
  } else if (!used.length) {
    root.innerHTML = '<div class="schedule-empty">Нет рейдов по выбранным фильтрам.</div>';
  }
  for (const d of used) {
    const col = document.createElement('section');
    col.className = 'weekday-column';
    const h = document.createElement('h3');
    h.className = 'weekday-title';
    h.textContent = d.n;
    col.appendChild(h);
    const body = document.createElement('div');
    body.className = 'weekday-cards';
    col.appendChild(body);
    // сюда можно бросить рейд (перетаскивают создатель рейда и лидер КП)
    col.dataset.weekday = d.v;
    col.addEventListener('dragover', e => {
      const dr = state.draggingRaid;
      if (!dr || Number(dr.weekday) === d.v) return;
      e.preventDefault();
      col.classList.add('drop-target');
    });
    col.addEventListener('dragleave', e => {
      if (!col.contains(e.relatedTarget)) col.classList.remove('drop-target');
    });
    col.addEventListener('drop', async e => {
      const dr = state.draggingRaid;
      col.classList.remove('drop-target');
      if (!dr || Number(dr.weekday) === d.v) return;
      e.preventDefault();
      state.draggingRaid = null;
      const r = await updateRaid(dr.id, { weekday: d.v });
      if (r.error) {
        showToast(r.error.code === 'P0001' && r.error.message ? r.error.message : 'Не удалось перенести рейд', 'error');
        return;
      }
      showToast('Рейд перенесён: ' + d.n, 'success');
      await loadRaids(true);
      renderSchedule();
      refreshRaidBoard();
    });
    for (const raid of d.raids) {
      const card = buildRaidCard(raid);
      const t = document.createElement('div');
      t.className = 'weekday-time';
      t.textContent = (raid.start_time || '20:00').slice(0,5) + ' МСК';
      if (canEditRaid(raid)) {
        t.classList.add('weekday-time-editable');
        t.title = 'Нажмите, чтобы изменить время';
        t.tabIndex = 0;
        t.setAttribute('role', 'button');
        t.addEventListener('click', e => { e.stopPropagation(); openRaidModal(raid); });
        t.addEventListener('keydown', e => {
          if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); openRaidModal(raid); }
        });
      }
      card.insertBefore(t, card.firstChild);
      body.appendChild(card);
    }
    root.appendChild(col);
  }
  updateScheduleToolbar();
}

function formatDayLabel(date) {
  const days = ['Вс', 'Пн', 'Вт', 'Ср', 'Чт', 'Пт', 'Сб'];
  const months = ['янв', 'фев', 'мар', 'апр', 'мая', 'июн', 'июл', 'авг', 'сен', 'окт', 'ноя', 'дек'];
  return `${days[date.getDay()]}, ${date.getDate()} ${months[date.getMonth()]}`;
}

// Развёрнутые рейды (по умолчанию все свёрнуты); хранится между перерисовками
// По умолчанию все рейды развёрнуты; здесь только те, что пользователь свернул
const collapsedRaids = new Set();

// маленькая корона (лидер рейда)
function crownIcon() {
  const NS = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(NS, 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('class', 'crown-icon');
  const t = document.createElementNS(NS, 'title');
  t.textContent = 'Лидер рейда';
  const path = document.createElementNS(NS, 'path');
  path.setAttribute('d', 'M3 8l4.5 4L12 5l4.5 7L21 8l-2 11H5L3 8z');
  path.setAttribute('fill', 'currentColor');
  svg.append(t, path);
  return svg;
}

function buildRaidCard(raid) {
  const card = document.createElement('div');
  card.className = 'raid-card';
  card.dataset.raidId = raid.id;
  const expanded = !collapsedRaids.has(String(raid.id));
  card.classList.toggle('collapsed', !expanded);

  // Перетаскивание рейда на другой день: брать можно за любое место, кроме списка игроков и кнопок
  if (canEditRaid(raid)) {
    card.classList.add('raid-movable');
    card.addEventListener('mousedown', e => {
      card.draggable = !e.target.closest('.raid-card-signups, button, input, select, a');
    });
    card.addEventListener('mouseup', () => { card.draggable = false; });
    card.addEventListener('dragstart', e => {
      if (!card.draggable || e.target !== card) return;
      state.draggingRaid = raid;
      e.dataTransfer.setData('text/raid-id', String(raid.id));
      e.dataTransfer.effectAllowed = 'move';
      card.classList.add('dragging');
    });
    card.addEventListener('dragend', () => {
      state.draggingRaid = null;
      card.draggable = false;
      card.classList.remove('dragging');
      document.querySelectorAll('.weekday-column.drop-target').forEach(c => c.classList.remove('drop-target'));
    });
  }

  // Стрелка сворачивания: ▼ — рейд развёрнут, ▲ — свёрнут (видны только мои персонажи)
  const toggle = document.createElement('button');
  toggle.type = 'button';
  toggle.className = 'raid-card-toggle';
  toggle.title = expanded ? 'Свернуть' : 'Развернуть';
  toggle.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="' + (expanded ? 'M5 9l7 7 7-7' : 'M5 15l7-7 7 7') + '" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"/></svg>';
  toggle.addEventListener('click', e => {
    e.stopPropagation();
    const id = String(raid.id);
    if (collapsedRaids.has(id)) collapsedRaids.delete(id); else collapsedRaids.add(id);
    renderSchedule();
  });
  card.appendChild(toggle);

  const rt = raid.raid_types;
  const signupsNow = raid.signups || [];
  const signed = signupsNow.length;
  const max = raid.max_players;
  const isFull = signed >= max;

  // Шапка: название + сложность + счётчик
  const header = document.createElement('div');
  header.className = 'raid-card-header';

  const title = document.createElement('div');
  title.className = 'raid-card-title';
  title.textContent = rt.name;
  header.appendChild(title);

  const mode = document.createElement('span');
  mode.className = 'raid-card-mode raid-mode-' + rt.mode.toLowerCase();
  mode.textContent = rt.mode;
  const isDone = raid.status === 'done';
  card.classList.toggle('raid-done', isDone);
  if (isDone) mode.title = 'Рейд пройден';
  if (canEditRaid(raid)) {
    // клик по сложности — отметить рейд пройденным / снять отметку (лидер КП или создатель)
    mode.classList.add('raid-mode-toggle');
    mode.title = isDone ? 'Пройден. Нажмите, чтобы снять отметку' : 'Нажмите, чтобы отметить рейд пройденным';
    mode.tabIndex = 0;
    mode.setAttribute('role', 'button');
    const toggle = async e => {
      e.stopPropagation();
      const next = isDone ? 'open' : 'done';
      const r = await setRaidStatus(raid.id, next);
      if (r.error) { showToast('Не удалось изменить отметку', 'error'); return; }
      raid.status = next;
      await loadRaids(true);
      renderSchedule();
    };
    mode.addEventListener('click', toggle);
    mode.addEventListener('keydown', e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); toggle(e); } });
  }
  header.appendChild(mode);

  const counter = document.createElement('div');
  counter.className = 'raid-card-counter' + (isFull ? ' full' : '');
  counter.textContent = `${signed}/${max}`;
  header.appendChild(counter);

  // Кнопка удаления (если можно)
  if (canDeleteRaid(raid)) {
    const del = document.createElement('button');
    del.className = 'raid-card-delete';
    del.title = 'Удалить рейд';
    del.innerHTML = '✕';
    del.addEventListener('click', async e => {
      e.stopPropagation();
      if (!confirm(`Удалить рейд «${rt.name} ${rt.mode}»?`)) return;
      const r = await deleteRaid(raid.id);
      if (r.error) {
        showToast('Не удалось удалить рейд', 'error');
        return;
      }
      showToast('Рейд удалён', 'success');
      await loadRaids();
      renderSchedule();
    });
    header.appendChild(del);
  }

  card.appendChild(header);

  // Мета: название КП (если команд несколько) и требуемый БС
  const meta = document.createElement('div');
  meta.className = 'raid-card-meta';
  if (state.teams.length > 1 && raid.teams?.name) {
    const chip = document.createElement('span');
    chip.className = 'raid-chip raid-chip-team';
    chip.textContent = raid.teams.name;
    meta.appendChild(chip);
  }
  const creatorSigned = raid.created_by && signupsNow.some(x => x.member_id === raid.created_by);
  if (raid.created_by && raid.creator_nickname && !creatorSigned) {
    const lead = document.createElement('button');
    lead.type = 'button';
    lead.className = 'raid-chip raid-chip-leader';
    lead.title = 'Лидер рейда — открыть профиль';
    lead.append(crownIcon(), document.createTextNode(raid.creator_nickname));
    lead.addEventListener('click', e => { e.stopPropagation(); openMemberProfile(raid.created_by); });
    meta.appendChild(lead);
  }
  const minCp = Number(raid.min_combat_power || 0);
  if (minCp > 0) {
    const chip = document.createElement('span');
    chip.className = 'raid-chip raid-chip-bs';
    chip.textContent = 'БС от ' + minCp.toLocaleString('ru-RU');
    chip.title = 'Минимальный БС для записи';
    meta.appendChild(chip);
  }
  if (meta.childNodes.length) card.appendChild(meta);

  // Список записавшихся
  const list = document.createElement('div');
  list.className = 'raid-card-signups';

  // Лидер рейда (создатель), если записан, идёт первым в списке
  const orderedSignups = [...signupsNow].sort((a, b) =>
    (b.member_id === raid.created_by) - (a.member_id === raid.created_by));
  for (const s of orderedSignups) {
    // Свёрнутый рейд: оставляем только своих персонажей
    if (!expanded && !(state.member && s.member_id === state.member.id)) continue;
    const row = document.createElement('div');
    row.className = 'raid-signup-row';
    if (state.member && s.member_id === state.member.id) row.classList.add('mine');

    const iconSvg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    iconSvg.setAttribute('class', 'raid-signup-icon');
    const iconId = s.characters?.classes?.icon_id || 'berserker';
    iconSvg.setAttribute('viewBox', getIconViewBox(iconId));
    const use = document.createElementNS('http://www.w3.org/2000/svg', 'use');
    use.setAttribute('href', '#' + iconId);
    iconSvg.appendChild(use);
    row.appendChild(iconSvg);

    const name = document.createElement('span');
    name.className = 'raid-signup-name';
    if (raid.created_by && s.member_id === raid.created_by) {
      const crown = crownIcon();
      crown.classList.add('raid-leader-crown');
      crown.querySelector('title').textContent = 'Лидер рейда';
      name.append(crown);
    }
    name.append(nickEl(s.characters?.name || '???', s.characters?.item_level));
    row.appendChild(name);

    // клик по игроку — краткий профиль (ник, Discord, персонажи, записи и пройденные рейды)
    row.classList.add('clickable');
    row.title = 'Открыть профиль игрока';
    row.addEventListener('click', () => openMemberProfile(s.member_id));

    const ilvl = document.createElement('span');
    // В расписании показываем БС — окрашиваем его по цвету БС (как в «Мои персонажи»), а не по ГС
    const role = s.characters?.classes?.role || s.characters?.role || 'DPS';
    ilvl.className = 'raid-signup-ilvl ' + (role === 'SUPPORT' ? 'bs-support' : 'bs-dps');
    const cp = s.characters?.combat_power;
    ilvl.textContent = (cp === null || cp === undefined) ? '' : cp; ilvl.title = 'Боевая сила';
    row.appendChild(ilvl);

    // Кнопка удаления записи (свои или админ)
    if (state.member && (s.member_id === state.member.id || canEditRaid(raid))) {
      const del = document.createElement('button');
      del.className = 'raid-signup-delete';
      del.title = 'Убрать с рейда';
      del.innerHTML = '✕';
      del.addEventListener('click', async e => {
        e.stopPropagation();
        const r = await unsign(s.id);
        if (r.error) {
          showToast('Не удалось убрать', 'error');
          return;
        }
        showToast('Убран с рейда', 'success');
        await loadRaids();
        renderSchedule();
        refreshRaidBoard();
      });
      row.appendChild(del);
    }

    list.appendChild(row);
  }

  card.appendChild(list);

  // Удалять рейд (и снимать любых записавшихся) может лидер КП или создатель рейда
  function canDeleteRaid(raid) {
    return canEditRaid(raid);
  }

  // Drop-зона
  card.addEventListener('dragover', e => {
    if (state.draggingRaid) return;     // рейд бросают на колонку дня — событие всплывёт к ней
    e.preventDefault();
    if (card.classList.contains('drag-over')) return;
    card.classList.add('drag-over');
  });

  card.addEventListener('dragleave', () => {
    card.classList.remove('drag-over');
  });

  card.addEventListener('drop', async e => {
    e.preventDefault();
    if (!state.member) return;
    card.classList.remove('drag-over');

    const charId = e.dataTransfer.getData('text/character-id');
    if (!charId) return;
    const character = state.characters.find(c => c.id === charId);
    if (!character) return;

    // Проверки
    const err = validateSignup(raid, character);
    if (err) {
      showToast(err, 'error');
      return;
    }

    const r = await signup({
      raid_id: raid.id,
      character_id: character.id,
    });

    if (r.error) {
      showToast(r.error.code === 'P0001' && r.error.message ? r.error.message : 'Ошибка записи', 'error');
      console.error(r.error);
      return;
    }

    showToast('Записан на рейд', 'success');
    await loadRaids();
    renderSchedule();
    refreshRaidBoard();
  });

  return card;
}

// Минимальный перерыв между рейдами одного игрока в один день
const MIN_RAID_GAP_MIN = 30;
const toMinutes = t => { const [h, m] = String(t || '0:0').split(':'); return Number(h) * 60 + Number(m); };
function findTimeClash(raid) {
  if (!state.member || !raid.start_time) return null;
  return state.raids.find(r =>
    r.id !== raid.id &&
    Number(r.weekday) === Number(raid.weekday) &&
    r.start_time &&
    Math.abs(toMinutes(r.start_time) - toMinutes(raid.start_time)) < MIN_RAID_GAP_MIN &&
    (r.signups || []).some(s => s.member_id === state.member.id)
  ) || null;
}

// Валидация записи
function validateSignup(raid, character) {
  const rt = raid.raid_types;
  const signupsNow = raid.signups || [];
  const signed = signupsNow.length;

  // ГС
  if (parseFloat(character.item_level) < parseFloat(rt.required_ilvl)) {
    return `Нужен ГС ${rt.required_ilvl}, у ${character.name} — ${character.item_level}`;
  }

  // Минимальный БС, заданный создателем рейда
  const minCp = Number(raid.min_combat_power || 0);
  if (minCp > 0 && Number(character.combat_power || 0) < minCp) {
    return `Лидер установил требуемый БС: ${minCp.toLocaleString('ru-RU')}`;
  }

  // Полнота
  if (signed >= raid.max_players) {
    return 'Рейд заполнен';
  }

  // Состав по ролям: на 8 — 2 саппорта и 6 ДД, на 4 — 1 саппорт и 3 ДД
  const maxSup = Math.floor(raid.max_players / 4);
  const maxDps = raid.max_players - maxSup;
  const roleOf = x => (x?.classes?.role || x?.role || 'DPS') === 'SUPPORT' ? 'SUPPORT' : 'DPS';
  const isSup = roleOf(character) === 'SUPPORT';
  const supCount = signupsNow.filter(x => roleOf(x.characters) === 'SUPPORT').length;
  const dpsCount = signupsNow.length - supCount;
  if (isSup && supCount >= maxSup) return `На рейде уже ${supCount}/${maxSup} саппортов`;
  if (!isSup && dpsCount >= maxDps) return `На рейде уже ${dpsCount}/${maxDps} ДД`;

  // Один игрок не может быть на двух рейдах в один день с разницей меньше 30 минут
  const clash = findTimeClash(raid);
  if (clash) {
    return `Пересечение по времени: вы уже записаны на «${clash.raid_types?.name}» в ${String(clash.start_time || '').slice(0, 5)}. Между рейдами в один день должно быть не менее ${MIN_RAID_GAP_MIN} минут`;
  }

  // Тот же игрок уже на этом рейде (через любого персонажа)
  const sameMember = (raid.signups || []).some(s => s.member_id === state.member.id);
  if (sameMember) {
    return 'Ты уже записан на этот рейд другим персонажем';
  }

  // Тот же персонаж уже на рейде с таким же name в текущей неделе
  const sameCharOnSameBoss = state.raids.some(r => {
    if (r.raid_types.name !== rt.name) return false;
    return (r.signups || []).some(s => s.character_id === character.id);
  });
  if (sameCharOnSameBoss) {
    return `${character.name} уже записан на ${rt.name}`;
  }

  return null;
}


$('add-raid-btn').addEventListener('click', () => openRaidModal());
$('modal-raid-close')?.addEventListener('click', closeRaidModal);

function closeRaidModal() {
  $('modal-raid').classList.remove('active');
  $('raid-step-1').classList.add('active');
  $('raid-step-2').classList.remove('active');
  $('raid-step-3').classList.remove('active');
  state.pendingRaidType = null;
  state.editingRaidId = null;
}

function setRaidAdvanced(open) {
  $('raid-adv').classList.toggle('hidden', !open);
  $('raid-adv-toggle').setAttribute('aria-expanded', String(open));
  $('raid-adv-toggle').classList.toggle('open', open);
}
$('raid-adv-toggle').addEventListener('click', () => setRaidAdvanced($('raid-adv').classList.contains('hidden')));

// При редактировании «день недели» прячем в доп. настройки (вместе с мин. БС), при создании он на виду
function placeDayBlock(inAdv) {
  const block = $('raid-day-block');
  if (!block) return;
  if (inAdv) $('raid-adv-day-slot').appendChild(block);
  else $('raid-time-row').before(block);
}

function prepareRaidExtras(raid) {
  // КП выбираем только при создании и только если команд несколько
  const sel = $('raid-team-select');
  sel.replaceChildren();
  for (const t of state.teams) {
    const o = document.createElement('option');
    o.value = t.id;
    o.textContent = t.name;
    sel.appendChild(o);
  }
  if (state.lastRaidTeam && state.teams.some(t => t.id === state.lastRaidTeam)) sel.value = state.lastRaidTeam;
  $('raid-team-row').classList.toggle('hidden', !!raid);   // КП выбирается только при создании, всегда видна
  sel.disabled = state.teams.length < 2;
  // Минимальный БС: по умолчанию пусто (0)
  const cp = Number(raid?.min_combat_power || 0);
  $('raid-min-cp').value = cp > 0 ? String(cp) : '';
  placeDayBlock(!!raid);
  setRaidAdvanced(false);
}

function openRaidModal(raid = null) {
  if (!raid && state.teams.length === 0) {
    showToast('Сначала вступите в команду или создайте свою (вкладка «Профиль»)', 'error');
    return;
  }
  state.editingRaidId = raid?.id || null;
  state.selectedRaidWeekday = Number(raid?.weekday || 3);
  $('modal-raid').classList.add('active');
  $('raid-create-btn').textContent = raid ? 'Сохранить изменения' : 'Создать рейд';
  prepareRaidExtras(raid);
  if (raid) {
    // Редактирование: тип и сложность рейда не меняются — только день, время и мин. БС
    const rt = raid.raid_types || state.raidTypes.find(x => x.id === raid.raid_type_id);
    state.pendingRaidType = rt;
    $('raid-step-1').classList.remove('active');
    $('raid-step-2').classList.remove('active');
    $('raid-step-3').classList.add('active');
    $('raid-mode-title').textContent = `${rt.name} — ${rt.mode}`;
    $('raid-required-ilvl').textContent = rt.required_ilvl;
    if ($('raid-time-input')) $('raid-time-input').value = (raid.start_time || '20:00').slice(0, 5);
    renderWeekdayPicker();
    return;
  }
  if ($('raid-time-input')) $('raid-time-input').value = '20:00';
  $('raid-step-1').classList.add('active');
  $('raid-step-2').classList.remove('active');
  $('raid-step-3').classList.remove('active');
  renderRaidTypeGrid();
}

function renderRaidTypeGrid() {
  const grid = $('raid-type-grid');
  grid.innerHTML = '';
  const names = [...new Set(state.raidTypes.map(rt => rt.name))];
  for (const name of names) {
    const opt = document.createElement('div');
    opt.className = 'raid-type-option';
    opt.textContent = name;
    opt.addEventListener('click', () => selectRaidType(name));
    grid.appendChild(opt);
  }
}

function selectRaidType(name) {
  state.pendingRaidTypeName = name;
  $('raid-step-1').classList.remove('active');
  $('raid-step-2').classList.add('active');
  const grid = $('raid-mode-grid');
  grid.innerHTML = '';
  for (const rt of state.raidTypes.filter(x => x.name === name)) {
    const opt = document.createElement('div');
    opt.className = 'raid-mode-option raid-mode-' + rt.mode.toLowerCase();
    opt.textContent = rt.mode;
    opt.addEventListener('click', () => selectRaidMode(rt));
    grid.appendChild(opt);
  }
}

function renderWeekdayPicker() {
  const root = $('raid-weekday-picker');
  if (!root) return;
  root.innerHTML = '';
  const days = [
    { value: 3, label: 'Ср' }, { value: 4, label: 'Чт' },
    { value: 5, label: 'Пт' }, { value: 6, label: 'Сб' },
    { value: 7, label: 'Вс' }, { value: 1, label: 'Пн' },
    { value: 2, label: 'Вт' },
  ];
  for (const day of days) {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'weekday-choice' + (state.selectedRaidWeekday === day.value ? ' active' : '');
    button.textContent = day.label;
    button.setAttribute('aria-pressed', String(state.selectedRaidWeekday === day.value));
    button.addEventListener('click', () => {
      state.selectedRaidWeekday = day.value;
      renderWeekdayPicker();
    });
    root.appendChild(button);
  }
}

function selectRaidMode(rt) {
  state.pendingRaidType = rt;
  $('raid-step-2').classList.remove('active');
  $('raid-step-3').classList.add('active');
  $('raid-mode-title').textContent = `${rt.name} — ${rt.mode}`;
  $('raid-required-ilvl').textContent = rt.required_ilvl;
  renderWeekdayPicker();
}

$('raid-create-btn').addEventListener('click', async () => {
  if (!state.pendingRaidType || !state.selectedRaidWeekday) {
    showToast('Выбери рейд и день', 'error');
    return;
  }
  if (state.editingRaidId) {
    const r = await updateRaid(state.editingRaidId, {
      weekday: state.selectedRaidWeekday,
      start_time: $('raid-time-input').value || '20:00',
      min_combat_power: parseInt($('raid-min-cp').value, 10) || 0,
    });
    if (r.error) {
      showToast(r.error.code === 'P0001' && r.error.message ? r.error.message : 'Не удалось изменить рейд', 'error');
      console.error(r.error);
      return;
    }
    closeRaidModal();
    showToast('Рейд изменён', 'success');
  } else {
    const teamId = $('raid-team-select').value || state.teams[0]?.id;
    if (!teamId) { showToast('Сначала вступите в команду', 'error'); return; }
    state.lastRaidTeam = teamId;
    const r = await createRaid({
      raid_type_id: state.pendingRaidType.id,
      weekday: state.selectedRaidWeekday,
      start_time: $('raid-time-input').value || '20:00',
      team_id: teamId,
      min_combat_power: parseInt($('raid-min-cp').value, 10) || 0,
    });
    if (r.error) {
      showToast(r.error.code === 'P0001' && r.error.message ? r.error.message : 'Не удалось создать рейд', 'error');
      console.error(r.error);
      return;
    }
    closeRaidModal();
    showToast('Слот добавлен', 'success');
  }
  await loadRaids();
  renderSchedule();
  refreshRaidBoard();
});

// Колонки таблички строятся из raid_types: один рейд = уникальный icon_id
// (латиница, например armog / kazeross). Мин. ГС для отметки — минимальный
// required_ilvl среди всех сложностей этого рейда.
function boardRaids() {
  const groups = new Map();
  for (const rt of state.raidTypes) {
    const key = rt.icon_id || rt.name;
    let g = groups.get(key);
    if (!g) { g = { key, icon: rt.icon_id || null, name: rt.name, minIlvl: Infinity, order: Number(rt.id) || 0 }; groups.set(key, g); }
    g.minIlvl = Math.min(g.minIlvl, Number(rt.required_ilvl) || Infinity);
    g.order = Math.min(g.order, Number(rt.id) || g.order);
  }
  return [...groups.values()].sort((a, b) => a.minIlvl - b.minIlvl || a.order - b.order);
}
const boardKeys = () => boardRaids().map(g => g.key);
const allDone = ch => { const k = boardKeys(); return k.length > 0 && k.every(x => doneMarks.get(ch.id + '|' + x) === true); };
function setupTabs() {
  const nav = $('dragons-tabs');
  if (!nav) return;
  nav.querySelectorAll('[data-tab]').forEach(btn => btn.addEventListener('click', () => {
    const tab = btn.dataset.tab;
    nav.querySelectorAll('[data-tab]').forEach(x => x.classList.toggle('active', x === btn));
    $('schedule-view').classList.toggle('hidden', tab !== 'schedule');
    $('raids-view').classList.toggle('hidden', tab !== 'raids');
    $('profile-view').classList.toggle('hidden', tab !== 'profile');
    if (tab === 'raids' && (!raidBoardLoaded || raidBoardDirty)) loadRaidBoard();
    if (tab === 'profile') renderProfile();
  }));
}
// ------------------------------------------------------------
// ТАБЛИЧКА РЕЙДОВ
// Таблица строится один раз, дальше только точечно обновляется.
// Полная перезагрузка (loadRaidBoard) вызывается лишь при реальной
// смене данных или когда вкладка скрыта и её всё равно никто не видит.
// ------------------------------------------------------------
let raidBoardLoaded = false;   // таблица сейчас отрисована
let raidBoardDirty  = false;   // данные устарели — перерисовать при открытии вкладки

function isRaidBoardVisible() {
  const view = $('raids-view');
  return !!view && !view.classList.contains('hidden');
}

// Аккуратная перерисовка: если вкладка видна — рисуем, иначе помечаем грязной
function refreshRaidBoard() {
  if (isRaidBoardVisible()) loadRaidBoard();
  else { raidBoardLoaded = false; raidBoardDirty = true; }
}

// Синхронизация таблички с изменениями персонажей (ГС/БС/имя/состав)
let boardSyncTimer = null;
function syncRaidBoardWithCharacters() {
  // Табличка ещё не отрисована (вкладка рейдов была закрыта) — просто помечаем
  // её грязной: при открытии вкладки она загрузится уже в актуальном порядке.
  // Никаких рекурсивных вызовов loadRaidBoard() отсюда — иначе перерисовка
  // списка и таблички зацикливали друг друга и список «не обновлялся».
  if (!raidBoardLoaded) { raidBoardDirty = true; return; }
  clearTimeout(boardSyncTimer);
  boardSyncTimer = setTimeout(() => {
    const body = $('raid-board-body');
    if (!body || !isRaidBoardVisible()) { raidBoardLoaded = false; raidBoardDirty = true; return; }
    // Состав строк изменился (добавили/удалили персонажа) — нужна полная перерисовка
    const rowIds = [...body.querySelectorAll('tr[data-id]')].map(x => x.dataset.id);
    const charIds = sortedCharacters().map(c => String(c.id));
    if (rowIds.length !== charIds.length || charIds.some(id => !rowIds.includes(id))) {
      loadRaidBoard();
      return;
    }
    // Порядок в табличке разошёлся с sort_order (например, меняли списком) — перестроить строки
    if (rowIds.some((id, i) => id !== charIds[i])) {
      for (const id of charIds) body.appendChild(body.querySelector('tr[data-id="' + id + '"]'));
    }
    // Иначе обновляем ячейки на месте — без перезагрузки и дёрганья
    for (const ch of state.characters) {
      const tr = body.querySelector('tr[data-id="' + ch.id + '"]');
      if (!tr) continue;
      const nameEl = tr.querySelector('.board-character');
      if (nameEl && (nameEl.textContent !== ch.name || nameEl.firstChild?.className !== nickEl(ch.name, ch.item_level).className)) nameEl.replaceChildren(nickEl(ch.name, ch.item_level));
      const cells = [...tr.querySelectorAll('td.progress-cell')];
      boardRaids().forEach((g, i) => {
        const btn = cells[i]?.querySelector('.progress-toggle');
        if (!btn || btn.matches(':hover,:active')) return; // не мешаем клику
        updateProgressButton(btn, ch, g);
      });
      tr.classList.toggle('all-done', allDone(ch));
    }
  }, 250);
}

// Состояние кнопок отметок для персонажа по конкретному рейду
function progressBtnState(ch, g) {
  const doneNow = doneMarks.get(ch.id + '|' + g.key) === true;
  const isSigned = signedChars.has(ch.id + '|' + g.key);
  const can = Number(ch.item_level || 0) >= g.minIlvl;
  return {
    can, doneNow,
    cls: 'progress-toggle ' + (!can ? 'blocked' : doneNow ? 'done' : isSigned ? 'signed' : 'empty'),
    title: g.name + ' — ' + (!can ? 'недостаточный ГС (нужно ' + g.minIlvl + ')' : doneNow ? 'пройден, нажмите чтобы снять отметку' : isSigned ? 'записан, нажмите чтобы отметить пройденным' : 'доступен, нажмите чтобы отметить пройденным'),
  };
}

// Иконка рейда: особая из спрайта (raid-<icon_id>) или обычный чекбокс
function makeRaidIcon(g, cls = 'raid-icon') {
  const has = g.icon && document.getElementById('raid-' + g.icon);
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('class', cls);
  svg.setAttribute('aria-hidden', 'true');
  const use = document.createElementNS('http://www.w3.org/2000/svg', 'use');
  use.setAttribute('href', '#raid-' + (has ? g.icon : 'generic'));
  svg.appendChild(use);
  return svg;
}

function updateProgressButton(btn, ch, g) {
  const st = progressBtnState(ch, g);
  btn.className = st.cls;
  btn.title = st.title;
  btn.disabled = !st.can;
  if (!btn.firstChild) btn.appendChild(makeRaidIcon(g));
}

// Иконки рейдов в карточке «Мои персонажи»: записан (жёлтый) / пройден (зелёный)
function fillCharRaids(el, ch) {
  el.textContent = '';
  for (const g of boardRaids()) {
    const done = doneMarks.get(ch.id + '|' + g.key) === true;
    const signed = signedChars.has(ch.id + '|' + g.key);
    if (!done && !signed) continue;
    const item = document.createElement('span');
    item.className = 'char-raid ' + (done ? 'done' : 'signed');
    item.title = g.name + (done ? ' — пройден' : ' — записан');
    item.appendChild(makeRaidIcon(g, 'char-raid-icon'));
    el.appendChild(item);
  }
}

function refreshCharRaidIcons() {
  document.querySelectorAll('#characters-list .char-card').forEach(card => {
    const ch = state.characters.find(c => String(c.id) === card.dataset.charId);
    const zone = card.querySelector('.char-raids');
    if (ch && zone) fillCharRaids(zone, ch);
  });
}

function rebuildSignedChars() {
  signedChars.clear();
  if (!state.member) return;
  for (const r of state.raids) for (const s of r.signups || []) {
    if (s.member_id === state.member.id) signedChars.add(s.character_id + '|' + (r.raid_types?.icon_id || r.raid_types?.name));
  }
}

// Загрузка отметок «пройден» из БД. raid_key в БД хранится по названию рейда.
async function loadProgressMarks() {
  const ids = state.characters.map(c => c.id).filter(id => !String(id).startsWith('temp_'));
  let progress = [];
  if (ids.length) {
    const q = await getProgress();
    if (q.error) return { error: q.error };
    progress = q.progress || [];
  }
  doneMarks.clear();
  const keyByName = new Map(boardRaids().map(g => [g.name, g.key]));
  for (const p of progress) doneMarks.set(p.character_id + '|' + (keyByName.get(p.raid_key) || p.raid_key), p.completed);
  rebuildSignedChars();
  return {};
}

const doneMarks   = new Map(); // character_id|raid_key -> completed
const signedChars = new Set(); // character_id|raid_key

async function loadRaidBoard() {
  const body = $('raid-board-body');
  if (!body || !state.member) return;
  raidBoardLoaded = true;
  raidBoardDirty = false;
  body.innerHTML = '';
  // Справочник рейдов обновляем при каждом открытии: новые рейды из БД появятся сами
  const fresh = await getRaidTypes();
  if (fresh.raidTypes) state.raidTypes = fresh.raidTypes;
  const raids = boardRaids();
  const head = $('raid-board-head');
  if (head) {
    head.innerHTML = '<th>Персонаж</th><th>Сбор золота</th>';
    for (const g of raids) {
      const th = document.createElement('th');
      th.textContent = g.name;
      th.title = 'От ' + g.minIlvl + ' ГС';
      head.appendChild(th);
    }
  }
  const pr = await loadProgressMarks();
  if (pr.error) { body.innerHTML = '<tr><td colspan="' + (raids.length + 2) + '">Ошибка загрузки отметок.</td></tr>'; return; }
  refreshCharRaidIcons();
  const chars = sortedCharacters(); // тот же порядок, что и в списке «Мои персонажи»
  // Нормализуем sort_order в памяти по фактическому порядку (i+1), чтобы он
  // всегда совпадал с табличкой. В БД пишем только явно новые значения порядка
  // (после drag&drop drop-обработчик сохраняет сам) — здесь не трогаем БД,
  // иначе лишние записи перезаписывают результат перетаскивания.
  for (let i = 0; i < chars.length; i++) {
    if (Number(chars[i].sort_order) !== i + 1) chars[i].sort_order = i + 1;
  }
  for (const ch of chars) {
    const tr = document.createElement('tr');
    tr.draggable = true;
    tr.dataset.id = ch.id;

    const name = document.createElement('td');
    name.className = 'board-character';
    name.appendChild(nickEl(ch.name, ch.item_level));
    tr.appendChild(name);

    const coinCell = document.createElement('td');
    const coin = document.createElement('button');
    coin.className = 'coin-toggle' + (ch.gold_coin_active === false ? ' muted' : '');
    coin.textContent = '◉';
    coin.title = 'Сбор золота';
    coin.onclick = async () => {
      const v = ch.gold_coin_active === false;
      const { error } = await setGoldCoin(ch.id, v);
      if (error) { showToast('Не удалось сохранить', 'error'); return; }
      ch.gold_coin_active = v;
      coin.classList.toggle('muted', !v); // без перезагрузки таблички
    };
    coinCell.appendChild(coin);
    tr.appendChild(coinCell);

    for (const g of raids) {
      const key = g.key;
      const td = document.createElement('td');
      td.className = 'progress-cell';
      const btn = document.createElement('button');
      updateProgressButton(btn, ch, g);
      btn.onclick = async () => {
        const nowDone = doneMarks.get(ch.id + '|' + key) === true;
        const next = !nowDone;
        // Оптимистично меняем только эту кнопку — табличка не перезагружается
        doneMarks.set(ch.id + '|' + key, next);
        updateProgressButton(btn, ch, g);
        tr.classList.toggle('all-done', allDone(ch));
        refreshCharRaidIcons();
        const { error } = await setProgress(ch.id, g.name, next);
        if (error) {
          console.error('character_raid_progress upsert failed:', error);
          showToast('Не удалось сохранить отметку', 'error');
          doneMarks.set(ch.id + '|' + key, nowDone); // откат
          updateProgressButton(btn, ch, g);
          tr.classList.toggle('all-done', allDone(ch));
          refreshCharRaidIcons();
        }
      };
      td.appendChild(btn);
      tr.appendChild(td);
    }
    if (allDone(ch)) tr.classList.add('all-done');

    tr.addEventListener('dragstart', e => {
      e.dataTransfer.setData('text/dragon-character', ch.id);
      e.dataTransfer.effectAllowed = 'move';
      boardDrag = { id: String(ch.id), startOrder: boardOrder(body), dropped: false };
      requestAnimationFrame(() => tr.classList.add('dragging'));
    });
    tr.addEventListener('dragend', () => {
      tr.classList.remove('dragging');
      // Отпустили вне таблицы / отмена — возвращаем прежний порядок
      if (boardDrag && !boardDrag.dropped) restoreBoardOrder(body, boardDrag.startOrder);
      boardDrag = null;
    });
    body.appendChild(tr);
  }
}

setupTabs();

// ------------------------------------------------------------
// ПЕРЕТАСКИВАНИЕ СТРОК ТАБЛИЧКИ (как иконки на смартфоне)
// Пока строку тянут, остальные плавно расступаются и освобождают место,
// на которое она встанет. Порядок фиксируется при отпускании.
// ------------------------------------------------------------
let boardDrag = null; // { id, startOrder, dropped }
const boardOrder = body => [...body.querySelectorAll('tr[data-id]')].map(x => x.dataset.id);

function animateRowMove(body, mutate) {
  const rows = [...body.querySelectorAll('tr[data-id]')];
  const first = new Map(rows.map(r => [r, r.getBoundingClientRect().top])); // с учётом текущей анимации
  mutate();
  for (const r of rows) { r.style.transition = 'none'; r.style.transform = ''; }
  const moves = [];
  for (const r of rows) {
    const dy = first.get(r) - r.getBoundingClientRect().top;
    if (Math.abs(dy) > 0.5) { r.style.transform = 'translateY(' + dy + 'px)'; moves.push(r); }
  }
  if (!moves.length) return;
  void body.offsetHeight; // reflow
  for (const r of moves) { r.style.transition = 'transform .2s ease'; r.style.transform = ''; }
}

function restoreBoardOrder(body, order) {
  if (boardOrder(body).join() === order.join()) return;
  animateRowMove(body, () => {
    for (const id of order) body.appendChild(body.querySelector('tr[data-id="' + id + '"]'));
  });
}

async function commitBoardOrder(body) {
  const order = boardOrder(body);
  if (order.join() === boardDrag.startOrder.join()) return;
  // 1. Локально и сразу: порядок в памяти и список «Мои персонажи»
  for (let i = 0; i < order.length; i++) {
    const c = state.characters.find(x => String(x.id) === order[i]);
    if (c) c.sort_order = i + 1;
  }
  renderCharacters();
  raidBoardDirty = false;
  // 2. В БД — в фоне; при ошибке локальный порядок остаётся
  const saved = await saveCharacterOrder(order);
  if (saved.error) showToast('Не удалось сохранить порядок', 'error');
}

(function setupBoardDnD() {
  const body = $('raid-board-body');
  if (!body) return;
  body.addEventListener('dragover', e => {
    if (!boardDrag) return; // тащат не строку таблички (например, карточку в рейд)
    e.preventDefault();
    e.dataTransfer.dropEffect = 'move';
    const dragged = body.querySelector('tr[data-id="' + boardDrag.id + '"]');
    const over = e.target.closest?.('tr[data-id]');
    if (!dragged || !over || over === dragged) return;
    // Позицию курсора сравниваем с раскладкой (offsetTop), а не с анимируемым положением
    const table = body.closest('table');
    const y = e.clientY - table.getBoundingClientRect().top;
    const after = y > over.offsetTop + over.offsetHeight / 2;
    if (after ? over.nextElementSibling === dragged : over.previousElementSibling === dragged) return;
    animateRowMove(body, () => body.insertBefore(dragged, after ? over.nextElementSibling : over));
  });
  body.addEventListener('drop', async e => {
    if (!boardDrag) return;
    e.preventDefault();
    boardDrag.dropped = true;
    await commitBoardOrder(body);
  });
})();

// «Очистить»: снимает все зелёные отметки о прохождении у моих персонажей
$('raid-clear-btn')?.addEventListener('click', async () => {
  const ids = state.characters.map(c => c.id).filter(id => !String(id).startsWith('temp_'));
  const marked = [...doneMarks.entries()].filter(([, v]) => v === true);
  if (!ids.length || !marked.length) { showToast('Отмеченных рейдов нет', 'info'); return; }
  if (!confirm('Снять все отметки о пройденных рейдах?')) return;
  const { error } = await clearProgress();
  if (error) { showToast('Не удалось очистить отметки', 'error'); return; }
  doneMarks.clear();
  loadRaidBoard();
  showToast('Отметки сняты', 'success');
});

// ------------------------------------------------------------
// СТАРТ
// ------------------------------------------------------------
initProfile({
  state, $, showToast, getIconViewBox, getGsClass, nickEl, saveMember, boardRaids, makeRaidIcon,
  logout: doLogout,
  onMemberUpdated: () => { $('header-nickname').textContent = state.member.nickname; },
  onTeamsChanged,
});
init();