/**
 * SmartSchool Attendance — Google Apps Script backend (Web App) v5
 * Sheets: Students, Attendance, Events, Audit, Settings, Schedule, Lessons, Movements, Mood
 * Drive : <FOLDER>/Faces  va  <FOLDER>/Attendance Archive/YYYY/MM/DD
 *
 * Python ilova ("JSON siz rejim") faqat shu veb-ilova manzili (/exec) va DEVICE_KEY bilan ishlaydi:
 *   dev* amallar: devStudents, devPhoto, devApply (eshik/hovli kamera), devPresence (sinf kamerasi),
 *                 devMood (kunlik smayl so'rovi, anonim), devHeartbeat.
 *
 * O'RNATISH
 * 1) Script Properties (Project Settings > Script properties) ga yozing (kodni o'zgartirish shart emas):
 *      SHEET_ID  = Google Sheets havolasidagi  .../spreadsheets/d/<SHU YERDA>/edit
 *      FOLDER_ID = Drive papka havolasidagi    .../folders/<SHU YERDA>
 *    (bo'sh qoldirsangiz: skript jadvalga biriktirilgan bo'lsa shu jadval, Drive'da "SmartSchool" papkasi ishlatiladi)
 * 2) setup() ni bir marta Run qiling  -> varaqlar, trigger, DEVICE_KEY yaratiladi (Execution log'da ko'rinadi).
 * 3) Admin parol: Script properties ga NEW_PASS (10+ belgi) va ixtiyoriy NEW_LOGIN qo'shib parolOrnat() ni Run qiling
 *    (parol kodda qolmaydi, ishlagach NEW_PASS o'zi o'chadi). Jadvalga biriktirilgan bo'lsa: menyu SmartSchool > Admin paroli.
 * 4) Deploy > New deployment > Web app (Execute as: Me, Who has access: Anyone) -> /exec havolani
 *    Python config.ini dagi [server] url ga, DEVICE_KEY (kalit() Run qiling) ni key ga, /exec havolani saytga yozing.
 * Kodni o'zgartirgach: Deploy > Manage deployments > Edit > New version (aks holda eski kod ishlayveradi).
 */
const P = PropertiesService.getScriptProperties();
const SHEET_ID = P.getProperty('SHEET_ID') || '';
const FOLDER_ID = P.getProperty('FOLDER_ID') || '';

const DEF = { START: '08:30', END: '13:00', TZ: 'Asia/Tashkent', MINGAP: '2', SCHOOL: 'Maktab', CLOSE_HOUR: '0',
  LESSON_MIN_HITS: '3', YARD_CAMS: '' };
let _cfg = null;
const cfg = k => {   // sozlamalar 'Settings' varag'ida (Python ham o'qishi mumkin)
  if (!_cfg) {
    _cfg = {}; const s = sh('Settings');
    if (s && s.getLastRow() > 1) s.getRange(2, 1, s.getLastRow() - 1, 2).getValues().forEach(r => { if (r[0] !== '' && r[1] !== '') _cfg[r[0]] = String(r[1]); });
  }
  return _cfg[k] || DEF[k];
};
function setCfg(k, v) {
  const s = sh('Settings'), n = s.getLastRow();
  const keys = n > 1 ? s.getRange(2, 1, n - 1, 1).getValues().map(r => r[0]) : [];
  const i = keys.indexOf(k);
  if (i > -1) s.getRange(i + 2, 2).setValue(String(v)); else s.appendRow([k, String(v)]);
  _cfg = null;
}
const HEAD = {
  Students: ['id', 'ism', 'familiya', 'sinf', 'photoId', 'extra', 'active', 'createdAt', 'updatedAt'],
  Attendance: ['Sana', 'ID', 'Ism', 'Familiya', 'Sinf', 'Kirish', 'Chiqish', 'Kechikish (daq)', 'Erta ketish (daq)', 'Holat', 'Yangilangan'],
  Events: ['eventId', 'ts', 'studentId', 'type', 'note'],
  Audit: ['ts', 'user', 'action', 'details'],
  Settings: ['key', 'value'],
  Schedule: ['sinf', 'kun', 'dars', 'boshlanish', 'tugash', 'fan'],           // kun: 1=Dush ... 6=Shan yoki *  (har kuni)
  Lessons: ['Sana', 'Sinf', 'Dars', 'ID', 'Ism', 'Familiya', 'Ko\'rinish', 'Birinchi', 'Oxirgi'],
  Movements: ['Sana', 'ID', 'Ism', 'Familiya', 'Sinf', 'Chiqdi', 'Qaytdi', 'Daqiqa', 'Kamera'],
  Mood: ['Sana', 'Sinf', 'Ball']                                                // anonim, o'quvchi ID si yo'q
};
let _ss;
const SS = () => _ss || (_ss = SHEET_ID ? SpreadsheetApp.openById(SHEET_ID) : SpreadsheetApp.getActive());
const sh = n => SS().getSheetByName(n);
const fmt = (ts, f) => Utilities.formatDate(new Date(ts), cfg('TZ'), f);
const dstr = x => x instanceof Date ? fmt(x, 'yyyy-MM-dd') : String(x);
const hm = x => x instanceof Date ? fmt(x, 'HH:mm') : String(x).trim().slice(0, 5);
const secs = t => { const p = String(t).split(':'); return +p[0] * 3600 + +p[1] * 60 + (+p[2] || 0); };
const mins = t => { const p = String(t).split(':'); return +p[0] * 60 + +p[1]; };
const nowStr = () => fmt(Date.now(), 'yyyy-MM-dd HH:mm:ss');
const salt = () => { let s = P.getProperty('SALT'); if (!s) { s = Utilities.getUuid(); P.setProperty('SALT', s); } return s; };
const hash = (pw) => Utilities.base64Encode(Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, pw + salt()));

/* ---------- O'rnatish ---------- */
function setup() {
  const ss = SS();
  Object.keys(HEAD).forEach(n => {
    const s = ss.getSheetByName(n) || ss.insertSheet(n);
    if (s.getLastRow() === 0) { s.appendRow(HEAD[n]); s.setFrozenRows(1); s.getRange(1, 1, 1, HEAD[n].length).setFontWeight('bold'); }
  });
  const text = (name, cols) => { const s = sh(name); cols.forEach(c => s.getRange(1, c, s.getMaxRows(), 1).setNumberFormat('@')); }; // sana/ID/vaqt matn bo'lib qolsin
  text('Attendance', [1, 2, 6, 7]); text('Students', [1]); text('Events', [3]);
  text('Schedule', [1, 2, 3, 4, 5]); text('Lessons', [1, 2, 3, 4, 8, 9]); text('Movements', [1, 2, 6, 7]); text('Mood', [1, 2]);
  const S = sh('Settings'); S.getRange(1, 2, S.getMaxRows(), 1).setNumberFormat('@');
  const have = S.getLastRow() > 1 ? S.getRange(2, 1, S.getLastRow() - 1, 1).getValues().map(r => r[0]) : [];
  ['SCHOOL', 'START', 'END', 'TZ', 'MINGAP', 'CLOSE_HOUR', 'LESSON_MIN_HITS', 'YARD_CAMS', 'HB_T', 'HB_FPS', 'HB_CAM', 'HB_HOST']
    .forEach(k => { if (have.indexOf(k) < 0) S.appendRow([k, DEF[k] || '']); });
  if (!P.getProperty('SALT')) P.setProperty('SALT', Utilities.getUuid());
  if (!P.getProperty('ADMIN_USER')) {
    const pw = Utilities.getUuid().slice(0, 12);
    setAdmin('admin', pw);
    Logger.log('ADMIN login: admin / ' + pw + '  (almashtiring: Script properties ga NEW_PASS yozib parolOrnat() ni Run qiling)');
  }
  if (!P.getProperty('DEVICE_KEY')) P.setProperty('DEVICE_KEY', Utilities.getUuid() + Utilities.getUuid());
  Logger.log('DEVICE_KEY (Python config.ini dagi key): ' + P.getProperty('DEVICE_KEY'));
  installTrigger();
  folder(['Faces']);
}
function setAdmin(user, pass) { P.setProperty('ADMIN_USER', user); P.setProperty('ADMIN_HASH', hash(pass)); }
function parolOrnat() {
  const pw = P.getProperty('NEW_PASS'), lg = P.getProperty('NEW_LOGIN') || 'admin';
  if (!pw || pw.length < 10) throw new Error("Script properties ga NEW_PASS (kamida 10 belgi) va ixtiyoriy NEW_LOGIN qo'shing");
  setAdmin(lg, pw); P.deleteProperty('NEW_PASS');
  Logger.log('Admin yangilandi: ' + lg + ' (NEW_PASS o\'chirildi). Saytga /exec havola bilan kiring.');
}
function kalit() { Logger.log('DEVICE_KEY: ' + P.getProperty('DEVICE_KEY')); }
function yangiKalit() { P.setProperty('DEVICE_KEY', Utilities.getUuid() + Utilities.getUuid()); Logger.log('YANGI DEVICE_KEY: ' + P.getProperty('DEVICE_KEY') + '  — barcha kamera kompyuterlarida config.ini ni yangilang'); }
function adminTekshir() {
  Logger.log('Login: ' + P.getProperty('ADMIN_USER') + ' | parol saqlangan: ' + (P.getProperty('ADMIN_HASH') ? 'ha' : "YO'Q") + ' | qurilma kaliti: ' + (P.getProperty('DEVICE_KEY') ? 'bor' : "YO'Q (setup())"));
  try { const ss = SS(); Logger.log('Jadval: ' + ss.getName() + ' | ' + Object.keys(HEAD).map(n => n + (ss.getSheetByName(n) ? ' bor' : " YO'Q")).join(', ')); }
  catch (e) { Logger.log('Jadval ochilmadi — SHEET_ID yoki ruxsatni tekshiring: ' + e.message); }
  try { Logger.log('Drive papka: ' + ROOT().getName()); } catch (e) { Logger.log('Drive papka ochilmadi — FOLDER_ID yoki ruxsatni tekshiring: ' + e.message); }
}
function onOpen() {   // faqat jadvalga biriktirilgan skriptda menyu chiqadi
  try { SpreadsheetApp.getUi().createMenu('SmartSchool').addItem('Sozlash (setup)', 'setup').addItem('Admin paroli', 'menuParol').addItem('Qurilma kaliti', 'menuKalit').addToUi(); } catch (e) {}
}
function menuParol() {
  const ui = SpreadsheetApp.getUi(), l = ui.prompt('Admin login', ui.ButtonSet.OK_CANCEL);
  if (l.getSelectedButton() !== ui.Button.OK) return;
  const p = ui.prompt('Yangi parol (kamida 10 belgi)', ui.ButtonSet.OK_CANCEL);
  if (p.getSelectedButton() !== ui.Button.OK) return;
  if (p.getResponseText().length < 10 || !l.getResponseText().trim()) { ui.alert('Login bo\'sh yoki parol 10 belgidan qisqa'); return; }
  setAdmin(l.getResponseText().trim(), p.getResponseText()); ui.alert('Saqlandi');
}
function menuKalit() { SpreadsheetApp.getUi().alert('DEVICE_KEY:\n' + P.getProperty('DEVICE_KEY')); }

/* ---------- Drive yordamchilari ---------- */
function ensure(parent, name) { const it = parent.getFoldersByName(String(name)); return it.hasNext() ? it.next() : parent.createFolder(String(name)); }
const ROOT = () => FOLDER_ID ? DriveApp.getFolderById(FOLDER_ID) : ensure(DriveApp.getRootFolder(), 'SmartSchool');
function folder(path) { return path.reduce((p, n) => ensure(p, n), ROOT()); }
function savePhoto(id, b64, oldId) {
  const blob = Utilities.newBlob(Utilities.base64Decode(String(b64).replace(/^data:.*?,/, '')), 'image/jpeg', id + '.jpg');
  const f = folder(['Faces']).createFile(blob); // shaxsiy (ochiq havolasiz)
  if (oldId) { try { DriveApp.getFileById(oldId).setTrashed(true); } catch (e) {} }
  return f.getId();
}

/* ---------- Qoidalar ---------- */
function compute(inT, outT) {
  const s = mins(cfg('START')), e = mins(cfg('END'));
  let late = 0, early = 0, st = "O'z vaqtida";
  if (inT) { late = Math.max(0, mins(inT) - s); if (late) st = 'Kechikdi'; }
  if (outT) { early = Math.max(0, e - mins(outT)); if (early) st = late ? 'Kechikdi + Erta ketdi' : 'Erta ketdi'; }
  return { late: late, early: early, st: st };
}

/* ---------- Ma'lumot o'qish ---------- */
function students() {
  const s = sh('Students'), n = s.getLastRow(); if (n < 2) return [];
  return s.getRange(2, 1, n - 1, 9).getValues().map((r, i) => ({
    row: i + 2, id: String(r[0]), ism: r[1], familiya: r[2], sinf: String(r[3]).trim(), photoId: r[4], extra: r[5],
    active: r[6] === true || r[6] === 'TRUE', createdAt: String(r[7]), updatedAt: String(r[8])
  }));
}
function attRows(lastN) {
  const A = sh('Attendance'), n = A.getLastRow(); if (n < 2) return [];
  const start = lastN ? Math.max(2, n - lastN + 1) : 2;
  return A.getRange(start, 1, n - start + 1, 11).getValues().map((r, i) => ({ row: start + i, v: r.map(x => x instanceof Date ? fmt(x, 'yyyy-MM-dd') : String(x)) }));
}
function findRow(day, id) {
  const rows = attRows(2000);
  for (let i = rows.length - 1; i >= 0; i--) if (rows[i].v[0] === day && rows[i].v[1] === String(id)) return rows[i];
  return null;
}
function lastRows(name, cols, lastN) {   // varaqning oxirgi qatorlari (tez o'qish)
  const s = sh(name), n = s.getLastRow(); if (n < 2) return { start: 2, vals: [] };
  const start = Math.max(2, n - lastN + 1);
  return { start: start, vals: s.getRange(start, 1, n - start + 1, cols).getValues() };
}

/* ---------- Dars jadvali ---------- */
function scheduleRows(sinf, wd) {
  const s = sh('Schedule'), n = s.getLastRow(); if (n < 2) return [];
  return s.getRange(2, 1, n - 1, 6).getValues().map(r => ({ sinf: String(r[0]).trim(), kun: String(r[1]).trim(), dars: String(r[2]).trim(), start: hm(r[3]), end: hm(r[4]), fan: String(r[5] || '') }))
    .filter(x => x.sinf && (sinf == null || x.sinf === String(sinf)) && (wd == null || x.kun === '*' || x.kun === String(wd)))
    .sort((a, b) => mins(a.start) - mins(b.start));
}
const weekday = day => +fmt(Utilities.parseDate(day, cfg('TZ'), 'yyyy-MM-dd').getTime() + 43200000, 'u');
const lessonAt = (sinf, wd, t) => scheduleRows(sinf, wd).filter(x => mins(x.start) <= mins(t) && mins(t) < mins(x.end))[0] || null;

/* ---------- Hodisa yozish (eshik/hovli kamera; idempotent) ---------- */
function isYard(cam) {
  const y = String(cfg('YARD_CAMS') || '').split(',').map(s => s.trim().toLowerCase()).filter(Boolean);
  return y.indexOf(String(cam || '').trim().toLowerCase()) > -1;
}
function yardMove(stu, dir, day, t, cam) {   // hovli kamerasi: tanaffusda tashqariga chiqdi / qaytdi
  const M = sh('Movements'), L = lastRows('Movements', 9, 800); let open = null;
  for (let i = L.vals.length - 1; i >= 0; i--) {
    const r = L.vals[i], d = dstr(r[0]);
    if (d === day && String(r[1]) === stu.id && !r[6]) { open = { row: L.start + i, out: String(r[5]) }; break; }
    if (d < day) break;
  }
  if (dir === 'OUT') {
    if (open) return { type: 'IGNORED', note: 'allaqachon tashqarida' };
    M.appendRow([day, stu.id, stu.ism, stu.familiya, stu.sinf, t, '', '', cam || '']); return { type: 'YARD_OUT', note: cam ? cam + ' kamerasi' : '' };
  }
  if (dir === 'IN') {
    if (!open) return { type: 'IGNORED', note: 'chiqishsiz qaytish (hovli)' };
    const m = Math.round((secs(t) - secs(open.out)) / 6) / 10;
    M.getRange(open.row, 7, 1, 2).setValues([[t, m]]); return { type: 'YARD_IN', note: m + ' daq tashqarida' };
  }
  return { type: 'IGNORED', note: "hovli kamerasida yo'nalish (IN/OUT) ko'rsatilmagan" };
}
function logEvent(d) {
  const lock = LockService.getScriptLock(); lock.waitLock(25000);
  try {
    const ev = sh('Events'), n = ev.getLastRow();
    if (n > 1) {
      const st = Math.max(2, n - 2999);
      if (ev.getRange(st, 1, n - st + 1, 1).getValues().some(r => r[0] === d.eventId)) return { dup: true };
    }
    const day = fmt(d.ts, 'yyyy-MM-dd'), t = fmt(d.ts, 'HH:mm:ss');
    let type = 'UNKNOWN', note = d.studentId ? '' : String(d.note || '').slice(0, 120);
    const stu = d.studentId ? students().find(s => s.id === String(d.studentId)) : null;
    if (stu && stu.active && isYard(d.cam)) {
      const r = yardMove(stu, String(d.dir || '').toUpperCase(), day, t, d.cam); type = r.type; note = r.note;
    } else if (stu && stu.active) {
      const A = sh('Attendance'), r = findRow(day, stu.id), dir = String(d.dir || '').toUpperCase();
      if (dir === 'IN') {                                  // KIRISH kamerasi
        if (!r) {
          const c = compute(t);
          A.appendRow([day, stu.id, stu.ism, stu.familiya, stu.sinf, t, '', c.late, '', c.st, nowStr()]); type = 'IN';
        } else if (r.v[5] && !r.v[6]) { type = 'IGNORED'; note = 'allaqachon kirgan'; }
        else if (r.v[5] && r.v[6]) { type = 'REVIEW'; note = 'chiqib ketgandan keyin qayta kirish — admin tekshiradi'; }
        else { type = 'REVIEW'; note = 'bu kunga yozuv bor (kirishsiz) — admin tekshiradi'; }
      } else if (dir === 'OUT') {                          // CHIQISH kamerasi
        if (!r || !r.v[5]) { type = 'REVIEW'; note = "kirish yozilmagan, chiqish kamerasi ko'rdi — admin tekshiradi"; }
        else if (r.v[6]) { type = 'IGNORED'; note = 'allaqachon chiqqan'; }
        else if (secs(t) - secs(r.v[5]) < +cfg('MINGAP') * 60) { type = 'IGNORED'; note = 'kirishdan keyin juda yaqin'; }
        else {
          const c = compute(r.v[5], t);
          A.getRange(r.row, 7, 1, 5).setValues([[t, c.late, c.early, c.st, nowStr()]]); type = 'OUT';
        }
      } else if (!r) {                                     // bitta kamera rejimi: 1-aniqlanish = kirish
        const c = compute(t);
        A.appendRow([day, stu.id, stu.ism, stu.familiya, stu.sinf, t, '', c.late, '', c.st, nowStr()]);
        type = 'IN';
      } else if (r.v[5] && !r.v[6]) {                      // 2-aniqlanish = chiqish
        if (secs(t) - secs(r.v[5]) < +cfg('MINGAP') * 60) { type = 'IGNORED'; note = 'juda yaqin takror'; }
        else {
          const c = compute(r.v[5], t);
          A.getRange(r.row, 7, 1, 5).setValues([[t, c.late, c.early, c.st, nowStr()]]);
          type = 'OUT';
        }
      } else { type = 'REVIEW'; note = 'kunning 3+ aniqlashi — admin tekshiradi'; }
      if ((type === 'IN' || type === 'OUT') && d.cam) note = String(d.cam) + ' kamerasi';
      if ((type === 'IN' || type === 'OUT') && d.approx === true) {
        const ds = isFinite(+d.dist) && d.dist !== null && d.dist !== '' ? ', masofa ' + (+d.dist).toFixed(2) : '';
        note = (note ? note + ' · ' : '') + 'eng yaqini (taxminiy' + ds + ')';
      }
    }
    ev.appendRow([d.eventId, d.ts, d.studentId || '', type, note]);
    return { type: type, time: t };
  } finally { lock.releaseLock(); }
}

/* ---------- Sinf kamerasi: darsda kim ko'rindi (Python: devPresence) ---------- */
function presence(d) {
  const ids = Array.isArray(d.ids) ? d.ids.map(String) : [];
  if (!d.eventId || !d.room || !ids.length) return { type: 'EMPTY' };
  const lock = LockService.getScriptLock(); lock.waitLock(25000);
  try {
    const cc = CacheService.getScriptCache(), key = 'pe:' + d.eventId;
    if (cc.get(key)) return { dup: true };
    cc.put(key, '1', 21600);
    const room = String(d.room).trim(), day = fmt(d.ts, 'yyyy-MM-dd'), t = fmt(d.ts, 'HH:mm:ss');
    const ls = lessonAt(room, fmt(d.ts, 'u'), t.slice(0, 5));
    if (!ls) return { type: 'NO_LESSON' };                         // tanaffus yoki jadvalda yo'q vaqt
    const stl = {}; students().forEach(s => { if (s.active) stl[s.id] = s; });
    const L = sh('Lessons'), cur = lastRows('Lessons', 9, 2000), vals = cur.vals, idx = {};
    vals.forEach((r, i) => { if (dstr(r[0]) === day && String(r[1]) === room && String(r[2]) === ls.dars) idx[String(r[3])] = i; });
    let lo = 1e9, hi = -1; const add = [];
    ids.forEach(id => {
      const s = stl[id]; if (!s) return;
      if (idx[id] != null) { const r = vals[idx[id]]; r[6] = (+r[6] || 0) + 1; r[8] = t; lo = Math.min(lo, idx[id]); hi = Math.max(hi, idx[id]); }
      else { add.push([day, room, ls.dars, id, s.ism, s.familiya, 1, t, t]); idx[id] = -1; }
    });
    if (hi >= 0) L.getRange(cur.start + lo, 7, hi - lo + 1, 3).setValues(vals.slice(lo, hi + 1).map(r => [r[6], r[7], r[8]]));
    if (add.length) L.getRange(L.getLastRow() + 1, 1, add.length, 9).setValues(add);
    return { type: 'PRESENCE', lesson: ls.dars, n: ids.length };
  } finally { lock.releaseLock(); }
}

/* ---------- Sinf bo'yicha kunlik hisobot (sayt uchun) ---------- */
function classDay(day, sinf) {
  sinf = String(sinf).trim();
  const today = fmt(Date.now(), 'yyyy-MM-dd'), isToday = day === today, nowT = fmt(Date.now(), 'HH:mm');
  const sch = scheduleRows(sinf, weekday(day)), minHits = +cfg('LESSON_MIN_HITS') || 3;
  const att = {}; attRows(3000).forEach(r => { if (r.v[0] === day) att[r.v[1]] = r.v; });
  const mov = {}, endS = isToday ? secs(fmt(Date.now(), 'HH:mm:ss')) : secs(cfg('END') + ':00');
  lastRows('Movements', 9, 1500).vals.forEach(r => {
    if (dstr(r[0]) !== day) return;
    const m = mov[String(r[1])] || (mov[String(r[1])] = { daq: 0, marta: 0, tashqarida: false });
    m.marta++;
    if (r[6]) m.daq += +r[7] || 0; else { m.tashqarida = true; m.daq += Math.max(0, Math.round((endS - secs(r[5])) / 6) / 10); }
  });
  const hits = {}; lastRows('Lessons', 9, 3000).vals.forEach(r => { if (dstr(r[0]) === day && String(r[1]) === sinf) hits[String(r[3]) + '|' + String(r[2])] = +r[6] || 0; });
  const rows = students().filter(s => s.active && s.sinf === sinf).map(s => {
    const a = att[s.id], came = !!(a && a[5]); let dd = 0;
    const darslar = sch.map(ls => {
      const h = hits[s.id + '|' + ls.dars] || 0; let holat;
      if (!came) holat = isToday && nowT < ls.start ? 'Kutilmoqda' : 'Kelmadi';
      else if (h >= minHits) { holat = 'Darsda'; dd += mins(ls.end) - mins(ls.start); }
      else if (h > 0) holat = 'Qisman';
      else if (isToday && nowT < ls.start) holat = 'Kutilmoqda';
      else if (isToday && nowT < ls.end) holat = 'Tekshirilmoqda';
      else holat = "Darsda yo'q";
      return { dars: ls.dars, fan: ls.fan, start: ls.start, end: ls.end, hits: h, holat: holat };
    });
    const m = mov[s.id] || { daq: 0, marta: 0, tashqarida: false };
    return { id: s.id, ism: s.ism, familiya: s.familiya, kirish: came ? a[5] : '', chiqish: a ? a[6] : '', kechikish: a ? +a[7] || 0 : 0,
      erta: a ? +a[8] || 0 : 0, holat: a ? a[9] : 'Kelmadi', tanaffus: { daq: Math.round(m.daq * 10) / 10, marta: m.marta, tashqarida: m.tashqarida },
      darslar: darslar, darsdaDaq: dd };
  });
  return { day: day, sinf: sinf, darslar: sch, students: rows };
}

/* ---------- Kunni yopish va arxivlash ---------- */
function closeDay(day, user) {
  const A = sh('Attendance'), have = {};
  attRows(3000).forEach(r => { if (r.v[0] === day) have[r.v[1]] = 1; });
  students().filter(s => s.active && !have[s.id]).forEach(s =>
    A.appendRow([day, s.id, s.ism, s.familiya, s.sinf, '', '', '', '', 'Kelmadi', nowStr()]));
  const rows = attRows(3000).filter(r => r.v[0] === day).map(r => r.v);
  const csv = '\ufeff' + [HEAD.Attendance].concat(rows).map(r => r.map(c => '"' + String(c).replace(/"/g, '""') + '"').join(',')).join('\n');
  const [y, m, dd] = day.split('-');
  const dir = folder(['Attendance Archive', y, m, dd]), name = 'davomat-' + day + '.csv';
  const old = dir.getFilesByName(name); while (old.hasNext()) old.next().setTrashed(true);
  const f = dir.createFile(name, csv, MimeType.CSV);
  audit(user, 'closeDay', { day: day, rows: rows.length });
  return { url: f.getUrl(), rows: rows.length };
}
/** Kunni yopish vaqti (Settings > CLOSE_HOUR, soat 0-23). */
function installTrigger() {
  ScriptApp.getProjectTriggers().filter(t => t.getHandlerFunction() === 'dailyClose').forEach(t => ScriptApp.deleteTrigger(t));
  ScriptApp.newTrigger('dailyClose').timeBased().everyDays(1).atHour(+cfg('CLOSE_HOUR')).create();
}
/** Faqat TUGAGAN kunlar yopiladi (13:00 gacha dars): oldin yopilsa kecha+undan oldingi, keyin yopilsa bugun+kecha. */
function dailyClose() {
  const h = +cfg('CLOSE_HOUR'), offs = h >= 13 ? [0, 1] : [1, 2];
  offs.forEach(k => {
    const ts = Date.now() - k * 86400000, day = fmt(ts, 'yyyy-MM-dd');
    if (+fmt(ts, 'u') > 5) return;                                   // shanba-yakshanba
    if (!attRows(3000).some(r => r.v[0] === day && r.v[5])) return;  // hech kim kelmagan kun (bayram) yopilmaydi
    closeDay(day, 'auto');
  });
}
function walk(f, out) {
  const fi = f.getFiles(); while (fi.hasNext()) { const x = fi.next(); out.push({ name: x.getName(), url: x.getUrl(), date: fmt(x.getLastUpdated(), 'yyyy-MM-dd HH:mm') }); }
  const fo = f.getFolders(); while (fo.hasNext()) walk(fo.next(), out);
}

/* ---------- Auth ---------- */
function audit(user, action, details) { try { sh('Audit').appendRow([nowStr(), user, action, JSON.stringify(details || {}).slice(0, 500)]); } catch (e) {} }
function login(d) {
  const cc = CacheService.getScriptCache();
  if (cc.get('lock')) throw new Error("Juda ko'p noto'g'ri urinish. 15 daqiqadan keyin qayta urining");
  if (d.user === P.getProperty('ADMIN_USER') && hash(String(d.pass || '')) === P.getProperty('ADMIN_HASH')) {
    const tok = Utilities.getUuid() + Utilities.getUuid();
    cc.put('t:' + tok, d.user, 21600); cc.remove('fails');
    audit(d.user, 'login', {});
    return { ok: true, token: tok };
  }
  const f = (+cc.get('fails') || 0) + 1; cc.put('fails', String(f), 900); if (f >= 8) cc.put('lock', '1', 900);
  Utilities.sleep(1500); throw new Error('Login yoki parol noto\'g\'ri');
}

/* ---------- Amallar ---------- */
const ACT = {
  photo: d => {
    if (!students().some(s => s.photoId === d.photoId)) throw new Error('Rasm topilmadi');
    return { data: Utilities.base64Encode(DriveApp.getFileById(d.photoId).getBlob().getBytes()) };
  },
  // --- Python (qurilma kaliti bilan) ---
  devStudents: () => ({ students: students().filter(s => s.active && s.photoId).map(s => ({ id: s.id, ism: s.ism, familiya: s.familiya, sinf: s.sinf, photoId: s.photoId })) }),
  devPhoto: d => ACT.photo(d),
  devApply: d => logEvent(d),
  devPresence: d => presence(d),
  devMood: d => {   // anonim: faqat sinf va ball (1-5)
    const b = +d.score, sinf = String(d.sinf || '').trim();
    if (!(b >= 1 && b <= 5) || !sinf) throw new Error("Noto'g'ri ball yoki sinf");
    sh('Mood').appendRow([fmt(Date.now(), 'yyyy-MM-dd'), sinf, Math.round(b)]);
  },
  devHeartbeat: d => { P.setProperty('HB', JSON.stringify({ t: Date.now(), fps: d.fps, cam: d.cam, host: d.host })); },
  // --- Sayt (admin tokeni bilan) ---
  listStudents: () => ({ students: students() }),
  addStudent: (d, u) => {
    const id = String(d.id || '').trim();
    if (!id || !d.ism || !d.familiya || !d.sinf) throw new Error("Majburiy maydonlar to'ldirilmagan");
    if (students().some(s => s.id === id)) throw new Error('Bu ID allaqachon mavjud');
    if (!d.photo) throw new Error('Yuz rasmi kerak');
    const pid = savePhoto(id, d.photo), now = nowStr();
    sh('Students').appendRow([id, d.ism.trim(), d.familiya.trim(), d.sinf.trim(), pid, d.extra || '', true, now, now]);
    audit(u, 'addStudent', { id: id });
  },
  updateStudent: (d, u) => {
    const s = students().find(x => x.id === String(d.id)); if (!s) throw new Error('Topilmadi');
    const pid = d.photo ? savePhoto(s.id, d.photo, s.photoId) : s.photoId;
    sh('Students').getRange(s.row, 1, 1, 9).setValues([[s.id, d.ism || s.ism, d.familiya || s.familiya, d.sinf || s.sinf, pid, d.extra != null ? d.extra : s.extra, s.active, s.createdAt, nowStr()]]);
    audit(u, 'updateStudent', { id: s.id });
  },
  deactivate: (d, u) => {
    const s = students().find(x => x.id === String(d.id)); if (!s) throw new Error('Topilmadi');
    sh('Students').getRange(s.row, 7).setValue(false); sh('Students').getRange(s.row, 9).setValue(nowStr());
    audit(u, 'deactivate', { id: s.id }); // tarixiy davomat saqlanadi
  },
  today: () => {
    const cc = CacheService.getScriptCache(), hit = cc.get('today');
    if (hit) return JSON.parse(hit);                      // 5 soniya kesh
    const day = fmt(Date.now(), 'yyyy-MM-dd'), rows = attRows(900).filter(r => r.v[0] === day).map(r => r.v);
    const stl = students(), total = stl.filter(s => s.active).length, present = rows.filter(r => r[5]);
    let hbo = null; try { hbo = JSON.parse(P.getProperty('HB') || 'null'); } catch (e) {}
    const hbT = +cfg('HB_T'); if (hbT && (!hbo || hbT > hbo.t)) hbo = { t: hbT, fps: cfg('HB_FPS'), cam: cfg('HB_CAM'), host: cfg('HB_HOST') };
    const hb = hbo;
    let drive = true;
    if (cc.get('driveok') !== '1') { try { folder([]); cc.put('driveok', '1', 300); } catch (e) { drive = false; } }
    const ev = sh('Events'), n = ev.getLastRow(), map = {}; stl.forEach(s => map[s.id] = s);
    const all = n < 2 ? [] : ev.getRange(Math.max(2, n - 149), 1, Math.min(n - 1, 150), 5).getValues().reverse();
    const recent = all.filter(r => r[3] === 'IN' || r[3] === 'OUT').slice(0, 30).map(r => {
      const s = map[String(r[2])] || {};
      return { ts: r[1], time: fmt(r[1], 'HH:mm:ss'), id: String(r[2]), ism: s.ism || '', familiya: s.familiya || '', sinf: s.sinf || '', type: r[3], note: r[4] };
    });
    const unk = all.filter(r => (r[3] === 'UNKNOWN' || r[3] === 'REVIEW') && fmt(r[1], 'yyyy-MM-dd') === day).length;
    const res = {
      day: day, total: total, present: present.length, late: rows.filter(r => +r[7] > 0).length,
      early: rows.filter(r => +r[8] > 0).length, notYet: Math.max(0, total - present.length), recent: recent, unk: unk,
      hb: hb ? { online: Date.now() - hb.t < 90000, fps: hb.fps, cam: hb.cam, host: hb.host } : { online: false },
      sheets: true, drive: drive, hours: cfg('START') + ' - ' + cfg('END')
    };
    cc.put('today', JSON.stringify(res), 5);
    return res;
  },
  history: d => {
    const rows = attRows(+d.last || 0).map(r => r.v).filter(v => (!d.from || v[0] >= d.from) && (!d.to || v[0] <= d.to) && (!d.sinf || v[4] === d.sinf));
    return { head: HEAD.Attendance, rows: rows.reverse() };
  },
  editAttendance: (d, u) => {
    const r = findRow(d.day, d.id), t1 = d.in || '', t2 = d.out || '';
    const c = t1 ? compute(t1, t2 || null) : { late: '', early: '', st: 'Kelmadi' };
    if (!r) {
      const s = students().find(x => x.id === String(d.id)); if (!s) throw new Error('O\'quvchi topilmadi');
      sh('Attendance').appendRow([d.day, s.id, s.ism, s.familiya, s.sinf, t1, t2, c.late, t2 ? c.early : '', c.st, nowStr()]);
    } else sh('Attendance').getRange(r.row, 6, 1, 6).setValues([[t1, t2, c.late, t2 ? c.early : '', c.st, nowStr()]]);
    audit(u, 'editAttendance', d);
  },
  review: () => {
    const ev = sh('Events'), n = ev.getLastRow(); if (n < 2) return { events: [] };
    const map = {}; students().forEach(s => map[s.id] = s);
    const all = ev.getRange(Math.max(2, n - 499), 1, Math.min(n - 1, 500), 5).getValues().reverse();
    return { events: all.filter(r => ['REVIEW', 'UNKNOWN', 'IGNORED'].indexOf(r[3]) > -1).slice(0, 100).map(r => {
      const s = map[String(r[2])] || {};
      return { ts: fmt(r[1], 'yyyy-MM-dd HH:mm:ss'), id: String(r[2]), name: (s.ism || '') + ' ' + (s.familiya || ''), sinf: s.sinf || '', type: r[3], note: r[4] };
    }) };
  },
  classes: () => ({ classes: Object.keys(students().filter(s => s.active).reduce((o, s) => (o[s.sinf] = 1, o), {})).sort() }),
  classDay: d => classDay(String(d.day || fmt(Date.now(), 'yyyy-MM-dd')), d.sinf),
  getSchedule: d => ({ rows: scheduleRows(d.sinf || null, null) }),
  setSchedule: (d, u) => {   // bitta sinf jadvalini to'liq almashtiradi: rows = [{kun,dars,start,end,fan}]
    const sinf = String(d.sinf || '').trim(); if (!sinf || !Array.isArray(d.rows)) throw new Error('Sinf va jadval kerak');
    d.rows.forEach(r => { if (!/^\d{1,2}:\d{2}$/.test(String(r.start)) || !/^\d{1,2}:\d{2}$/.test(String(r.end)) || mins(r.end) <= mins(r.start)) throw new Error('Vaqt noto\'g\'ri: ' + r.start + '-' + r.end); });
    const s = sh('Schedule'), n = s.getLastRow();
    const keep = n > 1 ? s.getRange(2, 1, n - 1, 6).getValues().filter(r => String(r[0]).trim() !== sinf) : [];
    const all = keep.concat(d.rows.map(r => [sinf, String(r.kun || '*'), String(r.dars), String(r.start), String(r.end), r.fan || '']));
    if (n > 1) s.getRange(2, 1, n - 1, 6).clearContent();
    if (all.length) s.getRange(2, 1, all.length, 6).setValues(all);
    audit(u, 'setSchedule', { sinf: sinf, rows: d.rows.length });
  },
  moodWeek: d => {   // sinf bo'yicha oxirgi 7 kunlik o'rtacha (anonim)
    const sinf = String(d.sinf || '').trim(), from = fmt(Date.now() - 6 * 86400000, 'yyyy-MM-dd'), agg = {};
    lastRows('Mood', 3, 3000).vals.forEach(r => { const day = dstr(r[0]); if (String(r[1]).trim() === sinf && day >= from) { const a = agg[day] || (agg[day] = { s: 0, n: 0 }); a.s += +r[2]; a.n++; } });
    return { days: Object.keys(agg).sort().map(k => ({ day: k, avg: Math.round(agg[k].s / agg[k].n * 10) / 10, n: agg[k].n })) };
  },
  closeDay: (d, u) => closeDay(d.day, u),
  archive: () => { const out = []; walk(folder(['Attendance Archive']), out); out.sort((a, b) => b.name.localeCompare(a.name)); return { files: out }; },
  getSettings: () => ({ CLOSE_HOUR: cfg('CLOSE_HOUR'), SCHOOL: cfg('SCHOOL'), START: cfg('START'), END: cfg('END'), TZ: cfg('TZ'), MINGAP: cfg('MINGAP'), LESSON_MIN_HITS: cfg('LESSON_MIN_HITS'), YARD_CAMS: cfg('YARD_CAMS') }),
  setSettings: (d, u) => {
    if (d.CLOSE_HOUR !== undefined && d.CLOSE_HOUR !== '' && !(Number.isInteger(+d.CLOSE_HOUR) && +d.CLOSE_HOUR >= 0 && +d.CLOSE_HOUR <= 23)) throw new Error("Kunni yopish soati 0 dan 23 gacha butun son bo'lsin");
    if (d.LESSON_MIN_HITS !== undefined && d.LESSON_MIN_HITS !== '' && !(Number.isInteger(+d.LESSON_MIN_HITS) && +d.LESSON_MIN_HITS >= 1)) throw new Error("Dars uchun minimal ko'rinish 1 dan katta butun son bo'lsin");
    ['SCHOOL', 'START', 'END', 'TZ', 'MINGAP', 'CLOSE_HOUR', 'LESSON_MIN_HITS', 'YARD_CAMS'].forEach(k => { if (d[k] !== undefined && (d[k] !== '' || k === 'YARD_CAMS')) setCfg(k, d[k]); });
    if (d.CLOSE_HOUR !== undefined && d.CLOSE_HOUR !== '') installTrigger();
    audit(u, 'setSettings', d);
  }
};

const NO_CLEAR = ['today', 'history', 'listStudents', 'getSettings', 'archive', 'review', 'photo', 'classes', 'classDay', 'getSchedule', 'moodWeek',
  'devStudents', 'devPhoto', 'devHeartbeat', 'devPresence', 'devMood'];
function route(d) {
  if (d.action === 'login') return login(d);
  let user = null;   // dev* amallar faqat qurilma kaliti bilan (Python); qolganlari faqat admin tokeni bilan
  if (String(d.action).indexOf('dev') === 0) { if (d.key && d.key === P.getProperty('DEVICE_KEY')) user = 'device'; }
  else user = CacheService.getScriptCache().get('t:' + d.token);
  if (!user) throw new Error('AUTH');
  const f = ACT[d.action]; if (!f) throw new Error("Noma'lum amal");
  const out = Object.assign({ ok: true }, f(d, user) || {});
  if (NO_CLEAR.indexOf(d.action) < 0) CacheService.getScriptCache().remove('today');
  return out;
}
function doPost(e) {
  let out;
  try { out = route(JSON.parse(e.postData.contents)); }
  catch (err) { out = { ok: false, error: String(err.message || err) }; }
  return ContentService.createTextOutput(JSON.stringify(out)).setMimeType(ContentService.MimeType.JSON);
}
function doGet() { return ContentService.createTextOutput(JSON.stringify({ ok: true, service: 'SmartSchool Attendance', v: 5 })).setMimeType(ContentService.MimeType.JSON); }
