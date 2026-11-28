import renderMathInElement from "katex/contrib/auto-render";
import { extractExercises, gradeAttempt, revealSolution, generateExercises, solveExercise, testKey } from "./ai.js";
import * as gist from "./sync.js";

// =============== storage ===============
// Synced data (same on every device):
//  subjects: [{ id, name, updatedAt }]
//  bank:     [{ id, subjectId, label, topic, statement, source: "user"|"ai", level: "starred"|"extra"|"ref", usedOn }]
//  days:     { "YYYY-MM-DD": { subjectId, status: "pending"|"solved"|"failed"|"frozen", usedFreeze?, star: Slot, extra: Slot|null } }
//            Slot = { exId, attempts: [], status: "pending"|"solved"|"failed", solution }
//  deleted:  [ids of removed subjects/exercises]   checkedThrough, freezeBase, freezeBaseDate
// Device-only (never synced): API key, model, GitHub token.
const KEY = "mathstreak.v1";
const DEVICE = "mathstreak.device";
const MAX_STRIKES = 3;
const MAX_FREEZES = 2;
const MODELS = {
  "claude-opus-5-5": "Claude Opus 5.5 (best for proofs)",
  "claude-sonnet-5-5": "Claude Sonnet 5.5 (about half the cost)",
};

const pad = (n) => String(n).padStart(2, "0");
const ymd = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const today = () => ymd(new Date());
function addDays(key, n) {
  const [y, m, d] = key.split("-").map(Number);
  return ymd(new Date(y, m - 1, d + n));
}
const uid = () => Math.random().toString(36).slice(2, 10) + Date.now().toString(36);

function emptyState() {
  return { version: 3, subjects: [], bank: [], days: {}, deleted: [], freezeBase: 0, freezeBaseDate: null, checkedThrough: null };
}

// Older versions of the app → version 3.
function migrate(s) {
  if (!s || !s.bank || !s.days) return emptyState();
  if (s.version === 3) return s;
  const device = loadDevice();
  if (s.settings) {
    device.apiKey ||= s.settings.apiKey || "";
    device.model ||= s.settings.model;
    saveDevice(device);
  }
  const out = emptyState();
  let imported = null;
  if (s.bank.length) {
    imported = { id: uid(), name: "My exercises", updatedAt: Date.now() };
    out.subjects.push(imported);
  }
  out.bank = s.bank.map((e) => ({
    ...e,
    subjectId: imported.id,
    level: e.level === "medium" ? "ref" : "starred", // v1 = only starred; v2 medium → reference
    usedOn: e.level === "medium" ? null : e.usedOn,
  }));
  for (const [d, r] of Object.entries(s.days)) {
    const star = r.med ?? { exId: r.exId, attempts: r.attempts || [], status: r.status, solution: r.solution || "" };
    out.days[d] = { subjectId: imported?.id, status: r.status, usedFreeze: r.usedFreeze, star, extra: null };
    const ex = s.bank.find((e) => e.id === star.exId);
    if (ex) out.bank.find((e) => e.id === ex.id).usedOn = d;
  }
  out.checkedThrough = s.checkedThrough || null;
  // Keep freezes earned so far. Today is re-counted by the ledger, so add back a freeze already spent today.
  out.freezeBase = (s.freezes || 0) + (s.days[today()]?.status === "frozen" ? 1 : 0);
  out.freezeBaseDate = addDays(today(), -1);
  return out;
}

function loadDevice() {
  try { return { model: "claude-opus-5-5", ...JSON.parse(localStorage.getItem(DEVICE)) }; } catch { return { model: "claude-opus-5-5" }; }
}
function saveDevice(d) { localStorage.setItem(DEVICE, JSON.stringify(d)); }

let device = loadDevice();
let state;
try { state = migrate(JSON.parse(localStorage.getItem(KEY))); } catch { state = emptyState(); }
device = loadDevice();
localStorage.setItem(KEY, JSON.stringify(state));

function save() {
  localStorage.setItem(KEY, JSON.stringify(state));
  schedulePush();
}
navigator.storage?.persist?.();

// =============== merging two copies (phone + laptop) ===============
function moreProgress(x, y) {
  if (!x) return y;
  if (!y) return x;
  const ax = x.attempts?.length || 0, ay = y.attempts?.length || 0;
  if (ay !== ax) return ay > ax ? y : x;
  if (x.status !== "pending" && y.status === "pending") return x;
  if (y.status !== "pending" && x.status === "pending") return y;
  return (y.solution && !x.solution) ? y : x;
}
function mergeDay(d, a, b) {
  if (!a) return b;
  if (!b) return a;
  const aWins = moreProgress(a.star, b.star) === a.star;
  const base = aWins ? a : b;
  const star = moreProgress(a.star, b.star);
  const extra = (a.extra?.exId && b.extra?.exId && a.extra.exId !== b.extra.exId) ? base.extra : moreProgress(a.extra, b.extra);
  let status;
  if (a.status === "frozen" || b.status === "frozen") status = "frozen";
  else if (star?.status === "solved") status = "solved";
  else if (star?.status === "failed" || a.status === "failed" || b.status === "failed") status = "failed";
  else status = "pending";
  return { ...base, star, extra, status, usedFreeze: !!(a.usedFreeze || b.usedFreeze) };
}
function merge(a, b) {
  if (!b) return a;
  b = migrate(b);
  const deleted = [...new Set([...(a.deleted || []), ...(b.deleted || [])])];
  const del = new Set(deleted);
  const byId = (x, y, pick) => {
    const m = new Map();
    for (const e of x) m.set(e.id, e);
    for (const e of y) m.set(e.id, m.has(e.id) ? pick(m.get(e.id), e) : e);
    return [...m.values()];
  };
  const subjects = byId(a.subjects, b.subjects, (o, n) => ((n.updatedAt || 0) > (o.updatedAt || 0) ? n : o)).filter((s) => !del.has(s.id));
  const bank = byId(a.bank, b.bank, (o, n) => {
    const base = o.usedOn ? o : n.usedOn ? n : o;
    return { ...base, solution: base.solution || o.solution || n.solution, bad: base.bad || o.bad || n.bad };
  }).filter((e) => !del.has(e.id) || e.usedOn);
  const days = {};
  for (const d of new Set([...Object.keys(a.days), ...Object.keys(b.days)])) days[d] = mergeDay(d, a.days[d], b.days[d]);
  const maxStr = (x, y) => (!x ? y : !y ? x : x > y ? x : y);
  const fb = (a.freezeBaseDate || "") >= (b.freezeBaseDate || "") ? a : b;
  return {
    ...a, version: 3, subjects, bank, days, deleted,
    checkedThrough: maxStr(a.checkedThrough, b.checkedThrough),
    freezeBase: fb.freezeBase || 0, freezeBaseDate: fb.freezeBaseDate || null,
  };
}

// =============== sync ===============
let syncing = null;
let pushTimer = null;
let syncMsg = "";
function schedulePush() {
  if (!device.ghToken) return;
  clearTimeout(pushTimer);
  pushTimer = setTimeout(() => syncNow().catch(() => {}), 1500);
}
async function syncNow() {
  if (!device.ghToken || !device.gistId) return false;
  if (syncing) return syncing;
  syncing = (async () => {
    try {
      const remote = await gist.readRemote(device.ghToken, device.gistId);
      const merged = merge(state, remote);
      const mergedText = JSON.stringify(merged);
      const changedLocal = mergedText !== JSON.stringify(state);
      state = merged;
      localStorage.setItem(KEY, mergedText);
      if (!remote || mergedText !== JSON.stringify(remote)) {
        await gist.writeRemote(device.ghToken, device.gistId, mergedText);
      }
      device.lastSync = Date.now();
      saveDevice(device);
      syncMsg = "";
      return changedLocal;
    } catch (e) {
      syncMsg = e.message || String(e);
      throw e;
    } finally {
      syncing = null;
    }
  })();
  return syncing;
}
// Pull with a time limit (so a slow network never blocks the app).
async function syncSoft(ms = 8000) {
  try { return await Promise.race([syncNow(), new Promise((r) => setTimeout(() => r(false), ms))]); } catch { return false; }
}

// =============== streak & freezes ===============
const KEEPS = (st) => st === "solved" || st === "frozen";
function streakEndingAt(d) {
  let n = 0;
  while (KEEPS(state.days[d]?.status)) {
    if (state.days[d].status === "solved") n++;
    d = addDays(d, -1);
  }
  return n;
}
function currentStreak() {
  const t = today();
  const st = state.days[t]?.status;
  if (st === "failed") return 0;
  return streakEndingAt(KEEPS(st) ? t : addDays(t, -1));
}
function bestStreak() {
  const keys = Object.keys(state.days).sort();
  if (!keys.length) return 0;
  const t = today();
  let best = 0, run = 0;
  for (let d = keys[0]; d <= t; d = addDays(d, 1)) {
    const st = state.days[d]?.status;
    if (st === "solved") best = Math.max(best, ++run);
    else if (st !== "frozen" && (d < t || st === "failed")) run = 0;
  }
  return best;
}
// Freezes are worked out from history (so two devices can never disagree).
// Within a day the freeze is used first, then any freeze earned that day is added.
function freezeLedger(until, skipUseOn) {
  let f = state.freezeBase || 0;
  const earned = new Set();
  for (const d of Object.keys(state.days).sort()) {
    if (state.freezeBaseDate && d <= state.freezeBaseDate) continue;
    if (until && d > until) break;
    const r = state.days[d];
    if (r.status === "frozen" && d !== skipUseOn) f--;
    if (r.extra?.status === "solved" && f < MAX_FREEZES) { f++; earned.add(d); }
    f = Math.max(0, f);
  }
  return { count: f, earned };
}
const freezesLeft = () => freezeLedger().count;

function applyFreezes() {
  const keys = Object.keys(state.days).sort();
  if (!keys.length) return;
  const t = today();
  const y = addDays(t, -1);
  let changed = false;
  const tryFreeze = (d) => {
    if (freezeLedger(d, d).count > 0 && streakEndingAt(addDays(d, -1)) > 0) {
      state.days[d] = { ...(state.days[d] || { star: null, extra: null }), status: "frozen", usedFreeze: true };
      changed = true;
      return true;
    }
    return false;
  };
  for (let d = state.checkedThrough ? addDays(state.checkedThrough, 1) : keys[0]; d <= y; d = addDays(d, 1)) {
    if (!KEEPS(state.days[d]?.status) && !tryFreeze(d) && state.days[d]?.status === "pending") {
      state.days[d].status = "failed";
      changed = true;
    }
  }
  if (!state.checkedThrough || state.checkedThrough < y) { state.checkedThrough = y; changed = true; }
  if (state.days[t]?.status === "failed") tryFreeze(t);
  if (changed) save();
}

// =============== helpers ===============
const $ = (sel, el = document) => el.querySelector(sel);
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
function mathHTML(text) {
  return esc(text).replace(/\*\*(.+?)\*\*/g, "<strong>$1</strong>").replace(/\n/g, "<br>");
}
function typeset(el) {
  renderMathInElement(el, {
    delimiters: [
      { left: "$$", right: "$$", display: true },
      { left: "$", right: "$", display: false },
      { left: "\\[", right: "\\]", display: true },
      { left: "\\(", right: "\\)", display: false },
    ],
    throwOnError: false,
  });
}
function errMsg(e) {
  if (e?.status === 401 && !/GitHub/.test(e?.message)) return "Your API key was rejected. Check it in Settings.";
  if (e?.status === 429) return "Too many requests right now. Wait a minute and try again.";
  if (e?.status === 529 || e?.status >= 500) return "Claude is busy. Try again in a moment.";
  if (e?.status === 400 && /credit/i.test(e?.message)) return "Your Anthropic account is out of credit. Add some under Billing in the Console.";
  if (!navigator.onLine) return "You're offline. Connect to the internet to use the AI.";
  return e?.message || String(e);
}
function imageToBase64(file, maxSide = 1600) {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(file);
    const img = new Image();
    img.onload = () => {
      const scale = Math.min(1, maxSide / Math.max(img.width, img.height));
      const c = document.createElement("canvas");
      c.width = Math.round(img.width * scale);
      c.height = Math.round(img.height * scale);
      c.getContext("2d").drawImage(img, 0, 0, c.width, c.height);
      URL.revokeObjectURL(url);
      resolve({ kind: "image", mediaType: "image/jpeg", data: c.toDataURL("image/jpeg", 0.85).split(",")[1] });
    };
    img.onerror = () => reject(new Error(`Couldn't read the image ${file.name}`));
    img.src = url;
  });
}
function fileToBase64(file) {
  return new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(r.result.split(",")[1]);
    r.onerror = () => reject(r.error);
    r.readAsDataURL(file);
  });
}
async function readFiles(fileList) {
  const out = [];
  for (const f of fileList) {
    if (f.type === "application/pdf" || f.name.toLowerCase().endsWith(".pdf")) out.push({ kind: "pdf", data: await fileToBase64(f) });
    else out.push(await imageToBase64(f));
  }
  return out;
}
function timeAgo(ms) {
  const s = Math.round((Date.now() - ms) / 1000);
  if (s < 60) return "just now";
  if (s < 3600) return `${Math.round(s / 60)} min ago`;
  if (s < 86400) return `${Math.round(s / 3600)} h ago`;
  return `${Math.round(s / 86400)} days ago`;
}

const ai = () => ({ apiKey: device.apiKey, model: device.model });
const exById = (id) => state.bank.find((e) => e.id === id);
const subById = (id) => state.subjects.find((s) => s.id === id);
const subExercises = (sid, level) => state.bank.filter((e) => e.subjectId === sid && (!level || e.level === level));
const unusedOf = (sid, level) => {
  const list = subExercises(sid, level).filter((e) => !e.usedOn && !e.bad);
  return [...list.filter((e) => e.source === "user"), ...list.filter((e) => e.source !== "user")];
};

// =============== generation ===============
const generating = {};
function ensureStock(sid, level, min = 1, count = 3) {
  const sub = subById(sid);
  if (!sub || unusedOf(sid, level).length >= min || !device.apiKey) return Promise.resolve();
  const k = sid + level;
  if (generating[k]) return generating[k];
  const all = subExercises(sid);
  generating[k] = generateExercises({
    ...ai(), subjectName: sub.name, count, level,
    starred: all.filter((e) => e.level === "starred" && e.source === "user"),
    reference: all.filter((e) => e.level === "ref"),
    used: all.filter((e) => e.usedOn || e.source === "ai"),
  }).then(async (list) => {
    // Solve every new exercise in a separate pass; keep only the ones with a checked solution.
    const solved = await Promise.all(list.map((e) => solveExercise({ ...ai(), exercise: e }).catch(() => null)));
    list.forEach((e, i) => {
      const r = solved[i];
      if (r?.wellPosed && r.solution) {
        state.bank.push({ id: uid(), subjectId: sid, label: level === "extra" ? "Extra" : "AI ★", topic: e.topic, statement: e.statement, solution: r.solution, source: "ai", level, usedOn: null });
      }
    });
    save();
  }).finally(() => { generating[k] = null; });
  return generating[k];
}

// =============== choosing today's subject ===============
// Subjects where you've struggled recently come up more often.
function subjectWeights() {
  const t = today();
  const lastDay = Object.keys(state.days).sort().filter((d) => d < t && state.days[d].subjectId).pop();
  const yest = lastDay && state.days[lastDay].subjectId; // last subject you actually did
  const subs = state.subjects.filter((s) => subExercises(s.id).length);
  return subs.map((s) => {
    const recent = Object.keys(state.days).sort().filter((d) => d < t && state.days[d].subjectId === s.id).slice(-8).map((d) => state.days[d]);
    let w;
    if (!recent.length) w = 2.5;
    else {
      const pain = recent.reduce((acc, r) => {
        const st = r.star;
        const strikes = st ? st.attempts.filter((a) => !a.correct).length + (st.status === "pending" || (st.status === "failed" && !st.attempts.length) ? 3 : 0) : 3;
        const extraMiss = r.extra && r.extra.attempts?.length && r.extra.status !== "solved" ? 1 : 0;
        return acc + Math.min(3, strikes) + extraMiss;
      }, 0) / recent.length; // 0 (easy) … 4 (hard)
      w = 1 + pain;
    }
    if (s.id === yest && subs.length > 1) w *= 0.25; // avoid repeating yesterday
    return { s, w };
  });
}
function pickSubject() {
  const ws = subjectWeights();
  if (!ws.length) return null;
  let r = Math.random() * ws.reduce((a, x) => a + x.w, 0);
  for (const x of ws) { if ((r -= x.w) <= 0) return x.s; }
  return ws[ws.length - 1].s;
}

// Make sure an exercise has a checked solution. Returns false if it turned out flawed.
const preparing = {};
async function prepare(ex) {
  if (ex.solution) return true;
  if (ex.bad) return false;
  preparing[ex.id] ??= solveExercise({ ...ai(), exercise: ex }).finally(() => delete preparing[ex.id]);
  const r = await preparing[ex.id];
  if (r.wellPosed && r.solution) ex.solution = r.solution;
  else { ex.bad = true; ex.badReason = r.issue; }
  save();
  return !!ex.solution;
}
// Next exercise of this subject/level that has a solution (solving or generating as needed).
async function nextReady(sid, level) {
  for (let tries = 0; tries < 6; tries++) {
    if (!unusedOf(sid, level).length) await ensureStock(sid, level, 1, level === "extra" ? 2 : 3);
    const ex = unusedOf(sid, level)[0];
    if (!ex) return null;
    if (await prepare(ex)) return ex;
  }
  return null;
}
// Quietly solve the next waiting exercise of each subject, so mornings are fast.
function prepareAhead() {
  if (!device.apiKey) return;
  for (const sub of state.subjects) {
    const ex = unusedOf(sub.id, "starred")[0];
    if (ex && !ex.solution) prepare(ex).catch(() => {});
  }
}

async function ensureToday() {
  await syncSoft(); // another device may already have picked today's exercises
  const t = today();
  if (state.days[t]) return;
  const sub = pickSubject();
  if (!sub) throw new Error("Add a subject with some exercises first.");
  const ex = await nextReady(sub.id, "starred");
  if (state.days[t]) return; // (a sync may have arrived meanwhile)
  if (!ex) throw new Error(`Couldn't find or create an exercise for ${sub.name}.`);
  ex.usedOn = t;
  state.days[t] = { subjectId: sub.id, status: "pending", star: { exId: ex.id, attempts: [], status: "pending", solution: "" }, extra: null };
  save();
  ensureStock(sub.id, "starred", 1, 3).catch(() => {});
  setTimeout(prepareAhead, 5000);
}
async function ensureExtra() {
  const day = state.days[today()];
  if (!day || day.extra) return;
  const ex = await nextReady(day.subjectId, "extra");
  if (day.extra) return;
  if (!ex) throw new Error("Couldn't create the extra-hard exercise.");
  ex.usedOn = today();
  day.extra = { exId: ex.id, attempts: [], status: "pending", solution: "" };
  save();
}

// =============== views ===============
let tab = "today";
let openSubject = null;
const view = () => $("#view");
const busy = () => !!document.querySelector("#view button:disabled");

function render() {
  applyFreezes();
  document.querySelectorAll("nav button").forEach((b) => b.classList.toggle("active", b.dataset.tab === tab));
  ({ today: renderToday, list: renderList, settings: renderSettings })[tab]();
  typeset(view());
}

function streakHeader() {
  const s = currentStreak();
  const t = today();
  const rec = state.days[t];
  let sub;
  if (rec?.status === "frozen") sub = "❄️ A freeze saved your streak today.";
  else if (rec?.status === "solved") sub = "Streak safe for today. Come back tomorrow!";
  else if (rec?.status === "failed") sub = "Streak lost today. A new one starts tomorrow.";
  else sub = s ? `Solve today's ★ exercise to make it ${s + 1}` : "Solve today's ★ exercise to start a streak";
  if (state.days[addDays(t, -1)]?.usedFreeze && rec?.status !== "frozen") sub += " ❄️ A freeze covered yesterday.";
  return `
    <div class="streak ${KEEPS(rec?.status) ? "lit" : ""}">
      <div class="flame">🔥</div>
      <div><div class="big">${s} day${s === 1 ? "" : "s"}</div><div class="muted">${esc(sub)}</div></div>
      <div class="best">❄️<br><b>${freezesLeft()}</b></div>
      <div class="best">Best<br><b>${bestStreak()}</b></div>
    </div>
    ${calendar()}`;
}
function calendar() {
  const t = today();
  const first = Object.keys(state.days).sort()[0];
  let cells = "";
  for (let i = 27; i >= 0; i--) {
    const d = addDays(t, -i);
    let st = state.days[d]?.status || (d < t ? "missed" : "empty");
    if (st === "pending" && d < t) st = "missed";
    if (!first || d < first) st = "empty";
    cells += `<span class="cell ${st} ${d === t ? "today" : ""}" title="${d}"></span>`;
  }
  return `<div class="cal">${cells}</div>`;
}

let extraTried = null;
let todayError = null;
async function renderToday() {
  const v = view();
  if (!device.apiKey) {
    v.innerHTML = `${streakHeader()}<div class="card"><h2>Welcome!</h2>
      <p>Add your Anthropic API key in <b>Settings</b>. If you already use Math Streak on another device, also connect sync there to bring your streak over.</p>
      <button class="primary" data-go="settings">Open Settings</button></div>`;
    return;
  }
  if (!state.subjects.some((s) => subExercises(s.id).length) && !state.days[today()]) {
    v.innerHTML = `${streakHeader()}<div class="card"><h2>No exercises yet</h2>
      <p>Create a subject and upload photos or PDFs of its exercise lists.</p>
      <button class="primary" data-go="list">Add subjects</button></div>`;
    return;
  }
  if (!state.days[today()]) {
    if (todayError) {
      v.innerHTML = `${streakHeader()}<div class="card"><p class="error">${esc(todayError)}</p><button class="primary" id="retry">Try again</button></div>`;
      $("#retry").onclick = () => { todayError = null; render(); };
      return;
    }
    v.innerHTML = `${streakHeader()}<div class="card center"><div class="spinner"></div><p>Preparing today's exercise…</p><p class="muted small">The first time for a subject, Claude writes new exercises. This can take a minute.</p></div>`;
    try { await ensureToday(); } catch (e) { todayError = errMsg(e); }
    if (tab === "today") render();
    return;
  }

  const day = state.days[today()];
  let extraBox;
  if (day.extra) extraBox = slotHTML("extra");
  else if (extraTried !== today()) {
    extraTried = today();
    extraBox = `<div class="card center"><div class="spinner"></div><p class="muted small">Claude is writing today's extra-hard exercise…</p></div>`;
    ensureExtra().catch((e) => (extraTried = "error:" + errMsg(e))).finally(() => { if (tab === "today" && !busy()) render(); });
  } else {
    const msg = extraTried?.startsWith("error:") ? extraTried.slice(6) : "Still writing it… come back in a moment.";
    extraBox = `<div class="card"><p class="muted small">${esc(msg)}</p><button id="retryExtra">Try again</button></div>`;
  }
  const sub = subById(day.subjectId);
  v.innerHTML = `${streakHeader()}
    <div class="todaysub">📁 Today's subject: <b>${esc(sub?.name || "(deleted subject)")}</b></div>
    <h2 class="section">★ Starred exercise <span class="muted small">keeps your streak</span></h2>
    ${slotHTML("star")}
    <h2 class="section">🔥 Extra hard <span class="muted small">solve it to earn a ❄️ freeze</span></h2>
    ${extraBox}`;
  wireSlot("star");
  if (day.extra) wireSlot("extra");
  if ($("#retryExtra")) $("#retryExtra").onclick = () => { extraTried = null; render(); };
}

const slotRec = (kind) => state.days[today()]?.[kind];

function slotHTML(kind) {
  const rec = slotRec(kind);
  const ex = exById(rec.exId);
  if (!ex) return `<div class="card"><p class="muted">This exercise was removed.</p></div>`;
  const strikes = rec.attempts.filter((a) => !a.correct).length;
  const attemptsHTML = rec.attempts.map((a, i) => `
    <div class="attempt ${a.correct ? "ok" : "bad"}">
      <div class="atag">${a.correct ? "✓ Correct" : `✗ Strike ${i + 1}`}</div>
      ${a.answerText ? `<div class="ans">${mathHTML(a.answerText)}</div>` : ""}
      ${a.photos ? `<div class="muted small">+ ${a.photos} photo${a.photos > 1 ? "s" : ""} of work</div>` : ""}
      <div class="fb">${mathHTML(a.feedback)}</div>
    </div>`).join("");

  let bottom;
  if (rec.status === "pending") {
    const left = MAX_STRIKES - strikes;
    bottom = `
      <div class="card">
        <div class="strikes">${[0, 1, 2].map((i) => `<span class="${i < strikes ? "used" : ""}">✗</span>`).join("")}
          <span class="muted small">${left} ${left === 1 ? "try" : "tries"} left${left === 1 ? " — last chance!" : ""}</span></div>
        <label>Your answer (LaTeX like $x^2$ is fine)</label>
        <textarea class="answer" rows="6" placeholder="Type your answer or proof, or attach a photo of your work…">${esc(getDraft(kind))}</textarea>
        <div class="preview"></div>
        <div class="row">
          <label class="filebtn">📷 Add photo of work<input type="file" class="photos" accept="image/*" multiple hidden></label>
          <span class="photoCount muted small"></span>
        </div>
        <button class="primary submit">Submit answer</button>
        <p class="status muted small"></p>
      </div>`;
  } else if (rec.status === "solved") {
    const earned = kind === "extra"
      ? `<p class="freeze-note">${freezeLedger().earned.has(today()) ? "❄️ +1 freeze earned!" : `You already hold the maximum of ${MAX_FREEZES} freezes.`}</p>` : "";
    const sol = rec.solution || ex.solution;
    bottom = `<div class="card">${earned}<h3>Full solution</h3>${sol ? `<div class="sol">${mathHTML(sol)}</div>`
      : `<button class="reveal">Load the full solution</button><p class="status muted small"></p>`}</div>`;
  } else {
    bottom = `<div class="card"><h3>Out of tries</h3>
      <p class="muted">${kind === "star" ? "Here is the full solution, so you can learn from it:" : "No penalty, it was a bonus. Here is the full solution:"}</p>
      ${(rec.solution || ex.solution) ? `<div class="sol">${mathHTML(rec.solution || ex.solution)}</div>`
        : `<button class="reveal">Load the full solution</button><p class="status muted small"></p>`}</div>`;
  }
  return `<div id="slot-${kind}">
    <div class="card exercise ${kind === "extra" ? "hardcard" : ""}">
      <div class="meta"><span class="pill">${esc(ex.label || "★")}</span><span class="muted small">${esc(ex.topic)}</span></div>
      <div class="statement">${mathHTML(ex.statement)}</div>
    </div>
    ${attemptsHTML}
    ${bottom}</div>`;
}

const DRAFT = "mathstreak.draft.";
function getDraft(kind) {
  try { const d = JSON.parse(localStorage.getItem(DRAFT + kind)); return d?.exId === slotRec(kind).exId ? d.text : ""; } catch { return ""; }
}

function wireSlot(kind) {
  const box = $(`#slot-${kind}`);
  if (!box) return;
  const rec = slotRec(kind);
  const ex = exById(rec.exId);
  const status = (m) => { const s = $(".status", box); if (s) s.textContent = m; };

  const reveal = $(".reveal", box);
  if (reveal) reveal.onclick = async () => {
    reveal.disabled = true;
    status("Writing the solution…");
    try {
      rec.solution = await revealSolution({ ...ai(), exercise: ex });
      save();
      render();
    } catch (e) {
      status(errMsg(e));
      reveal.disabled = false;
    }
  };
  if (rec.status !== "pending") return;

  let photos = [];
  const ta = $(".answer", box);
  const prev = $(".preview", box);
  const updatePreview = () => {
    localStorage.setItem(DRAFT + kind, JSON.stringify({ exId: rec.exId, text: ta.value }));
    if (/\$/.test(ta.value)) { prev.innerHTML = mathHTML(ta.value); typeset(prev); prev.style.display = "block"; }
    else prev.style.display = "none";
  };
  ta.oninput = updatePreview;
  updatePreview();
  $(".photos", box).onchange = async (e) => {
    try {
      photos = photos.concat(await readFiles(e.target.files)).slice(0, 4);
      $(".photoCount", box).textContent = `${photos.length} photo${photos.length > 1 ? "s" : ""} attached`;
    } catch (err) { status(errMsg(err)); }
  };
  $(".submit", box).onclick = async () => {
    const answerText = ta.value.trim();
    if (!answerText && !photos.length) { status("Write an answer or attach a photo first."); return; }
    const btn = $(".submit", box);
    btn.disabled = true;
    btn.innerHTML = `<span class="spinner sm"></span> Checking…`;
    status("Claude is checking your work. This can take up to a minute.");
    try {
      const t = today();
      const r = await gradeAttempt({ ...ai(), exercise: ex, answerText, images: photos, previous: rec.attempts.filter((a) => !a.correct) });
      // Another device may have synced in meanwhile; always write into the current record.
      const day = state.days[t];
      const cur = day?.[kind]?.exId === rec.exId ? day[kind] : rec;
      if (cur.status !== "pending") { render(); return; }
      cur.attempts.push({ answerText, photos: photos.length, correct: !!r.correct, feedback: r.feedback, at: Date.now() });
      if (r.correct) {
        cur.status = "solved";
        cur.solution = ex.solution || "";
        if (kind === "star" && day && day.status !== "frozen") day.status = "solved";
      } else if (cur.attempts.filter((a) => !a.correct).length >= MAX_STRIKES) {
        cur.status = "failed";
        cur.solution = ex.solution || "";
        if (kind === "star" && day) day.status = "failed";
      }
      localStorage.removeItem(DRAFT + kind);
      save();
      render();
      if (r.correct) celebrate(kind === "extra" && freezeLedger().earned.has(t) ? "❄️ +1" : `🔥 ${currentStreak()}`);
    } catch (e) {
      btn.disabled = false;
      btn.textContent = "Submit answer";
      status(errMsg(e) + " (No strike was counted.)");
    }
  };
}

function celebrate(text) {
  const el = document.createElement("div");
  el.className = "confetti";
  el.textContent = text;
  document.body.appendChild(el);
  setTimeout(() => el.remove(), 1800);
}

// =============== subjects (folders) ===============
function subjectStats(sid) {
  const recs = Object.values(state.days).filter((r) => r.subjectId === sid);
  return { solved: recs.filter((r) => r.star?.status === "solved").length, failed: recs.filter((r) => r.star?.status === "failed").length };
}

function renderList() {
  if (openSubject && subById(openSubject)) return renderSubject(openSubject);
  openSubject = null;
  const v = view();
  const weights = subjectWeights();
  const total = weights.reduce((a, x) => a + x.w, 0);
  v.innerHTML = `
    <h2 class="section">📁 Subjects</h2>
    ${state.subjects.map((s) => {
      const st = subjectStats(s.id);
      const nStar = unusedOf(s.id, "starred").length;
      const nRef = subExercises(s.id, "ref").length;
      const w = weights.find((x) => x.s.id === s.id);
      return `<button class="folder" data-open="${s.id}">
        <span class="ficon">📁</span>
        <span class="fbody"><b>${esc(s.name)}</b>
          <span class="muted small">${nStar} ★ waiting · ${nRef} reference${st.solved + st.failed ? ` · ✓${st.solved} ✗${st.failed}` : ""}</span></span>
        ${w ? `<span class="muted small">${Math.round((100 * w.w) / total)}%<br>chance</span>` : `<span class="muted small">add lists<br>to start</span>`}
      </button>`;
    }).join("")}
    <div class="card">
      <label for="newSub">New subject</label>
      <div class="row"><input type="text" id="newSub" placeholder="e.g. Linear Algebra"><button class="primary" id="addSub" style="flex:0 0 auto">Add</button></div>
    </div>
    <p class="muted small">Each day one subject is chosen. Subjects where you've struggled recently come up more often, and never the same one twice in a row.</p>`;
  v.querySelectorAll("[data-open]").forEach((b) => (b.onclick = () => { openSubject = b.dataset.open; render(); }));
  const add = () => {
    const name = $("#newSub").value.trim();
    if (!name) return;
    const s = { id: uid(), name, updatedAt: Date.now() };
    state.subjects.push(s);
    save();
    openSubject = s.id;
    render();
  };
  $("#addSub").onclick = add;
  $("#newSub").onkeydown = (e) => { if (e.key === "Enter") add(); };
}

let pending = null; // exercises found in an upload, awaiting confirmation
function renderSubject(sid) {
  const v = view();
  const sub = subById(sid);
  const starred = unusedOf(sid, "starred");
  const refs = subExercises(sid, "ref");
  const hasUserStars = subExercises(sid, "starred").some((e) => e.source === "user");
  const item = (e) => `<li><div class="meta"><span class="pill">${esc(e.label || "★")}</span><span class="muted small">${esc(e.topic)}</span>
      <button class="link" data-del="${e.id}">Remove</button></div><div class="statement small">${mathHTML(e.statement)}</div></li>`;
  v.innerHTML = `
    <button class="back" id="back">‹ Subjects</button>
    <div class="row"><h2 class="section" style="flex:1">📁 ${esc(sub.name)}</h2>
      <button class="link" id="rename">Rename</button><button class="link" id="delSub">Delete</button></div>
    <div class="card">
      <h3>Add exercise lists</h3>
      <p class="muted small">Upload photos or PDFs. Starred (*) exercises go to your ★ queue. The others are kept as reference so Claude knows the topics and level${hasUserStars ? "" : " — this subject has no starred ones yet, so Claude will write starred-level exercises from them"}.</p>
      <label class="filebtn wide">📄 Choose photos / PDFs<input type="file" id="files" accept="image/*,application/pdf" multiple hidden></label>
      <div id="fileCount" class="muted small"></div>
      <details><summary class="small">…or paste text instead</summary>
        <textarea id="pasted" rows="5" placeholder="Paste an exercise list"></textarea></details>
      <button class="primary" id="extract">Read exercises</button>
      <p id="status" class="muted small"></p>
    </div>
    <div id="pendingBox"></div>
    <div class="card">
      <h3>★ Waiting <span class="muted small">(${starred.length})</span></h3>
      ${starred.length ? `<ol class="queue">${starred.map(item).join("")}</ol>` : `<p class="muted small">Empty. Claude writes new starred-level exercises when this subject comes up.</p>`}
      ${refs.length || starred.length ? `<button id="gen">Have Claude write 3 more</button><p id="genStatus" class="muted small"></p>` : ""}
    </div>
    <details class="card"><summary><b>Reference exercises</b> <span class="muted small">(${refs.length}, not assigned)</span></summary>
      ${refs.length ? `<ol class="queue">${refs.map(item).join("")}</ol>` : `<p class="muted small">None yet.</p>`}</details>`;

  $("#back").onclick = () => { openSubject = null; pending = null; render(); };
  $("#rename").onclick = () => {
    const n = prompt("Subject name", sub.name);
    if (n && n.trim()) { sub.name = n.trim(); sub.updatedAt = Date.now(); save(); render(); }
  };
  $("#delSub").onclick = () => {
    if (!confirm(`Delete "${sub.name}" and all its exercises? Your streak history is kept.`)) return;
    state.deleted.push(sid, ...subExercises(sid).filter((e) => !e.usedOn).map((e) => e.id));
    state.subjects = state.subjects.filter((s) => s.id !== sid);
    state.bank = state.bank.filter((e) => e.subjectId !== sid || e.usedOn);
    openSubject = null;
    save(); render();
  };
  let files = [];
  $("#files").onchange = (e) => {
    files = [...e.target.files];
    $("#fileCount").textContent = files.length ? `${files.length} file${files.length > 1 ? "s" : ""} selected` : "";
  };
  $("#extract").onclick = async () => {
    const pasted = $("#pasted").value.trim();
    if (!files.length && !pasted) { $("#status").textContent = "Choose a file or paste some text first."; return; }
    if (!device.apiKey) { $("#status").textContent = "Add your API key in Settings first."; return; }
    const btn = $("#extract");
    btn.disabled = true;
    btn.innerHTML = `<span class="spinner sm"></span> Reading…`;
    $("#status").textContent = "Reading your pages. Big PDFs can take a minute or two.";
    try {
      const data = await readFiles(files);
      const found = await extractExercises({ ...ai(), files: data, pastedText: pasted, subjectName: sub.name });
      pending = { sid, list: found.map((e) => ({ ...e, keep: true })) };
      $("#status").textContent = found.length ? "" : "No exercises found on those pages.";
      renderPending();
    } catch (e) {
      $("#status").textContent = errMsg(e);
    }
    btn.disabled = false;
    btn.textContent = "Read exercises";
  };
  v.querySelectorAll("[data-del]").forEach((b) => (b.onclick = () => {
    if (!confirm("Remove this exercise?")) return;
    state.deleted.push(b.dataset.del);
    state.bank = state.bank.filter((e) => e.id !== b.dataset.del);
    save(); render();
  }));
  if ($("#gen")) $("#gen").onclick = async () => {
    $("#gen").disabled = true;
    $("#genStatus").textContent = "Claude is writing new exercises…";
    try { await ensureStock(sid, "starred", Infinity, 3); render(); }
    catch (e) { $("#genStatus").textContent = errMsg(e); $("#gen").disabled = false; }
  };
  renderPending();
}

function renderPending() {
  const box = $("#pendingBox");
  if (!box) return;
  if (!pending?.list.length || pending.sid !== openSubject) { box.innerHTML = ""; return; }
  const list = pending.list;
  const nStar = list.filter((e) => e.starred).length;
  box.innerHTML = `<div class="card highlight">
    <h3>Found ${list.length} exercise${list.length > 1 ? "s" : ""}</h3>
    <p class="muted small">${nStar} starred (go to your ★ queue) · ${list.length - nStar} reference. Untick any that were read wrong.</p>
    ${list.map((e, i) => `
      <label class="pick"><input type="checkbox" data-i="${i}" ${e.keep ? "checked" : ""}>
        <div><div class="meta"><span class="pill ${e.starred ? "lvl-hard" : "lvl-easy"}">${e.starred ? "★" : "Ref"}</span><span class="pill">${esc(e.label)}</span><span class="muted small">${esc(e.topic)}</span></div>
        <div class="statement small">${mathHTML(e.statement)}</div></div></label>`).join("")}
    <div class="row"><button class="primary" id="addPending">Add</button><button id="cancelPending">Discard</button></div></div>`;
  box.querySelectorAll("[data-i]").forEach((c) => (c.onchange = () => (list[c.dataset.i].keep = c.checked)));
  $("#addPending").onclick = () => {
    for (const e of list.filter((p) => p.keep)) {
      state.bank.push({ id: uid(), subjectId: pending.sid, label: e.label, topic: e.topic, statement: e.statement, source: "user", level: e.starred ? "starred" : "ref", usedOn: null });
    }
    pending = null;
    save(); render();
  };
  $("#cancelPending").onclick = () => { pending = null; render(); };
  typeset(box);
}

// =============== settings ===============
function renderSettings() {
  const v = view();
  const connected = device.ghToken && device.gistId;
  v.innerHTML = `
    <div class="card">
      <h2>Anthropic API key</h2>
      <p class="muted small">Get one at console.anthropic.com → API Keys, and add credit under Billing. Stored only on this device (paste it on each device).</p>
      <input type="password" id="key" placeholder="sk-ant-…" value="${esc(device.apiKey || "")}" autocomplete="off">
      <label for="model">AI model</label>
      <select id="model">${Object.entries(MODELS).map(([id, name]) => `<option value="${id}" ${device.model === id ? "selected" : ""}>${name}</option>`).join("")}</select>
      <div class="row"><button class="primary" id="saveKey">Save</button><button id="testKey">Test key</button></div>
      <p id="status" class="muted small"></p>
    </div>
    <div class="card">
      <h2>🔄 Sync phone ⇄ laptop</h2>
      ${connected
        ? `<p class="small">✅ Connected. ${device.lastSync ? `Last synced ${timeAgo(device.lastSync)}.` : ""}</p>
           ${syncMsg ? `<p class="error small">${esc(syncMsg)}</p>` : ""}
           <div class="row"><button id="syncNow">Sync now</button><button id="disconnect">Disconnect</button></div>`
        : `<p class="muted small">Your streak is saved in a private file on your GitHub account, so every device sees the same thing.
           Make a token at <b>github.com/settings/tokens</b> → <i>Generate new token (classic)</i> → tick only <b>gist</b> → No expiration. Paste the same token on each device.</p>
           <input type="password" id="ghToken" placeholder="ghp_…" autocomplete="off">
           <button class="primary" id="connect">Connect</button>`}
      <p id="syncStatus" class="muted small"></p>
    </div>
    <div class="card">
      <h2>Backup</h2>
      <p class="muted small">An extra copy you keep yourself, e.g. in Files or iCloud Drive.</p>
      <div class="row"><button id="export">Save backup</button>
      <label class="filebtn">Restore backup<input type="file" id="import" accept="application/json,.json" hidden></label></div>
    </div>
    <div class="card">
      <h2>Rules</h2>
      <ul class="small">
        <li>Each day one subject is picked (more often the ones you struggle with) and you get two exercises from it.</li>
        <li><b>★ Starred</b> (from your lists, or written by Claude at that level): solve it within 3 tries to keep your streak. A 3rd strike or a day without solving it breaks the streak.</li>
        <li><b>🔥 Extra hard</b> (written by Claude, harder than starred): optional, 3 tries. Solve it to earn a ❄️ freeze (max ${MAX_FREEZES}). Failing it costs nothing.</li>
        <li><b>Freezes</b> are used automatically on a missed or failed day, so your streak survives (that day doesn't add to it).</li>
        <li>Every exercise is solved and checked by Claude before you see it; flawed ones are thrown away.</li>
        <li>Wrong answers get a hint, never the answer. The full solution appears when you solve it or after your 3rd strike.</li>
      </ul>
    </div>
    <p class="muted small center">Math Streak</p>`;

  const readForm = () => {
    device.apiKey = $("#key").value.trim();
    device.model = $("#model").value;
    saveDevice(device);
  };
  $("#saveKey").onclick = () => { readForm(); $("#status").textContent = "Saved ✓"; };
  $("#testKey").onclick = async () => {
    readForm();
    const st = $("#status");
    if (!device.apiKey) { st.textContent = "Paste your key first."; return; }
    st.textContent = device.apiKey.startsWith("sk-ant-") ? "Testing…" : "⚠️ Anthropic keys start with sk-ant-. Testing anyway…";
    $("#testKey").disabled = true;
    try { await testKey(ai()); st.textContent = "✅ Your key works and has credit. You're all set!"; }
    catch (e) { st.textContent = "❌ " + errMsg(e); }
    $("#testKey").disabled = false;
  };
  if ($("#connect")) $("#connect").onclick = async () => {
    const token = $("#ghToken").value.trim();
    const st = $("#syncStatus");
    if (!token) { st.textContent = "Paste your GitHub token first."; return; }
    $("#connect").disabled = true;
    st.textContent = "Connecting…";
    try {
      const id = await gist.connect(token, JSON.stringify(state));
      device.ghToken = token;
      device.gistId = id;
      saveDevice(device);
      await syncNow();
      render();
    } catch (e) {
      st.textContent = "❌ " + errMsg(e);
      $("#connect").disabled = false;
    }
  };
  if ($("#syncNow")) $("#syncNow").onclick = async () => {
    $("#syncNow").disabled = true;
    $("#syncStatus").textContent = "Syncing…";
    try { await syncNow(); } catch {}
    render();
  };
  if ($("#disconnect")) $("#disconnect").onclick = () => {
    if (!confirm("Stop syncing on this device? Your data stays here and on GitHub.")) return;
    delete device.ghToken; delete device.gistId; delete device.lastSync;
    saveDevice(device);
    render();
  };
  $("#export").onclick = async () => {
    const blob = new Blob([JSON.stringify(state, null, 1)], { type: "application/json" });
    const file = new File([blob], `math-streak-backup-${today()}.json`, { type: "application/json" });
    if (navigator.canShare?.({ files: [file] })) {
      try { await navigator.share({ files: [file] }); return; } catch {}
    }
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = file.name;
    a.click();
  };
  $("#import").onchange = async (e) => {
    try {
      const data = JSON.parse(await e.target.files[0].text());
      if (!data.bank || !data.days) throw new Error("That isn't a Math Streak backup.");
      if (!confirm("Merge this backup into your data?")) return;
      state = merge(state, data);
      save(); tab = "today"; render();
    } catch (err) { alert(errMsg(err)); }
  };
}

// =============== boot ===============
document.addEventListener("click", (e) => {
  const t = e.target.closest("[data-tab],[data-go]");
  if (!t) return;
  tab = t.dataset.tab || t.dataset.go;
  if (t.dataset.tab === "list") openSubject = null;
  render();
});
// Coming back to the app: pull changes from the other device.
document.addEventListener("visibilitychange", async () => {
  if (document.hidden) return;
  const changed = await syncSoft();
  if ((changed || tab === "today") && !busy() && !document.activeElement?.matches("textarea,input")) render();
});
if ("serviceWorker" in navigator) navigator.serviceWorker.register("sw.js").catch(() => {});
render();
syncSoft().then((changed) => { if (changed && !busy()) render(); }).finally(() => setTimeout(prepareAhead, 3000));
