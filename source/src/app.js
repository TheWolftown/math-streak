import renderMathInElement from "katex/contrib/auto-render";
import { extractStarred, gradeAttempt, revealSolution, generateExercises } from "./ai.js";

// ---------------- storage ----------------
const KEY = "mathstreak.v1";
const MAX_STRIKES = 3;
const MODELS = {
  "claude-opus-5-5": "Claude Opus 5.5 (best for proofs, about $4–8/month)",
  "claude-sonnet-5-5": "Claude Sonnet 5.5 (cheaper, about $2–4/month)",
};

function load() {
  try {
    const s = JSON.parse(localStorage.getItem(KEY));
    if (s && s.bank && s.days) return s;
  } catch {}
  return { settings: { apiKey: "", model: "claude-opus-5-5" }, bank: [], days: {} };
}
let state = load();
function save() {
  localStorage.setItem(KEY, JSON.stringify(state));
}
// Ask iOS not to evict our data.
navigator.storage?.persist?.();

// ---------------- dates & streak ----------------
const pad = (n) => String(n).padStart(2, "0");
const ymd = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const today = () => ymd(new Date());
function addDays(key, n) {
  const [y, m, d] = key.split("-").map(Number);
  return ymd(new Date(y, m - 1, d + n));
}

// Consecutive solved days ending today (or yesterday if today isn't solved yet).
function currentStreak() {
  const t = today();
  const rec = state.days[t];
  if (rec?.status === "failed") return 0;
  let d = rec?.status === "solved" ? t : addDays(t, -1);
  let n = 0;
  while (state.days[d]?.status === "solved") { n++; d = addDays(d, -1); }
  return n;
}
function bestStreak() {
  const solved = Object.keys(state.days).filter((k) => state.days[k].status === "solved").sort();
  let best = 0, run = 0, prev = null;
  for (const k of solved) {
    run = prev && addDays(prev, 1) === k ? run + 1 : 1;
    best = Math.max(best, run);
    prev = k;
  }
  return best;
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
  if (e?.status === 400 && /credit/i.test(e?.message)) return "Your Anthropic account is out of credit.";
  if (!navigator.onLine) return "You're offline. Connect to the internet to use the AI.";
  return e?.message || String(e);
}

// Resize a photo to keep uploads small and fast.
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
const unused = () => state.bank.filter((e) => !e.usedOn);
const exById = (id) => state.bank.find((e) => e.id === id);

// ---------------- generation ----------------
let generating = null;
function ensureStock(min = 2, count = 7) {
  if (unused().length >= min || !state.settings.apiKey || state.bank.length === 0) return Promise.resolve();
  if (generating) return generating;
  generating = generateExercises({ ...settings(), examples: state.bank, count })
    .then((list) => {
      for (const e of list) {
        state.bank.push({ id: uid(), label: "AI", topic: e.topic, statement: e.statement, source: "ai", usedOn: null });
      }
      save();
    })
    .finally(() => { generating = null; });
  return generating;
}

// Make sure today has an exercise assigned. Returns the day record or null.
async function ensureToday() {
  const t = today();
  if (state.days[t]) return state.days[t];
  if (!unused().length) await ensureStock(1);
  const next = unused()[0];
  if (!next) return null;
  next.usedOn = t;
  state.days[t] = { exId: next.id, attempts: [], status: "pending", solution: "" };
  save();
  ensureStock().catch(() => {}); // top up quietly in the background
  return state.days[t];
}

// ---------------- views ----------------
let tab = "today";
const view = () => $("#view");

function render() {
  document.querySelectorAll("nav button").forEach((b) => b.classList.toggle("active", b.dataset.tab === tab));
  ({ today: renderToday, list: renderList, settings: renderSettings })[tab]();
  typeset(view());
}

function streakHeader() {
  const s = currentStreak();
  const rec = state.days[today()];
  let sub = "";
  if (!rec || rec.status === "pending") sub = s ? `Solve today's exercise to make it ${s + 1}` : "Solve today's exercise to start a streak";
  else if (rec.status === "solved") sub = "Done for today. Come back tomorrow!";
  else sub = "Streak lost today. A new one starts tomorrow.";
  return `
    <div class="streak ${rec?.status === "solved" ? "lit" : ""}">
      <div class="flame">🔥</div>
      <div><div class="big">${s} day${s === 1 ? "" : "s"}</div><div class="muted">${esc(sub)}</div></div>
      <div class="best">Best<br><b>${bestStreak()}</b></div>
    </div>
    ${calendar()}`;
}

function calendar() {
  const t = today();
  let cells = "";
  for (let i = 27; i >= 0; i--) {
    const d = addDays(t, -i);
    let st = state.days[d]?.status || (d < t ? "missed" : "empty");
    if (st === "pending" && d < t) st = "missed";
    const shown = state.days[d] || Object.keys(state.days).some((k) => k < d) ? st : "empty";
    cells += `<span class="cell ${shown} ${d === t ? "today" : ""}" title="${d}"></span>`;
  }
  return `<div class="cal">${cells}</div>`;
}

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
      <p>Upload photos or PDFs of your exercise lists. The app keeps only the starred (*) ones.</p>
      <button class="primary" data-go="list">Add exercises</button></div>`;
    return;
  }
  let rec = state.days[today()];
  if (!rec) {
    v.innerHTML = `${streakHeader()}<div class="card center"><div class="spinner"></div><p>Preparing today's exercise…</p></div>`;
    try {
      rec = await ensureToday();
    } catch (e) {
      v.innerHTML = `${streakHeader()}<div class="card"><p class="error">${esc(errMsg(e))}</p><button class="primary" id="retry">Try again</button></div>`;
      $("#retry").onclick = render;
      return;
    }
    if (tab !== "today") return;
    render();
    return;
  }

  const ex = exById(rec.exId);
  const strikes = rec.attempts.filter((a) => !a.correct).length;
  const attemptsHTML = rec.attempts.map((a, i) => `
    <div class="attempt ${a.correct ? "ok" : "bad"}">
      <div class="atag">${a.correct ? "✓ Correct" : `✗ Strike ${i + 1}`}</div>
      ${a.answerText ? `<div class="ans">${mathHTML(a.answerText)}</div>` : ""}
      ${a.photos ? `<div class="muted small">+ ${a.photos} photo${a.photos > 1 ? "s" : ""} of work</div>` : ""}
      <div class="fb">${mathHTML(a.feedback)}</div>
    </div>`).join("");

  let bottom = "";
  if (rec.status === "pending") {
    bottom = `
      <div class="card">
        <div class="strikes">${[0, 1, 2].map((i) => `<span class="${i < strikes ? "used" : ""}">✗</span>`).join("")}
          <span class="muted small">${MAX_STRIKES - strikes} ${MAX_STRIKES - strikes === 1 ? "try" : "tries"} left${MAX_STRIKES - strikes === 1 ? " — last chance!" : ""}</span></div>
        <label for="answer">Your answer (LaTeX like $x^2$ is fine)</label>
        <textarea id="answer" rows="6" placeholder="Type your answer or proof, or attach a photo of your work…">${esc(sessionDraft())}</textarea>
        <div id="preview" class="preview"></div>
        <div class="row">
          <label class="filebtn">📷 Add photo of work<input type="file" id="photos" accept="image/*" multiple hidden></label>
          <span id="photoCount" class="muted small"></span>
        </div>
        <button class="primary" id="submit">Submit answer</button>
        <p id="status" class="muted small"></p>
      </div>`;
  } else if (rec.status === "solved") {
    bottom = `<div class="card"><h3>Solution</h3><div class="sol">${mathHTML(rec.solution)}</div></div>`;
  } else {
    bottom = `<div class="card"><h3>Out of tries</h3>
      <p class="muted">Your streak ended today. You can still learn from it:</p>
      ${rec.solution ? `<div class="sol">${mathHTML(rec.solution)}</div>`
        : `<button id="reveal">Show the full solution</button><p id="status" class="muted small"></p>`}</div>`;
  }

  v.innerHTML = `${streakHeader()}
    <div class="card exercise">
      <div class="meta"><span class="pill">${ex.source === "ai" ? "AI-generated" : esc(ex.label || "★")}</span><span class="muted small">${esc(ex.topic)}</span></div>
      <div class="statement">${mathHTML(ex.statement)}</div>
    </div>
    ${attemptsHTML}
    ${bottom}`;

  if (rec.status === "pending") wireAnswer(rec, ex);
  if ($("#reveal")) {
    $("#reveal").onclick = async () => {
      $("#reveal").disabled = true;
      $("#status").textContent = "Writing the solution…";
      try {
        rec.solution = await revealSolution({ ...settings(), exercise: ex });
        save();
        render();
      } catch (e) {
        $("#status").textContent = errMsg(e);
        $("#reveal").disabled = false;
      }
    };
  }
}

const DRAFT = "mathstreak.draft";
const sessionDraft = () => {
  try { const d = JSON.parse(localStorage.getItem(DRAFT)); return d?.day === today() ? d.text : ""; } catch { return ""; }
};

function wireAnswer(rec, ex) {
  let photos = [];
  const ta = $("#answer");
  const prev = $("#preview");
  const updatePreview = () => {
    localStorage.setItem(DRAFT, JSON.stringify({ day: today(), text: ta.value }));
    if (/\$/.test(ta.value)) { prev.innerHTML = mathHTML(ta.value); typeset(prev); prev.style.display = "block"; }
    else prev.style.display = "none";
  };
  ta.oninput = updatePreview;
  updatePreview();
  $("#photos").onchange = async (e) => {
    try {
      photos = photos.concat(await readFiles(e.target.files)).slice(0, 4);
      $("#photoCount").textContent = `${photos.length} photo${photos.length > 1 ? "s" : ""} attached`;
    } catch (err) { $("#status").textContent = errMsg(err); }
  };
  $("#submit").onclick = async () => {
    const answerText = ta.value.trim();
    if (!answerText && !photos.length) { $("#status").textContent = "Write an answer or attach a photo first."; return; }
    const btn = $("#submit");
    btn.disabled = true;
    btn.innerHTML = `<span class="spinner sm"></span> Checking…`;
    $("#status").textContent = "Claude is checking your work. This can take up to a minute.";
    try {
      const previous = rec.attempts.filter((a) => !a.correct);
      const r = await gradeAttempt({ ...settings(), exercise: ex, answerText, images: photos, previous });
      rec.attempts.push({ answerText, photos: photos.length, correct: !!r.correct, feedback: r.feedback, at: Date.now() });
      if (r.correct) {
        rec.status = "solved";
        rec.solution = r.solution;
      } else if (rec.attempts.filter((a) => !a.correct).length >= MAX_STRIKES) {
        rec.status = "failed";
      }
      localStorage.removeItem(DRAFT);
      save();
      render();
      if (r.correct) celebrate();
    } catch (e) {
      // A network/API error never costs a strike.
      btn.disabled = false;
      btn.textContent = "Submit answer";
      $("#status").textContent = errMsg(e) + " (No strike was counted.)";
    }
  };
}

function celebrate() {
  const el = document.createElement("div");
  el.className = "confetti";
  el.textContent = `🔥 ${currentStreak()}`;
  document.body.appendChild(el);
  setTimeout(() => el.remove(), 1800);
}

// ---------------- exercise list ----------------
let pending = null; // extracted exercises waiting for confirmation

function renderList() {
  const v = view();
  const up = unused();
  const usedCount = state.bank.length - up.length;
  v.innerHTML = `
    <div class="card">
      <h2>Add exercises</h2>
      <p class="muted small">Upload photos or PDFs of your exercise lists. Only the starred (*) exercises are kept.</p>
      <label class="filebtn wide">📄 Choose photos / PDFs<input type="file" id="files" accept="image/*,application/pdf" multiple hidden></label>
      <div id="fileCount" class="muted small"></div>
      <details><summary class="small">…or paste text instead</summary>
        <textarea id="pasted" rows="5" placeholder="Paste a list; starred exercises are kept"></textarea></details>
      <button class="primary" id="extract">Find starred exercises</button>
      <p id="status" class="muted small"></p>
    </div>
    <div id="pendingBox"></div>
    <div class="card">
      <h2>Up next <span class="muted small">(${up.length} waiting · ${usedCount} done)</span></h2>
      ${up.length ? "" : `<p class="muted small">Nothing queued. When the list runs out, new hard exercises are generated automatically.</p>`}
      <ol class="queue">${up.map((e) => `
        <li><div class="meta"><span class="pill">${e.source === "ai" ? "AI" : esc(e.label || "★")}</span><span class="muted small">${esc(e.topic)}</span>
          <button class="link" data-del="${e.id}">Remove</button></div>
          <div class="statement small">${mathHTML(e.statement)}</div></li>`).join("")}</ol>
      ${state.bank.length ? `<button id="genNow">Generate 5 more now</button>` : ""}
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
    $("#status").textContent = "Reading your pages. Big PDFs can take a minute.";
    try {
      const data = await readFiles(files);
      const found = await extractStarred({ ...settings(), files: data, pastedText: pasted });
      pending = found.map((e) => ({ ...e, keep: true }));
      $("#status").textContent = found.length ? "" : "No starred exercises found. Are they marked with * or ★?";
      renderPending();
    } catch (e) {
      $("#status").textContent = errMsg(e);
    }
    btn.disabled = false;
    btn.textContent = "Find starred exercises";
  };
  v.querySelectorAll("[data-del]").forEach((b) => (b.onclick = () => {
    if (!confirm("Remove this exercise?")) return;
    state.bank = state.bank.filter((e) => e.id !== b.dataset.del);
    save(); render();
  }));
  if ($("#genNow")) $("#genNow").onclick = async () => {
    $("#genNow").disabled = true;
    $("#genStatus").textContent = "Writing new exercises…";
    try { await ensureStock(Infinity, 5); render(); }
    catch (e) { $("#genStatus").textContent = errMsg(e); $("#genNow").disabled = false; }
  };
  renderPending();
}

function renderPending() {
  const box = $("#pendingBox");
  if (!box) return;
  if (!pending?.length) { box.innerHTML = ""; return; }
  box.innerHTML = `<div class="card highlight">
    <h2>Found ${pending.length} starred exercise${pending.length > 1 ? "s" : ""}</h2>
    <p class="muted small">Check the transcription, untick any you don't want, then add them.</p>
    ${pending.map((e, i) => `
      <label class="pick"><input type="checkbox" data-i="${i}" ${e.keep ? "checked" : ""}>
        <div><div class="meta"><span class="pill">${esc(e.label)}</span><span class="muted small">${esc(e.topic)}</span></div>
        <div class="statement small">${mathHTML(e.statement)}</div></div></label>`).join("")}
    <div class="row"><button class="primary" id="addPending">Add to my list</button><button id="cancelPending">Discard</button></div></div>`;
  box.querySelectorAll("[data-i]").forEach((c) => (c.onchange = () => (pending[c.dataset.i].keep = c.checked)));
  $("#addPending").onclick = () => {
    for (const e of pending.filter((p) => p.keep)) {
      state.bank.push({ id: uid(), label: e.label, topic: e.topic, statement: e.statement, source: "user", usedOn: null });
    }
    // Put your own exercises ahead of AI-generated ones still waiting.
    const waiting = unused();
    const ordered = [...waiting.filter((e) => e.source === "user"), ...waiting.filter((e) => e.source === "ai")];
    state.bank = [...state.bank.filter((e) => e.usedOn), ...ordered];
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
      <p class="muted small">Get one at console.anthropic.com → API Keys, and add a few dollars of credit. The key is stored only on this phone.</p>
      <input type="password" id="key" placeholder="sk-ant-…" value="${esc(state.settings.apiKey)}" autocomplete="off">
      <label for="model">AI model</label>
      <select id="model">${Object.entries(MODELS).map(([id, name]) => `<option value="${id}" ${state.settings.model === id ? "selected" : ""}>${name}</option>`).join("")}</select>
      <button class="primary" id="saveKey">Save</button>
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
        <li>You get one starred exercise per day, in list order. AI-generated ones of similar difficulty follow when they run out.</li>
        <li>You have 3 tries. Each wrong answer is a strike and gives you a hint, never the answer.</li>
        <li>A 3rd strike, or a day with no correct answer, resets your streak to 0.</li>
        <li>The full solution is shown once you get it right.</li>
      </ul>
    </div>
    <p class="muted small center">Math Streak · data stored locally</p>`;
  $("#saveKey").onclick = () => {
    state.settings.apiKey = $("#key").value.trim();
    state.settings.model = $("#model").value;
    save();
    $("#status").textContent = "Saved ✓";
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
      state = { ...data, settings: { ...data.settings, apiKey: state.settings.apiKey } };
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
// Re-render when the app comes back to the foreground (e.g. the day changed).
let shownDay = today();
document.addEventListener("visibilitychange", () => {
  if (!document.hidden && today() !== shownDay && !document.querySelector("button:disabled")) {
    shownDay = today();
    render();
  }
});
if ("serviceWorker" in navigator) navigator.serviceWorker.register("sw.js").catch(() => {});
render();
