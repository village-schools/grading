/*
 * Worksheets Program: offline teacher app
 * ---------------------------------------
 * A static page (GitHub Pages) that talks to the Apps Script web app by POST (Api.gs).
 *
 * What lives on the phone:
 *   localStorage   access code, last class and worksheet set chosen
 *   IndexedDB kv   "sync": classes, lessons with keys, class lists, saved counts
 *                  "L:class|set|topic|quiz": who had answers when the phone last asked
 *   IndexedDB photos   one record per photo: waiting, sent, read (with its result) or failed
 *   IndexedDB saves    typed answers and absences that could not be sent yet
 *
 * Nothing is sent twice by mistake: every photo has its own id (the server reads an id once),
 * and saving the same answers again is not an error on the server.
 */
'use strict';

const API = window.WP_API;
const GRADE_MS = window.WP_GRADE_MS || 150000;   // how long to wait for one photo before asking the server what happened
const $ = id => document.getElementById(id);
const store = {
  get(k) { try { return localStorage.getItem('wp_' + k) || ''; } catch (e) { return ''; } },
  set(k, v) { try { localStorage.setItem('wp_' + k, v); } catch (e) {} },
};
let CODE = store.get('code');
let SYNC = null;        // { code, hash, fixed: { name, school, classes, sets, rosters }, counts, at }
let lessons = [];       // [{ week (the topic), day (the quiz number), key, name, group, done }]
let lesson = null;      // { key, count, outOf, students, fresh }
let picked = [];
let busy = false;

function esc(s) {
  return String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}
function errText(e) { return String(e && e.message ? e.message : e).replace(/^(Exception|Error):\s*/, ''); }
function showMsg(t) { $('msg').textContent = t || ''; }
function cleanCode(s) { return String(s || '').toUpperCase().replace(/[^A-Z0-9]/g, ''); }
function resetSelect(id, text) { $(id).innerHTML = `<option value="">${esc(text)}</option>`; $(id).disabled = true; }
function cur() {
  const l = lessons[Number($('les').value)];
  return { cls: $('cls').value, set: $('set').value, week: l ? l.week : '', day: l ? l.day : '' };
}
function sameLesson(a, b) { return a.cls === b.cls && a.set === b.set && a.week === b.week && a.day === b.day; }
function lessonKey(c) { return 'L:' + [c.cls, c.set, c.week, c.day].join('|'); }
function keyOf(c) {
  const set = SYNC && SYNC.fixed.sets[c.set];
  const l = set && set.lessons.find(x => x[0] === c.week && x[1] === c.day);
  return l ? l[2].split('') : [];
}
function scoreOf(answers, key) {
  let n = 0;
  key.forEach((k, i) => { if (k !== '-' && answers[i] === k) n++; });
  return n;
}
function clean(answers, count) {
  const out = [];
  for (let i = 0; i < count; i++) {
    const v = answers && answers[i] != null ? String(answers[i]).trim().toUpperCase() : '';
    out.push(/^[A-Z]$/.test(v) ? v : '-');
  }
  return out;
}
function classLabel(id) {
  const c = SYNC && SYNC.fixed.classes.find(x => x.id === id);
  return c ? c.label : '';
}

/* ---------- storage on the phone ---------- */
let dbp = null;
function db() {
  if (dbp) return dbp;
  const mine = dbp = new Promise((resolve, reject) => {
    const r = indexedDB.open('wp', 1);
    r.onupgradeneeded = () => {
      const d = r.result;
      d.createObjectStore('kv');
      d.createObjectStore('photos', { keyPath: 'id' });
      d.createObjectStore('saves', { keyPath: 'id', autoIncrement: true });
    };
    r.onsuccess = () => {
      const d = r.result;
      // Phones (iPhones especially) close this connection when the app goes to the background,
      // for example while the camera is open. Forget it so the next use opens a new one.
      d.onclose = d.onversionchange = () => { try { d.close(); } catch (e) {} if (dbp === mine) dbp = null; };
      resolve(d);
    };
    r.onerror = () => { if (dbp === mine) dbp = null; reject(r.error); };
    r.onblocked = () => { if (dbp === mine) dbp = null; reject(new Error('Storage on this phone is busy. Close other tabs of this app and try again.')); };
  });
  return mine;
}
function tx(name, mode, fn, again) {
  return db().then(d => new Promise((resolve, reject) => {
    let t;
    try { t = d.transaction(name, mode); } catch (e) { reject(e); return; }
    let out;
    const rq = fn(t.objectStore(name));
    if (rq) rq.onsuccess = () => { out = rq.result; };
    t.oncomplete = () => resolve(out);
    t.onerror = t.onabort = () => reject(t.error || new Error('Could not use the storage on this phone.'));
  })).catch(e => {
    // The connection had been closed under us: open a new one and try once more.
    if (again) throw e;
    dbp = null;
    return tx(name, mode, fn, true);
  });
}
const idb = {
  get: (s, k) => tx(s, 'readonly', o => o.get(k)),
  put: (s, v, k) => tx(s, 'readwrite', o => (k === undefined ? o.put(v) : o.put(v, k))),
  del: (s, k) => tx(s, 'readwrite', o => o.delete(k)),
  all: s => tx(s, 'readonly', o => o.getAll()),
  clear: s => tx(s, 'readwrite', o => o.clear()),
};

/* ---------- talking to the server ---------- */
function drop(why) { const e = new Error(why || 'No connection.'); e.dropped = true; return e; }
function dropped(e) { return !!(e && e.dropped); }
const wait = ms => new Promise(r => setTimeout(r, ms));

/* A failed request is either "dropped" (connection: try again later) or a real answer from the server (show it). */
async function api(fn, args, ms) {
  if (navigator.onLine === false) throw drop();
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), ms || 30000);
  let j;
  try {
    const res = await fetch(API, {
      method: 'POST',
      headers: { 'Content-Type': 'text/plain;charset=utf-8' },   // plain text: no extra "preflight" request
      body: JSON.stringify({ fn, args }),
      cache: 'no-store',
      signal: ctl.signal,
    });
    if (!res.ok) throw new Error('HTTP ' + res.status);
    j = await res.json();
  } catch (e) {
    throw drop();
  } finally {
    clearTimeout(timer);
  }
  if (!j || !j.ok) throw new Error((j && j.error) || 'The server could not do that.');
  return j.data;
}

/* ---------- sign in and first load ---------- */
async function start() {
  const k = cleanCode(new URLSearchParams(location.search).get('k'));
  if (k) {
    if (k !== CODE) { CODE = k; store.set('code', k); }
    try { history.replaceState(null, '', location.pathname); } catch (e) {}
  }
  if (!CODE) { askForCode(''); return; }
  try { SYNC = await idb.get('kv', 'sync'); } catch (e) { SYNC = null; }
  if (SYNC && SYNC.code !== CODE) SYNC = null;
  if (SYNC) { showWork(); await showSaved(); }
  else { $('accessStep').hidden = true; $('loading').hidden = false; }
  await syncNow();
  pump();
}

function askForCode(reason) {
  $('work').hidden = true; $('whoLine').hidden = true; $('panel').hidden = true; $('loading').hidden = true;
  $('accessStep').hidden = false;
  $('code').value = CODE;
  $('accessMsg').textContent = reason || '';
}

/* One request brings classes, lessons, class lists and counts. Unchanged parts are not sent again. */
let syncing = false;
async function syncNow() {
  if (syncing || !CODE) return;
  syncing = true;
  try {
    const r = await api('tSync', [CODE, SYNC ? SYNC.hash : '']);
    if (!r.ok) {
      SYNC = null;
      try { await idb.del('kv', 'sync'); } catch (e) {}
      askForCode(r.reason || '');
      return;
    }
    const first = !SYNC;
    const changed = first || !r.same;
    SYNC = { code: CODE, hash: r.hash, fixed: r.same ? SYNC.fixed : r.fixed, counts: r.counts || {}, at: Date.now() };
    await idb.put('kv', SYNC, 'sync');
    if (first) { showWork(); await showSaved(); }
    else if (changed) showWork(true);
    else relabelLessons();
  } catch (e) {
    if (!SYNC) {
      $('loading').hidden = true;
      askForCode(dropped(e)
        ? 'No connection. This phone needs a connection the first time. / Hakuna mtandao. Simu inahitaji mtandao mara ya kwanza.'
        : errText(e));
    }
  } finally {
    syncing = false;
    setNet();
  }
}

function showWork(keep) {
  const f = SYNC.fixed;
  const was = keep ? cur() : null;
  $('accessStep').hidden = true; $('loading').hidden = true;
  $('whoName').textContent = `${f.name}, ${f.school}`;
  $('whoLine').hidden = false; $('work').hidden = false;
  $('cls').innerHTML = (f.classes.length > 1 ? '<option value="">Choose a class</option>' : '') +
    f.classes.map(c => `<option value="${esc(c.id)}">${esc(c.label)}</option>`).join('');
  const saved = was ? was.cls : store.get('cls');
  if (f.classes.some(c => c.id === saved)) $('cls').value = saved;
  pickClass(was ? was.set : store.get('set'), was);
}

$('codeGo').addEventListener('click', () => {
  const k = cleanCode($('code').value);
  if (!k) { $('accessMsg').textContent = 'Type your access code. / Andika msimbo wako.'; return; }
  CODE = k; store.set('code', k);
  $('accessMsg').textContent = '';
  $('accessStep').hidden = true; $('loading').hidden = false;
  syncNow().then(pump);
});
$('code').addEventListener('keydown', e => { if (e.key === 'Enter') $('codeGo').click(); });
$('change').addEventListener('click', async () => {
  const waiting = await countWaiting();
  if (waiting.photos + waiting.saves > 0 &&
      !confirm('Some photos or answers on this phone have not been sent yet. Signing out removes them. Continue?\n\nKuna picha au majibu ambayo hayajatumwa. Ukitoka yatafutwa. Endelea?')) return;
  CODE = ''; SYNC = null;
  ['code', 'cls', 'set'].forEach(k => store.set(k, ''));
  try { await idb.clear('kv'); await idb.clear('photos'); await idb.clear('saves'); } catch (e) {}
  $('results').innerHTML = ''; $('problems').innerHTML = '';
  setNet();
  askForCode('');
});

/* ---------- class, worksheets, lesson ---------- */
function pickClass(restoreSet, was) {
  const c = SYNC.fixed.classes.find(x => x.id === $('cls').value);
  lessons = []; lesson = null; $('panel').hidden = true; $('quick').hidden = true;
  if (!c) { $('setStep').hidden = true; resetLes('Choose a class first'); update(); return; }
  $('set').innerHTML = c.sets.map(s => `<option value="${esc(s.id)}">${esc(s.name)}</option>`).join('');
  if (restoreSet && c.sets.some(s => s.id === restoreSet)) $('set').value = restoreSet;
  const many = c.sets.length > 1;
  $('setStep').hidden = !many;
  $('lesNum').textContent = many ? '3' : '2';
  $('picNum').textContent = many ? '4' : '3';
  loadLessons(was);
}
$('cls').addEventListener('change', () => { store.set('cls', $('cls').value); pickClass(); });
$('set').addEventListener('change', () => { store.set('set', $('set').value); loadLessons(); });
$('les').addEventListener('change', () => { $('lesHelp').hidden = true; loadLesson(true); });
$('top').addEventListener('change', () => { if (topicChanged()) loadLesson(true); });

/* A lesson is a topic plus a quiz number ("Parts of Speech" #1). It is picked in two steps: topic, then quiz. */
function lessonText(l) { return (l.name ? `#${l.day}: ${l.name}` : `${l.week} #${l.day}`) + (l.done ? ' (' + l.done + ' saved)' : ''); }
function lessonShort(c) { return `${c.week} #${c.day}`; }
function lesOption(i) { return $('les').querySelector('option[value="' + i + '"]'); }
function resetLes(text) { resetSelect('les', text); $('top').innerHTML = ''; $('top').hidden = true; }
function fillQuizzes() {
  const t = $('top').value;
  $('les').innerHTML = lessons.map((l, i) => l.week === t ? `<option value="${i}">${esc(lessonText(l))}</option>` : '').join('');
  $('les').disabled = false;
}
function fillTopics() {
  const seen = {}, out = [];
  lessons.forEach(l => { if (!seen[l.week]) { seen[l.week] = true; out.push(`<option value="${esc(l.week)}">${esc(l.group || l.week)}</option>`); } });
  $('top').innerHTML = out.join('');
  $('top').hidden = false;
}
function chooseLesson(i) { $('top').value = lessons[i].week; fillQuizzes(); $('les').value = String(i); }
function topicChanged() {
  const t = $('top').value;
  let at = lessons.findIndex(l => l.week === t && !l.done);
  if (at < 0) at = lessons.findIndex(l => l.week === t);
  if (at < 0) return false;
  chooseLesson(at);
  $('lesHelp').hidden = true;
  return true;
}
function buildLessons() {
  const c = { cls: $('cls').value, set: $('set').value };
  const set = SYNC.fixed.sets[c.set];
  const counts = SYNC.counts[c.cls + '|' + c.set] || {};
  return set ? set.lessons.map(l => ({ week: l[0], day: l[1], key: l[2], name: l[3] || '', group: l[4] || l[0], done: counts[l[0] + '|' + l[1]] || 0 })) : [];
}
function loadLessons(was) {
  showMsg(''); lesson = null;
  lessons = buildLessons();
  if (!lessons.length) { resetLes('No lessons in this set yet'); update(); return; }
  fillTopics();
  let at = was ? lessons.findIndex(l => l.week === was.week && l.day === was.day) : -1;
  const chosen = at >= 0;
  if (at < 0) at = lessons.findIndex(l => !l.done);
  if (at < 0) at = lessons.length - 1;
  chooseLesson(at);
  $('lesHelp').hidden = chosen;
  loadLesson(true);
}
/* New counts arrived but nothing else changed: refresh the labels, keep the teacher's place. */
function relabelLessons() {
  if (!lessons.length) return;
  const fresh = buildLessons();
  if (fresh.length !== lessons.length) return;
  fresh.forEach((l, i) => { lessons[i].done = l.done; const o = lesOption(i); if (o) o.textContent = lessonText(l); });
}

/* Show the lesson from what the phone has, then ask the server in the background. */
async function loadLesson(ask, gentle) {
  const c = cur();
  // A background update must not close a row the teacher is typing in. The phone's copy is already updated.
  if (gentle && lesson && $('students').querySelector('details[open]')) { if (ask) fetchLesson(c); return; }
  showMsg('');
  if (!c.week) { lesson = null; $('quick').hidden = true; $('panel').hidden = true; update(); return; }
  const open = lesson && !$('students').hidden;
  const key = keyOf(c);
  let cached = null, queued = [];
  try { cached = await idb.get('kv', lessonKey(c)); } catch (e) {}
  try { queued = (await idb.all('saves')).filter(s => s.state === 'queued' && sameLesson(s.ctx, c)); } catch (e) {}
  if (!sameLesson(c, cur())) return;
  const by = {};
  (cached ? cached.students : []).forEach(s => { by[s.id] = s; });
  const students = (SYNC.fixed.rosters[c.cls] || []).map(r => {
    const s = by[r[0]] || {};
    return { id: r[0], name: r[1], state: s.state || 'none', answers: s.answers, score: s.score };
  });
  queued.forEach(q => {
    const s = students.find(x => x.id === q.studentId);
    if (!s) return;
    if (q.clear) Object.assign(s, { state: 'none', answers: undefined, score: undefined, waiting: true });
    else if (q.absent) Object.assign(s, { state: 'absent', answers: undefined, score: undefined, waiting: true });
    else Object.assign(s, { state: 'done', answers: clean(q.answers, key.length), score: scoreOf(clean(q.answers, key.length), key), waiting: true });
  });
  lesson = { key, count: key.length, outOf: key.filter(k => k !== '-').length, students, fresh: cached ? cached.at : 0 };
  renderPanel();
  if (open) showStudents(true);
  const i = Number($('les').value);
  if (lessons[i] && (lesson.fresh || queued.length)) {
    lessons[i].done = Math.max(students.filter(s => s.state !== 'none').length, lesson.fresh ? 0 : lessons[i].done);
    const o = lesOption(i); if (o) o.textContent = lessonText(lessons[i]);
  }
  update();
  if (ask) fetchLesson(c);
}
async function fetchLesson(c) {
  try {
    const r = await api('tLesson', [CODE, c.cls, c.set, c.week, c.day]);
    await idb.put('kv', { at: Date.now(), students: r.students.map(s => ({ id: s.id, state: s.state, answers: s.answers, score: s.score })) }, lessonKey(c));
    if (sameLesson(c, cur())) loadLesson(false, true);
  } catch (e) {
    if (!dropped(e) && sameLesson(c, cur())) showMsg(errText(e));
  }
}
/* The phone learned that some students now have answers: remember it for offline use. */
async function remember(ctx, rows) {
  if (!rows.length) return;
  let cached = null;
  try { cached = await idb.get('kv', lessonKey(ctx)); } catch (e) {}
  if (!cached) cached = { at: 0, students: [] };
  rows.forEach(r => {
    const rec = { id: r.id, state: r.state || 'done', answers: r.answers, score: r.score };
    const at = cached.students.findIndex(s => s.id === r.id);
    if (at >= 0) cached.students[at] = rec; else cached.students.push(rec);
  });
  try { await idb.put('kv', cached, lessonKey(ctx)); } catch (e) {}
}
function refreshLesson(ctx, ask, gentle) {
  if (ctx && !sameLesson(ctx, cur())) { update(); return; }
  loadLesson(!!ask, !!gentle);
}

/* ---------- saving one student's answers (typed, corrected, absent, or a checked slip) ---------- */
/*
 * Sends it now when there is a connection. With no connection it is kept on the phone and sent later.
 * Returns { sent: true, saved } or { sent: false }. Throws only when the server refuses it.
 */
async function saveAnswers(ctx, rec) {
  const args = [CODE, ctx.cls, ctx.set, ctx.week, ctx.day, rec.studentId, rec.answers, !!rec.replace, !!rec.absent, rec.jobId || '', rec.slipNo == null ? -1 : rec.slipNo];
  try {
    // A "remove answers" for this student is still waiting on the phone: it must reach the server first.
    if (await queuedFor(ctx, rec.studentId, s => s.clear)) throw drop();
    const saved = await api('tSave', args);
    await remember(ctx, [saved]);
    return { sent: true, saved };
  } catch (e) {
    if (!dropped(e)) throw e;
    await idb.put('saves', Object.assign({}, rec, { ctx: { cls: ctx.cls, set: ctx.set, week: ctx.week, day: ctx.day }, at: Date.now(), state: 'queued' }));
    setNet();
    pumpSoon();
    return { sent: false };
  }
}
/* Is something for this student and lesson still waiting on the phone? */
async function queuedFor(ctx, studentId, test) {
  try {
    return (await idb.all('saves')).some(s => s.state === 'queued' && s.studentId === studentId && sameLesson(s.ctx, ctx) && (!test || test(s)));
  } catch (e) { return false; }
}
/*
 * Remove one student's answers or absent mark: the student goes back to "No answers".
 * Like saveAnswers, it is kept on the phone and sent later when there is no connection.
 */
async function clearAnswers(ctx, rec) {
  try {
    // Answers for this student that are still waiting must reach the server first, or they would come back.
    if (await queuedFor(ctx, rec.studentId)) throw drop();
    await api('tClear', [CODE, ctx.cls, ctx.set, ctx.week, ctx.day, rec.studentId]);
    await remember(ctx, [{ id: rec.studentId, state: 'none' }]);
    return { sent: true };
  } catch (e) {
    if (!dropped(e)) throw e;
    await idb.put('saves', { studentId: rec.studentId, name: rec.name, clear: true, ctx: { cls: ctx.cls, set: ctx.set, week: ctx.week, day: ctx.day }, at: Date.now(), state: 'queued' });
    setNet();
    pumpSoon();
    return { sent: false };
  }
}

/* ---------- photos ---------- */
function addPhotos(e) {
  for (const f of e.target.files) picked.push({ file: f, url: URL.createObjectURL(f) });
  e.target.value = '';
  $('thumbs').innerHTML = picked.map(p => `<img src="${p.url}" alt="">`).join('');
  update();
}
$('files').addEventListener('change', addPhotos);
$('camera').addEventListener('change', addPhotos);

function update() {
  $('go').disabled = busy || !(lesson && picked.length);
  const n = picked.length;
  $('go').innerHTML = n
    ? `Grade ${n} photo${n > 1 ? 's' : ''}<span class="sw">Sahihisha picha ${n}</span>`
    : 'Grade photos<span class="sw">Sahihisha picha</span>';
}
function draw(img, max) {
  const s = Math.min(1, max / Math.max(img.naturalWidth, img.naturalHeight));
  const c = document.createElement('canvas');
  c.width = Math.round(img.naturalWidth * s); c.height = Math.round(img.naturalHeight * s);
  c.getContext('2d').drawImage(img, 0, 0, c.width, c.height);
  return c;
}
/* Same size and quality as the old app (1600 px, 75%), plus a tiny picture for the card. */
function shrink(file) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => {
      const thumb = draw(img, 112).toDataURL('image/jpeg', 0.6);
      draw(img, 1600).toBlob(blob => {
        if (blob) resolve({ blob, thumb }); else reject(new Error('Could not open that photo. Take it again.'));
      }, 'image/jpeg', 0.75);
    };
    img.onerror = () => reject(new Error('Could not open that photo. Take it again.'));
    img.src = URL.createObjectURL(file);
  });
}
function toBase64(blob) {
  return new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(String(r.result).split(',')[1]);
    r.onerror = () => reject(new Error('Could not read the photo kept on this phone.'));
    r.readAsDataURL(blob);
  });
}
function newId() {
  const a = new Uint8Array(15);
  crypto.getRandomValues(a);
  return Array.from(a, b => ('0' + b.toString(16)).slice(-2)).join('');
}

/* "Grade": every photo goes into the queue on the phone first, then the queue is sent. */
$('go').addEventListener('click', async () => {
  showMsg(''); busy = true;
  const ctx = cur();
  const batch = picked;
  picked = []; $('thumbs').innerHTML = ''; update();
  for (const p of batch) {
    try {
      const s = await shrink(p.file);
      const rec = { id: newId(), ctx, name: p.file.name || 'photo.jpg', blob: s.blob, thumb: s.thumb, at: Date.now(), state: 'queued', tries: 0 };
      await idb.put('photos', rec);
      renderCard(rec);
    } catch (e) {
      picked.push(p);   // not stored: keep it chosen so Grade can be tapped again
      showMsg('That photo could not be kept on this phone. Tap Grade again. / Bonyeza Sahihisha tena. (' + errText(e) + ')');
    }
  }
  $('thumbs').innerHTML = picked.map(p => `<img src="${p.url}" alt="">`).join('');
  busy = false; update(); setNet();
  pump();
});

/* ---------- the queue: send what is waiting, whenever there is a connection ---------- */
let pumping = false, pumpTimer = null, backoff = 0;
function pumpSoon(ms) {
  clearTimeout(pumpTimer);
  pumpTimer = setTimeout(pump, ms == null ? 1500 : ms);
}
async function pump() {
  if (pumping || !CODE || !SYNC) return;
  if (navigator.onLine === false) { setNet(); return; }   // the "online" event starts it again
  pumping = true; setNet();
  let later = false;
  try {
    const saves = (await idb.all('saves')).filter(s => s.state === 'queued').sort((a, b) => a.at - b.at);
    for (const s of saves) await sendSave(s);
    const photos = (await idb.all('photos')).filter(p => p.state === 'queued' || p.state === 'sent').sort((a, b) => a.at - b.at);
    for (const p of photos) { if ((await sendPhoto(p)) === 'later') later = true; }
    backoff = 0;
    if (later) pumpSoon(10000);
  } catch (e) {
    // No connection (or the server did not answer): try again later, waiting longer each time up to 2 minutes.
    if (!dropped(e)) console.error(e);
    backoff = Math.min(backoff ? backoff * 2 : 10000, 120000);
    pumpSoon(backoff);
    document.querySelectorAll('.card.sending').forEach(c => {
      c.className = 'card';
      setStatus(c, 'Waiting for a connection. It will send by itself.', 'Inasubiri mtandao. Itatumwa yenyewe.');
    });
  } finally {
    pumping = false;
    setNet();
  }
}

async function sendSave(s) {
  try {
    const saved = s.clear
      ? (await api('tClear', [CODE, s.ctx.cls, s.ctx.set, s.ctx.week, s.ctx.day, s.studentId]), { id: s.studentId, state: 'none' })
      : await api('tSave', [CODE, s.ctx.cls, s.ctx.set, s.ctx.week, s.ctx.day, s.studentId, s.answers, !!s.replace, !!s.absent, s.jobId || '', s.slipNo == null ? -1 : s.slipNo]);
    await idb.del('saves', s.id);
    await remember(s.ctx, [saved]);
    if (s.jobId) await markSlip(s.jobId, s.slipNo, saved, false);
    refreshLesson(s.ctx, false, true);
  } catch (e) {
    if (dropped(e)) throw e;
    s.state = 'failed'; s.error = errText(e);
    await idb.put('saves', s);
    if (s.jobId) await markSlip(s.jobId, s.slipNo, null, false);   // back to "needs a check"
    renderProblems();
    refreshLesson(s.ctx, false, true);
  }
}

/*
 * One photo. If an earlier try may have reached the server, ask for its result first:
 * the photo itself is only sent again when the server never received it.
 */
async function sendPhoto(p) {
  const card = renderCard(p);
  card.className = 'card sending';
  let r = null;
  try {
    if (p.state === 'sent') {
      setStatus(card, 'Checking whether the photo arrived…', 'Inaangalia kama picha imefika…');
      const q = await api('tResult', [CODE, p.id, false]);
      if (q.state === 'done') r = q.result;
      else if (q.state === 'failed') return failPhoto(p, q.error);
      else if (q.state === 'working') { setStatus(card, 'The photo arrived and is being read…', 'Picha imefika, inasomwa…'); return 'later'; }
    }
    if (!r) {
      setStatus(card, 'Sending, then reading every slip. A full class takes about a minute.', 'Inatuma, kisha inasoma karatasi zote…');
      const data = await toBase64(p.blob);
      p.state = 'sent'; p.tries = (p.tries || 0) + 1;
      await idb.put('photos', p);
      const g = await api('tGrade', [CODE, p.ctx.cls, p.ctx.set, p.ctx.week, p.ctx.day, p.name, 'image/jpeg', data, p.id], GRADE_MS);
      if (g && g.pending) { setStatus(card, 'The photo arrived and is being read…', 'Picha imefika, inasomwa…'); return 'later'; }
      r = g;
    }
  } catch (e) {
    if (dropped(e)) throw e;
    return failPhoto(p, errText(e));
  }
  p.state = 'done'; p.result = r; p.readAt = Date.now();
  delete p.blob;
  await idb.put('photos', p);
  await remember(p.ctx, r.results.filter(x => x.status === 'done' && x.id).map(x => ({ id: x.id, state: 'done', answers: x.answers, score: x.score })));
  renderCard(p);
  refreshLesson(p.ctx, true, true);
  return 'done';
}
async function failPhoto(p, message) {
  p.state = 'failed'; p.error = message || 'The photo could not be read.';
  await idb.put('photos', p);
  renderCard(p);
  return 'failed';
}
/* A slip in a photo's result was saved (saved != null), is waiting to be sent, or went back to needing a check. */
async function markSlip(jobId, slipNo, saved, waiting) {
  let p = null;
  try { p = await idb.get('photos', jobId); } catch (e) {}
  if (!p || !p.result) return;
  const row = p.result.results.find(x => x.n === slipNo);
  if (!row) return;
  if (saved) Object.assign(row, { status: 'done', id: saved.id, student: saved.student || saved.name, answers: saved.answers, score: saved.score, waiting: !!waiting });
  else Object.assign(row, { status: 'check', waiting: false });
  await idb.put('photos', p);
  const card = document.getElementById('card-' + jobId);
  if (!card || waiting) return;
  const el = card.querySelector(`.row.done[data-n="${slipNo}"]`);
  if (saved && el) { const w = el.querySelector('.waiting'); if (w) w.remove(); }   // sent: just drop the "waiting" tag
  else renderCard(p);
}

async function countWaiting() {
  let photos = 0, saves = 0;
  try {
    photos = (await idb.all('photos')).filter(p => p.state === 'queued' || p.state === 'sent').length;
    saves = (await idb.all('saves')).filter(s => s.state === 'queued').length;
  } catch (e) {}
  return { photos, saves };
}
/* The line under the name: offline, waiting, sending, or nothing when all is sent. */
async function setNet() {
  const w = await countWaiting();
  const n = w.photos + w.saves;
  const off = navigator.onLine === false;
  const el = $('net');
  const parts = [];
  if (w.photos) parts.push(`${w.photos} photo${w.photos > 1 ? 's' : ''}`);
  if (w.saves) parts.push(`${w.saves} answer${w.saves > 1 ? 's' : ''}`);
  const sw = `Picha: ${w.photos}. Majibu: ${w.saves}.`;
  if (!n && !off) { el.hidden = true; return; }
  el.hidden = false;
  el.className = 'net' + (off ? ' off' : '');
  if (off) {
    el.innerHTML = (n ? `No connection. ${esc(parts.join(' and '))} waiting on this phone.` : 'No connection. You can keep working.') +
      `<span class="sw">Hakuna mtandao. ${n ? 'Zinasubiri kwenye simu hii. ' + sw : 'Unaweza kuendelea kufanya kazi.'}</span>`;
  } else if (pumping) {
    el.innerHTML = `Sending ${esc(parts.join(' and '))}…<span class="sw">Inatuma… ${sw}</span>`;
  } else {
    el.innerHTML = `${esc(parts.join(' and '))} waiting to send. <button class="linkish" id="sendNow" type="button">Send now / Tuma sasa</button>` +
      `<span class="sw">Zinasubiri kutumwa. ${sw}</span>`;
    $('sendNow').addEventListener('click', () => { backoff = 0; pump(); });
  }
}
window.addEventListener('online', () => { backoff = 0; setNet(); syncNow().then(pump); });
window.addEventListener('offline', () => setNet());
document.addEventListener('visibilitychange', () => { if (!document.hidden) { backoff = 0; pumpSoon(500); } });

/* After opening the page: bring back photos that are waiting, failed, or still have slips to check. */
async function showSaved() {
  let photos = [];
  try { photos = await idb.all('photos'); } catch (e) {}
  const week = 7 * 24 * 3600000;
  for (const p of photos.sort((a, b) => a.at - b.at)) {
    const toCheck = p.state === 'done' && p.result.results.some(x => x.status === 'check');
    if (p.state === 'done' && (!toCheck || Date.now() - p.at > week)) { await idb.del('photos', p.id); continue; }
    renderCard(p);
  }
  renderProblems();
  setNet();
}

/* Answers the server refused when they were sent later (for example, the student already had answers). */
async function renderProblems() {
  let bad = [];
  try { bad = (await idb.all('saves')).filter(s => s.state === 'failed'); } catch (e) {}
  const box = $('problems');
  box.innerHTML = '';
  bad.forEach(s => {
    const el = document.createElement('div');
    el.className = 'card fail';
    const canReplace = /already has answers/.test(s.error || '');
    el.innerHTML =
      `<div class="who">${s.clear ? 'Not removed' : 'Not saved'}: ${esc(s.name || s.studentId)}</div>
       <div class="status">${esc(classLabel(s.ctx.cls))}, ${esc(lessonShort(s.ctx))}. ${esc(s.error)}<span class="sw">Haikuhifadhiwa</span></div>
       <div class="actions">
         ${canReplace ? '<button class="btn replace" type="button">Replace existing answers / Badilisha</button>' : '<button class="btn retry" type="button">Try again / Jaribu tena</button>'}
         <button class="btn quiet remove" type="button">Remove / Ondoa</button>
       </div>`;
    const again = async replace => {
      s.state = 'queued'; s.error = ''; if (replace) s.replace = true;
      await idb.put('saves', s);
      if (s.jobId) {
        const key = keyOf(s.ctx);
        const a = clean(s.answers, key.length);
        await markSlip(s.jobId, s.slipNo, { id: s.studentId, student: s.name, answers: a, score: scoreOf(a, key) }, true);
        const p = await idb.get('photos', s.jobId);
        if (p) renderCard(p);
      }
      renderProblems(); setNet(); pump();
    };
    const r1 = el.querySelector('.replace'), r2 = el.querySelector('.retry');
    if (r1) r1.addEventListener('click', () => again(true));
    if (r2) r2.addEventListener('click', () => again(false));
    el.querySelector('.remove').addEventListener('click', async () => { await idb.del('saves', s.id); renderProblems(); refreshLesson(s.ctx, false); });
    box.appendChild(el);
  });
}

/* ---------- photo cards ---------- */
function setStatus(card, en, sw) {
  card.querySelector('.status').innerHTML = `${esc(en)}<span class="sw">${esc(sw)}</span>`;
}
function cardTop(p, extra) {
  return `<div class="card-top">${p.thumb ? `<img src="${p.thumb}" alt="">` : ''}<div><div class="who"></div><div class="status"></div></div>${extra || ''}</div>`;
}
function label(p) { return `${classLabel(p.ctx.cls)}, ${lessonShort(p.ctx)}`; }

function renderCard(p) {
  let card = document.getElementById('card-' + p.id);
  if (!card) {
    card = document.createElement('div');
    card.id = 'card-' + p.id;
    $('results').prepend(card);
  }
  if (p.state === 'done') { renderPhoto(card, p); return card; }
  card.className = 'card' + (p.state === 'failed' ? ' fail' : '');
  card.innerHTML = cardTop(p) + '<div class="actions"></div>';
  card.querySelector('.who').textContent = p.state === 'failed' ? 'Not read: ' + label(p) : label(p);
  const actions = card.querySelector('.actions');
  const remove = document.createElement('button');
  remove.className = 'btn quiet'; remove.type = 'button'; remove.textContent = 'Remove / Ondoa';
  remove.addEventListener('click', async () => { await idb.del('photos', p.id); card.remove(); setNet(); });
  if (p.state === 'failed') {
    setStatus(card, p.error, 'Haikufanikiwa');
    if (p.blob) {
      const again = document.createElement('button');
      again.className = 'btn'; again.type = 'button'; again.textContent = 'Try again / Jaribu tena';
      again.addEventListener('click', async () => { p.state = 'queued'; p.error = ''; await idb.put('photos', p); renderCard(p); setNet(); pump(); });
      actions.appendChild(again);
    }
    actions.appendChild(remove);
  } else {
    setStatus(card,
      navigator.onLine === false ? 'Kept on this phone. It will send by itself when there is a connection.' : 'Waiting to send.',
      navigator.onLine === false ? 'Imehifadhiwa kwenye simu. Itatumwa yenyewe mtandao ukipatikana.' : 'Inasubiri kutumwa.');
    if (p.state === 'queued') actions.appendChild(remove);
  }
  return card;
}

function renderPhoto(card, p) {
  const r = p.result;
  const key = keyOf(p.ctx);
  const shape = { key, count: key.length, outOf: key.filter(k => k !== '-').length };
  const ctx = Object.assign({}, p.ctx, { students: (SYNC.fixed.rosters[p.ctx.cls] || []).map(x => ({ id: x[0], name: x[1] })) });
  card.innerHTML =
    cardTop(p, r.photoUrl ? `<a href="${esc(r.photoUrl)}" target="_blank" rel="noopener">View photo</a>` : '') +
    `<button class="save-all" hidden>Save all checked slips<span class="sw">Hifadhi zote</span></button>
     <div class="list"></div>`;
  card.dataset.label = label(p);
  const list = card.querySelector('.list');
  r.results.slice().sort((x, y) =>
    (x.status === 'check' ? 0 : 1) - (y.status === 'check' ? 0 : 1) ||
    String(x.student || x.nameWritten).localeCompare(String(y.student || y.nameWritten)))
    .forEach(s => list.appendChild(s.status === 'done' ? doneRow(s, shape) : checkRow(s, shape, ctx, card, p.id)));
  card.querySelector('.save-all').addEventListener('click', async ev => {
    const btn = ev.currentTarget;
    btn.disabled = true;
    for (const row of Array.from(card.querySelectorAll('.row.check'))) {
      if (row.querySelector('.student').value) await row.save(true);
    }
    btn.disabled = false;
    refresh(card);
    refreshLesson(ctx, false);
  });
  refresh(card);
}
function refresh(card) {
  const saved = card.querySelectorAll('.row.done').length;
  const check = card.querySelectorAll('.row.check').length;
  card.className = 'card ' + (check ? 'check' : 'done');
  card.querySelector('.who').textContent = `${card.dataset.label}: ${saved + check} student${saved + check === 1 ? '' : 's'} read`;
  setStatus(card,
    check ? `${saved} saved, ${check} to check below` : `All ${saved} saved`,
    check ? `Imehifadhiwa: ${saved}. Kuangalia: ${check}.` : `Zote ${saved} zimehifadhiwa`);
  card.querySelector('.save-all').hidden = check < 2;
}

function answerStrip(answers, key, count) {
  let html = '<div class="answers">';
  for (let i = 0; i < count; i++) {
    const a = String((answers && answers[i]) || '-');
    const k = String(key[i] || '-');
    const cls = k === '-' ? '' : (a === k ? 'right' : 'wrong');
    html += `<div class="ans ${cls}"><small>${i + 1}</small>${esc(a)}</div>`;
  }
  return html + '</div>';
}
function boxes(answers, count) {
  let html = '';
  for (let i = 0; i < count; i++) {
    const v = answers && answers[i] && answers[i] !== '-' ? answers[i] : '';
    html += `<label class="ans"><small>${i + 1}</small><input maxlength="1" autocapitalize="characters" autocomplete="off" value="${esc(v)}" class="${v ? '' : 'blank'}" aria-label="Question ${i + 1}"></label>`;
  }
  return `<div class="answers fix">${html}</div>`;
}
function wireBoxes(el) {
  el.querySelectorAll('.fix input').forEach(inp =>
    inp.addEventListener('input', () => inp.classList.toggle('blank', !inp.value.trim())));
}
function readBoxes(el) { return Array.from(el.querySelectorAll('.fix input')).map(i => i.value.trim().toUpperCase()); }
const WAITING = '<span class="tag waiting">waiting to send / inasubiri</span>';

function doneRow(s, r) {
  const d = document.createElement('details');
  d.className = 'row done';
  if (s.n != null) d.dataset.n = s.n;
  d.innerHTML =
    `<summary><span class="name">${esc(s.student)}</span>
       <span class="pts">${s.waiting ? WAITING + ' ' : ''}${esc(s.score)}<small> / ${r.outOf}</small></span></summary>` +
    answerStrip(s.answers, r.key, r.count);
  return d;
}

/* A slip the reader was not sure about: choose the student, fix answers, save. */
function checkRow(s, r, ctx, card, jobId) {
  const el = document.createElement('div');
  el.className = 'row check';
  const options = '<option value="">Choose the student / Chagua mwanafunzi</option>' +
    ctx.students.map(x => `<option value="${esc(x.id)}"${x.id === s.suggestedId ? ' selected' : ''}>${esc(x.name)}</option>`).join('');
  el.innerHTML =
    `<div class="written">On the slip: ${esc(s.nameWritten || 'name not readable')}</div>
     <p class="reason">${esc(s.reason)}</p>
     <select class="student" aria-label="Student">${options}</select>
     ${boxes(s.answers, r.count)}
     ${s.existing ? '<label class="replace-row"><input type="checkbox" class="replace"> Replace existing answers / Badilisha majibu yaliyopo</label>' : ''}
     <div class="actions"><button class="btn" type="button">Save / Hifadhi</button></div>
     <div class="msg" role="alert"></div>`;
  wireBoxes(el);
  el.save = async quiet => {
    const out = el.querySelector('.msg');
    const btn = el.querySelector('.btn');
    out.textContent = '';
    const id = el.querySelector('.student').value;
    if (!id) { out.textContent = 'Choose the student first. / Chagua mwanafunzi kwanza.'; return false; }
    const name = (ctx.students.find(x => x.id === id) || {}).name || id;
    const replaceBox = el.querySelector('.replace');
    const answers = readBoxes(el);
    btn.disabled = true;
    try {
      const res = await saveAnswers(ctx, { studentId: id, name, answers, replace: !!(replaceBox && replaceBox.checked), absent: false, jobId, slipNo: s.n });
      const a = clean(answers, r.count);
      const row = res.sent ? res.saved : { id, student: name, answers: a, score: scoreOf(a, r.key) };
      await markSlip(jobId, s.n, row, !res.sent);
      el.replaceWith(doneRow(Object.assign({}, row, { n: s.n, student: row.student || name, waiting: !res.sent }), r));
      refresh(card);
      if (!quiet) refreshLesson(ctx, false);
      return true;
    } catch (e) {
      out.textContent = errText(e);
      // The chosen student turned out to have answers already: offer the choice to replace them.
      if (!replaceBox && /already has answers/.test(out.textContent)) {
        const lab = document.createElement('label');
        lab.className = 'replace-row';
        lab.innerHTML = '<input type="checkbox" class="replace"> Replace existing answers / Badilisha majibu yaliyopo';
        el.querySelector('.actions').before(lab);
      }
      btn.disabled = false;
      return false;
    }
  };
  el.querySelector('.btn').addEventListener('click', () => el.save(false));
  return el;
}

/* ---------- this lesson: who is missing, fix an answer, mark absent ---------- */
function lessonStats() {
  const st = lesson.students;
  const done = st.filter(s => s.state === 'done');
  const absent = st.filter(s => s.state === 'absent').length;
  const got = done.reduce((t, s) => t + Number(s.score || 0), 0);
  const qs = [];
  for (let i = 0; i < lesson.count; i++) {
    const key = lesson.key[i];
    if (!key || key === '-') { qs.push({ n: i + 1, nokey: true }); continue; }
    const wrong = {};
    let right = 0;
    done.forEach(s => {
      const a = (s.answers && s.answers[i]) || '-';
      if (a === key) right++; else wrong[a] = (wrong[a] || 0) + 1;
    });
    const top = Object.keys(wrong).sort((x, y) => wrong[y] - wrong[x])[0];
    qs.push({ n: i + 1, key, pct: done.length ? Math.round(right / done.length * 100) : null,
      missed: done.length - right, top: top || '', topCount: top ? wrong[top] : 0 });
  }
  return { total: st.length, took: done.length, absent, none: st.length - done.length - absent,
    avg: done.length && lesson.outOf ? Math.round(got / (done.length * lesson.outOf) * 100) : null, qs };
}
function agoText(t) {
  const m = Math.round((Date.now() - t) / 60000);
  if (m < 2) return 'just now';
  if (m < 90) return m + ' minutes ago';
  if (m < 36 * 60) return Math.round(m / 60) + ' hours ago';
  return Math.round(m / 1440) + ' days ago';
}

function renderPanel() {
  const x = lessonStats();
  const avg = x.avg == null ? '' : ` · average ${x.avg}%`;
  const seen = lesson.fresh
    ? (Date.now() - lesson.fresh > 120000 ? `<span class="stale">Last checked ${esc(agoText(lesson.fresh))}. / Imeangaliwa mara ya mwisho ${esc(agoText(lesson.fresh))}.</span>` : '')
    : '<span class="stale">Not checked with the server yet, so other answers may exist. / Bado haijalinganishwa na seva.</span>';
  $('counts').innerHTML = `${x.took} of ${x.total} took the quiz, ${x.absent} absent, ${x.none} missing` +
    `<span class="sw">Waliofanya: ${x.took} kati ya ${x.total}. Hawakuwepo: ${x.absent}. Hawana majibu: ${x.none}.</span>` + seen;
  $('quick').innerHTML = `<strong>${x.took}</strong> took it · <strong>${x.absent}</strong> absent · <strong>${x.none}</strong> missing${avg}` +
    `<span class="sw">Waliofanya: ${x.took} · Hawakuwepo: ${x.absent} · Hawana majibu: ${x.none}${x.avg == null ? '' : ' · Wastani: ' + x.avg + '%'}</span>` +
    (x.took ? '<button class="linkish" id="toSummary" type="button">See weak spots / Angalia maswali magumu</button>' : '');
  $('quick').hidden = false;
  const jump = $('toSummary');
  if (jump) jump.addEventListener('click', () => $('panel').scrollIntoView({ behavior: 'smooth', block: 'start' }));

  let html = '';
  if (!x.took) {
    html = '<p class="help">No answers yet for this lesson, so there is nothing to summarise.<span class="sw">Bado hakuna majibu ya somo hili.</span></p>';
  } else {
    const band = q => q.nokey ? 'nokey' : (q.pct < 50 ? 'low' : (q.pct < 70 ? 'mid' : ''));
    html = `<div class="big">${x.avg}% <small>class average / wastani wa darasa</small></div>` +
      '<h3>Correct answers by question<span class="sw">Majibu sahihi kwa kila swali</span></h3><div class="qstrip">' +
      x.qs.map(q => `<div class="q ${band(q)}"><small>${q.n}</small>${q.nokey ? '–' : q.pct + '%'}</div>`).join('') + '</div>';
    const weak = x.qs.filter(q => !q.nokey && q.pct < 70).sort((a, b) => a.pct - b.pct);
    html += '<h3>Weak spots<span class="sw">Maswali magumu</span></h3>';
    if (!weak.length) {
      html += '<p class="help">None. Every question was answered correctly by at least 70% of students.<span class="sw">Hakuna. Kila swali lilijibiwa sahihi na angalau 70%.</span></p>';
    } else {
      html += '<ul class="weak">' + weak.map(q => {
        const chose = q.top ? (q.top === '-' ? `${q.topCount} left it blank` : `${q.topCount} chose ${esc(q.top)}`) : '';
        return `<li class="${q.pct < 50 ? '' : 'mid'}"><strong>Question ${q.n}: ${q.pct}% correct.</strong> ` +
          `${q.missed} of ${x.took} missed it. The answer is ${esc(q.key)}${chose ? '; ' + chose : ''}.` +
          `<span class="sw">Swali ${q.n}: ${q.missed} kati ya ${x.took} walikosea. Jibu sahihi ni ${esc(q.key)}.</span></li>`;
      }).join('') + '</ul>';
    }
    if (x.took < 5) html += `<p class="help">Only ${x.took} student${x.took === 1 ? '' : 's'} so far, so these numbers will change as more answers come in.<span class="sw">Ni wanafunzi ${x.took} tu hadi sasa; namba zitabadilika.</span></p>`;
  }
  $('summary').innerHTML = html;
  $('panel').hidden = false;
  showStudents(false);
}
function showStudents(open) {
  $('students').hidden = !open;
  $('toggle').setAttribute('aria-expanded', String(open));
  $('toggle').textContent = open ? 'Hide students / Ficha wanafunzi' : 'Show students / Onyesha wanafunzi';
  if (!open) { $('students').innerHTML = ''; return; }
  const order = { none: 0, absent: 1, done: 2 };
  const titles = { none: 'No answers yet / Hawana majibu', absent: 'Absent / Hawakuwepo', done: 'Saved / Imehifadhiwa' };
  const sorted = lesson.students.slice().sort((a, b) => order[a.state] - order[b.state] || a.name.localeCompare(b.name));
  const box = $('students');
  box.innerHTML = '';
  let last = '';
  sorted.forEach(s => {
    if (s.state !== last) {
      last = s.state;
      const h = document.createElement('div');
      h.className = 'group';
      h.textContent = titles[s.state];
      box.appendChild(h);
    }
    box.appendChild(studentRow(s));
  });
}
$('toggle').addEventListener('click', () => showStudents($('students').hidden));

function studentRow(s) {
  const d = document.createElement('details');
  d.className = 'row';
  const wait = s.waiting ? WAITING + ' ' : '';
  const right = s.state === 'done' ? `<span class="pts">${wait}${esc(s.score)}<small> / ${lesson.outOf}</small></span>`
    : `<span class="tag ${s.state === 'absent' ? 'absent' : ''}">${wait}${s.state === 'absent' ? 'Absent' : 'No answers'}</span>`;
  d.innerHTML = `<summary><span class="name">${esc(s.name)}</span>${right}</summary><div class="edit"></div>`;
  d.addEventListener('toggle', () => {
    const edit = d.querySelector('.edit');
    if (!d.open || edit.innerHTML) return;
    edit.innerHTML =
      (s.state === 'done' ? answerStrip(s.answers, lesson.key, lesson.count) + '<p class="help">Type over any answer to change it. / Andika juu ya jibu ili kulibadilisha.</p>' : '') +
      boxes(s.answers, lesson.count) +
      `<div class="actions">
         <button class="btn save" type="button">Save / Hifadhi</button>
         ${s.state === 'absent' ? '' : '<button class="btn quiet absent" type="button">Mark absent / Hakuwepo</button>'}
         ${s.state === 'none' ? '' : `<button class="btn quiet clear" type="button">${s.state === 'absent' ? 'Remove absent mark / Ondoa alama ya hakuwepo' : 'Remove answers / Futa majibu'}</button>`}
       </div><div class="msg" role="alert"></div>`;
    wireBoxes(edit);
    const ctx = cur();
    const send = async absent => {
      const out = edit.querySelector('.msg');
      out.textContent = '';
      if (!absent && !readBoxes(edit).some(v => v)) { out.textContent = 'Type the answers first. / Andika majibu kwanza.'; return; }
      edit.querySelectorAll('.btn').forEach(b => { b.disabled = true; });
      try {
        await saveAnswers(ctx, { studentId: s.id, name: s.name, answers: readBoxes(edit), replace: true, absent });
        refreshLesson(ctx, false);
      } catch (e) {
        out.textContent = errText(e);
        edit.querySelectorAll('.btn').forEach(b => { b.disabled = false; });
      }
    };
    edit.querySelector('.save').addEventListener('click', () => send(false));
    const ab = edit.querySelector('.absent');
    if (ab) ab.addEventListener('click', () => send(true));
    const cl = edit.querySelector('.clear');
    if (cl) cl.addEventListener('click', async () => {
      const out = edit.querySelector('.msg');
      out.textContent = '';
      if (!confirm(s.state === 'absent'
        ? `Remove the absent mark for ${s.name}? They go back to "No answers".\n\nOndoa alama ya hakuwepo ya ${s.name}?`
        : `Remove the saved answers for ${s.name}? They go back to "No answers".\n\nFuta majibu ya ${s.name}? Ataonekana kama hana majibu.`)) return;
      edit.querySelectorAll('.btn').forEach(b => { b.disabled = true; });
      try {
        await clearAnswers(ctx, { studentId: s.id, name: s.name });
        refreshLesson(ctx, false);
      } catch (e) {
        out.textContent = errText(e);
        edit.querySelectorAll('.btn').forEach(b => { b.disabled = false; });
      }
    });
  });
  return d;
}

/* ---------- install on the home screen, work offline ---------- */
let installEvent = null;
window.addEventListener('beforeinstallprompt', e => { e.preventDefault(); installEvent = e; $('install').hidden = false; });
$('install').addEventListener('click', async () => {
  if (!installEvent) return;
  installEvent.prompt();
  try { await installEvent.userChoice; } catch (e) {}
  installEvent = null; $('install').hidden = true;
});
window.addEventListener('appinstalled', () => { $('install').hidden = true; });
if ('serviceWorker' in navigator) navigator.serviceWorker.register('./sw.js').catch(() => {});
// Ask the browser not to clear photos that are waiting to be sent.
if (navigator.storage && navigator.storage.persist) navigator.storage.persist().catch(() => {});

start();
