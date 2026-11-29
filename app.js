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
      if (d.inc) tx.push({ id: 's|' + m.month + '|' + d.row + '|income', row: d.row, date: d.date, type: 'income', amount: d.inc, note: cleanNote(d.incNote), sheet: true });
      if (d.exp) tx.push({ id: 's|' + m.month + '|' + d.row + '|expense', row: d.row, date: d.date, type: 'expense', amount: d.exp, note: cleanNote(d.expNote), sheet: true });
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
  const jars = Object.entries(jarsLatest).map(([name, j]) => ({
    id: name, name, goal: '', entries: j.entries.map(x => ({ date: x.date, amount: x.amount })),
    canMove: !j.entries.some(x => x.single), month: j.month
  }));
  return { transactions: tx, fixed, jars, monthExtras: extras, balance, currency: 'зл', curYm };
}

function loadSheetCache() {
  try { const c = JSON.parse(localStorage.getItem(CACHE_KEY)); if (c && c.url === state.sheet.url) sheetModel = buildSheetModel(c.data); } catch (e) {}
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
    throw new Error(e.name === 'AbortError' ? 'Таблиця не відповідає.' : 'Немає звʼязку з помічником таблиці. Перевірте адресу і доступ «Усі».');
  } finally { clearTimeout(timer); }
  let j;
  try { j = await r.json(); } catch (e) { throw new Error('Помічник відповів не так, як треба. Перевірте, що адреса закінчується на /exec і доступ «Усі».'); }
  if (!j.ok) throw new Error(j.error === 'token' ? 'Неправильний секретний код помічника.' : j.error);
  sheetModel = buildSheetModel(j.data);
  try { localStorage.setItem(CACHE_KEY, JSON.stringify({ url: state.sheet.url, data: j.data })); } catch (e) {}
  return j;
}
async function sheetRun(action, payload, busy) {
  sheetStatus = busy || 'saving'; sheetError = ''; renderStatus();
  try { await sheetCall(action, payload); sheetStatus = ''; }
  catch (e) { sheetStatus = 'error'; sheetError = e.message || 'Немає звʼязку з таблицею.'; }
  render(); renderStatus();
  return sheetStatus !== 'error';
}
function refreshSheet() { if (sheetMode()) sheetRun('read', null, 'loading'); }
function renderStatus() {
  let el = $('#sheetStatus');
  if (!el) { el = document.createElement('div'); el.id = 'sheetStatus'; el.className = 'sync-pill'; $('.top').insertBefore(el, $('#settingsBtn')); }
  const txt = { loading: 'Синхронізація', saving: 'Зберігаю', error: 'Помилка звʼязку' }[sheetStatus] || '';
  el.textContent = txt; el.style.display = txt ? '' : 'none';
  el.title = sheetStatus === 'error' ? sheetError + ' Натисніть, щоб спробувати ще раз.' : 'Дані звіряються з вашою Google Таблицею';
  el.classList.toggle('err', sheetStatus === 'error');
  el.onclick = sheetStatus === 'error' ? refreshSheet : null;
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
const money = n => nf.format(Math.round(n * 100) / 100) + ' зл';
const signed = t => (t.type === 'income' ? 1 : -1) * t.amount;

function balance() {
  if (sheetMode() && sheetModel) return sheetModel.balance;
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
  const y = window.scrollY, same = lastView === tab + '|' + monthCursor;
  ({ home: renderHome, month: renderMonth, fixed: renderFixed, jars: renderJars, stats: renderStats })[tab]();
  // оновлення того самого екрана не підкидає сторінку вгору
  window.scrollTo(0, same ? y : 0);
  lastView = tab + '|' + monthCursor;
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
  return `<li data-id="${esc(t.id)}">
    <div><div>${t.note ? esc(t.note) : (t.type === 'income' ? 'Дохід' : 'Витрата')}</div>
    <div class="note">${dayLabel(t.date)}</div></div>
    <div class="${t.type === 'income' ? 'inc' : 'exp'}"><b>${t.type === 'income' ? '+' : '−'}${money(t.amount)}</b></div>
  </li>`;
}
function bindTxRows() {
  view.querySelectorAll('li[data-id]').forEach(li => li.onclick = () => openTx(M().transactions.find(t => t.id === li.dataset.id)));
}

function renderHome() {
  $('#title').textContent = 'Мої фінанси';
  const ym = todayISO().slice(0, 7);
  const { inc, exp } = totals(monthTx(ym));
  const fixedSum = M().fixed.reduce((s, f) => s + (f.amount || 0), 0);
  const recent = [...M().transactions].sort((a, b) => b.date.localeCompare(a.date) || (b.createdAt || 0) - (a.createdAt || 0)).slice(0, 6);
  const jarsSum = M().jars.reduce((s, j) => s + jarTotal(j), 0);
  view.innerHTML = `
    <div class="card">
      <h2>Зараз у вас</h2>
      <div class="big ${balance() < 0 ? 'exp' : ''}">${money(balance())}</div>
      ${jarsSum ? `<div class="muted small" style="margin-top:4px">і ще відкладено: ${money(jarsSum)}</div>` : ''}
    </div>
    <div class="pair" style="margin-bottom:12px">
      <div class="card"><div class="label">Дохід за ${monthName(ym).split(' ')[0]}</div><div class="val inc">+${money(inc)}</div></div>
      <div class="card"><div class="label">Витрати за ${monthName(ym).split(' ')[0]}</div><div class="val exp">−${money(exp)}</div></div>
    </div>
    ${fixedSum ? `<div class="card row"><div><div class="label">Сталі витрати щомісяця</div><div class="val">${money(fixedSum)}</div></div><button class="link-btn" id="goFixed">Деталі ›</button></div>` : ''}
    ${planCard(ym)}
    <div class="card"><h2>Останні записи</h2>
      ${recent.length ? `<ul class="list">${recent.map(txRow).join('')}</ul>` : '<p class="muted">Ще немає записів. Натисніть «+», щоб додати.</p>'}
    </div>`;
  const gf = $('#goFixed'); if (gf) gf.onclick = () => { tab = 'fixed'; render(); };
  bindTxRows();
  bindPlan();
}

function renderMonth() {
  $('#title').textContent = 'Місяць';
  const ym = monthCursor;
  const list = monthTx(ym).sort((a, b) => b.date.localeCompare(a.date) || (b.createdAt || 0) - (a.createdAt || 0));
  const { inc, exp } = totals(list);
  const ex = M().monthExtras[ym] || {};
  const byDay = {};
  list.forEach(t => (byDay[t.date] = byDay[t.date] || []).push(t));
  const days = Object.keys(byDay).sort().reverse();
  const extraList = (title, items) => items && items.length ? `<div class="card"><h2>${title}</h2><ul class="list">${
    items.map(i => `<li><span>${esc(i.name)}</span><b>${i.amount != null ? esc(typeof i.amount === 'number' ? money(i.amount) : i.amount) : ''}</b></li>`).join('')}</ul></div>` : '';
  view.innerHTML = `
    <div class="month-nav">
      <button id="prevM" aria-label="Попередній місяць">‹</button>
      <div class="name">${monthName(ym)}</div>
      <button id="nextM" aria-label="Наступний місяць">›</button>
    </div>
    <div class="pair" style="margin-bottom:12px">
      <div class="card"><div class="label">Дохід</div><div class="val inc">+${money(inc)}</div></div>
      <div class="card"><div class="label">Витрати</div><div class="val exp">−${money(exp)}</div></div>
    </div>
    <div class="card row month-diff"><span class="label">Різниця за місяць</span><b class="${inc - exp < 0 ? 'exp' : 'inc'}">${inc - exp < 0 ? '−' : '+'}${money(Math.abs(inc - exp))}</b></div>
    <div class="card month-days"><h2>Записи по днях</h2>
      ${days.length ? days.map(d => {
        const tt = totals(byDay[d]);
        return `<div class="day-head row"><span>${dayLabel(d)}</span><span class="small muted">${tt.inc ? '+' + money(tt.inc) + ' ' : ''}${tt.exp ? '−' + money(tt.exp) : ''}</span></div>
          <ul class="list">${byDay[d].map(t => `<li data-id="${esc(t.id)}"><span>${t.note ? esc(t.note) : (t.type === 'income' ? 'Дохід' : 'Витрата')}</span><b class="${t.type === 'income' ? 'inc' : 'exp'}">${t.type === 'income' ? '+' : '−'}${money(t.amount)}</b></li>`).join('')}</ul>`;
      }).join('') : '<p class="muted">У цьому місяці записів немає.</p>'}
    </div>
    <div class="month-side">
    ${planCard(ym)}
    ${extraList('Незаплановані витрати', ex.unplanned)}
    ${extraList('Сталі витрати цього місяця', ex.fixed)}
    ${extraList('Нотатки', ex.notes)}
    </div>`;
  $('#prevM').onclick = () => { monthCursor = shiftMonth(ym, -1); render(); };
  $('#nextM').onclick = () => { monthCursor = shiftMonth(ym, 1); render(); };
  bindTxRows();
  bindPlan();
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
function planCard(ym) {
  const plan = planOf(ym);
  const mn = monthName(ym).split(' ')[0];
  if (!plan.length) return `<div class="card plan-card" data-ym="${ym}"><h2>План на ${esc(mn)}</h2>
    <p class="muted small">План ще не складено. Запишіть цілі на цей місяць і скільки грошей на кожну, а потім розподіляйте дохід між ними.</p>
    <button class="btn" data-plan-edit>Скласти план</button></div>`;
  const done = plan.filter(planDone).length;
  const target = plan.reduce((s, p) => s + planTarget(p), 0);
  const got = plan.reduce((s, p) => s + (planDone(p) ? planTarget(p) : Math.min(planGot(p), planTarget(p))), 0);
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
    <ul class="list plan-list">${plan.map((p, i) => {
      const t = planTarget(p), g = planGot(p), d = planDone(p), pp = d ? 100 : pctOf(g, t);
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
  });
}
const planTimers = {};
function savePlan(ym, items, now) {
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
  const idx = items.map((p, i) => i).filter(i => !planDone(items[i]) && planTarget(items[i]) > 0);
  if (!idx.length) return;
  openSheet(`
    <h3>Розподілити гроші</h3>
    <p class="muted small">Впишіть, скільки з цих грошей іде на кожну ціль. Залишок просто лишається у вас.</p>
    <div class="field"><label>Скільки розподіляєте, ${esc(state.currency)}</label><input id="dTotal" inputmode="decimal" value="${amount || ''}" placeholder="наприклад, 1000"></div>
    <div id="dRows">${idx.map(i => { const p = items[i], left = planTarget(p) - planGot(p);
      return `<div class="split-row"><div><div>${esc(p.name)}</div><div class="small muted">ще потрібно ${money(left)}</div></div>
        <input data-i="${i}" inputmode="decimal" placeholder="0"></div>`; }).join('')}</div>
    <div class="row split-left"><span class="muted">Залишилось розподілити</span><b id="dLeft">0 зл</b></div>
    <button class="btn ghost" id="dAuto">Розкласти автоматично по черзі</button>
    <button class="btn" id="dSave">Зберегти</button>
  `, () => {
    const val = el => { const v = parseFloat(String(el.value).replace(/\s/g, '').replace(',', '.')); return v > 0 ? v : 0; };
    const inputs = [...sheet.querySelectorAll('#dRows input')];
    const upd = () => {
      const left = val($('#dTotal', sheet)) - inputs.reduce((s, el) => s + val(el), 0);
      $('#dLeft', sheet).textContent = (left < 0 ? '−' : '') + money(Math.abs(left));
      $('#dLeft', sheet).className = left < 0 ? 'exp' : '';
    };
    sheet.querySelectorAll('input').forEach(el => el.oninput = upd);
    upd();
    setTimeout(() => (amount ? inputs[0] : $('#dTotal', sheet)).focus(), 50);
    $('#dAuto', sheet).onclick = () => {
      let rest = val($('#dTotal', sheet));
      inputs.forEach(el => { const p = items[+el.dataset.i]; const need = planTarget(p) - planGot(p); const put = Math.min(need, rest); el.value = put > 0 ? Math.round(put * 100) / 100 : ''; rest -= Math.max(put, 0); });
      upd();
    };
    $('#dSave', sheet).onclick = () => {
      let any = false;
      inputs.forEach(el => { const v = val(el); if (v) { const p = items[+el.dataset.i]; p.got = planGot(p) + v; any = true; } });
      sheet.close();
      if (!any) return;
      savePlan(ym, items, true);
      cheerAfter(before, items);
    };
  });
}
// після нового доходу одразу пропонуємо розкласти його між цілями плану
function offerSplit(isNew, type, date, amount) {
  if (!isNew || type !== 'income') return;
  const ym = date.slice(0, 7);
  if (planOf(ym).some(p => !planDone(p) && planTarget(p) > 0)) setTimeout(() => openDistribute(ym, amount), 250);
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
    <div class="cheer-emoji">${all ? '🏆' : '🎉'}</div>
    <div class="cheer-title">${all ? 'Весь план виконано!' : 'Вітаю!'}</div>
    <div class="cheer-text">${all ? 'Ви закрили всі пункти цього місяця. Неймовірно!' : `«${esc(item.name)}» виконано. ${CHEERS[Math.floor(Math.random() * CHEERS.length)]}`}</div></div>`;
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
    <div class="card"><ul class="list">${M().fixed.map((f, i) => `<li data-i="${i}"><span>${esc(f.name)}</span><b>${money(f.amount || 0)}</b></li>`).join('') || '<p class="muted">Поки порожньо.</p>'}</ul>
    ${sheetMode() ? '<p class="muted small">Сталі витрати беруться з вашої таблиці. Щоб їх змінити, відредагуйте блок «Сталі витрати» у таблиці.</p>' : '<button class="btn ghost" id="addFixed">+ Додати сталу витрату</button>'}</div>`;
  if (sheetMode()) return;
  view.querySelectorAll('li[data-i]').forEach(li => li.onclick = () => openFixed(+li.dataset.i));
  $('#addFixed').onclick = () => openFixed(-1);
}

function renderJars() {
  $('#title').textContent = 'Відкладені гроші';
  view.innerHTML = M().jars.map(j => {
    const last = [...j.entries].sort((a, b) => b.date.localeCompare(a.date)).slice(0, 4);
    return `<div class="card">
      <div class="row"><h2 style="margin:0">🐷 ${esc(j.name)}</h2>${j.goal ? `<span class="small muted">${esc(j.goal)}</span>` : ''}</div>
      <div class="big" style="margin:6px 0">${money(jarTotal(j))}</div>
      ${last.length ? `<ul class="list small">${last.map(e => `<li><span class="muted">${dayLabel(e.date)}</span><b class="${e.amount < 0 ? 'exp' : 'inc'}">${e.amount < 0 ? '−' : '+'}${money(Math.abs(e.amount))}</b></li>`).join('')}</ul>` : ''}
      ${sheetMode() && !j.canMove ? '' : `<div class="pair"><button class="btn" data-put="${esc(j.id)}">Відкласти</button><button class="btn ghost" data-take="${esc(j.id)}">Забрати</button></div>`}
    </div>`;
  }).join('') + (sheetMode() ? '<p class="muted small">Нову скарбничку можна додати в таблиці: блок «Назва відкладені» внизу аркуша місяця.</p>' : `<button class="btn ghost" id="addJar">+ Нова скарбничка</button>`);
  view.querySelectorAll('[data-put]').forEach(b => b.onclick = () => openJarMove(b.dataset.put, 1));
  view.querySelectorAll('[data-take]').forEach(b => b.onclick = () => openJarMove(b.dataset.take, -1));
  if ($('#addJar')) $('#addJar').onclick = openNewJar;
}

function renderStats() {
  $('#title').textContent = 'Статистика';
  const months = monthsAll().filter(m => monthTx(m).length);
  const data = months.map(m => ({ m, ...totals(monthTx(m)) }));
  const full = data.filter(d => d.m !== todayISO().slice(0, 7));
  const avg = k => full.length ? full.reduce((s, d) => s + d[k], 0) / full.length : 0;
  view.innerHTML = `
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

function openTx(t) {
  const isNew = !t;
  t = t || { type: 'expense', amount: '', date: todayISO(), note: '' };
  let type = t.type;
  openSheet(`
    <h3>${isNew ? 'Новий запис' : 'Змінити запис'}</h3>
    ${!isNew && t.sheet ? '<p class="muted small">Це сума за весь день з вашої таблиці.</p>' : ''}
    <div class="seg"><button id="tExp">Витрата</button><button id="tInc">Дохід</button></div>
    <div class="field"><label>Сума, ${esc(state.currency)}</label><input id="fAmt" inputmode="decimal" value="${t.amount}" placeholder="0"></div>
    <div class="field"><label>Дата</label><input id="fDate" type="date" value="${t.date}"></div>
    <div class="field"><label>Примітка (не обовʼязково)</label><input id="fNote" value="${esc(t.note)}" placeholder="наприклад, їжа"></div>
    <button class="btn" id="fSave">Зберегти</button>
    ${isNew ? '<button class="btn ghost" id="fCancel">Скасувати</button>' : '<button class="btn danger" id="fDel">Видалити запис</button>'}
  `, () => {
    const paint = () => { $('#tExp', sheet).className = type === 'expense' ? 'on-exp' : ''; $('#tInc', sheet).className = type === 'income' ? 'on-inc' : ''; };
    paint();
    $('#tExp', sheet).onclick = () => { type = 'expense'; paint(); };
    $('#tInc', sheet).onclick = () => { type = 'income'; paint(); };
    if (isNew) setTimeout(() => $('#fAmt', sheet).focus(), 50);
    $('#fSave', sheet).onclick = () => {
      const amount = numVal('#fAmt');
      if (!(amount > 0)) { $('#fAmt', sheet).focus(); return; }
      const date = $('#fDate', sheet).value || todayISO();
      const note = $('#fNote', sheet).value.trim();
      if (sheetMode()) {
        sheet.close();
        if (isNew) { offerSplit(isNew, type, date, amount); return sheetRun('add', { date, type, amount, note }); }
        if (t.date === date && t.type === type) return sheetRun('set', { date, type, amount, row: t.row });
        return sheetRun('set', { date: t.date, type: t.type, amount: 0, row: t.row }).then(ok => ok && sheetRun('add', { date, type, amount, note }));
      }
      if (isNew) state.transactions.push({ id: uid(), date, type, amount, note, createdAt: Date.now() });
      else {
        // запис зі старої таблиці вже врахований у залишку: якщо його змінюють, правимо точку відліку
        if (!((t.createdAt || 0) > state.balanceAnchor.at)) state.balanceAnchor.amount += (type === 'income' ? amount : -amount) - signed(t);
        Object.assign(t, { date, type, amount, note });
      }
      save(); sheet.close(); render();
      offerSplit(isNew, type, date, amount);
    };
    const c = $('#fCancel', sheet); if (c) c.onclick = () => sheet.close();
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
  const f = i >= 0 ? state.fixed[i] : { name: '', amount: '' };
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
      if (i >= 0) state.fixed[i] = { name, amount }; else state.fixed.push({ name, amount });
      save(); sheet.close(); render();
    };
    const d = $('#fDel', sheet); if (d) d.onclick = () => { state.fixed.splice(i, 1); save(); sheet.close(); render(); };
  });
}

function openJarMove(id, dir) {
  const j = M().jars.find(x => x.id === id);
  if (sheetMode() && !j.canMove) { alert('Цю скарбничку можна змінити тільки в самій таблиці.'); return; }
  openSheet(`
    <h3>${dir > 0 ? 'Відкласти в' : 'Забрати з'} «${esc(j.name)}»</h3>
    <div class="field"><label>Сума, ${esc(state.currency)}</label><input id="fAmt" inputmode="decimal" placeholder="0"></div>
    <div class="field"><label>Дата</label><input id="fDate" type="date" value="${todayISO()}"></div>
    <button class="btn" id="fSave">Зберегти</button>
    ${sheetMode() ? '' : '<button class="btn danger" id="fDelJar">Видалити скарбничку</button>'}
  `, () => {
    setTimeout(() => $('#fAmt', sheet).focus(), 50);
    $('#fSave', sheet).onclick = () => {
      const amount = numVal('#fAmt'); if (!(amount > 0)) return;
      if (sheetMode()) { sheet.close(); return sheetRun('jar', { jar: j.name, date: $('#fDate', sheet).value || todayISO(), amount: dir * amount }); }
      j.entries.push({ date: $('#fDate', sheet).value || todayISO(), amount: dir * amount });
      save(); sheet.close(); render();
    };
    if ($('#fDelJar', sheet)) $('#fDelJar', sheet).onclick = () => {
      if (!confirm('Видалити скарбничку «' + j.name + '» разом з історією?')) return;
      state.jars = state.jars.filter(x => x !== j); save(); sheet.close(); render();
    };
  });
}

function openNewJar() {
  openSheet(`
    <h3>Нова скарбничка</h3>
    <div class="field"><label>Назва</label><input id="fName" placeholder="наприклад, відпустка"></div>
    <div class="field"><label>Ціль (не обовʼязково)</label><input id="fGoal" placeholder="наприклад, 5000 зл"></div>
    <button class="btn" id="fSave">Створити</button>
  `, () => {
    $('#fSave', sheet).onclick = () => {
      const name = $('#fName', sheet).value.trim(); if (!name) return;
      state.jars.push({ id: uid(), name, goal: $('#fGoal', sheet).value.trim(), entries: [] });
      save(); sheet.close(); render();
    };
  });
}

function openSettings() {
  const sm = sheetMode();
  openSheet(`
    <h3>Налаштування</h3>
    ${state ? `<div class="label">Оформлення</div>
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
    ${state && !sm ? `<div class="field"><label>Скільки грошей у вас зараз насправді, зл</label><input id="fBal" inputmode="decimal" value="${Math.round(balance() * 100) / 100}"></div>
    <button class="btn ghost" id="fBalSave">Виправити залишок</button>
    <button class="btn ghost" id="fExport">Зберегти копію даних</button>
    <button class="btn ghost" id="fImport">Завантажити дані з файлу</button>` : ''}
    <div class="field" style="margin-top:16px"><label>Пароль для входу (щоб входити з телефону через пошту і пароль)</label><input id="fPass" type="password" autocomplete="new-password" placeholder="щонайменше 6 символів"></div>
    <button class="btn ghost" id="fPassSave">${window.Cloud && window.Cloud.hasPassword() ? 'Змінити пароль' : 'Встановити пароль'}</button>
    <button class="btn ghost" id="fOut">Вийти з акаунта</button>
    <p class="muted small">Ви увійшли як ${esc(window.Cloud && window.Cloud.email() || '')}. Бачите свої дані тільки ви.</p>
  `, () => {
    const on = (id, f) => { const el = $(id, sheet); if (el) el.onclick = f; };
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
