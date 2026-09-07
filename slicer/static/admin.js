const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => Array.from(root.querySelectorAll(sel));

const form = $("#job-form");
const submitBtn = $("#submit-btn");
const dropzone = $("#dropzone");
const fileInput = $("#file");
const dzSub = $("#dz-sub");
const defsEl = $("#segment_definitions");
const jobsEl = $("#jobs");
const clipsEl = $("#clips");
const clipsCountEl = $("#clips-count");
const envBadge = $("#env-badge");
const keyHint = $("#key-hint");

// ─── init segment definitions textarea ──────────────────────────────
function loadDefaults() {
  defsEl.value = JSON.stringify(window.__DEFAULTS__, null, 2);
}
loadDefaults();
$("#reset-defs").addEventListener("click", () => {
  loadDefaults();
  defsEl.focus();
});

// ─── env key badge ──────────────────────────────────────────────────
if (window.__HAS_ENV_KEY__) {
  envBadge.textContent = "ключ из .env";
  envBadge.classList.add("ok");
  keyHint.innerHTML = `Ключ уже подгружен из <code>slicer/.env</code> — поле можно оставить пустым.`;
} else {
  envBadge.textContent = ".env без ключа";
  envBadge.classList.add("miss");
}

// ─── segmented control source toggle ────────────────────────────────
$$(".seg-btn").forEach(btn => {
  btn.addEventListener("click", () => {
    $$(".seg-btn").forEach(b => b.classList.toggle("is-active", b === btn));
    const src = btn.dataset.source;
    $$(`.field[data-source]`).forEach(f => {
      f.hidden = f.dataset.source !== src;
    });
  });
});

// ─── dropzone behavior ──────────────────────────────────────────────
["dragover", "dragenter"].forEach(ev => {
  dropzone.addEventListener(ev, e => { e.preventDefault(); dropzone.classList.add("is-drag"); });
});
["dragleave", "dragend", "drop"].forEach(ev => {
  dropzone.addEventListener(ev, e => { e.preventDefault(); dropzone.classList.remove("is-drag"); });
});
dropzone.addEventListener("drop", e => {
  if (e.dataTransfer?.files?.length) {
    fileInput.files = e.dataTransfer.files;
    fileInput.dispatchEvent(new Event("change"));
  }
});
fileInput.addEventListener("change", () => {
  const f = fileInput.files?.[0];
  if (f) {
    dropzone.classList.add("has-file");
    dzSub.textContent = `${f.name} · ${(f.size / 1_048_576).toFixed(1)} MiB`;
  } else {
    dropzone.classList.remove("has-file");
    dzSub.textContent = "Лимит TwelveLabs для прямой загрузки — 200 MB. Для больших файлов используй URL.";
  }
});

// ─── form submit ────────────────────────────────────────────────────
form.addEventListener("submit", async e => {
  e.preventDefault();

  try {
    JSON.parse(defsEl.value);
  } catch (err) {
    alert("segment_definitions: невалидный JSON — " + err.message);
    defsEl.focus();
    return;
  }

  submitBtn.disabled = true;
  const oldLabel = submitBtn.querySelector(".btn-label").textContent;
  submitBtn.querySelector(".btn-label").textContent = "Отправляю…";

  try {
    const data = new FormData(form);
    const res = await fetch("/api/jobs", { method: "POST", body: data });
    if (!res.ok) {
      const text = await res.text();
      throw new Error(`${res.status}: ${text}`);
    }
    const out = await res.json();
    submitBtn.querySelector(".btn-label").textContent = `Создан #${out.job_id}`;
    await refresh();
    setTimeout(() => {
      submitBtn.querySelector(".btn-label").textContent = oldLabel;
      submitBtn.disabled = false;
    }, 1500);
  } catch (err) {
    alert("Не удалось создать задачу: " + err.message);
    submitBtn.querySelector(".btn-label").textContent = oldLabel;
    submitBtn.disabled = false;
  }
});

// ─── manual clip upload (no TwelveLabs) ─────────────────────────────
const manualForm = $("#manual-form");
const manualFile = $("#manual-file");
const manualDz = $("#manual-dropzone");
const manualDzSub = $("#manual-dz-sub");
const manualSubmit = $("#manual-submit");

["dragover", "dragenter"].forEach(ev => {
  manualDz.addEventListener(ev, e => { e.preventDefault(); manualDz.classList.add("is-drag"); });
});
["dragleave", "dragend", "drop"].forEach(ev => {
  manualDz.addEventListener(ev, e => { e.preventDefault(); manualDz.classList.remove("is-drag"); });
});
manualDz.addEventListener("drop", e => {
  if (e.dataTransfer?.files?.length) {
    manualFile.files = e.dataTransfer.files;
    manualFile.dispatchEvent(new Event("change"));
  }
});
manualFile.addEventListener("change", () => {
  const f = manualFile.files?.[0];
  if (f) {
    manualDz.classList.add("has-file");
    manualDzSub.textContent = `${f.name} · ${(f.size / 1_048_576).toFixed(1)} MiB`;
  } else {
    manualDz.classList.remove("has-file");
    manualDzSub.innerHTML = `Сохранится как <code>manual_*.mp4</code> в <code>./videos</code>.`;
  }
});

manualForm.addEventListener("submit", async e => {
  e.preventDefault();
  if (!manualFile.files?.length) {
    alert("Выбери файл клипа");
    return;
  }
  manualSubmit.disabled = true;
  const oldLabel = manualSubmit.querySelector(".btn-label").textContent;
  manualSubmit.querySelector(".btn-label").textContent = "Загружаю…";
  try {
    const res = await fetch("/api/manual-clip", { method: "POST", body: new FormData(manualForm) });
    if (!res.ok) throw new Error(`${res.status}: ${await res.text()}`);
    const out = await res.json();
    manualSubmit.querySelector(".btn-label").textContent = `Готово: ${out.file}`;
    manualForm.reset();
    manualDz.classList.remove("has-file");
    manualDzSub.innerHTML = `Сохранится как <code>manual_*.mp4</code> в <code>./videos</code>.`;
    await refresh();
    setTimeout(() => {
      manualSubmit.querySelector(".btn-label").textContent = oldLabel;
      manualSubmit.disabled = false;
    }, 1500);
  } catch (err) {
    alert("Не удалось загрузить клип: " + err.message);
    manualSubmit.querySelector(".btn-label").textContent = oldLabel;
    manualSubmit.disabled = false;
  }
});

// ─── jobs & clips polling ───────────────────────────────────────────
$("#refresh-btn").addEventListener("click", refresh);

const STATUS_LABEL = {
  queued: "очередь",
  chunking: "chunks",
  uploading: "upload",
  indexing: "indexing",
  analyzing: "analyze",
  cutting: "cutting",
  done: "готово",
  failed: "ошибка",
};

const TONE_EMOJI = {
  EXCITING: "⚡️", FUNNY: "😂", DRAMATIC: "🎭", SAD: "💧",
  ROMANTIC: "💗", SCARY: "👁️", SATISFYING: "✨",
};

function fmtTime(s) {
  if (typeof s !== "number") return "";
  const mm = String(Math.floor(s / 60)).padStart(2, "0");
  const ss = String(Math.round(s % 60)).padStart(2, "0");
  return `${mm}:${ss}`;
}

function renderJob(j) {
  const wrap = document.createElement("div");
  wrap.className = "job";
  const head = document.createElement("div");
  head.className = "job-head";
  head.innerHTML = `
    <span class="job-title"></span>
    <span class="job-id"></span>
    <span class="job-status s-${j.status}">${STATUS_LABEL[j.status] || j.status}</span>
  `;
  head.querySelector(".job-title").textContent = j.movie;
  head.querySelector(".job-id").textContent = `#${j.id} · ${j.source}: ${j.source_label}`;
  wrap.appendChild(head);

  const prog = document.createElement("div");
  prog.className = "job-progress";
  prog.innerHTML = `<span style="width:${j.progress || 0}%"></span>`;
  wrap.appendChild(prog);

  if (j.clips?.length) {
    const cl = document.createElement("div");
    cl.className = "job-clips";
    j.clips.forEach(c => {
      const chip = document.createElement("span");
      chip.className = "chip";
      chip.textContent = c;
      cl.appendChild(chip);
    });
    wrap.appendChild(cl);
  }

  if (j.logs?.length) {
    const logs = document.createElement("div");
    logs.className = "job-logs";
    j.logs.slice().reverse().forEach(line => {
      const row = document.createElement("div");
      if ((line.msg || "").startsWith("ERROR")) row.className = "err";
      const ts = new Date(line.t * 1000).toLocaleTimeString();
      row.textContent = `${ts}  ${line.msg}`;
      logs.appendChild(row);
    });
    wrap.appendChild(logs);
  }
  return wrap;
}

function renderClip(c) {
  const m = c.meta || {};
  const tone = (m.emotional_tone || "").toUpperCase();
  const el = document.createElement("div");
  el.className = "clip";
  el.innerHTML = `
    <div class="clip-tone"></div>
    <div class="clip-movie"></div>
    <div class="clip-name"></div>
    <div class="clip-meta"></div>
    <div class="clip-actions"><button class="clip-del" type="button">удалить</button></div>
  `;
  el.querySelector(".clip-tone").textContent = tone ? `${TONE_EMOJI[tone] || ""} ${tone}` : "";
  el.querySelector(".clip-movie").textContent = m.movie || "—";
  el.querySelector(".clip-name").textContent = c.file;
  const range = (m.start != null && m.end != null) ? `${fmtTime(m.start)} — ${fmtTime(m.end)}` : "";
  const appeal = m.tiktok_appeal ? `· ${m.tiktok_appeal}` : "";
  el.querySelector(".clip-meta").textContent = [range, appeal, `${(c.size / 1_048_576).toFixed(1)} MiB`]
    .filter(Boolean).join("  ");

  el.querySelector(".clip-del").addEventListener("click", async () => {
    if (!confirm(`Удалить ${c.file}?`)) return;
    const res = await fetch(`/api/clips/${encodeURIComponent(c.file)}`, { method: "DELETE" });
    if (res.ok) refresh();
  });
  return el;
}

async function refresh() {
  try {
    const [jobs, clips] = await Promise.all([
      fetch("/api/jobs").then(r => r.json()),
      fetch("/api/clips").then(r => r.json()),
    ]);
    jobsEl.innerHTML = "";
    if (!jobs.length) {
      jobsEl.innerHTML = `<div class="empty-jobs">Здесь будут задачи и логи нарезки.</div>`;
    } else {
      jobs.forEach(j => jobsEl.appendChild(renderJob(j)));
    }
    clipsEl.innerHTML = "";
    clipsCountEl.textContent = clips.length ? `${clips.length} клип(ов)` : "";
    if (!clips.length) {
      clipsEl.innerHTML = `<div class="empty-jobs">Готовых клипов пока нет.</div>`;
    } else {
      clips.forEach(c => clipsEl.appendChild(renderClip(c)));
    }
  } catch (err) {
    console.error("refresh failed", err);
  }
}

refresh();
setInterval(refresh, 2500);
