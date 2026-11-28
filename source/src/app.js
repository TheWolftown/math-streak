import renderMathInElement from "katex/contrib/auto-render";
import { extractExercises, gradeAttempt, revealSolution, generateExercises, testKey } from "./ai.js";

// ---------------- storage ----------------
const KEY = "mathstreak.v1";
const MAX_STRIKES = 3;
const MAX_FREEZES = 2;
const MODELS = {
  "claude-opus-5-5": "Claude Opus 5.5 (best for proofs, about $6–12/month)",
  "claude-sonnet-5-5": "Claude Sonnet 5.5 (cheaper, about $3–6/month)",
};

// Data shape (version 2):
//  bank: [{ id, label, topic, statement, source: "user"|"ai", level: "medium"|"hard", usedOn }]
//  days: { "YYYY-MM-DD": { status: "pending"|"solved"|"failed"|"frozen", med: { exId, attempts, status, solution } } }
//  hard: { exId, attempts, status, solution, finishedOn } | null   (bonus exercise, carries over until finished)
//  freezes: number, checkedThrough: "YYYY-MM-DD"
function migrate(s) {
  if (s.version === 2) return s;
  for (const e of s.bank) e.level ??= "hard"; // v1 only kept starred exercises
  for (const [d, r] of Object.entries(s.days)) {
    if (!("med" in r)) {
      s.days[d] = { status: r.status, med: { exId: r.exId, attempts: r.attempts || [], status: r.status, solution: r.solution || "" } };
    }
  }
  s.hard ??= null;
  s.freezes ??= 0;
  s.version = 2;
  return s;
}
function load() {
  try {
    const s = JSON.parse(localStorage.getItem(KEY));
    if (s && s.bank && s.days) return migrate(s);
  } catch {}
  return { version: 2, settings: { apiKey: "", model: "claude-opus-5-5" }, bank: [], days: {}, hard: null, freezes: 0 };
}
let state = load();
function save() {
  localStorage.setItem(KEY, JSON.stringify(state));
}
navigator.storage?.persist?.();

// ---------------- dates, streak & freezes ----------------
const pad = (n) => String(n).padStart(2, "0");
const ymd = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const today = () => ymd(new Date());
function addDays(key, n) {
  const [y, m, d] = key.split("-").map(Number);
  return ymd(new Date(y, m - 1, d + n));
}
const KEEPS = (st) => st === "solved" || st === "frozen";

// Solved days in the unbroken run ending at day d (frozen days bridge but don't count).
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

// Spend freezes on missed/failed days that would otherwise break a running streak.
function applyFreezes() {
  const keys = Object.keys(state.days).sort();
  if (!keys.length) return;
  const t = today();
  const y = addDays(t, -1);
  const tryFreeze = (d) => {
    if (state.freezes > 0 && streakEndingAt(addDays(d, -1)) > 0) {
      state.freezes--;
      state.days[d] = { ...(state.days[d] || { med: null }), status: "frozen", usedFreeze: true };
      return true;
    }
    return false;
  };
  // Past days are settled once and never revisited.
  for (let d = state.checkedThrough ? addDays(state.checkedThrough, 1) : keys[0]; d <= y; d = addDays(d, 1)) {
    if (!KEEPS(state.days[d]?.status) && !tryFreeze(d) && state.days[d]?.status === "pending") {
      state.days[d].status = "failed";
    }
  }
  if (!state.checkedThrough || state.checkedThrough < y) state.checkedThrough = y;
  // Today: only a failed daily exercise can use a freeze (and it can still be saved later today).
  if (state.days[t]?.status === "failed") tryFreeze(t);
  save();
}

// ---------------- helpers ----------------
const $ = (sel, el = document) => el.querySelector(sel);
const uid = () => Math.random().toString(36).slice(2, 10) + Date.now().toString(36);
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

function mathHTML(text) {
  return esc(text)
    .replace(/\*\*(.+?)\*\*/g, "<strong>$1</strong>")
    .replace(/\n/g, "<br>");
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
  if (e?.status === 401) return "Your API key was rejected. Check it in Settings.";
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
    if (f.type === "application/pdf" || f.name.toLowerCase().endsWith(".pdf")) {
      out.push({ kind: "pdf", data: await fileToBase64(f) });
    } else {
      out.push(await imageToBase64(f));
    }
  }
  return out;
}

const settings = () => ({ apiKey: state.settings.apiKey, model: state.settings.model });
const unused = (level) => state.bank.filter((e) => !e.usedOn && (!level || e.level === level));
const exById = (id) => state.bank.find((e) => e.id === id);

// ---------------- generation ----------------
const generating = {};
function ensureStock(level, min = 2, count = 5) {
  if (unused(level).length >= min || !state.settings.apiKey || state.bank.length === 0) return Promise.resolve();
  if (generating[level]) return generating[level];
  const sameLevel = state.bank.filter((e) => e.level === level);
  const examples = sameLevel.length >= 3 ? sameLevel : state.bank;
  generating[level] = generateExercises({ ...settings(), examples, count, level })
    .then((list) => {
      for (const e of list) {
        state.bank.push({ id: uid(), label: "AI", topic: e.topic, statement: e.statement, source: "ai", level, usedOn: null });
      }
      save();
    })
    .finally(() => { generating[level] = null; });
  return generating[level];
}

// Today's daily (medium) exercise.
async function ensureMedium() {
  const t = today();
  if (state.days[t]) return;
  if (!unused("medium").length) await ensureStock("medium", 1);
  const ex = unused("medium")[0];
  if (!ex) throw new Error("Couldn't find or create an exercise for today.");
  ex.usedOn = t;
  state.days[t] = { status: "pending", med: { exId: ex.id, attempts: [], status: "pending", solution: "" } };
  save();
  ensureStock("medium").catch(() => {});
}
// The bonus (hard) exercise stays until you finish it (solve it or use 3 strikes).
const needsNewHard = () => !state.hard || (state.hard.status !== "pending" && state.hard.finishedOn !== today());
async function ensureHard() {
  if (!needsNewHard()) return;
  if (!unused("hard").length) await ensureStock("hard", 1);
  const ex = unused("hard")[0];
  if (!ex) throw new Error("Couldn't find or create a bonus exercise.");
  ex.usedOn = today();
  state.hard = { exId: ex.id, attempts: [], status: "pending", solution: "", finishedOn: null };
  save();
  ensureStock("hard").catch(() => {});
}

// ---------------- views ----------------
let tab = "today";
const view = () => $("#view");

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
  else sub = s ? `Solve today's exercise to make it ${s + 1}` : "Solve today's exercise to start a streak";
  if (state.days[addDays(t, -1)]?.usedFreeze && rec?.status !== "frozen") sub += " ❄️ A freeze covered yesterday.";
  return `
    <div class="streak ${KEEPS(rec?.status) ? "lit" : ""}">
      <div class="flame">🔥</div>
      <div><div class="big">${s} day${s === 1 ? "" : "s"}</div><div class="muted">${esc(sub)}</div></div>
      <div class="best">❄️<br><b>${state.freezes}</b></div>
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

let hardTriedOn = null;
async function renderToday() {
  const v = view();
  if (!state.settings.apiKey) {
    v.innerHTML = `${streakHeader()}<div class="card"><h2>Welcome!</h2>
      <p>First, add your Anthropic API key in <b>Settings</b>. It lets the app read your exercise photos and grade your answers.</p>
      <button class="primary" data-go="settings">Open Settings</button></div>`;
    return;
  }
  if (!state.bank.length && !state.days[today()]) {
    v.innerHTML = `${streakHeader()}<div class="card"><h2>No exercises yet</h2>
      <p>Upload photos or PDFs of your exercise lists. Medium exercises become your daily ones; starred (*) ones become bonus exercises.</p>
      <button class="primary" data-go="list">Add exercises</button></div>`;
    return;
  }
  if (!state.days[today()]) {
    v.innerHTML = `${streakHeader()}<div class="card center"><div class="spinner"></div><p>Preparing today's exercises…</p></div>`;
    try {
      await ensureMedium();
    } catch (e) {
      v.innerHTML = `${streakHeader()}<div class="card"><p class="error">${esc(errMsg(e))}</p><button class="primary" id="retry">Try again</button></div>`;
      $("#retry").onclick = render;
      return;
    }
    if (tab === "today") render();
    return;
  }

  let hardBox;
  if (needsNewHard()) {
    if (hardTriedOn !== today()) {
      hardTriedOn = today();
      hardBox = `<div class="card center"><div class="spinner"></div><p class="muted small">Picking a bonus ★ exercise…</p></div>`;
      ensureHard().catch((e) => (hardTriedOn = "error:" + errMsg(e))).finally(() => { if (tab === "today" && !busy()) render(); });
    } else {
      const msg = hardTriedOn?.startsWith("error:") ? hardTriedOn.slice(6) : "No bonus exercise available yet.";
      hardBox = `<div class="card"><p class="muted small">${esc(msg)}</p><button id="retryHard">Try again</button></div>`;
    }
  } else {
    hardBox = slotHTML("hard");
  }

  v.innerHTML = `${streakHeader()}
    <h2 class="section">📘 Daily exercise <span class="muted small">keeps your streak</span></h2>
    ${slotHTML("med")}
    <h2 class="section">★ Bonus <span class="muted small">solve it to earn a ❄️ freeze</span></h2>
    ${hardBox}`;
  wireSlot("med");
  if (!needsNewHard()) wireSlot("hard");
  if ($("#retryHard")) $("#retryHard").onclick = () => { hardTriedOn = null; render(); };
}

const slotRec = (kind) => (kind === "med" ? state.days[today()].med : state.hard);
const busy = () => !!document.querySelector("#view button:disabled");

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
    const carried = kind === "hard" && rec.attempts.length && rec.attempts[rec.attempts.length - 1].day !== today();
    bottom = `
      <div class="card">
        ${carried ? `<p class="muted small">Carried over from an earlier day. Your strikes are kept.</p>` : ""}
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
    const earned = kind === "hard" ? `<p class="freeze-note">${rec.gotFreeze ? "❄️ +1 freeze earned!" : `You already hold the maximum of ${MAX_FREEZES} freezes.`}</p>` : "";
    bottom = `<div class="card">${earned}<h3>Solution</h3><div class="sol">${mathHTML(rec.solution)}</div>
      ${kind === "hard" ? `<p class="muted small">A new bonus exercise comes tomorrow.</p>` : ""}</div>`;
  } else {
    bottom = `<div class="card"><h3>Out of tries</h3>
      <p class="muted">${kind === "med" ? "You can still learn from it:" : "No penalty, it was a bonus. A new one comes tomorrow."}</p>
      ${rec.solution ? `<div class="sol">${mathHTML(rec.solution)}</div>`
        : `<button class="reveal">Show the full solution</button><p class="status muted small"></p>`}</div>`;
  }

  return `<div id="slot-${kind}">
    <div class="card exercise ${kind === "hard" ? "hardcard" : ""}">
      <div class="meta"><span class="pill">${ex.source === "ai" ? "AI-generated" : esc(ex.label || "★")}</span><span class="muted small">${esc(ex.topic)}</span></div>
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
      rec.solution = await revealSolution({ ...settings(), exercise: ex });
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
      const previous = rec.attempts.filter((a) => !a.correct);
      const r = await gradeAttempt({ ...settings(), exercise: ex, answerText, images: photos, previous });
      const t = today();
      rec.attempts.push({ answerText, photos: photos.length, correct: !!r.correct, feedback: r.feedback, at: Date.now(), day: t });
      const day = state.days[t];
      if (r.correct) {
        rec.status = "solved";
        rec.solution = r.solution;
        if (kind === "med") {
          if (day && day.status !== "frozen") day.status = "solved";
        } else {
          rec.finishedOn = t;
          rec.gotFreeze = state.freezes < MAX_FREEZES;
          if (rec.gotFreeze) state.freezes++;
        }
      } else if (rec.attempts.filter((a) => !a.correct).length >= MAX_STRIKES) {
        rec.status = "failed";
        if (kind === "med") { if (day) day.status = "failed"; }
        else rec.finishedOn = t;
      }
      localStorage.removeItem(DRAFT + kind);
      save();
      render();
      if (r.correct) celebrate(kind === "hard" && rec.gotFreeze ? "❄️ +1" : `🔥 ${currentStreak()}`);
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

// ---------------- exercise list ----------------
let pending = null;
const LEVEL_NAME = { easy: "Easy", medium: "Medium", hard: "★ Hard" };

function queueHTML(level) {
  const up = unused(level);
  return `<ol class="queue">${up.map((e) => `
    <li><div class="meta"><span class="pill">${e.source === "ai" ? "AI" : esc(e.label || "★")}</span><span class="muted small">${esc(e.topic)}</span>
      <button class="link" data-del="${e.id}">Remove</button></div>
      <div class="statement small">${mathHTML(e.statement)}</div></li>`).join("")}</ol>
    ${up.length ? "" : `<p class="muted small">Nothing queued. New ones are generated automatically when needed.</p>`}`;
}

function renderList() {
  const v = view();
  const has = state.bank.length > 0;
  v.innerHTML = `
    <div class="card">
      <h2>Add exercises</h2>
      <p class="muted small">Upload photos or PDFs of your exercise lists. Medium exercises become your daily ones; starred (*) ones become bonus exercises. Easy ones are skipped.</p>
      <label class="filebtn wide">📄 Choose photos / PDFs<input type="file" id="files" accept="image/*,application/pdf" multiple hidden></label>
      <div id="fileCount" class="muted small"></div>
      <details><summary class="small">…or paste text instead</summary>
        <textarea id="pasted" rows="5" placeholder="Paste an exercise list"></textarea></details>
      <button class="primary" id="extract">Find exercises</button>
      <p id="status" class="muted small"></p>
    </div>
    <div id="pendingBox"></div>
    <div class="card">
      <h2>📘 Daily queue <span class="muted small">(${unused("medium").length} waiting)</span></h2>
      ${queueHTML("medium")}
      ${has ? `<button data-gen="medium">Generate 5 more</button>` : ""}
    </div>
    <div class="card">
      <h2>★ Bonus queue <span class="muted small">(${unused("hard").length} waiting)</span></h2>
      ${queueHTML("hard")}
      ${has ? `<button data-gen="hard">Generate 5 more</button>` : ""}
      <p id="genStatus" class="muted small"></p>
    </div>`;

  let files = [];
  $("#files").onchange = (e) => {
    files = [...e.target.files];
    $("#fileCount").textContent = files.length ? `${files.length} file${files.length > 1 ? "s" : ""} selected` : "";
  };
  $("#extract").onclick = async () => {
    const pasted = $("#pasted").value.trim();
    if (!files.length && !pasted) { $("#status").textContent = "Choose a file or paste some text first."; return; }
    if (!state.settings.apiKey) { $("#status").textContent = "Add your API key in Settings first."; return; }
    const btn = $("#extract");
    btn.disabled = true;
    btn.innerHTML = `<span class="spinner sm"></span> Reading…`;
    $("#status").textContent = "Reading your pages. Big PDFs can take a minute or two.";
    try {
      const data = await readFiles(files);
      const found = await extractExercises({ ...settings(), files: data, pastedText: pasted });
      pending = found.map((e) => ({ ...e, keep: e.level !== "easy" }));
      $("#status").textContent = found.length ? "" : "No exercises found on those pages.";
      renderPending();
    } catch (e) {
      $("#status").textContent = errMsg(e);
    }
    btn.disabled = false;
    btn.textContent = "Find exercises";
  };
  v.querySelectorAll("[data-del]").forEach((b) => (b.onclick = () => {
    if (!confirm("Remove this exercise?")) return;
    state.bank = state.bank.filter((e) => e.id !== b.dataset.del);
    save(); render();
  }));
  v.querySelectorAll("[data-gen]").forEach((b) => (b.onclick = async () => {
    v.querySelectorAll("[data-gen]").forEach((x) => (x.disabled = true));
    $("#genStatus").textContent = "Writing new exercises…";
    try { await ensureStock(b.dataset.gen, Infinity, 5); render(); }
    catch (e) { $("#genStatus").textContent = errMsg(e); v.querySelectorAll("[data-gen]").forEach((x) => (x.disabled = false)); }
  }));
  renderPending();
}

function renderPending() {
  const box = $("#pendingBox");
  if (!box) return;
  if (!pending?.length) { box.innerHTML = ""; return; }
  const n = (l) => pending.filter((e) => e.level === l).length;
  box.innerHTML = `<div class="card highlight">
    <h2>Found ${pending.length} exercise${pending.length > 1 ? "s" : ""}</h2>
    <p class="muted small">${n("medium")} medium · ${n("hard")} starred · ${n("easy")} easy (unticked). Check them, then add. Ticked easy ones count as daily exercises.</p>
    ${pending.map((e, i) => `
      <label class="pick"><input type="checkbox" data-i="${i}" ${e.keep ? "checked" : ""}>
        <div><div class="meta"><span class="pill lvl-${e.level}">${LEVEL_NAME[e.level] || e.level}</span><span class="pill">${esc(e.label)}</span><span class="muted small">${esc(e.topic)}</span></div>
        <div class="statement small">${mathHTML(e.statement)}</div></div></label>`).join("")}
    <div class="row"><button class="primary" id="addPending">Add to my lists</button><button id="cancelPending">Discard</button></div></div>`;
  box.querySelectorAll("[data-i]").forEach((c) => (c.onchange = () => (pending[c.dataset.i].keep = c.checked)));
  $("#addPending").onclick = () => {
    for (const e of pending.filter((p) => p.keep)) {
      state.bank.push({ id: uid(), label: e.label, topic: e.topic, statement: e.statement, source: "user", level: e.level === "hard" ? "hard" : "medium", usedOn: null });
    }
    // Your own exercises go ahead of AI-generated ones still waiting.
    const waiting = unused();
    state.bank = [...state.bank.filter((e) => e.usedOn), ...waiting.filter((e) => e.source === "user"), ...waiting.filter((e) => e.source === "ai")];
    pending = null;
    save(); render();
  };
  $("#cancelPending").onclick = () => { pending = null; render(); };
  typeset(box);
}

// ---------------- settings ----------------
function renderSettings() {
  const v = view();
  v.innerHTML = `
    <div class="card">
      <h2>Anthropic API key</h2>
      <p class="muted small">Get one at console.anthropic.com → API Keys, and add a few dollars of credit under Billing. The key is stored only on this phone.</p>
      <input type="password" id="key" placeholder="sk-ant-…" value="${esc(state.settings.apiKey)}" autocomplete="off">
      <label for="model">AI model</label>
      <select id="model">${Object.entries(MODELS).map(([id, name]) => `<option value="${id}" ${state.settings.model === id ? "selected" : ""}>${name}</option>`).join("")}</select>
      <div class="row"><button class="primary" id="saveKey">Save</button><button id="testKey">Test key</button></div>
      <p id="status" class="muted small"></p>
    </div>
    <div class="card">
      <h2>Backup</h2>
      <p class="muted small">Your streak and exercises live on this phone only. Save a backup now and then (e.g. to Files or iCloud Drive).</p>
      <div class="row"><button id="export">Save backup</button>
      <label class="filebtn">Restore backup<input type="file" id="import" accept="application/json,.json" hidden></label></div>
    </div>
    <div class="card">
      <h2>Rules</h2>
      <ul class="small">
        <li><b>Daily exercise</b> (medium, from your lists): solve it within 3 tries to keep your streak. A 3rd strike or a day without solving it breaks the streak.</li>
        <li><b>Bonus ★</b> (a starred one from your lists): optional, 3 tries. Solve it to earn a ❄️ freeze (you can hold up to ${MAX_FREEZES}). Failing it costs nothing; an unfinished one carries over to the next day.</li>
        <li><b>Freezes</b> are used automatically: a missed or failed day uses one and your streak survives (that day doesn't add to it).</li>
        <li>Wrong answers get a hint, never the answer. The full solution appears once you solve it.</li>
        <li>When your lists run out, Claude writes new exercises at the same level.</li>
      </ul>
    </div>
    <p class="muted small center">Math Streak · data stored locally</p>`;
  const readForm = () => {
    state.settings.apiKey = $("#key").value.trim();
    state.settings.model = $("#model").value;
    save();
  };
  $("#saveKey").onclick = () => { readForm(); $("#status").textContent = "Saved ✓"; };
  $("#testKey").onclick = async () => {
    readForm();
    const st = $("#status");
    if (!state.settings.apiKey) { st.textContent = "Paste your key first."; return; }
    if (!state.settings.apiKey.startsWith("sk-ant-")) { st.textContent = "⚠️ That doesn't look like an Anthropic key (they start with sk-ant-). Testing anyway…"; }
    else st.textContent = "Testing…";
    const btn = $("#testKey");
    btn.disabled = true;
    try {
      await testKey(settings());
      st.textContent = "✅ Your key works and has credit. You're all set!";
    } catch (e) {
      st.textContent = "❌ " + errMsg(e);
    }
    btn.disabled = false;
  };
  $("#export").onclick = async () => {
    const blob = new Blob([JSON.stringify({ ...state, settings: { ...state.settings, apiKey: "" } }, null, 1)], { type: "application/json" });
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
      if (!confirm("Replace everything on this phone with this backup?")) return;
      state = migrate({ ...data, settings: { ...data.settings, apiKey: state.settings.apiKey } });
      save(); tab = "today"; render();
    } catch (err) { alert(errMsg(err)); }
  };
}

// ---------------- boot ----------------
document.addEventListener("click", (e) => {
  const t = e.target.closest("[data-tab],[data-go]");
  if (!t) return;
  tab = t.dataset.tab || t.dataset.go;
  render();
});
let shownDay = today();
document.addEventListener("visibilitychange", () => {
  if (!document.hidden && today() !== shownDay && !busy()) {
    shownDay = today();
    render();
  }
});
if ("serviceWorker" in navigator) navigator.serviceWorker.register("sw.js").catch(() => {});
render();
