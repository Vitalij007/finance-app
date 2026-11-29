/**
 * «Мої фінанси»: помічник для Google Таблиці.
 * Дозволяє застосунку читати таблицю і записувати в неї нові доходи й витрати.
 * Працює лише з правильним секретним кодом (TOKEN). Код не публікуйте.
 */
const TOKEN = 'ВСТАВТЕ_СЕКРЕТНИЙ_КОД';

const MONTH_RE = /^(\d\d)\.(\d{4})$/;
const DAY_STR_RE = /^(\d\d)\.(\d\d)/;

/* ---------- вхід ---------- */
function doGet(e) { return handle_((e && e.parameter) || {}); }
function doPost(e) {
  let p = {};
  try { p = JSON.parse(e.postData.contents); } catch (err) {}
  return handle_(p);
}
function out_(o) {
  return ContentService.createTextOutput(JSON.stringify(o)).setMimeType(ContentService.MimeType.JSON);
}
function handle_(p) {
  if (!p.token || p.token !== TOKEN) return out_({ ok: false, error: 'token' });
  const lock = LockService.getScriptLock();
  lock.waitLock(20000);
  try {
    switch (p.action) {
      case 'read': break;
      case 'add': addAmount_(p.date, p.type, Number(p.amount), p.note || ''); break;
      case 'set': setAmount_(p.date, p.type, Number(p.amount), Number(p.row) || 0); break;
      case 'jar': jarMove_(p.jar, p.date, Number(p.amount)); break;
      case 'plan': planSet_(p.month, p.items || []); break;
      default: return out_({ ok: false, error: 'action' });
    }
    SpreadsheetApp.flush();
    return out_({ ok: true, data: readAll_() });
  } catch (err) {
    return out_({ ok: false, error: String(err && err.message || err) });
  } finally {
    lock.releaseLock();
  }
}

/* ---------- меню в таблиці ---------- */
function onOpen() {
  SpreadsheetApp.getUi().createMenu('Мої фінанси')
    .addItem('Виправити дати в усіх місяцях', 'fixDates')
    .addItem('Створити аркуш поточного місяця', 'ensureCurrentMonth')
    .addItem('Увімкнути автоматичні нові місяці', 'setupAutoMonth')
    .addToUi();
}

/* ---------- новий місяць автоматично ---------- */
/** Створює аркуш поточного місяця, якщо його ще немає. Запускається щодня автоматично. */
function ensureCurrentMonth() {
  const lock = LockService.getScriptLock();
  lock.waitLock(20000);
  try {
    const now = new Date();
    const y = now.getFullYear(), m = now.getMonth() + 1;
    if (!sheetFor_(y, m)) createMonth_(y, m);
  } finally { lock.releaseLock(); }
}
/** Один раз: вмикає щоденну перевірку (близько 1-ї ночі) */
function setupAutoMonth() {
  ScriptApp.getProjectTriggers()
    .filter(t => t.getHandlerFunction() === 'ensureCurrentMonth')
    .forEach(t => ScriptApp.deleteTrigger(t));
  ScriptApp.newTrigger('ensureCurrentMonth').timeBased().everyDays(1).atHour(1).create();
  ensureCurrentMonth();
  try { SpreadsheetApp.getUi().alert('Готово! Тепер новий місяць створюватиметься сам 1-го числа.'); }
  catch (e) { Logger.log('Готово! Автоматичні нові місяці увімкнено.'); }
}

/* ---------- допоміжне ---------- */
function monthSheets_() {
  const res = [];
  SpreadsheetApp.getActive().getSheets().forEach(sh => {
    const m = sh.getName().trim().match(MONTH_RE);
    if (m) res.push({ sh, y: +m[2], m: +m[1], ym: m[2] + '-' + m[1] });
  });
  return res.sort((a, b) => a.ym < b.ym ? -1 : 1);
}
function sheetFor_(y, m) { return monthSheets_().find(s => s.y === y && s.m === m); }
function daysIn_(y, m) { return new Date(y, m, 0).getDate(); }
function num_(v) { return typeof v === 'number' ? v : null; }
function str_(v) { return typeof v === 'string' ? v.trim() : ''; }
function iso_(d) { return Utilities.formatDate(d, Session.getScriptTimeZone(), 'yyyy-MM-dd'); }

/** Рядки днів: [{row, day, month}] (row рахується з 1) */
function dayRows_(values, ms) {
  const rows = [];
  for (let i = 1; i < Math.min(values.length, 45); i++) {
    const a = values[i][0];
    let day = null, month = ms.m;
    if (a instanceof Date) day = a.getDate();
    else {
      const t = str_(a).match(DAY_STR_RE);
      if (t) { day = +t[1]; month = +t[2]; }
    }
    if (day) rows.push({ row: i + 1, day, month });
  }
  return rows;
}
function findDayRow_(ms, day) {
  const values = ms.sh.getRange(1, 1, 45, 1).getValues();
  const r = dayRows_(values, ms).find(x => x.day === day && x.month === ms.m);
  if (!r) throw new Error('Не знайшов рядок для ' + day + ' числа на аркуші ' + ms.sh.getName());
  return r.row;
}
function parseDate_(s) {
  const t = String(s || '').match(/^(\d{4})-(\d\d)-(\d\d)$/);
  if (!t) throw new Error('Неправильна дата');
  return { y: +t[1], m: +t[2], d: +t[3] };
}

/* ---------- читання ---------- */
function readAll_() {
  const tz = Session.getScriptTimeZone();
  return {
    today: Utilities.formatDate(new Date(), tz, 'yyyy-MM-dd'),
    months: monthSheets_().map(ms => readMonth_(ms))
  };
}
function readMonth_(ms) {
  const rng = ms.sh.getDataRange();
  const v = rng.getValues();
  const notes = rng.getNotes();
  const cell = (r, c) => (v[r] && v[r][c] !== undefined) ? v[r][c] : '';
  const note = (r, c) => (notes[r] && notes[r][c]) || '';
  const last = daysIn_(ms.y, ms.m);
  const days = dayRows_(v, ms).map(x => {
    const i = x.row - 1;
    // рядок «31» у місяці з 30 днів рахуємо як останній день місяця
    const day = x.month === ms.m ? Math.min(x.day, last) : x.day;
    return {
      row: x.row,
      date: (x.month === ms.m ? ms.ym : (x.month < ms.m ? ms.y : ms.y - 1) + '-' + ('0' + x.month).slice(-2)) + '-' + ('0' + day).slice(-2),
      inc: num_(cell(i, 1)) || 0, exp: num_(cell(i, 2)) || 0, bal: num_(cell(i, 3)),
      incNote: note(i, 1), expNote: note(i, 2)
    };
  });

  const res = { month: ms.ym, sheet: ms.sh.getName(), startBalance: num_(cell(1, 3)), days,
                fixed: [], unplanned: [], notes: [], plan: [], planTotal: '', jars: {} };
  let sec = null, side = null, inPlan = false;
  for (let i = 38; i < v.length; i++) {
    const b = str_(cell(i, 1)), c = cell(i, 2), e = cell(i, 4), f = cell(i, 5);
    if (b) {
      if (/^Сталі/i.test(b)) sec = 'fixed';
      else if (/^Тотал|^Середн/i.test(b)) sec = null;
      else if (sec === 'fixed') res.fixed.push({ name: b, amount: num_(c) });
      else res.notes.push({ name: b, amount: num_(c) });
    }
    const es = str_(e);
    if (es) {
      if (/^Не заплан/i.test(es)) side = 'unplanned';
      else if (/відкладені/i.test(es)) { side = es.replace(/відкладені/i, '').trim(); res.jars[side] = []; }
      else if (/^Тотал/i.test(es)) side = null;
      else if (/^Заощадження/i.test(es)) res.jars['Заощадження'] = [{ date: ms.ym + '-01', amount: num_(f) || 0, single: true }];
      else if (/^BMW/i.test(es)) res.jars['Машина'] = [{ date: ms.ym + '-01', amount: num_(f) || 0, single: true }];
      else if (side === 'unplanned') res.unplanned.push({ name: es, amount: num_(f) });
      else res.notes.push({ name: es, amount: num_(f) });
    } else if (e instanceof Date && side && side !== 'unplanned') {
      res.jars[side].push({ date: iso_(e), amount: num_(f) || 0 });
    }
    const h = str_(cell(i, 7));
    if (/^План/i.test(h)) inPlan = true;
    else if (inPlan && /^Тотал/i.test(h)) { inPlan = false; res.planTotal = String(cell(i, 9)); }
    else if (inPlan && h) res.plan.push(planItem_(h, cell(i, 9), cell(i, 10)));
  }
  return res;
}

/* ---------- план на місяць ---------- */
// Пункт плану в таблиці: «✅ 1. Назва» у стовпці H, ціль у стовпці J, уже зібрано у стовпці K.
// Галочка = пункт виконано.
const DONE_MARK = '✅ ';
function planItem_(h, amount, got) {
  const done = h.indexOf('✅') === 0;
  const name = h.replace(/^✅\s*/, '').replace(/^\d+\.\s*/, '').trim();
  return { name, amount: amount === '' || amount === null ? '' : String(amount), done, got: planNum_(got) };
}
function planNum_(a) {
  if (typeof a === 'number') return a;
  const t = String(a || '').replace(/[^\d,]/g, '').replace(',', '.');
  return t ? Number(t) : 0;
}
function planFmt_(n, dots) { const t = String(Math.round(n)); return (dots ? t.replace(/\B(?=(\d{3})+(?!\d))/g, '.') : t) + ' зл'; }
/** Знаходить блок плану: рядок заголовка і рядок «Тотал» (рахуються з 1) */
function planBlock_(sh) {
  const v = sh.getDataRange().getValues();
  let head = 0, total = 0, last = 0;
  for (let i = 38; i < v.length; i++) {
    const h = str_(v[i][7]);
    if (h || v[i][8] !== '' && v[i][8] != null || v[i][9] !== '' && v[i][9] != null) last = i + 1;
    if (!head && /^План/i.test(h)) head = i + 1;
    else if (head && !total && /^Тотал/i.test(h)) total = i + 1;
  }
  if (head && !total) { total = head; for (let r = head + 1; r <= v.length && str_((v[r - 1] || [])[7]); r++) total = r; }
  return { head, total, last };
}
function planSet_(month, items) {
  const d = parseDate_(String(month || '') + '-01');
  const ms = monthSheetOrCreate_(d.y, d.m);
  const sh = ms.sh;
  let { head, total, last } = planBlock_(sh);
  if (!head) { head = Math.max(48, last + 2); total = head; sh.getRange(head, 8).setValue('План на місяць '); }
  if (total > head) sh.getRange(head + 1, 8, total - head, 4).clearContent();
  sh.getRange(head, 11).setValue('Зібрано');
  items = items.filter(it => it && String(it.name || '').trim());
  let sum = 0, any = false, gotSum = 0;
  items.forEach((it, k) => {
    const name = String(it.name).trim().replace(/^✅\s*/, '').replace(/^\d+\.\s*/, '');
    let amount = String(it.amount == null ? '' : it.amount).trim();
    if (/^[\d\s.,]+$/.test(amount)) amount = planFmt_(planNum_(amount));
    if (amount) { sum += planNum_(amount); any = true; }
    sh.getRange(head + 1 + k, 8).setValue((it.done ? DONE_MARK : '') + (k + 1) + '. ' + name);
    sh.getRange(head + 1 + k, 10).setValue(amount);
    const got = Math.max(0, Number(it.got) || 0);
    gotSum += got;
    sh.getRange(head + 1 + k, 11).setValue(got || '');
  });
  sh.getRange(head + 1 + items.length, 8).setValue('Тотал грошей ');
  sh.getRange(head + 1 + items.length, 10).setValue(any ? planFmt_(sum, true) : '');
  sh.getRange(head + 1 + items.length, 11).setValue(gotSum || '');
}

/* ---------- запис ---------- */
function monthSheetOrCreate_(y, m) {
  return sheetFor_(y, m) || createMonth_(y, m);
}
function addToCell_(range, amount) {
  const f = range.getFormula();
  const v = range.getValue();
  const part = (amount < 0 ? '-' : '+') + Math.abs(amount);
  if (f) range.setFormula(f + part);
  else if (v === '' || v === null) range.setValue(amount);
  else range.setFormula('=' + v + part);
}
function addAmount_(date, type, amount, note) {
  if (!(amount > 0)) throw new Error('Неправильна сума');
  const d = parseDate_(date);
  const ms = monthSheetOrCreate_(d.y, d.m);
  const row = findDayRow_(ms, d.d);
  const rg = ms.sh.getRange(row, type === 'income' ? 2 : 3);
  addToCell_(rg, amount);
  if (note) {
    const old = rg.getNote();
    rg.setNote((old ? old + '\n' : '') + note + ' (' + amount + ')');
  }
}
function setAmount_(date, type, amount, row) {
  const d = parseDate_(date);
  const ms = sheetFor_(d.y, d.m);
  if (!ms) throw new Error('Немає аркуша для цього місяця');
  if (row) {
    const ok = dayRows_(ms.sh.getRange(1, 1, 45, 1).getValues(), ms).some(x => x.row === row);
    if (!ok) throw new Error('Таблиця змінилася. Оновіть дані і спробуйте ще раз.');
  }
  const rg = ms.sh.getRange(row || findDayRow_(ms, d.d), type === 'income' ? 2 : 3);
  if (amount > 0) rg.setValue(amount); else { rg.clearContent(); rg.clearNote(); }
}
function jarMove_(jar, date, amount) {
  if (!amount) throw new Error('Неправильна сума');
  const d = parseDate_(date);
  const ms = monthSheetOrCreate_(d.y, d.m);
  const v = ms.sh.getDataRange().getValues();
  let head = -1;
  for (let i = 38; i < v.length; i++) {
    const es = str_(v[i][4]);
    if (head < 0 && /відкладені/i.test(es) && es.replace(/відкладені/i, '').trim() === jar) head = i;
    else if (head >= 0) {
      if (/^Тотал/i.test(es)) break;
      if (v[i][4] === '' && v[i][5] === '') {
        ms.sh.getRange(i + 1, 5, 1, 2).setValues([[new Date(d.y, d.m - 1, d.d), amount]]);
        ms.sh.getRange(i + 1, 5).setNumberFormat('dd.mm.yyyy');
        return;
      }
    }
  }
  throw new Error(head < 0 ? 'На аркуші ' + ms.sh.getName() + ' немає блоку «' + jar + ' відкладені»' : 'У блоці «' + jar + '» закінчилися вільні рядки');
}

/** Новий місяць: копія попереднього аркуша з очищеними сумами */
function createMonth_(y, m) {
  const all = monthSheets_();
  const prev = all.filter(s => s.y * 12 + s.m < y * 12 + m).pop();
  if (!prev) throw new Error('Немає попереднього місяця, з якого можна скопіювати аркуш');
  const name = ('0' + m).slice(-2) + '.' + y;
  const sh = prev.sh.copyTo(SpreadsheetApp.getActive()).setName(name);
  SpreadsheetApp.getActive().setActiveSheet(sh);
  SpreadsheetApp.getActive().moveActiveSheet(SpreadsheetApp.getActive().getNumSheets());
  const ms = { sh, y, m, ym: y + '-' + ('0' + m).slice(-2) };
  const v = sh.getRange(1, 1, 45, 4).getValues();
  // залишок на початок = залишок останнього дня попереднього місяця
  const pv = prev.sh.getRange(1, 1, 45, 4).getValues();
  const pRows = dayRows_(pv, prev).filter(r => r.day <= daysIn_(prev.y, prev.m));
  const lastRow = pRows.length ? pRows[pRows.length - 1].row : 0;
  const lastBal = lastRow ? pv[lastRow - 1][3] : '';
  sh.getRange(2, 1).setValue('Фінанси на ' + Utilities.formatDate(new Date(y, m - 1, 0), Session.getScriptTimeZone(), 'dd.MM'));
  // залишок на початок береться з попереднього аркуша формулою, тож змінюється разом з ним
  if (typeof lastBal === 'number') sh.getRange(2, 4).setFormula("='" + prev.sh.getName() + "'!D" + lastRow);
  dayRows_(v, ms).forEach(r => {
    sh.getRange(r.row, 2, 1, 2).clearContent().clearNote();
    if (r.day <= daysIn_(y, m)) sh.getRange(r.row, 1).setValue(new Date(y, m - 1, r.day)).setNumberFormat('dd.mm');
  });
  // очистити незаплановані витрати
  const all2 = sh.getDataRange().getValues();
  let side = null;
  for (let i = 38; i < all2.length; i++) {
    const es = str_(all2[i][4]);
    if (/^Не заплан/i.test(es)) { side = 'u'; continue; }
    if (/^Тотал/i.test(es)) side = null;
    if (side === 'u') sh.getRange(i + 1, 5, 1, 2).clearContent();
    // план копіюється з минулого місяця, але без галочок «виконано»
    const h = str_(all2[i][7]);
    if (h.indexOf('✅') === 0) sh.getRange(i + 1, 8).setValue(h.replace(/^✅\s*/, ''));
    if (h && !/^План/i.test(h) && typeof all2[i][10] === 'number') sh.getRange(i + 1, 11).clearContent();
  }
  return ms;
}

/** Ставить правильні дати (місяць з назви аркуша) в усіх місячних аркушах */
function fixDates() {
  let n = 0;
  monthSheets_().forEach(ms => {
    const v = ms.sh.getRange(1, 1, 45, 1).getValues();
    dayRows_(v, ms).forEach(r => {
      if (r.month !== ms.m) return;
      const day = Math.min(r.day, daysIn_(ms.y, ms.m)); // зайвий рядок «31» стає останнім днем місяця
      const cur = v[r.row - 1][0];
      if (cur instanceof Date && cur.getMonth() + 1 === ms.m && cur.getFullYear() === ms.y && cur.getDate() === day) return;
      ms.sh.getRange(r.row, 1).setValue(new Date(ms.y, ms.m - 1, day)).setNumberFormat('dd.mm');
      n++;
    });
  });
  try { SpreadsheetApp.getUi().alert('Готово! Виправлено дат: ' + n); } catch (e) { Logger.log('Виправлено дат: ' + n); }
}
