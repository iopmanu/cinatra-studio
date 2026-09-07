const feed = document.getElementById("feed");
const tpl = document.getElementById("card-template");
const emptyState = document.getElementById("empty");
const ambientBg = document.getElementById("ambient-bg");

const state = {
  videos: [],
  cards: [],
  current: null,
  muted: true,
};

function fmtCount(n) {
  if (n < 1000) return String(n);
  if (n < 1_000_000) return (n / 1000).toFixed(n < 10_000 ? 1 : 0).replace(".0", "") + "K";
  return (n / 1_000_000).toFixed(1).replace(".0", "") + "M";
}

function makePoster(src) {
  // Use the video's own first frame as background blur once metadata loads.
  return src;
}

function renderCard(data) {
  const node = tpl.content.firstElementChild.cloneNode(true);
  node.dataset.id = data.id;

  const video = node.querySelector(".video");
  video.src = data.src;
  video.muted = state.muted;

  node.querySelector(".avatar").textContent = data.avatar;
  const authorEl = node.querySelector(".author");
  authorEl.textContent = data.scene?.movie ? data.scene.movie : "@" + data.author;
  if (data.scene?.movie) authorEl.classList.add("is-movie");
  node.querySelector(".caption").textContent = data.caption;
  node.querySelector(".sound-text").textContent =
    `${data.sound}   •   ${data.sound}   •   `;

  const sceneChip = node.querySelector(".scene-chip");
  if (data.scene && (data.scene.tone || data.scene.range)) {
    sceneChip.hidden = false;
    const toneEl = sceneChip.querySelector(".scene-tone");
    const timeEl = sceneChip.querySelector(".scene-time");
    const sepEl = sceneChip.querySelector(".scene-sep");
    if (data.scene.tone) toneEl.textContent = data.scene.tone;
    else toneEl.hidden = true;
    if (data.scene.range) timeEl.textContent = data.scene.range;
    else { timeEl.hidden = true; sepEl.hidden = true; }
  }

  const tagsEl = node.querySelector(".tags");
  data.tags.forEach(t => {
    const s = document.createElement("span");
    s.className = "tag";
    s.textContent = t;
    tagsEl.appendChild(s);
  });

  wireCardEvents(node, video, data);
  return node;
}

function setAmbientBg(src) {
  if (!ambientBg || ambientBg.dataset.src === src) return;
  ambientBg.dataset.src = src;
  ambientBg.classList.remove("is-active");
  // Tiny delay so the fade-out is visible before swapping the source.
  setTimeout(() => {
    ambientBg.src = src;
    ambientBg.play().catch(() => {});
    requestAnimationFrame(() => ambientBg.classList.add("is-active"));
  }, 180);
}

function toast(msg) {
  const el = document.createElement("div");
  el.className = "toast";
  el.textContent = msg;
  document.body.appendChild(el);
  requestAnimationFrame(() => el.classList.add("show"));
  setTimeout(() => {
    el.classList.remove("show");
    setTimeout(() => el.remove(), 320);
  }, 1800);
}

async function shareClip(data) {
  const url = window.location.origin + "/";
  const title = "cinatra · cinematic moments";
  const movie = data.scene?.movie || data.title;
  const text = movie ? `${movie} — лови момент в cinatra` : "Лови момент в cinatra";

  if (navigator.share) {
    try {
      await navigator.share({ title, text, url });
      return;
    } catch (err) {
      if (err && err.name === "AbortError") return;
    }
  }

  try {
    await navigator.clipboard.writeText(url);
    toast("Ссылка скопирована ✓");
  } catch {
    window.prompt("Скопируй ссылку:", url);
  }
}

function wireCardEvents(card, video, data) {
  const playOverlay = card.querySelector(".play-overlay");
  const muteBtn = card.querySelector(".mute-btn");
  const progressBar = card.querySelector(".progress-bar");
  const shareBtn = card.querySelector(".action.share");

  const togglePlay = () => {
    if (video.paused) video.play().catch(() => {});
    else video.pause();
  };

  video.addEventListener("play",  () => card.classList.remove("is-paused"));
  video.addEventListener("pause", () => card.classList.add("is-paused"));

  video.addEventListener("timeupdate", () => {
    if (!video.duration) return;
    progressBar.style.width = (video.currentTime / video.duration) * 100 + "%";
  });

  video.addEventListener("click", (e) => {
    togglePlay();
    e.stopPropagation();
  });

  playOverlay.addEventListener("click", (e) => {
    togglePlay();
    e.stopPropagation();
  });

  muteBtn.addEventListener("click", (e) => {
    state.muted = !state.muted;
    document.querySelectorAll(".card").forEach(c => {
      const v = c.querySelector(".video");
      v.muted = state.muted;
      c.classList.toggle("is-unmuted", !state.muted);
    });
    e.stopPropagation();
  });

  shareBtn.addEventListener("click", (e) => {
    e.stopPropagation();
    shareBtn.animate(
      [{ transform: "scale(1)" }, { transform: "scale(0.88)" }, { transform: "scale(1)" }],
      { duration: 260, easing: "cubic-bezier(0.2, 1.2, 0.3, 1)" }
    );
    shareClip(data);
  });

  if (!state.muted) card.classList.add("is-unmuted");
}

function setCurrent(card) {
  if (state.current === card) return;
  if (state.current) {
    state.current.classList.remove("is-current");
    const v = state.current.querySelector(".video");
    v.pause();
    v.currentTime = 0;
  }
  state.current = card;
  if (card) {
    card.classList.add("is-current");
    const v = card.querySelector(".video");
    v.muted = state.muted;
    v.play().catch(() => {});
    setAmbientBg(v.src);
  }
}

const observer = new IntersectionObserver((entries) => {
  // Pick the most-visible entry that crosses the 60% threshold.
  let best = null;
  for (const e of entries) {
    if (e.intersectionRatio < 0.6) continue;
    if (!best || e.intersectionRatio > best.intersectionRatio) best = e;
  }
  if (best) setCurrent(best.target);
}, { root: feed, threshold: [0, 0.3, 0.6, 0.9, 1] });

function scrollBy(delta) {
  feed.scrollBy({ top: delta * window.innerHeight, behavior: "smooth" });
}

// Wheel: coalesce, snap one card per gesture.
let wheelLock = false;
feed.addEventListener("wheel", (e) => {
  if (Math.abs(e.deltaY) < 20) return;
  if (wheelLock) { e.preventDefault(); return; }
  wheelLock = true;
  scrollBy(e.deltaY > 0 ? 1 : -1);
  e.preventDefault();
  setTimeout(() => (wheelLock = false), 520);
}, { passive: false });

window.addEventListener("keydown", (e) => {
  if (e.key === "ArrowDown" || e.key === "PageDown" || e.key === " " || e.key === "j") {
    scrollBy(1); e.preventDefault();
  } else if (e.key === "ArrowUp" || e.key === "PageUp" || e.key === "k") {
    scrollBy(-1); e.preventDefault();
  } else if (e.key === "m") {
    document.querySelector(".mute-btn")?.click();
  }
});

async function boot() {
  let payload;
  try {
    const res = await fetch("/api/videos");
    payload = await res.json();
  } catch {
    payload = { videos: [] };
  }
  state.videos = payload.videos || [];

  if (!state.videos.length) {
    emptyState.hidden = false;
    return;
  }

  const frag = document.createDocumentFragment();
  for (const v of state.videos) {
    const card = renderCard(v);
    frag.appendChild(card);
    state.cards.push(card);
  }
  feed.appendChild(frag);
  state.cards.forEach(c => observer.observe(c));
  // Kick off first video.
  requestAnimationFrame(() => setCurrent(state.cards[0]));
}

boot();
