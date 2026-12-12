'use strict';
// «Мої фінанси». Дані зберігаються в обліковому записі користувача (див. cloud.js).

const $ = (s, el = document) => el.querySelector(s);
const view = $('#view');
const sheet = $('#sheet');

// auth: 'loading' | 'setup' | 'out' | 'in' | 'error'
const SKINS = [['base', 'Звичайна', 'linear-gradient(135deg,#257de0,#f4f5f7)'], ['neon', 'Неон', 'linear-gradient(135deg,#7c3aed,#0891b2)'], ['gold', 'Преміум', 'linear-gradient(135deg,#0b1220,#d4a64a)'], ['fresh', 'Свіжа', 'linear-gradient(135deg,#16a34a,#eef5f0)'], ['warm', 'Тепла', 'linear-gradient(135deg,#e98a5b,#fbf4ea)'], ['mono', 'Мінімал', 'linear-gradient(135deg,#000 50%,#fff 50%)'], ['terminal', 'Ретро', 'radial-gradient(#39ff14,#050805)'], ['ocean', 'Океан', 'linear-gradient(135deg,#0ea5e9,#e9f4fb)'], ['sunset', 'Захід', 'linear-gradient(135deg,#ff9a5a,#a845d6)']];
const DEFAULT_SKIN = 'neon';
function applySkin(sk) {
  sk = sk || DEFAULT_SKIN;
  if (sk !== 'base') document.documentElement.dataset.skin = sk; else delete document.documentElement.dataset.skin;
  const m = document.querySelector('meta[name=theme-color]');
  if (m) m.content = getComputedStyle(document.documentElement).getPropertyValue('--bg').trim() || '#257de0';
  try { localStorage.setItem('moi-finansy-skin', sk); } catch (e) {}
}
applySkin(localStorage.getItem('moi-finansy-skin'));

let auth = 'loading';
let authMsg = '';
let state = null;
let tab = 'home';
let monthCursor = todayISO().slice(0, 7);
let statCursor = todayISO().slice(0, 7);

/* ---------- дані ---------- */
function emptyState() {
  return { app: 'moi-finansy', version: 1, currency: 'зл', balanceAnchor: { amount: 0, at: 1 },
           transactions: [], fixed: [], jars: [], monthExtras: {} };
}
function save() {
  if (window.Cloud && state) window.Cloud.save(state);
}

/* ---------- Google Таблиця ---------- */
// Коли таблицю підключено, вона є головним місцем для даних: застосунок читає її і записує в неї.
let sheetModel = null;   // дані, зібрані з таблиці
let sheetStatus = '';    // '', 'loading', 'saving', 'error'
let sheetError = '';
const CACHE_KEY = 'moi-finansy-sheet-cache';

const sheetMode = () => !!(state && state.sheet && state.sheet.url && state.sheet.token);
const M = () => (sheetMode() && sheetModel) ? sheetModel : state;

function buildSheetModel(data) {
  const today = data.today || todayISO();
  const tx = [], extras = {}, jarsLatest = {};
  let fixed = [], balance = 0, balDate = '';
  const cleanNote = n => (n || '').split('\n').map(x => x.replace(/\s*\([\d.,]+\)\s*$/, '').trim()).filter(Boolean).join(', ');
  for (const m of data.months) {
    for (const d of m.days) {
      if (d.inc) tx.push({ id: 's|' + m.month + '|' + d.row + '|income', row: d.row, date: d.date, type: 'income', amount: d.inc, note: cleanNote(d.incNote), items: noteItems(d.incNote, d.inc), sheet: true });
      if (d.exp) tx.push({ id: 's|' + m.month + '|' + d.row + '|expense', row: d.row, date: d.date, type: 'expense', amount: d.exp, note: cleanNote(d.expNote), items: noteItems(d.expNote, d.exp), sheet: true });
      if (typeof d.bal === 'number' && d.date <= today && d.date >= balDate) { balance = d.bal; balDate = d.date; }
    }
    const e = {};
    ['unplanned', 'fixed', 'notes', 'plan'].forEach(k => { if (m[k] && m[k].length) e[k] = m[k]; });
    if (m.planTotal) e.planTotal = m.planTotal;
    if (Object.keys(e).length) extras[m.month] = e;
    if (m.fixed && m.fixed.length) fixed = m.fixed;
    for (const [name, entries] of Object.entries(m.jars || {})) jarsLatest[name] = { month: m.month, entries };
  }
  const curYm = today.slice(0, 7);
  // скарбнички беремо з останнього місяця (не пізніше сьогоднішнього), де вони є
  const withJars = data.months.filter(m => m.month <= curYm && Object.keys(m.jars || {}).length);
  const jm = withJars[withJars.length - 1];
  const goals = {};
  (data.goals || []).forEach(g => goals[g.name] = g);
  const jars = jm ? Object.entries(jm.jars).filter(([, e]) => !e.some(x => x.single)).map(([name, entries]) => {
    const carry = entries.length && entries[0].date === jm.month + '-01' ? entries[0].amount : 0;
    const total = entries.reduce((s, x) => s + x.amount, 0);
    const g = goals[name] || {};
    return { id: name, name, entries: entries.map(x => ({ date: x.date, amount: x.amount })), canMove: true, month: jm.month,
      monthSaved: jm.month === curYm ? total - carry : 0, target: g.target || 0, deadline: g.deadline || '', cur: g.cur || '' };
  }) : [];
  // ціль без скарбнички в таблиці (ще не створена на аркуші місяця)
  Object.values(goals).forEach(g => { if (!jars.some(j => j.name === g.name)) jars.push({ id: g.name, name: g.name, entries: [], canMove: true, monthSaved: 0, target: g.target || 0, deadline: g.deadline || '', cur: g.cur || '' }); });
  return { transactions: tx, fixed, jars, monthExtras: extras, balance, currency: 'зл', curYm };
}

function loadSheetCache() {
  try { const c = JSON.parse(localStorage.getItem(CACHE_KEY)); if (c && c.url === state.sheet.url) sheetModel = buildSheetModel(c.data); } catch (e) {}
  applyPending();
}
async function sheetCall(action, payload) {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), 60000);
  let r;
  try {
    r = await fetch(state.sheet.url, {
    method: 'POST', redirect: 'follow', signal: ctl.signal,
    headers: { 'Content-Type': 'text/plain;charset=utf-8' },
    body: JSON.stringify(Object.assign({ token: state.sheet.token, action }, payload || {}))
    });
  } catch (e) {
    const err = new Error(e.name === 'AbortError' ? 'Таблиця не відповідає.' : 'Немає звʼязку з помічником таблиці. Перевірте адресу і доступ «Усі».');
    err.net = true; throw err;
  } finally { clearTimeout(timer); }
  let j;
  try { j = await r.json(); } catch (e) { throw new Error('Помічник відповів не так, як треба. Перевірте, що адреса закінчується на /exec і доступ «Усі».'); }
  if (!j.ok) throw new Error(j.error === 'token' ? 'Неправильний секретний код помічника.' : j.error);
  sheetModel = buildSheetModel(j.data);
  applyPending();
  try { localStorage.setItem(CACHE_KEY, JSON.stringify({ url: state.sheet.url, data: j.data })); } catch (e) {}
  return j;
}
async function sheetRun(action, payload, busy) {
  // без інтернету новий запис чи внесок у скарбничку зберігається на телефоні і відправляється пізніше
  const queueable = action === 'add' || action === 'jar';
  if (queueable && navigator.onLine === false) { enqueue(action, payload); return true; }
  sheetStatus = busy || 'saving'; sheetError = ''; renderStatus();
  try { await sheetCall(action, payload); sheetStatus = ''; flushQueue(); }
  catch (e) {
    if (queueable && e.net) { sheetStatus = ''; enqueue(action, payload); return true; }
    sheetStatus = 'error'; sheetError = e.message || 'Немає звʼязку з таблицею.';
  }
  render(); renderStatus();
  return sheetStatus !== 'error';
}
function refreshSheet() { if (!sheetMode()) return; if (queue.length) flushQueue(true); else sheetRun('read', null, 'loading'); }

/* ---------- черга записів без інтернету ---------- */
const QUEUE_KEY = 'moi-finansy-queue';
let queue = [];
try { queue = JSON.parse(localStorage.getItem(QUEUE_KEY)) || []; } catch (e) { queue = []; }
let flushing = false;
const saveQueue = () => { try { localStorage.setItem(QUEUE_KEY, JSON.stringify(queue)); } catch (e) {} };
function enqueue(action, payload) {
  queue.push({ id: uid(), action, payload, at: Date.now() });
  saveQueue(); applyPending(); render(); renderStatus();
  toast('Збережено на телефоні. Відправлю в таблицю, щойно зʼявиться інтернет.');
}
// показати записи з черги так, ніби вони вже в таблиці
function applyPending() {
  if (!sheetModel) return;
  sheetModel.transactions = sheetModel.transactions.filter(t => !t.pending);
  sheetModel.jars.forEach(j => { j.entries = j.entries.filter(e => !e.pending); });
  sheetModel.pendingBal = 0;
  queue.forEach(q => {
    const p = q.payload;
    if (q.action === 'add') {
      sheetModel.transactions.push({ id: 'q|' + q.id, date: p.date, type: p.type, amount: p.amount, note: p.note, items: noteItems(p.note + ' (' + p.amount + ')', p.amount), pending: true, createdAt: q.at });
      sheetModel.pendingBal += (p.type === 'income' ? 1 : -1) * p.amount;
    } else if (q.action === 'jar') {
      const j = sheetModel.jars.find(x => x.name === p.jar);
      if (j) { j.entries.push({ date: p.date, amount: p.amount, pending: true }); if (j.monthSaved !== undefined && p.date.startsWith(todayISO().slice(0, 7))) j.monthSaved += p.amount; }
    }
  });
}
async function flushQueue(thenRead) {
  if (flushing || !sheetMode()) return;
  if (!queue.length) { if (thenRead) sheetRun('read', null, 'loading'); return; }
  flushing = true; sheetStatus = 'saving'; renderStatus();
  try {
    while (queue.length) {
      const q = queue[0];
      await sheetCall(q.action, q.payload);
      queue.shift(); saveQueue();
    }
    sheetStatus = '';
  } catch (e) { sheetStatus = e.net ? '' : 'error'; sheetError = e.message; }
  flushing = false; applyPending(); render(); renderStatus();
}
window.addEventListener('online', () => flushQueue(true));
setInterval(() => { if (queue.length && navigator.onLine !== false) flushQueue(); }, 30000);
function toast(text) {
  document.querySelectorAll('.toast').forEach(x => x.remove());
  const el = document.createElement('div'); el.className = 'toast'; el.textContent = text;
  document.body.appendChild(el);
  setTimeout(() => { el.classList.add('out'); setTimeout(() => el.remove(), 300); }, 3200);
}
function renderStatus() {
  let el = $('#sheetStatus');
  if (!el) { el = document.createElement('div'); el.id = 'sheetStatus'; el.className = 'sync-pill'; $('.top').insertBefore(el, $('#settingsBtn')); }
  const wait = queue.length && sheetStatus !== 'saving' ? `📴 ${queue.length} ${queue.length === 1 ? 'запис чекає' : queue.length < 5 ? 'записи чекають' : 'записів чекають'}` : '';
  const txt = { loading: 'Синхронізація', saving: 'Зберігаю', error: 'Помилка звʼязку' }[sheetStatus] || wait;
  el.textContent = txt; el.style.display = txt ? '' : 'none';
  el.classList.toggle('wait', !!wait && !sheetStatus);
  el.title = sheetStatus === 'error' ? sheetError + ' Натисніть, щоб спробувати ще раз.' : 'Дані звіряються з вашою Google Таблицею';
  el.classList.toggle('err', sheetStatus === 'error');
  el.onclick = sheetStatus === 'error' || wait ? () => (queue.length ? flushQueue(true) : refreshSheet()) : null;
}
document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') refreshSheet(); });

// Ці функції викликає cloud.js
const authErrors = {
  'auth/wrong-password': 'Неправильний пароль.',
  'auth/invalid-credential': 'Неправильна пошта або пароль.',
  'auth/user-not-found': 'Такого акаунта немає. Натисніть «Створити акаунт».',
  'auth/email-already-in-use': 'Акаунт з цією поштою вже є. Просто увійдіть.',
  'auth/weak-password': 'Пароль має бути не коротший за 6 символів.',
  'auth/invalid-email': 'Перевірте адресу пошти.',
  'auth/network-request-failed': 'Немає інтернету. Спробуйте ще раз.',
  'auth/unauthorized-domain': 'Цю адресу сайту ще не дозволено у Firebase.',
  'auth/operation-not-allowed': 'Цей спосіб входу ще не увімкнено у Firebase.',
  'auth/popup-blocked': 'Браузер заблокував вікно входу. Відкрийте сторінку в Safari або Chrome, або увійдіть через пошту і пароль.',
  'auth/operation-not-supported-in-this-environment': 'Тут вхід через Google не працює. Увійдіть через пошту і пароль.',
  'auth/requires-recent-login': 'З міркувань безпеки вийдіть з акаунта, увійдіть знову і повторіть.',
  'auth/provider-already-linked': 'Пароль уже встановлено.'
};
window.App = {
  setupNeeded() { auth = 'setup'; render(); },
  cloudError() { auth = state ? auth : 'error'; render(); },
  saveError() { alert('Не вдалося зберегти зміни. Перевірте інтернет.'); },
  authError(code) { if (code) { authMsg = authErrors[code] || 'Не вдалося увійти. Спробуйте ще раз.'; render(); } },
  signedOut() { auth = 'out'; state = null; render(); },
  signedIn() { auth = 'in'; state = null; authMsg = ''; render(); },
  remoteData(data) {
    const hadSheet = sheetMode() ? state.sheet.url : null;
    state = data && data.app === 'moi-finansy' ? Object.assign(emptyState(), data) : null;
    auth = 'in';
    if (state && state.skin) applySkin(state.skin);
    if (state) { state.currency = curSym(); loadRates(); }
    if (sheetMode()) {
      if (!sheetModel) loadSheetCache();
      if (hadSheet !== state.sheet.url) { render(); return refreshSheet(); }
    }
    render();
  }
};
setTimeout(() => { if (auth === 'loading') { auth = 'error'; render(); } }, 15000);
function uid() { return Date.now().toString(36) + Math.random().toString(36).slice(2, 7); }
function todayISO() {
  const d = new Date(); d.setMinutes(d.getMinutes() - d.getTimezoneOffset());
  return d.toISOString().slice(0, 10);
}
function importData(obj) {
  if (!obj || obj.app !== 'moi-finansy' || !Array.isArray(obj.transactions)) throw new Error('bad');
  const s = Object.assign(emptyState(), obj);
  // залишок з таблиці рахується як точка відліку; нові записи додаються/віднімаються від нього
  if (s.balanceAnchor && s.balanceAnchor.at === undefined) s.balanceAnchor = { amount: s.balanceAnchor.amount, at: 1 };
  state = s; save();
}

/* ---------- розрахунки ---------- */
const nf = new Intl.NumberFormat('uk-UA', { maximumFractionDigits: 2 });
/* ---------- валюти ---------- */
// Основна валюта: у ній показуються всі доходи й витрати (суми не перераховуються, змінюється лише позначка).
// Скарбничка може мати свою валюту: тоді вона перераховується в основну за курсом НБП.
const CUR = { PLN: { sym: 'зл', name: 'Злоті' }, USD: { sym: '$', name: 'Долар' }, EUR: { sym: '€', name: 'Євро' }, UAH: { sym: '₴', name: 'Гривня' } };
const mainCur = () => (state && CUR[state.mainCur]) ? state.mainCur : 'PLN';
const curSym = c => (CUR[c || mainCur()] || CUR.PLN).sym;
const money = (n, c) => nf.format(Math.round(n * 100) / 100) + ' ' + curSym(c);
const RATES_KEY = 'moi-finansy-rates';
// приблизні курси на випадок, якщо інтернет-курс не завантажився (злотих за 1 одиницю)
let rates = { PLN: 1, USD: 3.65, EUR: 4.22, UAH: 0.088, date: '', approx: true };
try { const r = JSON.parse(localStorage.getItem(RATES_KEY)); if (r && r.USD) rates = r; } catch (e) {}
async function loadRates() {
  if (rates.date === todayISO()) return;
  try {
    const r = await fetch('https://api.nbp.pl/api/exchangerates/tables/A/?format=json');
    const t = (await r.json())[0];
    const n = { PLN: 1, date: todayISO(), nbp: t.effectiveDate };
    t.rates.forEach(x => { if (CUR[x.code]) n[x.code] = x.mid; });
    if (n.USD && n.EUR && n.UAH) { rates = n; localStorage.setItem(RATES_KEY, JSON.stringify(rates)); if (auth === 'in' && state) render(); }
  } catch (e) { /* лишаємо збережений або приблизний курс */ }
}
const toMain = (n, c) => (!c || c === mainCur()) ? n : n * (rates[c] || 1) / (rates[mainCur()] || 1);
const signed = t => (t.type === 'income' ? 1 : -1) * t.amount;

function balance() {
  if (sheetMode() && sheetModel) return sheetModel.balance + (sheetModel.pendingBal || 0);
  const a = state.balanceAnchor;
  return a.amount + state.transactions.filter(t => (t.createdAt || 0) > a.at).reduce((s, t) => s + signed(t), 0);
}
function monthTx(ym) { return M().transactions.filter(t => t.date.startsWith(ym)); }
function totals(list) {
  let inc = 0, exp = 0;
  for (const t of list) t.type === 'income' ? inc += t.amount : exp += t.amount;
  return { inc, exp };
}
function monthsAll() {
  const set = new Set(M().transactions.map(t => t.date.slice(0, 7)));
  set.add(todayISO().slice(0, 7));
  return [...set].sort();
}
function monthName(ym, short) {
  const [y, m] = ym.split('-').map(Number);
  const d = new Date(y, m - 1, 1);
  if (short) return d.toLocaleString('uk-UA', { month: 'short' }).replace('.', '') + (m === 1 ? ' ' + String(y).slice(2) : '');
  const name = d.toLocaleString('uk-UA', { month: 'long' });
  return name + ' ' + y;
}
function shiftMonth(ym, k) {
  const [y, m] = ym.split('-').map(Number);
  const d = new Date(y, m - 1 + k, 1);
  return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0');
}
function dayLabel(iso) {
  const [y, m, d] = iso.split('-').map(Number);
  return new Date(y, m - 1, d).toLocaleDateString('uk-UA', { weekday: 'short', day: 'numeric', month: 'long' });
}
function jarTotal(j) { return j.entries.reduce((s, e) => s + e.amount, 0); }
const monthsBetween = (a, b) => { const [y1, m1] = a.split('-').map(Number), [y2, m2] = b.split('-').map(Number); return (y2 - y1) * 12 + (m2 - m1); };
// скільки відкладено в цьому місяці
function jarMonthSaved(j) {
  if (j.monthSaved !== undefined) return j.monthSaved;
  const ym = todayISO().slice(0, 7);
  return j.entries.filter(e => e.date.startsWith(ym)).reduce((s, e) => s + e.amount, 0);
}
// скільки покладено в скарбничку цього місяця (лише внески, без того, що забрали)
function jarMonthIn(j) {
  const ym = todayISO().slice(0, 7);
  return j.entries.filter((e, k) => e.date.startsWith(ym) && e.amount > 0 && !(k === 0 && j.monthSaved !== undefined && e.date === ym + '-01')).reduce((s, e) => s + e.amount, 0);
}
// усе про ціль: скільки є, скільки треба щомісяця, відсотки
function goalInfo(j) {
  const ym = todayISO().slice(0, 7);
  const total = jarTotal(j), saved = jarMonthSaved(j), put = jarMonthIn(j);
  const target = Number(j.target) || 0;
  const monthsLeft = j.deadline ? Math.max(1, monthsBetween(ym, j.deadline) + 1) : 0;
  // скільки ви самі запланували відкласти цього місяця (рядок «🎯 Назва» у плані місяця)
  const pi = j.name ? goalPlanItem(ym, j.name) : null;
  const perMonth = j.planned !== undefined ? j.planned : (pi ? planNum(pi.amount) : 0);
  return { total, saved, put, target, monthsLeft, perMonth, left: Math.max(0, target - total),
    pct: target ? Math.min(100, Math.round(total / target * 100)) : 0,
    monthPct: perMonth ? Math.min(100, Math.round(put / perMonth * 100)) : 0,
    reached: target > 0 && total >= target, monthDone: perMonth > 0 && put >= perMonth };
}

/* ---------- категорії ---------- */
// Категорія зберігається як значок на початку примітки («🛒 Біедронка»), тому працює і з Google Таблицею.
const CATS = [['food', '🛒', 'Їжа'], ['transport', '🚌', 'Транспорт'], ['cafe', '☕', 'Кафе'], ['home', '🏠', 'Дім і рахунки'],
  ['health', '💊', 'Здоровʼя'], ['fun', '🎉', 'Розваги'], ['clothes', '👕', 'Одяг'], ['other', '📦', 'Інше']];
const INC_CATS = [['salary', '💼', 'Зарплата'], ['gift', '🎁', 'Подарунок'], ['otherin', '💰', 'Інший дохід']];
const ALL_CATS = CATS.concat(INC_CATS);
const catById = id => ALL_CATS.find(c => c[0] === id);
const catOfText = txt => { const t = String(txt || '').trim(); const c = ALL_CATS.find(c => t.startsWith(c[1])); return c ? c[0] : ''; };
const stripCat = txt => { const t = String(txt || '').trim(); const c = ALL_CATS.find(c => t.startsWith(c[1])); return c ? t.slice(c[1].length).trim() : t; };
const normName = t => stripCat(t).toLowerCase().replace(/ʼ|'|’/g, '').trim();
// рядки примітки з таблиці («Біедронка (86)») перетворюємо на окремі покупки з сумою і категорією
function noteItems(raw, total) {
  const items = []; let rest = Number(total) || 0; const names = [];
  String(raw || '').split('\n').map(x => x.trim()).filter(Boolean).forEach(line => {
    const m = line.match(/^(.*?)\s*\(([\d\s.,]+)\)\s*$/);
    if (m) { const a = Number(m[2].replace(/\s/g, '').replace(',', '.')) || 0; items.push({ cat: catOfText(m[1]), name: stripCat(m[1]), amount: a }); rest -= a; }
    else names.push(stripCat(line));
  });
  if (rest > 0.5) items.push({ cat: catOfText(raw), name: names.join(', '), amount: rest });
  return items;
}
// з чого складається запис: для таблиці це покупки за день, для застосунку один запис
function txItems(t) {
  if (t.items && t.items.length) return t.items;
  return [{ cat: t.cat || catOfText(t.note), name: stripCat(t.note), amount: t.amount }];
}
// категорія покупки: значок, або сталі витрати за назвою
function itemCat(it, type) {
  if (it.cat) return it.cat;
  if (type === 'expense' && it.name && fixedNames().some(n => normName(it.name).includes(n))) return 'home';
  return type === 'income' ? 'otherin' : 'other';
}
const fixedNames = () => M().fixed.map(f => normName(f.name)).filter(Boolean);
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

/* ---------- екрани ---------- */
let lastView = '';
function render() {
  document.querySelectorAll('.tabs button').forEach(b => b.classList.toggle('active', b.dataset.tab === tab));
  const showChrome = auth === 'in' && !!state;
  $('.tabs').style.display = showChrome ? '' : 'none';
  $('#addBtn').style.display = showChrome && tab !== 'fixed' && tab !== 'jars' ? '' : 'none';
  $('#settingsBtn').style.display = auth === 'in' ? '' : 'none';
  document.body.classList.toggle('chrome', showChrome);
  if (!showChrome) view.dataset.tab = '';
  if (auth !== 'in') return renderAuth();
  if (!state) return renderWelcome();
  view.dataset.tab = tab;
  const y = window.scrollY, same = lastView === tab + '|' + monthCursor + '|' + statCursor;
  ({ home: renderHome, month: renderMonth, fixed: renderFixed, jars: renderJars, stats: renderStats })[tab]();
  // оновлення того самого екрана не підкидає сторінку вгору
  window.scrollTo(0, same ? y : 0);
  lastView = tab + '|' + monthCursor + '|' + statCursor;
}

const ua = navigator.userAgent;
const inApp = /Telegram|FBAN|FBAV|Instagram|Line\/|Viber|WhatsApp|; wv\)/i.test(ua) || (/iPhone|iPad/.test(ua) && !/Safari/.test(ua) && !navigator.standalone);
const standalone = navigator.standalone === true || matchMedia('(display-mode: standalone)').matches;

function renderAuth() {
  $('#title').textContent = 'Мої фінанси';
  if (auth === 'loading') { view.innerHTML = '<div class="card empty"><p class="muted">Завантаження…</p></div>'; return; }
  if (auth === 'setup') { view.innerHTML = '<div class="card empty"><div class="big">🛠️</div><p>Застосунок ще не підключено до бази даних. Налаштування майже завершене.</p></div>'; return; }
  if (auth === 'error') { view.innerHTML = '<div class="card empty"><div class="big">📡</div><p>Не вдалося підключитися. Перевірте інтернет і відкрийте застосунок ще раз.</p><button class="btn" onclick="location.reload()">Спробувати ще раз</button></div>'; return; }
  view.innerHTML = `
    <div class="card empty">
      <div class="big">🔒</div>
      <h2 style="font-size:20px;color:var(--text)">Увійдіть у свій акаунт</h2>
      <p class="muted">Ваші фінанси бачите тільки ви.</p>
      ${authMsg ? `<p class="exp">${esc(authMsg)}</p>` : ''}
      ${inApp ? '<p class="exp small">Ви відкрили сторінку всередині іншого застосунку (наприклад, Telegram). Вхід через Google тут не спрацює: відкрийте посилання в Safari або Chrome, або увійдіть через пошту і пароль нижче.</p>' : ''}
      ${standalone ? '<p class="muted small">Якщо вхід через Google не відкривається, увійдіть через пошту і пароль. Його можна встановити на комп’ютері: Налаштування → «Пароль для входу».</p>' : ''}
      <button class="btn" id="gBtn">Увійти через Google</button>
      <details style="margin-top:16px;text-align:left" ${inApp || standalone ? 'open' : ''}><summary class="muted">Інший спосіб: пошта і пароль</summary>
        <div class="field" style="margin-top:10px"><label>Пошта</label><input id="aEmail" type="email" autocomplete="email"></div>
        <div class="field"><label>Пароль</label><input id="aPass" type="password" autocomplete="current-password"></div>
        <button class="btn ghost" id="aIn">Увійти</button>
        <button class="btn ghost" id="aNew">Створити акаунт</button>
        <button class="link-btn" id="aReset">Забули пароль?</button>
      </details>
    </div>`;
  const run = async f => { authMsg = ''; try { await f(); } catch (e) { window.App.authError(e.code || 'x'); } };
  $('#gBtn').onclick = () => run(() => window.Cloud.signInGoogle());
  const ep = () => [$('#aEmail').value.trim(), $('#aPass').value];
  $('#aIn').onclick = () => run(() => window.Cloud.signInEmail(...ep(), false));
  $('#aNew').onclick = () => run(() => window.Cloud.signInEmail(...ep(), true));
  $('#aReset').onclick = () => run(async () => { await window.Cloud.resetPassword(ep()[0]); alert('Лист для зміни пароля надіслано на пошту.'); });
}

function renderWelcome() {
  $('#title').textContent = 'Мої фінанси';
  view.innerHTML = `
    <div class="card empty">
      <div class="big">👋</div>
      <h2 style="font-size:20px;color:var(--text)">Вітаю!</h2>
      <p class="muted">Завантажте файл зі своїми даними, щоб побачити всю історію. Вони збережуться у вашому акаунті, і бачити їх будете тільки ви.</p>
      <button class="btn" id="welcomeImport">Завантажити мої дані</button>
      <button class="btn ghost" id="welcomeEmpty">Почати з нуля</button>
    </div>`;
  $('#welcomeImport').onclick = () => $('#fileInput').click();
  $('#welcomeEmpty').onclick = () => { state = emptyState(); save(); render(); };
}

function txRow(t) {
  const its = txItems(t);
  const c = catById(itemCat(its[0], t.type));
  const title = t.note ? esc(stripCat(t.note.split(', ').map(stripCat).join(', '))) : (t.type === 'income' ? 'Дохід' : 'Витрата');
  return `<li data-id="${esc(t.id)}" class="tx-row ${t.pending ? 'pending' : ''}">
    <span class="cat-ico">${c ? c[1] : (t.type === 'income' ? '💰' : '📦')}</span>
    <div class="tx-body"><div>${title}</div>
    <div class="note">${dayLabel(t.date)}${its.length > 1 ? ` · ${its.length} покупки` : ''}${t.pending ? ' · чекає інтернету ⏳' : ''}</div></div>
    <div class="${t.type === 'income' ? 'inc' : 'exp'}"><b>${t.type === 'income' ? '+' : '−'}${money(t.amount)}</b></div>
  </li>`;
}
function bindTxRows() {
  view.querySelectorAll('li[data-id]').forEach(li => li.onclick = () => openTx(M().transactions.find(t => t.id === li.dataset.id)));
}

// скільки ще можна витратити до кінця місяця
// Бюджет витрат на місяць = сума сталих витрат (квартира, їжа, звʼязок…). Можна витратити = бюджет − усі витрати за місяць.
// Окремо: скільки лишиться з доходу, якщо вкластися в бюджет і відкласти на цілі.
function spendInfo(ym) {
  const { inc, exp } = totals(monthTx(ym));
  const fixed = fixedFor(ym).reduce((s, f) => s + (f.amount || 0), 0);
  const cur = ym === todayISO().slice(0, 7);
  const goals = cur ? M().jars.map(j => { const g = goalInfo(j); return { name: j.name, cur: j.cur, plan: g.perMonth, put: g.put }; }).filter(g => g.plan > 0 || g.put > 0) : [];
  const goalsSum = goals.reduce((s, g) => s + toMain(Math.max(g.plan, g.put), g.cur), 0);
  const extra = Math.max(0, exp - fixed);
  const budget = fixed;
  const left = fixed - exp;
  const surplus = inc - fixed - goalsSum;
  const [y, m] = ym.split('-').map(Number);
  const daysInMonth = new Date(y, m, 0).getDate();
  const daysLeft = cur ? daysInMonth - Number(todayISO().slice(8, 10)) + 1 : 0;
  return { inc, exp, fixed, goals, goalsSum, extra, budget, left, surplus, daysLeft, perDay: daysLeft ? left / daysLeft : 0,
    usedPct: budget > 0 ? Math.min(100, Math.max(0, Math.round(exp / budget * 100))) : 100 };
}

// сталі витрати місяця: з аркуша цього місяця в таблиці, інакше поточний список
function fixedFor(ym) {
  const ex = (M().monthExtras[ym] || {}).fixed;
  const list = ex && ex.length ? ex : M().fixed;
  return list.map(f => ({ name: f.name, amount: typeof f.amount === 'number' ? f.amount : planNum(f.amount) }));
}
// які обовʼязкові платежі вже оплачено: сама знаходить витрату з такою назвою, або ви ставите галочку
function paidInfo(ym) {
  const names = monthTx(ym).filter(t => t.type === 'expense').flatMap(t => txItems(t).map(it => normName(it.name)));
  const manual = (state.paid || {})[ym] || {};
  const list = fixedFor(ym).map(f => {
    const n = normName(f.name);
    const auto = !!n && names.some(x => x && (x === n || x.includes(n)));
    return Object.assign(f, { auto, paid: manual[f.name] !== undefined ? manual[f.name] : auto });
  });
  const unpaid = list.filter(f => !f.paid);
  return { list, paidCount: list.length - unpaid.length, unpaidSum: unpaid.reduce((s, f) => s + f.amount, 0) };
}
function togglePaid(ym, name) {
  const f = paidInfo(ym).list.find(x => x.name === name); if (!f) return;
  state.paid = state.paid || {};
  state.paid[ym] = state.paid[ym] || {};
  if (!f.paid === f.auto) delete state.paid[ym][name]; else state.paid[ym][name] = !f.paid;
  save(); render();
  if (!f.paid) celebrate({ emoji: '✅', title: 'Оплачено', text: `«${esc(name)}» позначено оплаченим.` }, false);
}

function spendCard(ym) {
  const s = spendInfo(ym);
  const mn = monthName(ym).split(' ')[0];
  const mnGen = new Date(...ym.split('-').map((v, i) => i ? Number(v) - 1 : Number(v)), 1).toLocaleString('uk-UA', { month: 'long', day: 'numeric' }).replace(/^\d+\s*/, '');
  if (!s.fixed) return `<div class="card spend-card">
    <h2>Можна витратити до кінця ${esc(mnGen)}</h2>
    <div class="big">—</div>
    <p class="muted small" style="margin:6px 0 0">Запишіть сталі витрати на місяць (вкладка «Місяць» → «Обовʼязкові»), і тут зʼявиться, скільки з них ще лишилось і скільки це на день.</p>
  </div>`;
  const over = s.left < 0;
  return `<div class="card spend-card" id="spendCard">
    <h2>${over ? 'Перевищено бюджет на' : 'Можна витратити до кінця ' + esc(mnGen)}</h2>
    <div class="big ${over ? 'exp' : ''}">${money(Math.abs(s.left))}</div>
    <div class="plan-bar spend-bar"><i style="width:${s.usedPct}%"></i></div>
    <div class="spend-foot">
      <span class="muted small">${over ? `Витрачено ${money(s.exp)} з ${money(s.fixed)}` : `≈ ${money(Math.floor(s.perDay))} на день · ще ${s.daysLeft} ${daysWord(s.daysLeft)}`}</span>
      <button class="spend-more" id="spendMore">Розшифровка</button>
    </div>
  </div>`;
}
const daysWord = n => (n % 10 === 1 && n % 100 !== 11) ? 'день' : (n % 10 >= 2 && n % 10 <= 4 && (n % 100 < 12 || n % 100 > 14)) ? 'дні' : 'днів';

function openSpendInfo(ym) {
  const s = spendInfo(ym);
  const line = (label, v, cls, sub) => `<li><div><div>${label}</div>${sub ? `<div class="note">${sub}</div>` : ''}</div><b class="${cls || ''}">${v}</b></li>`;
  openSheet(`
    <h3>Звідки ця сума</h3>
    <ul class="list">
      ${line('Бюджет на місяць', money(s.fixed), '', 'сума сталих витрат: квартира, їжа, звʼязок та інше')}
      ${line('Витрачено за місяць', '−' + money(s.exp), 'exp')}
      <li class="spend-total"><b>${s.left < 0 ? 'Перевищено' : 'Можна витратити'}</b><b class="${s.left < 0 ? 'exp' : 'inc'}">${money(Math.abs(s.left))}</b></li>
    </ul>
    ${s.inc ? `<h3 style="margin-top:18px">Що лишиться з доходу</h3>
    <ul class="list">
      ${line('Дохід цього місяця', '+' + money(s.inc), 'inc')}
      ${line('Бюджет на місяць', '−' + money(s.fixed))}
      ${s.goals.map(g => line('🎯 ' + esc(g.name), '−' + money(Math.max(g.plan, g.put), g.cur), '', g.put >= g.plan ? 'відкладено цього місяця' : `заплановано, відкладено ${money(g.put, g.cur)}`)).join('')}
      <li class="spend-total"><b>Залишок</b><b class="${s.surplus < 0 ? 'exp' : 'inc'}">${s.surplus < 0 ? '−' : ''}${money(Math.abs(s.surplus))}</b></li>
    </ul>
    <p class="muted small">Стільки грошей лишиться понад бюджет і цілі, якщо витрати не перевищать бюджет.</p>` : ''}
    <button class="btn ghost" id="siClose">Зрозуміло</button>
  `, () => { $('#siClose', sheet).onclick = () => sheet.close(); });
}

function goalsCard() {
  const list = M().jars.map(j => ({ j, g: goalInfo(j) })).filter(x => x.g.perMonth > 0 || x.g.target > 0);
  if (!list.length) return '';
  return `<div class="card"><div class="row"><h2 style="margin:0">Цілі цього місяця</h2><button class="link-btn" id="goJars">Усі ›</button></div>
    <ul class="list">${list.map(({ j, g }) => {
      const has = g.perMonth > 0;
      const pct = has ? g.monthPct : g.pct;
      return `<li class="goal-mini" data-jar="${esc(j.id)}"><div class="goal-mini-body">
        <div class="row"><span>${g.target ? '🎯' : '🐷'} ${esc(j.name)}</span><b>${has ? `${nf.format(Math.round(g.put))} / ${money(g.perMonth, j.cur)}` : `${g.pct}% цілі`}</b></div>
        <div class="plan-bar thin"><i style="width:${pct}%"></i></div></div></li>`;
    }).join('')}</ul></div>`;
}

function renderHome() {
  $('#title').textContent = 'Мої фінанси';
  const ym = todayISO().slice(0, 7);
  const recent = [...M().transactions].sort((a, b) => b.date.localeCompare(a.date) || (b.createdAt || 0) - (a.createdAt || 0)).slice(0, 6);
  const jarsSum = M().jars.reduce((s, j) => s + toMain(jarTotal(j), j.cur), 0);
  view.innerHTML = `
    ${spendCard(ym)}
    <div class="pair" style="margin-bottom:12px">
      <div class="card"><div class="label">На рахунку</div><div class="val ${balance() < 0 ? 'exp' : ''}">${money(balance())}</div>${jarsSum ? `<div class="muted small">ще відкладено ${money(jarsSum)}</div>` : ''}</div>
      ${(() => { const pi = paidInfo(ym); return pi.list.length ? `<div class="card tap" id="goFixed"><div class="label">Обовʼязкові</div><div class="val">${pi.paidCount} з ${pi.list.length}</div><div class="muted small">${pi.unpaidSum ? `лишилось оплатити ${money(pi.unpaidSum)}` : 'усе оплачено ✓'}</div></div>`
        : `<div class="card tap" id="goFixed"><div class="label">Обовʼязкові</div><div class="val">—</div><div class="muted small">додайте сталі витрати ›</div></div>`; })()}
    </div>
    ${goalsCard()}
    <div class="card"><h2>Останні записи</h2>
      ${recent.length ? `<ul class="list">${recent.map(txRow).join('')}</ul>` : '<p class="muted">Ще немає записів. Натисніть «+», щоб додати.</p>'}
    </div>`;
  const on = (id, f) => { const el = $(id); if (el) el.onclick = f; };
  on('#goFixed', () => { tab = 'month'; monthCursor = ym; render(); });
  on('#goJars', () => { tab = 'jars'; render(); });
  on('#spendMore', () => openSpendInfo(ym));
  view.querySelectorAll('li[data-jar]').forEach(li => li.onclick = () => openJarMove(li.dataset.jar, 1));
  bindTxRows();
}

function renderMonth() {
  $('#title').textContent = 'Місяць';
  const ym = monthCursor, cur = ym === todayISO().slice(0, 7);
  const list = monthTx(ym).sort((a, b) => b.date.localeCompare(a.date) || (b.createdAt || 0) - (a.createdAt || 0));
  const sp = spendInfo(ym), pi = paidInfo(ym);
  const ex = M().monthExtras[ym] || {};
  const byDay = {};
  list.forEach(t => (byDay[t.date] = byDay[t.date] || []).push(t));
  const days = Object.keys(byDay).sort().reverse();
  const extraList = (title, items) => items && items.length ? `<div class="card"><h2>${title}</h2><ul class="list">${
    items.map(i => `<li><span>${esc(i.name)}</span><b>${i.amount != null ? esc(typeof i.amount === 'number' ? money(i.amount) : i.amount) : ''}</b></li>`).join('')}</ul></div>` : '';
  const parts = [['Витрачено', Math.min(sp.exp, sp.fixed), '#f472b6'], ['Ще можна витратити', Math.max(0, sp.left), '#a78bfa'], ['Перевищено', sp.extra, '#ef4444'], ['Цілі', sp.goalsSum, '#22d3ee'], ['Залишок', Math.max(0, sp.surplus - sp.extra), '#34d399']].filter(p => p[1] > 0);
  const whole = Math.max(sp.inc, parts.reduce((s, p) => s + p[1], 0)) || 1;
  const goals = cur ? M().jars.map(j => ({ j, g: goalInfo(j) })).filter(x => !x.g.reached) : [];
  view.innerHTML = `
    <div class="month-nav">
      <button id="prevM" aria-label="Попередній місяць">‹</button>
      <div class="name">${monthName(ym)}</div>
      <button id="nextM" aria-label="Наступний місяць">›</button>
    </div>
    <div class="m-col">
    <div class="card budget-card">
      <div class="row"><h2 style="margin:0">Дохід за ${esc(monthName(ym).split(' ')[0])}</h2><b class="inc">+${money(sp.inc)}</b></div>
      ${sp.inc ? `<div class="stack">${parts.map(p => `<i style="width:${p[1] / whole * 100}%;background:${p[2]}"></i>`).join('')}</div>
      <div class="leg">${parts.map(p => `<span><b style="background:${p[2]}"></b>${p[0]} ${nf.format(Math.round(p[1]))}</span>`).join('')}</div>`
      : '<p class="muted small" style="margin:8px 0 0">Доходу за цей місяць ще немає.</p>'}
      <div class="row small muted" style="margin-top:10px"><span>Усі витрати за місяць</span><span class="exp">−${money(sp.exp)}</span></div>
    </div>
    <div class="card">
      <div class="row"><h2 style="margin:0">📌 Обовʼязкові</h2><button class="link-btn" id="editFixed">${pi.list.length ? 'Змінити' : '+ Додати'}</button></div>
      ${pi.list.length ? `<ul class="list paid-list">${pi.list.map(f => `<li class="${f.paid ? 'done' : ''}" data-paid="${esc(f.name)}"><span class="ck">${f.paid ? '✓' : ''}</span><span class="pname">${esc(f.name)}</span><b>${money(f.amount)}</b></li>`).join('')}</ul>
      <div class="row small" style="margin-top:8px"><span class="muted">Оплачено ${pi.paidCount} з ${pi.list.length}</span><span>${pi.unpaidSum ? `лишилось <b>${money(pi.unpaidSum)}</b>` : 'усе оплачено ✓'}</span></div>
      <p class="muted small" style="margin:6px 0 0">Галочка ставиться сама, коли ви вносите витрату з такою назвою. Можна поставити і вручну.</p>`
      : '<p class="muted small">Запишіть платежі, які є щомісяця: квартира, інтернет, телефон.</p>'}
    </div>
    ${cur ? `<div class="card">
      <div class="row"><h2 style="margin:0">🎯 Цілі</h2><span class="small muted">${money(sp.goalsSum)}</span></div>
      ${goals.length ? `<ul class="list">${goals.map(({ j, g }) => `<li class="goal-mini" data-gplan="${esc(j.id)}"><div class="goal-mini-body">
        <div class="row"><span>${g.target ? '🎯' : '🐷'} ${esc(j.name)}</span><b>${g.perMonth ? `${nf.format(Math.round(g.put))} / ${money(g.perMonth, j.cur)}` : `${money(g.put, j.cur)} цього місяця`}</b></div>
        ${g.perMonth ? `<div class="plan-bar thin"><i style="width:${g.monthPct}%"></i></div><div class="small muted">${g.monthDone ? 'план місяця виконано ✓' : `ще ${money(g.perMonth - g.put, j.cur)}`}</div>` : '<div class="small muted">натисніть, щоб запланувати суму</div>'}
      </div></li>`).join('')}</ul>
      <button class="btn" id="mPut">Відкласти</button>` : '<p class="muted small">Цілей поки немає.</p><button class="btn ghost" id="mNewGoal">+ Нова ціль</button>'}
    </div>` : ''}
    </div>
    <div class="m-col">
    ${sp.fixed ? `<div class="card">
      <div class="row"><h2 style="margin:0">💸 Бюджет витрат</h2><b>${money(sp.fixed)}</b></div>
      <div class="plan-bar" style="margin:10px 0 6px"><i style="width:${sp.usedPct}%"></i></div>
      <div class="row small"><span class="muted">Витрачено ${money(sp.exp)}</span><span>${sp.left < 0 ? `<b class="exp">перевищено на ${money(-sp.left)}</b>` : `лишилось <b>${money(sp.left)}</b>${cur ? ` · ≈ ${money(Math.floor(sp.perDay))}/день` : ''}`}</span></div>
      ${sp.inc ? `<div class="row small" style="margin-top:6px"><span class="muted">Залишок з доходу після бюджету і цілей</span><b class="${sp.surplus < 0 ? 'exp' : 'inc'}">${sp.surplus < 0 ? '−' : ''}${money(Math.abs(sp.surplus))}</b></div>` : ''}
      <button class="link-btn small" id="mInfo">Як це рахується ›</button>
    </div>` : ''}
    <div class="card month-days"><h2>Записи по днях</h2>
      ${days.length ? days.map(d => {
        const tt = totals(byDay[d]);
        return `<div class="day-head row"><span>${dayLabel(d)}</span><span class="small muted">${tt.inc ? '+' + money(tt.inc) + ' ' : ''}${tt.exp ? '−' + money(tt.exp) : ''}</span></div>
          <ul class="list">${byDay[d].map(txRow).join('')}</ul>`;
      }).join('') : '<p class="muted">У цьому місяці записів немає.</p>'}
    </div>
    ${extraList('Незаплановані витрати', ex.unplanned)}
    ${extraList('Нотатки', ex.notes)}
    </div>`;
  const on = (id, f) => { const el = $(id); if (el) el.onclick = f; };
  on('#prevM', () => { monthCursor = shiftMonth(ym, -1); render(); });
  on('#nextM', () => { monthCursor = shiftMonth(ym, 1); render(); });
  on('#editFixed', () => M().fixed.length ? openFixedAll() : openFixed(-1));
  on('#mPut', () => openPutAny());
  on('#mNewGoal', () => openGoal(null));
  on('#mInfo', () => openSpendInfo(ym));
  view.querySelectorAll('[data-paid]').forEach(li => li.onclick = () => togglePaid(ym, li.dataset.paid));
  view.querySelectorAll('[data-gplan]').forEach(li => li.onclick = () => openGoalPlan(li.dataset.gplan));
  bindTxRows();
}
// «Відкласти»: спершу вибрати ціль
function openPutAny() {
  const jars = M().jars;
  if (jars.length === 1) return openJarMove(jars[0].id, 1);
  openSheet(`<h3>Куди відкласти?</h3><ul class="list">${jars.map(j => { const g = goalInfo(j); return `<li class="tap" data-j="${esc(j.id)}"><span>${g.target ? '🎯' : '🐷'} ${esc(j.name)}</span><span class="small muted">${g.perMonth && !g.monthDone ? `ще ${money(g.perMonth - g.put, j.cur)}` : money(g.total, j.cur)}</span></li>`; }).join('')}</ul>`,
    () => sheet.querySelectorAll('[data-j]').forEach(li => li.onclick = () => { const j = M().jars.find(x => x.id === li.dataset.j), g = goalInfo(j); openJarMove(j.id, 1, g.perMonth > g.put ? g.perMonth - g.put : ''); }));
}

/* ---------- план на місяць ---------- */
const planOf = ym => ((M().monthExtras[ym] || {}).plan || []);
const planNum = a => { if (typeof a === 'number') return a; const t = String(a || '').replace(/[^\d,]/g, '').replace(',', '.'); return t ? Number(t) : 0; };
const planAmt = a => (a === '' || a == null) ? '' : (typeof a === 'number' || /^[\d\s.,]+$/.test(String(a).trim())) ? money(planNum(a)) : String(a);
function prevPlan(ym) {
  for (let k = 1; k <= 12; k++) { const p = planOf(shiftMonth(ym, -k)); if (p.length) return p; }
  return [];
}
const planTarget = p => planNum(p.amount);
const planGot = p => Math.max(0, Number(p.got) || 0);
const planDone = p => !!p.done || (planTarget(p) > 0 && planGot(p) >= planTarget(p));
const pctOf = (a, b) => b > 0 ? Math.min(100, Math.round(a / b * 100)) : 0;
// цілі зі скарбничок, які мають суму на цей місяць, показуються в плані окремими рядками
const GOAL_MARK = '🎯 ';
const isGoalItem = p => String(p.name || '').startsWith('🎯');
const goalItemName = p => String(p.name || '').replace(/^🎯\s*/, '');
function goalPlanItem(ym, name) { return planOf(ym).find(p => isGoalItem(p) && goalItemName(p) === name); }
// рядки плану, повʼязані зі скарбничками: скільки відкладено береться прямо зі скарбнички
function goalRows(ym) {
  const cur = ym === todayISO().slice(0, 7);
  return planOf(ym).map((p, i) => ({ p, i })).filter(x => isGoalItem(x.p)).map(({ p, i }) => {
    const j = M().jars.find(x => x.name === goalItemName(p));
    const amount = planNum(p.amount), got = j && cur ? jarMonthIn(j) : planGot(p);
    return { name: goalItemName(p), amount, got, done: amount > 0 && got >= amount, goal: j ? j.id : '', cur: j ? j.cur || '' : '', idx: i };
  });
}
// записати в план поточного місяця, скільки хочу відкласти в скарбничку (0 = прибрати з плану)
function setGoalMonthPlan(j, amount, oldName) {
  const ym = todayISO().slice(0, 7);
  const items = copyPlan(ym);
  const k = items.findIndex(p => isGoalItem(p) && goalItemName(p) === (oldName || j.name));
  if (!(amount > 0)) { if (k < 0) return; items.splice(k, 1); }
  else {
    const it = { name: GOAL_MARK + j.name, amount: String(Math.round(amount * 100) / 100).replace('.', ',') + ' ' + curSym(j.cur), got: jarMonthIn(j), done: false };
    if (k >= 0) items[k] = it; else items.push(it);
  }
  savePlan(ym, items, true);
}
function planCard(ym) {
  const gr = goalRows(ym);
  const plan = planOf(ym).map((p, i) => isGoalItem(p) ? Object.assign({ goalRow: true }, gr.find(r => r.idx === i)) : Object.assign({ _i: i }, p));
  const mn = monthName(ym).split(' ')[0];
  if (!plan.length) return `<div class="card plan-card" data-ym="${ym}"><h2>План на ${esc(mn)}</h2>
    <p class="muted small">План ще не складено. Запишіть цілі на цей місяць і скільки грошей на кожну, а потім розподіляйте дохід між ними.</p>
    <button class="btn" data-plan-edit>Скласти план</button></div>`;
  const done = plan.filter(planDone).length;
  const target = plan.reduce((s, p) => s + toMain(planTarget(p), p.cur), 0);
  const got = plan.reduce((s, p) => s + toMain(planDone(p) ? planTarget(p) : Math.min(planGot(p), planTarget(p)), p.cur), 0);
  const pct = target ? pctOf(got, target) : pctOf(done, plan.length);
  const open = plan.some(p => !planDone(p) && planTarget(p) > 0);
  return `<div class="card plan-card ${done === plan.length ? 'all-done' : ''}" data-ym="${ym}">
    <div class="row"><h2>План на ${esc(mn)}</h2><button class="link-btn" data-plan-edit>Змінити</button></div>
    <div class="plan-sum">
      <div class="plan-pct">${pct}%</div>
      <div class="plan-sum-info">
        <div class="plan-bar"><i style="width:${pct}%"></i></div>
        <div class="small muted">${target ? `Зібрано ${money(got)} з ${money(target)}` : ''}${target ? ' · ' : ''}виконано ${done} з ${plan.length}</div>
      </div>
    </div>
    <ul class="list plan-list">${plan.map(p => {
      const i = p._i;
      const t = planTarget(p), g = planGot(p), d = planDone(p), pp = d ? 100 : pctOf(g, t);
      if (p.goalRow) return `<li class="goal-row ${d ? 'done' : ''}" data-goal="${esc(p.goal)}">
      <span class="check goal">${d ? '✓' : '🎯'}</span>
      <div class="pbody">
        <div class="ptop"><span class="pname">${esc(p.name)} <span class="small muted">· ціль</span></span><b>${pp}%</b></div>
        <div class="plan-bar thin"><i style="width:${pp}%"></i></div><div class="small muted">${money(g, p.cur)} з ${money(t, p.cur)} цього місяця${!d ? ` · ще ${money(t - g, p.cur)}` : ''}</div>
      </div></li>`;
      return `<li class="${d ? 'done' : ''}" data-plan-i="${i}">
      <button class="check" data-plan-check="${i}" aria-label="${d ? 'Зняти позначку' : 'Позначити виконаним'}">${d ? '✓' : ''}</button>
      <div class="pbody">
        <div class="ptop"><span class="pname">${esc(p.name)}</span><b>${t ? `${pp}%` : esc(planAmt(p.amount))}</b></div>
        ${t ? `<div class="plan-bar thin"><i style="width:${pp}%"></i></div><div class="small muted">${money(d ? Math.max(g, t) : g)} з ${money(t)}${!d && t > g ? ` · ще ${money(t - g)}` : ''}</div>` : ''}
      </div></li>`;
    }).join('')}</ul>
    ${open ? '<button class="btn" data-plan-split>Розподілити гроші</button>' : ''}
  </div>`;
}
function bindPlan() {
  view.querySelectorAll('.plan-card').forEach(card => {
    const ym = card.dataset.ym;
    card.querySelectorAll('[data-plan-edit]').forEach(b => b.onclick = () => openPlanEdit(ym));
    card.querySelectorAll('[data-plan-split]').forEach(b => b.onclick = () => openDistribute(ym));
    card.querySelectorAll('[data-plan-check]').forEach(b => b.onclick = e => { e.stopPropagation(); togglePlan(ym, +b.dataset.planCheck); });
    card.querySelectorAll('li[data-plan-i]').forEach(li => li.onclick = () => openPlanItem(ym, +li.dataset.planI));
    card.querySelectorAll('li[data-goal]').forEach(li => li.onclick = () => {
      const r = goalRows(ym).find(x => x.goal === li.dataset.goal);
      openJarMove(li.dataset.goal, 1, r && r.amount > r.got ? r.amount - r.got : '');
    });
  });
}
const planTimers = {};
function savePlan(ym, items, now) {
  if (ym === todayISO().slice(0, 7)) items.forEach(p => { if (isGoalItem(p)) { const j = M().jars.find(x => x.name === goalItemName(p)); if (j) p.got = jarMonthIn(j); } });
  items.forEach(p => { if (planTarget(p) > 0 && planGot(p) >= planTarget(p)) p.done = true; });
  const model = M();
  model.monthExtras[ym] = model.monthExtras[ym] || {};
  model.monthExtras[ym].plan = items;
  if (!sheetMode()) { save(); render(); return; }
  render();
  // кілька швидких змін поспіль відправляємо в таблицю одним разом
  clearTimeout(planTimers[ym]);
  planTimers[ym] = setTimeout(() => sheetRun('plan', { month: ym, items: planOf(ym) }), now ? 0 : 900);
}
const copyPlan = ym => planOf(ym).map(p => Object.assign({}, p));
function togglePlan(ym, i) {
  const items = copyPlan(ym);
  const it = items[i]; if (!it) return;
  const was = planDone(it);
  it.done = !was;
  // якщо ціль уже зібрана повністю, зняти позначку можна, лише зменшивши суму
  if (was && planDone(it)) { openPlanItem(ym, i); return; }
  savePlan(ym, items);
  if (!was) celebrate(it, items.every(planDone));
}
function cheerAfter(before, items) {
  const newly = items.filter((p, i) => planDone(p) && !planDone(before[i] || {}));
  if (newly.length) celebrate(newly[0], items.every(planDone));
}
function openPlanItem(ym, i) {
  const items = copyPlan(ym), it = items[i]; if (!it) return;
  const before = copyPlan(ym);
  const t = planTarget(it), g = planGot(it);
  openSheet(`
    <h3>${esc(it.name)}</h3>
    ${t ? `<p class="muted">Зібрано ${money(g)} з ${money(t)} (${pctOf(g, t)}%)</p>
    <div class="field"><label>Додати до цієї цілі, ${esc(state.currency)}</label><input id="fAdd" inputmode="decimal" placeholder="0"></div>
    <button class="btn" id="fAddBtn">Додати</button>
    <div class="field"><label>Або виправити, скільки зібрано всього</label><input id="fGot" inputmode="decimal" value="${g || ''}" placeholder="0"></div>
    <button class="btn ghost" id="fGotBtn">Зберегти суму</button>` : ''}
    <button class="btn ${t ? 'ghost' : ''}" id="fDone">${planDone(it) ? 'Зняти позначку «виконано»' : 'Позначити виконаним ✓'}</button>
  `, () => {
    const fin = () => { sheet.close(); savePlan(ym, items, true); cheerAfter(before, items); };
    const a = $('#fAddBtn', sheet); if (a) { setTimeout(() => $('#fAdd', sheet).focus(), 50);
      a.onclick = () => { const v = numVal('#fAdd'); if (!(v > 0)) return; it.got = g + v; fin(); }; }
    const gb = $('#fGotBtn', sheet); if (gb) gb.onclick = () => { const v = numVal('#fGot'); it.got = v > 0 ? v : 0; if (t && it.got < t) it.done = false; fin(); };
    $('#fDone', sheet).onclick = () => {
      if (planDone(it)) { it.done = false; if (t && planGot(it) >= t) it.got = 0; } else it.done = true;
      fin();
    };
  });
}
function openDistribute(ym, amount) {
  const items = copyPlan(ym);
  const before = copyPlan(ym);
  const rows = items.map((p, i) => ({ i, name: p.name, left: planTarget(p) - planGot(p), ok: !isGoalItem(p) && !planDone(p) && planTarget(p) > 0 }))
    .filter(r => r.ok).concat(goalRows(ym).filter(r => !r.done && r.goal).map(r => ({ goal: r.goal, name: r.name, left: r.amount - r.got, cur: r.cur })));
  if (!rows.length) return;
  openSheet(`
    <h3>Розподілити гроші</h3>
    <p class="muted small">Впишіть, скільки з цих грошей іде на кожну ціль. 🎯 означає, що гроші одразу підуть у скарбничку. Залишок просто лишається у вас.</p>
    <div class="field"><label>Скільки розподіляєте, ${esc(state.currency)}</label><input id="dTotal" inputmode="decimal" value="${amount || ''}" placeholder="наприклад, 1000"></div>
    <div id="dRows">${rows.map((r, k) => `<div class="split-row"><div><div>${r.goal ? '🎯 ' : ''}${esc(r.name)}</div><div class="small muted">ще потрібно ${money(r.left, r.cur)}</div></div>
        <input data-k="${k}" inputmode="decimal" placeholder="0 ${esc(curSym(r.cur))}"></div>`).join('')}</div>
    <div class="row split-left"><span class="muted">Залишилось розподілити</span><b id="dLeft">0</b></div>
    <button class="btn ghost" id="dAuto">Розкласти автоматично по черзі</button>
    <button class="btn" id="dSave">Зберегти</button>
  `, () => {
    const val = el => { const v = parseFloat(String(el.value).replace(/\s/g, '').replace(',', '.')); return v > 0 ? v : 0; };
    const inputs = [...sheet.querySelectorAll('#dRows input')];
    const upd = () => {
      const left = val($('#dTotal', sheet)) - inputs.reduce((s, el) => s + toMain(val(el), rows[+el.dataset.k].cur), 0);
      $('#dLeft', sheet).textContent = (left < 0 ? '−' : '') + money(Math.abs(left));
      $('#dLeft', sheet).className = left < 0 ? 'exp' : '';
    };
    sheet.querySelectorAll('input').forEach(el => el.oninput = upd);
    upd();
    setTimeout(() => (amount ? inputs[0] : $('#dTotal', sheet)).focus(), 50);
    $('#dAuto', sheet).onclick = () => {
      let rest = val($('#dTotal', sheet));
      inputs.forEach(el => { const r = rows[+el.dataset.k], need = toMain(r.left, r.cur); const put = Math.min(need, rest); el.value = put > 0 ? Math.round((r.cur && r.cur !== mainCur() ? put / toMain(1, r.cur) : put) * 100) / 100 : ''; rest -= Math.max(put, 0); });
      upd();
    };
    $('#dSave', sheet).onclick = () => {
      let anyPlan = false; const moves = [];
      inputs.forEach(el => {
        const v = val(el); if (!v) return;
        const r = rows[+el.dataset.k];
        if (r.goal) moves.push({ jar: M().jars.find(j => j.id === r.goal), amount: v });
        else { const p = items[r.i]; p.got = planGot(p) + v; anyPlan = true; }
      });
      sheet.close();
      const planStep = () => { if (anyPlan) { const cur = copyPlan(ym); items.forEach((p, i) => { if (cur[i]) cur[i].got = p.got; }); savePlan(ym, cur, true); } };
      let cheered = false;
      if (moves.length) cheered = jarPut(moves.filter(m => m.jar), planStep); else planStep();
      if (anyPlan && !cheered) cheerAfter(before, items);
    };
  });
}

// після нового доходу одразу пропонуємо розкласти його між цілями плану
function offerSplit(isNew, type, date, amount) {
  if (!isNew || type !== 'income') return;
  const ym = date.slice(0, 7);
  if (planOf(ym).some(p => !planDone(p) && planTarget(p) > 0) || goalRows(ym).some(r => !r.done)) setTimeout(() => openDistribute(ym, amount), 250);
}
function openPlanEdit(ym) {
  let rows = planOf(ym).map(p => Object.assign({}, p));
  const prev = prevPlan(ym);
  if (!rows.length) rows = [{ name: '', amount: '' }];
  const draw = () => {
    $('#planRows', sheet).innerHTML = rows.map((r, i) => `<div class="plan-edit-row" data-i="${i}">
      <input class="pn" value="${esc(r.name)}" placeholder="Що зробити, напр. відкласти на машину">
      <input class="pa" value="${esc(r.amount)}" inputmode="decimal" placeholder="Сума">
      <button class="icon-btn" data-del="${i}" aria-label="Прибрати пункт">×</button></div>`).join('');
    sheet.querySelectorAll('[data-del]').forEach(b => b.onclick = () => { collect(); rows.splice(+b.dataset.del, 1); if (!rows.length) rows.push({ name: '', amount: '' }); draw(); });
  };
  const collect = () => sheet.querySelectorAll('.plan-edit-row').forEach((el, i) => { rows[i].name = $('.pn', el).value; rows[i].amount = $('.pa', el).value; });
  openSheet(`
    <h3>План на ${esc(monthName(ym))}</h3>
    <p class="muted small">Кожен рядок це один пункт. Сума не обовʼязкова.</p>
    <div id="planRows"></div>
    <button class="btn ghost" id="planAdd">+ Додати пункт</button>
    ${prev.length ? '<button class="btn ghost" id="planCopy">Взяти план з минулого місяця</button>' : ''}
    <button class="btn" id="planSave">Зберегти план</button>
  `, () => {
    draw();
    $('#planAdd', sheet).onclick = () => { collect(); rows.push({ name: '', amount: '' }); draw(); $('.plan-edit-row:last-child .pn', sheet).focus(); };
    const cp = $('#planCopy', sheet);
    if (cp) cp.onclick = () => { rows = prev.map(p => ({ name: p.name, amount: p.amount, done: false, got: 0 })); draw(); };
    $('#planSave', sheet).onclick = () => {
      collect();
      const items = rows.filter(r => r.name.trim()).map(r => ({ name: r.name.trim(), amount: String(r.amount).trim(), done: !!r.done, got: r.got || 0 }));
      sheet.close();
      savePlan(ym, items, true);
    };
  });
}

/* ---------- вітання, коли пункт виконано ---------- */
const CHEERS = ['Так тримати!', 'Чудова робота!', 'Ще один крок до мети!', 'Ви молодець!', 'Гроші під контролем!', 'Супер, рухаємось далі!'];
function celebrate(item, all) {
  document.querySelectorAll('.cheer').forEach(x => x.remove());
  const el = document.createElement('div');
  el.className = 'cheer' + (all ? ' big' : '');
  const colors = ['#a78bfa', '#22d3ee', '#f472b6', '#facc15', '#34d399', '#fb923c'];
  const bits = Array.from({ length: all ? 70 : 36 }, () => {
    const x = (Math.random() * 2 - 1) * (all ? 48 : 34), y = -(20 + Math.random() * (all ? 60 : 40)), r = Math.random() * 720 - 360;
    return `<i style="--x:${x}vw;--y:${y}vh;--r:${r}deg;--d:${(Math.random() * .25).toFixed(2)}s;background:${colors[Math.floor(Math.random() * colors.length)]}"></i>`;
  }).join('');
  el.innerHTML = `<div class="confetti">${bits}</div><div class="cheer-box">
    <div class="cheer-emoji">${item.emoji || (all ? '🏆' : '🎉')}</div>
    <div class="cheer-title">${item.title || (all ? 'Весь план виконано!' : 'Вітаю!')}</div>
    <div class="cheer-text">${item.text || (all ? 'Ви закрили всі пункти цього місяця. Неймовірно!' : `«${esc(item.name)}» виконано. ${CHEERS[Math.floor(Math.random() * CHEERS.length)]}`)}</div></div>`;
  document.body.appendChild(el);
  try { navigator.vibrate && navigator.vibrate(all ? [40, 60, 40, 60, 80] : 40); } catch (e) {}
  const close = () => { el.classList.add('out'); setTimeout(() => el.remove(), 300); };
  el.onclick = close;
  setTimeout(close, all ? 4200 : 2600);
}

function renderFixed() {
  $('#title').textContent = 'Сталі витрати';
  const sum = M().fixed.reduce((s, f) => s + (f.amount || 0), 0);
  view.innerHTML = `
    <div class="card"><h2>Щомісяця потрібно</h2><div class="big">${money(sum)}</div></div>
    <div class="card"><div class="row"><h2 style="margin:0">Список</h2>${M().fixed.length ? '<button class="link-btn" id="editAllFixed">✏️ Редагувати все</button>' : ''}</div>
    <ul class="list fixed-list">${M().fixed.map((f, i) => `<li data-i="${i}"><span>${esc(f.name)}</span><b>${money(f.amount || 0)}</b><span class="edit-ico" aria-hidden="true">✏️</span></li>`).join('') || '<p class="muted">Поки порожньо.</p>'}</ul>
    <button class="btn ghost" id="addFixed">+ Додати сталу витрату</button>
    ${sheetMode() ? '<p class="muted small">Натисніть на витрату, щоб змінити суму чи назву. Зміни запишуться в таблицю для цього й наступних місяців.</p>' : ''}</div>`;
  view.querySelectorAll('li[data-i]').forEach(li => li.onclick = () => openFixed(+li.dataset.i));
  $('#addFixed').onclick = () => openFixed(-1);
  if ($('#editAllFixed')) $('#editAllFixed').onclick = openFixedAll;
}

function renderJars() {
  $('#title').textContent = 'Цілі';
  const jars = M().jars;
  const all = jars.reduce((s, j) => s + toMain(jarTotal(j), j.cur), 0);
  const month = jars.reduce((s, j) => s + toMain(jarMonthSaved(j), j.cur), 0);
  const ym = todayISO().slice(0, 7);
  view.innerHTML = `
    <div class="card jars-sum">
      <div><div class="label">Відкладено всього</div><div class="big">${money(all)}</div></div>
      <div><div class="label">За ${esc(monthName(ym).split(' ')[0])}</div><div class="val ${month < 0 ? 'exp' : 'inc'}">${month < 0 ? '−' : '+'}${money(Math.abs(month))}</div></div>
    </div>
    <div class="jars-grid">${jars.map(j => {
      const g = goalInfo(j);
      const last = j.entries.filter(e => e.date.startsWith(ym) && !(e.date === ym + '-01' && e === j.entries[0] && j.monthSaved !== undefined))
        .sort((a, b) => b.date.localeCompare(a.date)).slice(0, 4);
      return `<div class="card jar ${g.reached ? 'reached' : ''}">
        <div class="row"><h2 style="margin:0">${g.target ? '🎯' : '🐷'} ${esc(j.name)}</h2><button class="link-btn" data-edit="${esc(j.id)}">Змінити</button></div>
        <div class="big" style="margin:6px 0 2px">${money(g.total, j.cur)}</div>${j.cur && j.cur !== mainCur() ? `<div class="small muted">≈ ${money(toMain(g.total, j.cur))} за курсом НБП</div>` : ''}
        ${g.target ? `<div class="plan-bar"><i style="width:${g.pct}%"></i></div>
          <div class="small muted" style="margin-top:4px">${g.reached ? 'Ціль досягнута! 🏆' : `${g.pct}% з ${money(g.target, j.cur)} · ще ${money(g.left, j.cur)}`}${j.deadline ? ` · термін: ${esc(monthName(j.deadline).toLowerCase())}` : ''}</div>` : ''}
        <div class="jar-month">
          ${g.perMonth && !g.reached ? `<div class="row small"><span>Цього місяця відкладено: <b>${money(g.put, j.cur)}</b> з ${money(g.perMonth, j.cur)}</span><b>${g.monthPct}%</b></div>
            <div class="plan-bar thin"><i style="width:${g.monthPct}%"></i></div>
            <button class="link-btn small" data-plan-goal="${esc(j.id)}">Змінити суму на цей місяць</button>`
          : `<div class="small muted">Цього місяця: ${g.saved < 0 ? '−' : '+'}${money(Math.abs(g.saved), j.cur)}</div>
            ${!g.reached ? `<button class="link-btn small" data-plan-goal="${esc(j.id)}">+ Запланувати суму на цей місяць</button>` : ''}`}
          ${g.target && !g.reached && j.deadline ? `<div class="small muted">До терміну: ${g.monthsLeft} міс.</div>` : ''}
        </div>
        ${last.length ? `<ul class="list small">${last.map(e => `<li><span class="muted">${dayLabel(e.date)}</span><b class="${e.amount < 0 ? 'exp' : 'inc'}">${e.amount < 0 ? '−' : '+'}${money(Math.abs(e.amount), j.cur)}</b></li>`).join('')}</ul>` : ''}
        <div class="pair"><button class="btn" data-put="${esc(j.id)}">Відкласти</button><button class="btn ghost" data-take="${esc(j.id)}">Забрати</button></div>
      </div>`;
    }).join('')}</div>
    <button class="btn ghost" id="addJar">+ Нова ціль або скарбничка</button>`;
  view.querySelectorAll('[data-put]').forEach(b => b.onclick = () => openJarMove(b.dataset.put, 1));
  view.querySelectorAll('[data-take]').forEach(b => b.onclick = () => openJarMove(b.dataset.take, -1));
  view.querySelectorAll('[data-edit]').forEach(b => b.onclick = () => openGoal(b.dataset.edit));
  view.querySelectorAll('[data-plan-goal]').forEach(b => b.onclick = () => openGoalPlan(b.dataset.planGoal));
  $('#addJar').onclick = () => openGoal(null);
}

// витрати місяця по категоріях
function catTotals(ym) {
  const sums = {};
  monthTx(ym).filter(t => t.type === 'expense').forEach(t => txItems(t).forEach(it => { const c = itemCat(it, 'expense'); sums[c] = (sums[c] || 0) + (Number(it.amount) || 0); }));
  return sums;
}
const CAT_COLORS = { food: '#22d3ee', transport: '#34d399', cafe: '#f472b6', home: '#a78bfa', health: '#fb7185', fun: '#facc15', clothes: '#60a5fa', other: '#94a3b8' };
function catCard(ym) {
  const sums = catTotals(ym), prev = catTotals(shiftMonth(ym, -1));
  const rows = Object.entries(sums).filter(x => x[1] > 0).sort((a, b) => b[1] - a[1]);
  const total = rows.reduce((s, x) => s + x[1], 0);
  const max = rows.length ? rows[0][1] : 1;
  const diffs = CATS.map(c => [c, (sums[c[0]] || 0) - (prev[c[0]] || 0)]).filter(x => Math.abs(x[1]) >= 1 && (prev[x[0][0]] || 0) > 0).sort((a, b) => Math.abs(b[1]) - Math.abs(a[1])).slice(0, 3);
  const unc = (sums.other || 0) / (total || 1);
  return `<div class="month-nav"><button id="prevS" aria-label="Попередній місяць">‹</button><div class="name">${monthName(ym)}</div><button id="nextS" aria-label="Наступний місяць">›</button></div>
    <div class="card"><div class="row"><h2 style="margin:0">На що пішли гроші</h2><b class="exp">−${money(total)}</b></div>
    ${rows.length ? `<div class="stack">${rows.map(([c, v]) => `<i style="width:${v / total * 100}%;background:${CAT_COLORS[c] || '#94a3b8'}"></i>`).join('')}</div>
    <ul class="list">${rows.map(([c, v]) => { const k = catById(c) || ['', '📦', 'Інше']; return `<li class="cat-line"><span class="cat-ico">${k[1]}</span><div class="goal-mini-body"><div class="row"><span>${esc(k[2])}</span><b>${money(v)}</b></div>
      <div class="plan-bar thin"><i style="width:${v / max * 100}%;background:${CAT_COLORS[c] || '#94a3b8'}"></i></div><div class="small muted">${Math.round(v / total * 100)}% витрат</div></div></li>`; }).join('')}</ul>
    ${unc > 0.3 ? '<p class="muted small" style="margin:8px 0 0">Багато витрат без категорії. Вибирайте категорію, коли додаєте запис, і картина стане точнішою.</p>' : ''}`
    : '<p class="muted">У цьому місяці витрат немає.</p>'}</div>
    ${diffs.length ? `<div class="card"><h2>Порівняно з минулим місяцем</h2><ul class="list">${diffs.map(([c, d]) => `<li><span>${c[1]} ${esc(c[2])}</span><b class="${d > 0 ? 'exp' : 'inc'}">${d > 0 ? '+' : '−'}${money(Math.abs(d))} ${d > 0 ? '↑' : '↓'}</b></li>`).join('')}</ul></div>` : ''}`;
}

function renderStats() {
  $('#title').textContent = 'Статистика';
  const months = monthsAll().filter(m => monthTx(m).length);
  const data = months.map(m => ({ m, ...totals(monthTx(m)) }));
  const full = data.filter(d => d.m !== todayISO().slice(0, 7));
  const avg = k => full.length ? full.reduce((s, d) => s + d[k], 0) / full.length : 0;
  view.innerHTML = `
    <div class="stats-cats">${catCard(statCursor)}</div>
    <div class="pair" style="margin-bottom:12px">
      <div class="card"><div class="label">Середній дохід на місяць</div><div class="val inc">${money(avg('inc'))}</div></div>
      <div class="card"><div class="label">Середні витрати на місяць</div><div class="val exp">${money(avg('exp'))}</div></div>
    </div>
    <div class="card chart"><h2>Доходи і витрати по місяцях</h2>
      <div class="legend"><span><i style="background:var(--income)"></i>Дохід</span><span><i style="background:var(--expense)"></i>Витрати</span></div>
      <div class="chart-wrap">${barChart(data)}</div>
      <div class="tip" id="tip"><span class="muted">Натисніть на місяць, щоб побачити суми.</span></div>
    </div>
    <div class="card"><h2>Таблиця</h2><ul class="list small">${[...data].reverse().map(d => `<li><span>${monthName(d.m)}</span><span><span class="inc">+${money(d.inc)}</span> &nbsp; <span class="exp">−${money(d.exp)}</span></span></li>`).join('')}</ul></div>`;
  $('#prevS').onclick = () => { statCursor = shiftMonth(statCursor, -1); render(); };
  $('#nextS').onclick = () => { statCursor = shiftMonth(statCursor, 1); render(); };
  view.querySelectorAll('.hit').forEach(h => h.onclick = h.onmouseenter = () => {
    view.querySelectorAll('.hit').forEach(x => x.classList.remove('sel')); h.classList.add('sel');
    const d = data[+h.dataset.i];
    $('#tip').innerHTML = `<b>${monthName(d.m)}</b><br><span class="inc">Дохід +${money(d.inc)}</span> · <span class="exp">Витрати −${money(d.exp)}</span>`;
  });
}

function barChart(data) {
  if (!data.length) return '<p class="muted">Немає даних.</p>';
  const W = 340, H = 200, padL = 34, padB = 22, padT = 8;
  const max = Math.max(...data.map(d => Math.max(d.inc, d.exp)), 1);
  const step = Math.pow(10, Math.floor(Math.log10(max)));
  const top = Math.ceil(max / step) * step;
  const y = v => padT + (H - padT - padB) * (1 - v / top);
  const slot = (W - padL) / data.length;
  const bw = Math.max(2, Math.min(14, (slot - 6) / 2));
  const r = Math.min(4, bw / 2);
  const bar = (x, v, cls) => {
    const h = Math.max(0, y(0) - y(v)); if (!h) return '';
    const rr = Math.min(r, h);
    return `<path class="${cls}" d="M${x},${y(0)} V${y(v) + rr} Q${x},${y(v)} ${x + rr},${y(v)} H${x + bw - rr} Q${x + bw},${y(v)} ${x + bw},${y(v) + rr} V${y(0)} Z"/>`;
  };
  let g = '';
  for (let i = 0; i <= 4; i++) {
    const v = top * i / 4;
    g += `<line class="grid" x1="${padL}" x2="${W}" y1="${y(v)}" y2="${y(v)}"/><text class="axis" x="${padL - 4}" y="${y(v) + 3}" text-anchor="end">${v >= 1000 ? Math.round(v / 1000) + 'к' : v}</text>`;
  }
  data.forEach((d, i) => {
    const cx = padL + slot * i + slot / 2;
    g += `<rect class="hit" data-i="${i}" x="${padL + slot * i}" y="${padT}" width="${slot}" height="${H - padT}"/>`;
    g += bar(cx - bw - 1, d.inc, 'b-inc') + bar(cx + 1, d.exp, 'b-exp');
    if (data.length <= 8 || i % 2 === 0 || i === data.length - 1)
      g += `<text class="axis" x="${cx}" y="${H - 6}" text-anchor="middle">${monthName(d.m, true)}</text>`;
  });
  return `<svg viewBox="0 0 ${W} ${H}" role="img" aria-label="Доходи і витрати по місяцях" style="pointer-events:auto">${g}</svg>`;
}

/* ---------- вікна ---------- */
function openSheet(html, onReady) {
  sheet.innerHTML = html;
  sheet.showModal();
  sheet.onclick = e => { if (e.target === sheet) sheet.close(); };
  onReady && onReady();
}
function numVal(sel) { return parseFloat(String($(sel, sheet).value).replace(/\s/g, '').replace(',', '.')); }

// часті назви для підказок: сталі витрати і те, що ви часто пишете
function frequentNames(type) {
  const cnt = {};
  [...M().transactions].sort((a, b) => b.date.localeCompare(a.date)).slice(0, 150).filter(t => t.type === type)
    .forEach(t => txItems(t).forEach(it => { const n = (it.name || '').trim(); if (n && n.length < 30) cnt[n] = (cnt[n] || 0) + 1; }));
  const fx = type === 'expense' ? M().fixed.map(f => f.name) : [];
  const top = Object.entries(cnt).sort((a, b) => b[1] - a[1]).map(x => x[0]).filter(n => !fx.some(f => normName(f) === normName(n)));
  return { fixed: fx.slice(0, 6), top: top.slice(0, 6) };
}

function openTx(t) {
  const isNew = !t;
  t = t || { type: 'expense', amount: '', date: todayISO(), note: '' };
  if (t.pending) return;
  let type = t.type;
  // запис з таблиці це сума за весь день: його можна лише виправити, без категорії
  const daySum = !isNew && t.sheet;
  let cat = isNew ? '' : (t.cat || catOfText(t.note));
  let note = isNew ? '' : stripCat(t.note);
  openSheet(`
    <h3>${isNew ? 'Новий запис' : 'Змінити запис'}</h3>
    ${daySum ? '<p class="muted small">Це сума за весь день з вашої таблиці.</p>' : ''}
    <div class="seg"><button id="tExp">Витрата</button><button id="tInc">Дохід</button></div>
    <input id="fAmt" class="amt-in" inputmode="decimal" value="${t.amount}" placeholder="0" aria-label="Сума, ${esc(state.currency)}">
    <div class="amt-cur muted">${esc(state.currency)}</div>
    ${daySum ? '' : `<div class="label">Категорія</div><div class="chips" id="fCats"></div>
    <div id="fPills"></div>`}
    <div class="pair">
      <div class="field"><label>Дата</label><input id="fDate" type="date" value="${t.date}"></div>
      <div class="field"><label>Примітка</label><input id="fNote" value="${esc(note)}" placeholder="не обовʼязково"></div>
    </div>
    <button class="btn" id="fSave">Зберегти</button>
    ${isNew ? '' : '<button class="btn danger" id="fDel">Видалити запис</button>'}
  `, () => {
    const drawCats = () => {
      const box = $('#fCats', sheet); if (!box) return;
      const list = type === 'income' ? INC_CATS : CATS;
      if (cat && !list.some(c => c[0] === cat)) cat = '';
      box.innerHTML = list.map(c => `<button class="chip ${cat === c[0] ? 'on' : ''}" data-cat="${c[0]}"><span>${c[1]}</span>${esc(c[2])}</button>`).join('');
      box.querySelectorAll('[data-cat]').forEach(b => b.onclick = () => { cat = cat === b.dataset.cat ? '' : b.dataset.cat; drawCats(); });
      const fr = frequentNames(type), pills = $('#fPills', sheet);
      const all = fr.fixed.map(n => ['fx', n]).concat(fr.top.map(n => ['', n]));
      pills.innerHTML = all.length ? `<div class="label">${type === 'expense' ? 'Сталі витрати і те, що ви часто пишете' : 'Часто пишете'}</div><div class="pills">${all.map(([k, n]) => `<button class="pill ${k}" data-name="${esc(n)}">${esc(n)}</button>`).join('')}</div>` : '';
      pills.querySelectorAll('[data-name]').forEach(b => b.onclick = () => {
        $('#fNote', sheet).value = b.dataset.name;
        if (b.classList.contains('fx')) { cat = 'home'; const f = M().fixed.find(x => x.name === b.dataset.name); if (f && !$('#fAmt', sheet).value) $('#fAmt', sheet).value = f.amount; drawCats(); }
      });
    };
    const paint = () => { $('#tExp', sheet).className = type === 'expense' ? 'on-exp' : ''; $('#tInc', sheet).className = type === 'income' ? 'on-inc' : ''; drawCats(); };
    paint();
    $('#tExp', sheet).onclick = () => { type = 'expense'; paint(); };
    $('#tInc', sheet).onclick = () => { type = 'income'; paint(); };
    if (isNew) setTimeout(() => $('#fAmt', sheet).focus(), 50);
    $('#fSave', sheet).onclick = () => {
      const amount = numVal('#fAmt');
      if (!(amount > 0)) { $('#fAmt', sheet).focus(); return; }
      const date = $('#fDate', sheet).value || todayISO();
      const plain = $('#fNote', sheet).value.trim();
      const c = catById(cat);
      const note = daySum ? t.note : (c ? c[1] + ' ' + (plain || c[2]) : plain);
      if (sheetMode()) {
        sheet.close();
        if (isNew) { offerSplit(isNew, type, date, amount); return sheetRun('add', { date, type, amount, note }); }
        if (t.date === date && t.type === type) return sheetRun('set', { date, type, amount, row: t.row });
        return sheetRun('set', { date: t.date, type: t.type, amount: 0, row: t.row }).then(ok => ok && sheetRun('add', { date, type, amount, note }));
      }
      if (isNew) state.transactions.push({ id: uid(), date, type, amount, note, cat, createdAt: Date.now() });
      else {
        // запис зі старої таблиці вже врахований у залишку: якщо його змінюють, правимо точку відліку
        if (!((t.createdAt || 0) > state.balanceAnchor.at)) state.balanceAnchor.amount += (type === 'income' ? amount : -amount) - signed(t);
        Object.assign(t, { date, type, amount, note, cat });
      }
      save(); sheet.close(); render();
      offerSplit(isNew, type, date, amount);
    };
    const d = $('#fDel', sheet); if (d) d.onclick = () => {
      if (!confirm('Видалити цей запис?')) return;
      if (sheetMode()) { sheet.close(); return sheetRun('set', { date: t.date, type: t.type, amount: 0, row: t.row }); }
      if (!((t.createdAt || 0) > state.balanceAnchor.at)) state.balanceAnchor.amount -= signed(t);
      state.transactions = state.transactions.filter(x => x !== t);
      save(); sheet.close(); render();
    };
  });
}

function openFixed(i) {
  const list = M().fixed.map(x => ({ name: x.name, amount: x.amount || 0 }));
  const f = i >= 0 ? list[i] : { name: '', amount: '' };
  openSheet(`
    <h3>${i >= 0 ? 'Змінити' : 'Нова стала витрата'}</h3>
    <div class="field"><label>Назва</label><input id="fName" value="${esc(f.name)}" placeholder="наприклад, квартира"></div>
    <div class="field"><label>Сума на місяць, ${esc(state.currency)}</label><input id="fAmt" inputmode="decimal" value="${f.amount}"></div>
    <button class="btn" id="fSave">Зберегти</button>
    ${i >= 0 ? '<button class="btn danger" id="fDel">Видалити</button>' : ''}
  `, () => {
    $('#fSave', sheet).onclick = () => {
      const name = $('#fName', sheet).value.trim(), amount = numVal('#fAmt');
      if (!name || !(amount >= 0)) return;
      if (i >= 0) list[i] = { name, amount }; else list.push({ name, amount });
      saveFixed(list);
    };
    if (i < 0) setTimeout(() => $('#fName', sheet).focus(), 50);
    const d = $('#fDel', sheet); if (d) d.onclick = () => { if (!confirm('Видалити «' + f.name + '»?')) return; list.splice(i, 1); saveFixed(list); };
  });
}

// усі сталі витрати в одному вікні: можна змінити будь-яку назву й суму, прибрати чи додати рядок
function openFixedAll() {
  let rows = M().fixed.map(x => ({ name: x.name, amount: x.amount || 0 }));
  const collect = () => sheet.querySelectorAll('.plan-edit-row').forEach((el, i) => { rows[i].name = $('.pn', el).value; rows[i].amount = $('.pa', el).value; });
  const draw = () => {
    $('#fxRows', sheet).innerHTML = rows.map((r, i) => `<div class="plan-edit-row">
      <input class="pn" value="${esc(r.name)}" placeholder="Назва"><input class="pa" value="${esc(r.amount)}" inputmode="decimal" placeholder="Сума">
      <button class="icon-btn" data-del="${i}" aria-label="Прибрати">×</button></div>`).join('');
    sheet.querySelectorAll('[data-del]').forEach(b => b.onclick = () => { collect(); rows.splice(+b.dataset.del, 1); draw(); upd(); });
    sheet.querySelectorAll('#fxRows input').forEach(el => el.oninput = upd);
  };
  const upd = () => { collect(); $('#fxSum', sheet).textContent = money(rows.reduce((s, r) => s + (parseFloat(String(r.amount).replace(/\s/g, '').replace(',', '.')) || 0), 0)); };
  openSheet(`
    <h3>Сталі витрати</h3>
    <p class="muted small">Змініть будь-яку назву чи суму. × прибирає рядок.</p>
    <div id="fxRows"></div>
    <button class="btn ghost" id="fxAdd">+ Додати рядок</button>
    <div class="row split-left"><span class="muted">Разом щомісяця</span><b id="fxSum"></b></div>
    <button class="btn" id="fxSave">Зберегти все</button>
  `, () => {
    draw(); upd();
    $('#fxAdd', sheet).onclick = () => { collect(); rows.push({ name: '', amount: '' }); draw(); $('.plan-edit-row:last-child .pn', sheet).focus(); };
    $('#fxSave', sheet).onclick = () => {
      collect();
      saveFixed(rows.filter(r => r.name.trim()).map(r => ({ name: r.name.trim(), amount: parseFloat(String(r.amount).replace(/\s/g, '').replace(',', '.')) || 0 })));
    };
  });
}
function saveFixed(list) {
  sheet.close();
  if (sheetMode()) { sheetModel.fixed = list; render(); return sheetRun('fixed', { items: list }); }
  state.fixed = list; save(); render();
}

function openJarMove(id, dir, amount) {
  const j = M().jars.find(x => x.id === id);
  if (!j) return;
  openSheet(`
    <h3>${dir > 0 ? 'Відкласти в' : 'Забрати з'} «${esc(j.name)}»</h3>
    <div class="field"><label>Сума, ${esc(state.currency)}</label><input id="fAmt" inputmode="decimal" placeholder="0" value="${amount || ''}"></div>
    <div class="field"><label>Дата</label><input id="fDate" type="date" value="${todayISO()}"></div>
    <button class="btn" id="fSave">Зберегти</button>
  `, () => {
    setTimeout(() => $('#fAmt', sheet).focus(), 50);
    $('#fSave', sheet).onclick = () => {
      const v = numVal('#fAmt'); if (!(v > 0)) return;
      sheet.close();
      jarPut([{ jar: j, amount: dir * v, date: $('#fDate', sheet).value || todayISO() }]);
    };
  });
}
// записати рух грошей у скарбнички (одну або кілька) і привітати, якщо ціль місяця чи вся ціль виконана
function jarPut(moves, after) {
  const before = moves.map(m => goalInfo(m.jar));
  const cheers = moves.map((m, i) => {
    const b = before[i], g = { ...b, total: b.total + m.amount, put: b.put + m.amount };
    if (m.amount <= 0) return null;
    if (b.target && !b.reached && g.total >= b.target) return { all: true, emoji: '🏆', title: 'Ціль досягнута!', text: `«${esc(m.jar.name)}»: зібрано всю суму ${money(b.target, m.jar.cur)}. Неймовірно!` };
    if (b.perMonth && !b.monthDone && g.put >= b.perMonth) return { all: false, title: 'Вітаю!', text: `План цього місяця для «${esc(m.jar.name)}» виконано. ${CHEERS[Math.floor(Math.random() * CHEERS.length)]}` };
    return null;
  }).filter(Boolean);
  if (sheetMode()) {
    let chain = Promise.resolve(true);
    moves.forEach(m => { chain = chain.then(ok => ok && sheetRun('jar', { jar: m.jar.name, date: m.date || todayISO(), amount: m.amount })); });
    if (after) chain.then(ok => ok && after());
  } else {
    moves.forEach(m => m.jar.entries.push({ date: m.date || todayISO(), amount: m.amount }));
    save(); render();
    if (after) after();
  }
  if (cheers.length) celebrate(cheers[0], cheers[0].all);
  return cheers.length > 0;
}

// скільки відкласти в скарбничку саме цього місяця: вирішуєте самі
function openGoalPlan(id) {
  const j = M().jars.find(x => x.id === id); if (!j) return;
  const g = goalInfo(j);
  openSheet(`
    <h3>«${esc(j.name)}» цього місяця</h3>
    ${g.target ? `<p class="muted small">Зібрано ${money(g.total, j.cur)} з ${money(g.target, j.cur)}${j.deadline ? `, до терміну ${g.monthsLeft} міс.` : ''}. Вже відкладено цього місяця: ${money(g.put, j.cur)}.</p>` : ''}
    <div class="field"><label>Скільки хочу відкласти цього місяця, ${esc(curSym(j.cur))}</label><input id="gpAmt" inputmode="decimal" value="${g.perMonth || ''}" placeholder="0 — не планую"></div>
    <button class="btn" id="gpSave">Зберегти</button>
    ${g.perMonth ? '<button class="btn ghost" id="gpDel">Цього місяця не відкладаю</button>' : ''}
  `, () => {
    setTimeout(() => $('#gpAmt', sheet).focus(), 50);
    $('#gpSave', sheet).onclick = () => { const v = numVal('#gpAmt') || 0; sheet.close(); setGoalMonthPlan(j, v); };
    const d = $('#gpDel', sheet); if (d) d.onclick = () => { sheet.close(); setGoalMonthPlan(j, 0); };
  });
}

function openGoal(id) {
  const j = id ? M().jars.find(x => x.id === id) : null;
  const g = j ? goalInfo(j) : { total: 0, saved: 0 };
  openSheet(`
    <h3>${j ? 'Змінити «' + esc(j.name) + '»' : 'Нова ціль'}</h3>
    <div class="field"><label>Назва</label><input id="gName" value="${esc(j ? j.name : '')}" placeholder="наприклад, Машина"></div>
    <div class="field"><label>Валюта скарбнички</label><div class="seg cur-seg">${Object.entries(CUR).map(([c, x]) => `<button data-cur="${c}" class="${((j && j.cur) || mainCur()) === c ? 'on' : ''}">${x.sym} ${x.name}</button>`).join('')}</div></div>
    <div class="pair">
      <div class="field"><label>Є всього зараз</label><input id="gTotal" inputmode="decimal" value="${g.total || ''}" placeholder="0"></div>
      <div class="field"><label>З них цього місяця</label><input id="gMonth" inputmode="decimal" value="${g.saved || ''}" placeholder="0"></div>
    </div>
    <p class="muted small">Ціль і термін не обовʼязкові. Вони потрібні, щоб бачити прогрес до мети.</p>
    <div class="pair">
      <div class="field"><label>Ціль (сума)</label><input id="gTarget" inputmode="decimal" value="${j && j.target ? j.target : ''}" placeholder="наприклад, 8000"></div>
      <div class="field"><label>До якого місяця</label><input id="gDeadline" type="month" value="${j && j.deadline ? j.deadline : ''}" min="${todayISO().slice(0, 7)}"></div>
    </div>
    <div class="field"><label>Скільки планую відкласти цього місяця (не обовʼязково)</label><input id="gPlan" inputmode="decimal" value="${j && g.perMonth ? g.perMonth : ''}" placeholder="0 — не планую"></div>
    <p class="muted small">Ця сума зʼявиться в плані місяця з позначкою 🎯. Кожного місяця ви вирішуєте самі, скільки відкласти.</p>
    <button class="btn" id="gSave">Зберегти</button>
    ${j ? '<button class="btn danger" id="gDel">Видалити</button>' : ''}
  `, () => {
    let gcur = (j && j.cur) || mainCur();
    sheet.querySelectorAll('[data-cur]').forEach(b => b.onclick = () => { gcur = b.dataset.cur; sheet.querySelectorAll('[data-cur]').forEach(x => x.classList.toggle('on', x === b)); });
    if (!j) setTimeout(() => $('#gName', sheet).focus(), 50);
    $('#gSave', sheet).onclick = () => {
      const name = $('#gName', sheet).value.trim();
      if (!name) { $('#gName', sheet).focus(); return; }
      if (M().jars.some(x => x !== j && x.name === name)) { alert('Скарбничка з такою назвою вже є.'); return; }
      const total = numVal('#gTotal') || 0, month = numVal('#gMonth') || 0, target = numVal('#gTarget') || 0, deadline = $('#gDeadline', sheet).value || '';
      const planned = numVal('#gPlan') || 0, oldPlanned = j ? goalInfo(j).perMonth : 0, oldName = j ? j.name : '';
      sheet.close();
      const cur = gcur === mainCur() && !(j && j.cur) ? '' : gcur;
      // план на місяць міняємо, лише якщо змінилась сума, назва або валюта
      const planStep = () => {
        if (planned === oldPlanned && name === oldName && !(planned && j && (j.cur || '') !== cur)) return;
        const jj = M().jars.find(x => x.name === name);
        if (jj) setGoalMonthPlan(jj, planned, oldName);
      };
      if (sheetMode()) return sheetRun('goal', { name, oldName, total, month, target, deadline, cur }).then(ok => ok && planStep());
      const ym = todayISO().slice(0, 7);
      const jj = j || (state.jars.push({ id: uid(), name, entries: [] }), state.jars[state.jars.length - 1]);
      Object.assign(jj, { name, target, deadline, goal: '', cur });
      // виправляємо суми записом-коригуванням
      const gi = goalInfo(jj), dStart = (total - month) - (gi.total - gi.saved), dMonth = month - gi.saved;
      if (Math.abs(dStart) > 0.001) jj.entries.push({ date: shiftMonth(ym, -1) + '-01', amount: dStart });
      if (Math.abs(dMonth) > 0.001) jj.entries.push({ date: todayISO(), amount: dMonth });
      save(); render(); planStep();
    };
    const d = $('#gDel', sheet); if (d) d.onclick = () => {
      if (!confirm('Видалити «' + j.name + '»? Записи в минулих місяцях таблиці залишаться.')) return;
      sheet.close();
      setGoalMonthPlan(j, 0);
      if (sheetMode()) return sheetRun('goalDel', { name: j.name });
      state.jars = state.jars.filter(x => x !== j); save(); render();
    };
  });
}

function openSettings() {
  const sm = sheetMode();
  openSheet(`
    <h3>Налаштування</h3>
    ${state ? `<div class="label">Основна валюта</div>
    <div class="seg cur-seg" id="mainCur">${Object.entries(CUR).map(([c, x]) => `<button data-main-cur="${c}" class="${mainCur() === c ? 'on' : ''}">${x.sym} ${x.name}</button>`).join('')}</div>
    <p class="muted small" style="margin-top:6px">У ній показуються всі доходи й витрати. Суми не перераховуються, змінюється лише позначка валюти.${rates.nbp ? ` Курс для скарбничок: НБП від ${esc(rates.nbp)}.` : ''}</p>
    <div class="label">Оформлення</div>
    <div class="skins">${SKINS.map(([k, n, g]) => `<button data-skin-pick="${k}" class="${(document.documentElement.dataset.skin || 'base') === k ? 'on' : ''}"><i style="background:${g}"></i>${n}</button>`).join('')}</div>
    <div class="card" style="background:var(--bg);margin-top:12px"><h2>📗 Google Таблиця</h2>
      ${sm ? `<p class="small">Підключено. Усі зміни записуються у вашу таблицю, а зміни з таблиці зʼявляються тут.</p>
        <button class="btn" id="fSync">Оновити дані з таблиці</button>
        <button class="btn danger" id="fUnlink">Відключити таблицю</button>`
      : `<p class="small muted">Вставте адресу помічника і секретний код, які ви отримали під час налаштування.</p>
        <div class="field"><label>Адреса помічника</label><input id="fUrl" placeholder="https://script.google.com/macros/s/…/exec"></div>
        <div class="field"><label>Секретний код</label><input id="fTok"></div>
        <button class="btn" id="fLink">Підключити таблицю</button>`}
    </div>` : ''}
    ${state && !sm ? `<div class="field"><label>Скільки грошей у вас зараз насправді, ${curSym()}</label><input id="fBal" inputmode="decimal" value="${Math.round(balance() * 100) / 100}"></div>
    <button class="btn ghost" id="fBalSave">Виправити залишок</button>
    <button class="btn ghost" id="fExport">Зберегти копію даних</button>
    <button class="btn ghost" id="fImport">Завантажити дані з файлу</button>` : ''}
    <div class="field" style="margin-top:16px"><label>Пароль для входу (щоб входити з телефону через пошту і пароль)</label><input id="fPass" type="password" autocomplete="new-password" placeholder="щонайменше 6 символів"></div>
    <button class="btn ghost" id="fPassSave">${window.Cloud && window.Cloud.hasPassword() ? 'Змінити пароль' : 'Встановити пароль'}</button>
    <button class="btn ghost" id="fOut">Вийти з акаунта</button>
    <p class="muted small">Ви увійшли як ${esc(window.Cloud && window.Cloud.email() || '')}. Бачите свої дані тільки ви.</p>
  `, () => {
    const on = (id, f) => { const el = $(id, sheet); if (el) el.onclick = f; };
    sheet.querySelectorAll('[data-main-cur]').forEach(b => b.onclick = () => {
      state.mainCur = b.dataset.mainCur; state.currency = curSym(); save();
      sheet.querySelectorAll('[data-main-cur]').forEach(x => x.classList.toggle('on', x === b)); render();
    });
    sheet.querySelectorAll('[data-skin-pick]').forEach(b => b.onclick = () => {
      const k = b.dataset.skinPick; applySkin(k); state.skin = k; save();
      sheet.querySelectorAll('[data-skin-pick]').forEach(x => x.classList.toggle('on', x === b));
    });
    on('#fBalSave', () => {
      const v = numVal('#fBal'); if (isNaN(v)) return;
      state.balanceAnchor = { amount: v, at: Date.now() }; save(); sheet.close(); render();
    });
    on('#fExport', exportData);
    on('#fImport', () => {
      if (state && !confirm('Дані з файлу замінять те, що зараз у застосунку. Продовжити?')) return;
      $('#fileInput').click();
    });
    on('#fLink', async () => {
      const url = $('#fUrl', sheet).value.trim(), token = $('#fTok', sheet).value.trim();
      if (!/^https:\/\/script\.google\.com\/.+\/exec/.test(url)) { alert('Адреса має починатися з https://script.google.com/ і закінчуватися на /exec'); return; }
      if (!token) { alert('Вставте секретний код.'); return; }
      const prev = state.sheet;
      state.sheet = { url, token };
      sheet.close();
      const ok = await sheetRun('read', null, 'loading');
      if (ok) { save(); alert('Готово! Таблицю підключено.'); }
      else { alert('Не вдалося підключити таблицю: ' + sheetError); state.sheet = prev; sheetModel = null; sheetStatus = ''; render(); renderStatus(); }
    });
    on('#fSync', () => { sheet.close(); refreshSheet(); });
    on('#fUnlink', () => {
      if (!confirm('Відключити таблицю? Сама таблиця не зміниться.')) return;
      delete state.sheet; sheetModel = null; localStorage.removeItem(CACHE_KEY); save(); sheet.close(); render();
    });
    on('#fPassSave', async () => {
      const p = $('#fPass', sheet).value;
      if (p.length < 6) { alert('Пароль має бути не коротший за 6 символів.'); return; }
      try { await window.Cloud.setPassword(p); alert('Готово! Тепер можна входити так: пошта ' + window.Cloud.email() + ' і цей пароль.'); sheet.close(); }
      catch (e) { alert(authErrors[e.code] || 'Не вдалося встановити пароль. Спробуйте ще раз.'); }
    });
    on('#fOut', () => { sheet.close(); window.Cloud.signOut(); });
  });
}

async function exportData() {
  const name = 'moi-finansy-' + todayISO() + '.json';
  const blob = new Blob([JSON.stringify(state, null, 1)], { type: 'application/json' });
  const file = new File([blob], name, { type: 'application/json' });
  if (navigator.canShare && navigator.canShare({ files: [file] })) {
    try { await navigator.share({ files: [file], title: 'Мої фінанси' }); return; } catch (e) { if (e.name === 'AbortError') return; }
  }
  const a = document.createElement('a'); a.href = URL.createObjectURL(blob); a.download = name; a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 2000);
}

$('#fileInput').onchange = async e => {
  const f = e.target.files[0]; e.target.value = '';
  if (!f) return;
  try { importData(JSON.parse(await f.text())); if (sheet.open) sheet.close(); tab = 'home'; render(); alert('Готово! Дані завантажено.'); }
  catch (err) { alert('Не вдалося прочитати файл. Перевірте, що це файл даних «Мої фінанси».'); }
};

$('#addBtn').onclick = () => openTx(null);
document.addEventListener('keydown', e => {
  if (sheet.open || e.metaKey || e.ctrlKey || /input|textarea/i.test(document.activeElement.tagName)) return;
  if ((e.key === 'n' || e.key === 'т' || e.key === '+') && document.body.classList.contains('chrome')) { e.preventDefault(); openTx(null); }
});
$('#settingsBtn').onclick = openSettings;
document.querySelectorAll('.tabs button').forEach(b => b.onclick = () => { tab = b.dataset.tab; if (tab === 'month') monthCursor = todayISO().slice(0, 7); render(); });

if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js').catch(() => {});
render();
