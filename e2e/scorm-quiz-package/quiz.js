// ---------------------------------------------------------------------------
// Quiz content, built from the Qualtrics export
// ---------------------------------------------------------------------------
const CFG = window.QUIZ_CONFIG;

// ---------------------------------------------------------------------------
// SCORM 1.2 connection (the Hub provides window.API in the parent frame)
// ---------------------------------------------------------------------------
// The Hub's player sets window.API up as its page starts. On a reopen the
// quiz can load first, so the connection is looked up again on every call
// and boot() below waits briefly for it before reading saved progress.
function findApi() {
  for (let w = window, i = 0; w && i < 10; i++) {
    try { if (w.API) return w.API; } catch { /* a frame from another site: keep looking */ }
    if (w.parent === w) break;
    w = w.parent;
  }
  try { return (window.opener && window.opener.API) || null; } catch { return null; }
}
const scorm = (() => {
  let api = null;
  const call = (fn, ...a) => {
    if (!api) api = findApi();
    try { return api ? api[fn](...a) : ""; } catch { return ""; }
  };
  return {
    connected: () => { if (!api) api = findApi(); return !!api; },
    init: () => call("LMSInitialize", ""),
    get: (k) => call("LMSGetValue", k),
    set: (k, v) => call("LMSSetValue", k, String(v)),
    commit: () => call("LMSCommit", ""),
    finish: () => call("LMSFinish", ""),
  };
})();

// ---------------------------------------------------------------------------
// Saved state (history answers and attempts live in suspend_data)
// ---------------------------------------------------------------------------
let state = null;
function loadState() {
  scorm.init();
  let saved = {};
  try { saved = JSON.parse(scorm.get("cmi.suspend_data") || "{}") || {}; } catch { saved = {}; }
  state = {
    step: window.QUIZ_START_STEP || 0,
    history: saved.history || {},
    attempts: saved.attempts || 0,
    lastScore: saved.lastScore ?? null,
    passed: ["passed", "completed"].includes(scorm.get("cmi.core.lesson_status") || "") || !!saved.passed,
    answers: {},
    wrong: [],
  };
  const status = scorm.get("cmi.core.lesson_status");
  if (!state.passed && (!status || status === "not attempted")) scorm.set("cmi.core.lesson_status", "incomplete");
}

function save() {
  scorm.set("cmi.suspend_data", JSON.stringify({ history: state.history, attempts: state.attempts, lastScore: state.lastScore, passed: state.passed }));
  scorm.commit();
}

// ---------------------------------------------------------------------------
// Rendering
// ---------------------------------------------------------------------------
const STEPS = ["Overview", "Your CLIA history", "Review exercise", "Competency test", "Result"];
const view = document.getElementById("view");
document.getElementById("title").textContent = CFG.title;

function esc(s) { return String(s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c])); }

function renderSteps() {
  document.getElementById("steps").innerHTML = STEPS.map((s, i) =>
    `<li class="${i === state.step ? "on" : i < state.step ? "done" : ""}">${i + 1}. ${esc(s)}</li>`).join("");
}

function go(step) { state.step = step; render(); window.scrollTo(0, 0); }

function render() {
  renderSteps();
  [renderIntro, renderHistory, renderReview, renderTest, renderResult][state.step]();
}

// Overview: the opening text. Lines starting with "- " are list items, and the
// sign-off lines after the last paragraph of content are shown smaller.
function renderIntro() {
  const lines = CFG.intro.filter((l) => !/^HAVEN Free Clinic - Competency Testing$/i.test(l));
  let html = "", list = [];
  const flush = () => { if (list.length) { html += `<ul class="plain">${list.map((b) => `<li>${esc(b)}</li>`).join("")}</ul>`; list = []; } };
  for (const l of lines) {
    if (l.startsWith("- ")) { list.push(l.slice(2)); continue; }
    flush();
    const quiet = /^(Last Updated|Sincerely|HAVEN Free Clinic Leadership|Thank you)/.test(l);
    html += `<p class="${quiet ? "muted" : ""}">${esc(l)}</p>`;
  }
  flush();
  const done = state.passed
    ? `<div class="banner ok">You have already passed this test${state.lastScore != null ? ` (${state.lastScore}%)` : ""}. You can take it again any time.</div>` : "";
  view.innerHTML = `<section class="card">${done}${html}
    <div class="actions"><button class="primary" id="next">Start</button></div></section>`;
  document.getElementById("next").onclick = () => go(1);
}

// History: unscored questions, required, kept for the department
function renderHistory() {
  const html = CFG.history.map((q) => {
    const cur = state.history[q.id] || {};
    const opts = q.choices.map((c) => {
      const checked = cur.choice === c.id ? "checked" : "";
      const box = c.textEntry ? `<input type="text" data-q="${q.id}" data-c="${c.id}" value="${cur.choice === c.id ? esc(cur.text || "") : ""}" placeholder="Please specify">` : "";
      return `<label class="opt"><input type="radio" name="${q.id}" value="${c.id}" ${checked}><span>${esc(c.label)}${box}</span></label>`;
    }).join("");
    return `<fieldset class="q"><legend>${esc(q.prompt).replace(/\n/g, "<br>")}</legend>${opts}</fieldset>`;
  }).join("");
  view.innerHTML = `<section class="card"><h2>Your CLIA history</h2><p class="muted">Not scored. Your directors use these to know who needs the in-person training.</p>${html}
    <p class="err hidden" id="err">Please answer every question.</p>
    <div class="actions"><button id="back">Back</button><button class="primary" id="next">Continue</button></div></section>`;
  document.getElementById("back").onclick = () => go(0);
  document.getElementById("next").onclick = () => {
    const out = {};
    for (const q of CFG.history) {
      const picked = view.querySelector(`input[name="${q.id}"]:checked`);
      if (!picked) { document.getElementById("err").classList.remove("hidden"); return; }
      const box = view.querySelector(`input[type=text][data-q="${q.id}"][data-c="${picked.value}"]`);
      out[q.id] = { choice: picked.value, text: box ? box.value.trim() : undefined };
    }
    state.history = out;
    save();
    go(2);
  };
}

// Review: put the steps in order, then check against the answer (not scored)
const orders = {};
function renderReview() {
  for (const r of CFG.review) if (!orders[r.id]) orders[r.id] = r.steps.map((s) => s.id);
  const html = CFG.review.map((r) => {
    const label = (id) => r.steps.find((s) => s.id === id).label;
    const items = orders[r.id].map((id, i) =>
      `<li data-id="${id}"><span>${esc(label(id))}</span><button data-r="${r.id}" data-i="${i}" data-d="-1" ${i === 0 ? "disabled" : ""} aria-label="Move up">↑</button><button data-r="${r.id}" data-i="${i}" data-d="1" ${i === orders[r.id].length - 1 ? "disabled" : ""} aria-label="Move down">↓</button></li>`).join("");
    const prompt = r.prompt.replace(/^\*?\s*Not the Test[^*]*\*\s*/i, "");
    return `<div class="q" data-review="${r.id}"><p><strong>${esc(prompt)}</strong></p><ol class="order" id="o-${r.id}">${items}</ol>
      <div class="hidden" id="k-${r.id}"><p class="tag">Correct order</p><ol class="key">${r.answer.map((id) => `<li>${esc(label(id))}</li>`).join("")}</ol></div></div>`;
  }).join("");
  view.innerHTML = `<section class="card"><h2>Review exercise</h2><p class="muted">Not part of your score. Use the arrows to put the steps in order, then check your answer.</p>${html}
    <div class="actions"><button id="back">Back</button><button id="check">Check my order</button><button class="primary" id="next">Go to the test</button></div></section>`;
  view.querySelectorAll("ol.order button").forEach((b) => b.onclick = () => {
    const list = orders[b.dataset.r], i = +b.dataset.i, j = i + +b.dataset.d;
    [list[i], list[j]] = [list[j], list[i]];
    renderReview();
  });
  document.getElementById("back").onclick = () => go(1);
  document.getElementById("check").onclick = () => {
    for (const r of CFG.review) {
      document.querySelectorAll(`#o-${r.id} li`).forEach((li, i) => li.classList.add(r.answer[i] === li.dataset.id ? "right" : "off"));
      document.getElementById(`k-${r.id}`).classList.remove("hidden");
    }
  };
  document.getElementById("next").onclick = () => go(3);
}

// Test: scored, 100% to pass, retake as often as needed
function renderTest() {
  const intro = CFG.scoredIntro.split("\n").filter(Boolean);
  const head = `<p><strong>${esc(intro[0] || "")}</strong></p><ul class="plain">${intro.slice(1).map((l) => `<li>${esc(l)}</li>`).join("")}</ul>`;
  const html = CFG.questions.map((q, n) => {
    const cur = state.answers[q.id] || [];
    const type = q.multi ? "checkbox" : "radio";
    const img = q.image && q.image.file ? `<p class="tag">${esc(q.image.label)}</p><img src="${(window.QUIZ_IMAGES && window.QUIZ_IMAGES[q.image.file]) || "img/" + q.image.file}" alt="${esc(q.image.label)} test cassette">` : "";
    // the editor's preview can mark the right answers for reviewers
    const key = (c) => (window.QUIZ_SHOW_KEY && q.answer.includes(c.id) ? ' <span class="tag key">Correct answer</span>' : "");
    const opts = q.choices.map((c) => `<label class="opt"><input type="${type}" name="${q.id}" value="${c.id}" ${cur.includes(c.id) ? "checked" : ""}><span>${esc(c.label)}${key(c)}</span></label>`).join("");
    const wrong = state.wrong.includes(q.id) ? "wrong" : "";
    return `<fieldset class="q ${wrong}" id="f-${q.id}">${img}<legend><span class="num">${n + 1}.</span>${esc(q.prompt)}${q.multi ? ' <span class="tag">(select all that apply)</span>' : ""}</legend>${opts}</fieldset>`;
  }).join("");
  view.innerHTML = `<section class="card"><h2>Competency test</h2>${head}${html}
    <p class="err hidden" id="err">Please answer every question before submitting.</p>
    <div class="actions"><button id="back">Back</button><button class="primary" id="submit">Submit test</button></div></section>`;
  document.getElementById("back").onclick = () => go(2);
  document.getElementById("submit").onclick = submit;
}

function submit() {
  const answers = {};
  for (const q of CFG.questions) {
    const picked = [...view.querySelectorAll(`input[name="${q.id}"]:checked`)].map((i) => i.value).sort();
    if (!picked.length) { document.getElementById("err").classList.remove("hidden"); return; }
    answers[q.id] = picked;
  }
  state.answers = answers;
  state.wrong = CFG.questions.filter((q) => answers[q.id].join(",") !== q.answer.join(",")).map((q) => q.id);
  const score = Math.round(100 * (CFG.questions.length - state.wrong.length) / CFG.questions.length);
  state.attempts += 1;
  state.lastScore = score;
  const passed = state.wrong.length === 0;
  if (passed) state.passed = true;
  scorm.set("cmi.core.score.min", 0);
  scorm.set("cmi.core.score.max", 100);
  scorm.set("cmi.core.score.raw", score);
  save();
  // A pass stays a pass; a later retake that misses does not undo it.
  scorm.set("cmi.core.lesson_status", state.passed ? "passed" : "failed");
  scorm.commit();
  go(4);
}

// Result: pass or the numbers of the questions to look at again
function renderResult() {
  const passedNow = state.wrong.length === 0;
  const nums = CFG.questions.map((q, i) => (state.wrong.includes(q.id) ? i + 1 : null)).filter(Boolean);
  const body = passedNow
    ? `<div class="banner ok"><strong>You passed with 100%.</strong> Thank you for completing your competency requirement for ${esc(CFG.short)} testing.</div>`
    : `<div class="banner bad"><strong>Score: ${state.lastScore}%.</strong> You need 100% to perform this test.</div>
       <p>Look again at question${nums.length > 1 ? "s" : ""} ${nums.join(", ")}, then retake the test. You can retake it as many times as you need.</p>`;
  view.innerHTML = `<section class="card"><h2>Result</h2>${body}
    <p class="muted">Attempts so far: ${state.attempts}</p>
    <div class="actions">${passedNow ? `<button id="again">Take it again</button>` : `<button class="primary" id="again">Retake the test</button>`}</div></section>`;
  document.getElementById("again").onclick = () => {
    if (passedNow) state.answers = {};
    go(3);
  };
}

// Start: inside a frame (the Hub's player), wait up to 5 seconds for its
// connection. Opened on its own (a preview) there is nothing to wait for.
async function boot() {
  const framed = window.parent !== window;
  for (let i = 0; framed && !window.QUIZ_NO_LMS && !scorm.connected() && i < 50; i++) {
    await new Promise((r) => setTimeout(r, 100));
  }
  loadState();
  window.addEventListener("beforeunload", () => { save(); scorm.finish(); });
  render();
}
boot();
