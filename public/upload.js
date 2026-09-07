const form = document.getElementById("form");
const statusEl = document.getElementById("status");
const submitBtn = document.getElementById("submit");

function toNum(v) {
  if (v === "" || v == null) return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

form.addEventListener("submit", async (e) => {
  e.preventDefault();
  statusEl.textContent = "";
  statusEl.className = "status";

  const file = document.getElementById("file").files[0];
  if (!file) {
    statusEl.textContent = "выбери файл";
    statusEl.classList.add("err");
    return;
  }

  const tagsRaw = document.getElementById("tags").value.trim();
  const tags = tagsRaw
    ? tagsRaw.split(",").map(s => s.trim()).filter(Boolean)
    : [];

  const metadata = {
    movie:          document.getElementById("movie").value.trim()        || null,
    start:          toNum(document.getElementById("start").value),
    end:            toNum(document.getElementById("end").value),
    description:    document.getElementById("description").value.trim()  || null,
    key_entities:   document.getElementById("key_entities").value.trim() || null,
    emotional_tone: document.getElementById("emotional_tone").value      || null,
    moment_type:    document.getElementById("moment_type").value.trim()  || null,
    tiktok_appeal:  document.getElementById("tiktok_appeal").value       || null,
    manual:         true,
    tags,
  };

  const fd = new FormData();
  fd.append("file", file);
  fd.append("metadata", JSON.stringify(metadata));

  submitBtn.disabled = true;
  statusEl.textContent = "загружаю…";

  try {
    const res = await fetch("/api/clips", { method: "POST", body: fd });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      throw new Error(data.error || `HTTP ${res.status}`);
    }
    statusEl.textContent = "готово ✓  открыть ленту →";
    statusEl.classList.add("ok");
    form.reset();
    setTimeout(() => { window.location.href = "/"; }, 900);
  } catch (err) {
    statusEl.textContent = "ошибка: " + err.message;
    statusEl.classList.add("err");
  } finally {
    submitBtn.disabled = false;
  }
});
