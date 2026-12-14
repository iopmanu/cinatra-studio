const $ = selector => document.querySelector(selector);
const feed = $('#feed');
const tpl = $('#card-template');
const emptyState = $('#empty');
const filterJob = new URLSearchParams(location.search).get('job');
let pending = Promise.resolve();
let historyCount = 0;
let toastTimer;

function toast(message) {
  clearTimeout(toastTimer);
  $('#toast').textContent = message;
  toastTimer = setTimeout(() => { $('#toast').textContent = ''; }, 4000);
}

function stamp(seconds) {
  const minutes = Math.floor(seconds / 60);
  return [minutes, Math.floor(seconds % 60)].map(n => String(n).padStart(2, '0')).join(':');
}

// Load only media served by this studio. Clip IDs are never used as independent URLs.
function localMedia(value) {
  if (typeof value !== 'string' || !value.startsWith('/')) return null;
  try {
    const url = new URL(value, location.origin);
    return url.origin === location.origin ? url.href : null;
  } catch {
    return null;
  }
}

// Preserve the order of actions, including a refresh immediately after an interest click.
function record({ jobId, id: clipId }, type) {
  pending = pending.then(async () => {
    const response = await fetch('/api/events', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jobId, clipId, type }),
    });
    if (!response.ok) throw new Error();
    return true;
  }).catch(() => {
    toast('Действие не сохранилось. Проверьте подключение.');
    return false;
  });
  return pending;
}

function pauseOthers(except) {
  feed.querySelectorAll('video').forEach(video => {
    if (video !== except && !video.paused) video.pause();
  });
}

function wireCardEvents(card, video, data) {
  const overlay = card.querySelector('.play-overlay');
  const interest = card.querySelector('.interest');
  const seen = card.querySelector('.seen');
  seen.hidden = !data.seen;
  let opened = false;
  let finished = false;
  let active = Boolean(data.selected);

  function paintInterest() {
    interest.setAttribute('aria-pressed', String(active));
    interest.querySelector('span').textContent = active ? 'Отменить' : 'Интересно';
  }
  paintInterest();
  interest.onclick = async () => {
    interest.disabled = true;
    if (await record(data, active ? 'deselect' : 'select')) {
      active = !active;
      paintInterest();
      toast(active ? 'Учтём при обновлении ленты' : 'Отметка снята');
    }
    interest.disabled = false;
  };

  function unavailable() {
    overlay.hidden = video.hidden = true;
    card.querySelector('.unavailable').hidden = false;
  }
  const src = localMedia(data.src);
  if (!src) return unavailable();
  video.onerror = unavailable;
  video.src = src;
  overlay.onclick = async () => {
    try {
      await video.play();
    } catch (error) {
      if (error.name !== 'AbortError') unavailable();
    }
  };
  video.onplay = () => pauseOthers(video);
  video.onplaying = () => {
    if (!card.isConnected || feed.inert || document.hidden) return video.pause();
    if (opened) return;
    opened = true;
    video.controls = true;
    overlay.hidden = true;
    record(data, 'open').then(saved => { if (saved) seen.hidden = false; });
  };

  // Seeking to the end does not count as a completed view.
  function checkProgress() {
    if (!opened || finished || !Number.isFinite(video.duration) || !video.duration) return;
    const ranges = video.played;
    let watched = 0;
    for (let i = 0; i < ranges.length; i++) watched += ranges.end(i) - ranges.start(i);
    if (watched >= video.duration * .9) {
      finished = true;
      record(data, 'finish');
    }
  }
  video.ontimeupdate = checkProgress;
  video.onended = () => {
    checkProgress();
    opened = finished = false;
    video.controls = false;
    overlay.hidden = false;
    video.load(); // restore poster and clear played ranges for an intentional replay
  };
}

function renderCard(data, index, count, multipleJobs) {
  const card = tpl.content.firstElementChild.cloneNode(true);
  const video = card.querySelector('video');
  const title = data.title || 'Сцена ' + (index + 1);
  card.dataset.job = data.jobId;
  card.dataset.id = data.id;
  card.querySelector('h2').textContent = title;
  video.setAttribute('aria-label', title);
  card.querySelector('.counter').textContent = 'В ленте ' + (index + 1) + ' / ' + count;
  const source = card.querySelector('.source');
  source.hidden = !multipleJobs;
  if (multipleJobs && !filterJob) {
    source.textContent = data.jobTitle || 'К сценам видео';
    source.title = 'Смотреть только это видео · ' + source.textContent;
    source.href = '/feed/?job=' + encodeURIComponent(data.jobId);
  }
  card.querySelector('.time').textContent = stamp(data.start) + ' – ' + stamp(data.end);
  card.querySelector('.caption').textContent = data.reason || '';
  card.querySelector('.why').textContent = data.rankReason || '';
  card.querySelector('.credit').hidden = data.jobId !== 'demo';
  const poster = localMedia(data.poster);
  if (poster) {
    const background = card.querySelector('.ambient-bg');
    background.onerror = () => { background.hidden = true; };
    background.hidden = false;
    background.src = video.poster = poster;
  }
  wireCardEvents(card, video, data);
  return card;
}

const observer = new IntersectionObserver(entries => {
  for (const entry of entries) {
    if (entry.intersectionRatio < .45) entry.target.pause();
  }
}, { root: feed, threshold: .45 });
document.addEventListener('visibilitychange', () => { if (document.hidden) pauseOthers(); });

function updateNav() {
  $('#prev').disabled = feed.scrollTop < 2;
  $('#next').disabled = feed.scrollTop + feed.clientHeight + 2 >= feed.scrollHeight;
}

function step(direction) {
  const current = [...feed.children].findIndex(card =>
    card.getBoundingClientRect().bottom > feed.getBoundingClientRect().top + feed.clientHeight / 2);
  feed.children[current + direction]?.scrollIntoView({ block: 'start' });
}

$('#prev').onclick = () => step(-1);
$('#next').onclick = () => step(1);
feed.addEventListener('scroll', updateNav, { passive: true });
window.addEventListener('resize', updateNav);
window.addEventListener('keydown', event => {
  if ($('dialog').open || event.target.matches('video') || event.altKey || event.ctrlKey) return;
  if (['ArrowDown', 'PageDown', 'ArrowUp', 'PageUp'].includes(event.key)) {
    event.preventDefault();
    step(event.key.endsWith('Down') ? 1 : -1);
  }
});

async function hasOtherJobs() {
  try {
    const response = await fetch('/api/jobs', { cache: 'no-store' });
    if (!response.ok) return false;
    const { jobs } = await response.json();
    return jobs.some(job => job.id !== filterJob && job.status === 'ready');
  } catch {
    return false;
  }
}

async function reload(reset = false) {
  feed.inert = $('#refresh').disabled = $('#history').disabled = true;
  pauseOthers();
  try {
    await pending;
    if (reset) {
      const response = await fetch('/api/events', { method: 'DELETE' });
      if (!response.ok) return toast('Не удалось сбросить историю. Повторите позже.');
      historyCount = 0;
      toast('История сброшена');
    }
    if (filterJob && !/^[a-zA-Z0-9_-]+$/.test(filterJob)) throw new Error();
    const url = filterJob ? '/api/jobs/' + encodeURIComponent(filterJob) + '/clips?mode=feed' : '/api/feed';
    const response = await fetch(url, { cache: 'no-store' });
    if (!response.ok) throw new Error();
    const { clips, historyCount: count } = await response.json();
    const multipleJobs = filterJob ? await hasOtherJobs() : new Set(clips.map(c => c.jobId)).size > 1;
    if (!clips.every(c => c.jobId && (!filterJob || c.jobId === filterJob))) throw new Error();
    historyCount = count ?? 0;
    observer.disconnect();
    feed.replaceChildren(...clips.map((clip, i) => renderCard(clip, i, clips.length, multipleJobs)));
    feed.scrollTo({ top: 0, behavior: 'instant' });
    feed.querySelectorAll('video').forEach(video => observer.observe(video));
    emptyState.hidden = Boolean(clips.length);
    emptyState.querySelector('h1').textContent = 'Сцен пока нет';
    emptyState.querySelector('p').textContent = 'Откройте готовое видео в студии.';
    $('nav').hidden = clips.length < 2;
    updateNav();
  } catch {
    observer.disconnect();
    feed.replaceChildren();
    $('nav').hidden = true;
    emptyState.hidden = false;
    emptyState.querySelector('h1').textContent = 'Не удалось открыть ленту';
    emptyState.querySelector('p').textContent = 'Обновите ленту или выберите другое видео в студии.';
  } finally {
    feed.inert = $('#refresh').disabled = $('#history').disabled = false;
  }
}

$('#refresh').onclick = () => reload();
$('#history').onclick = async () => {
  pauseOthers();
  await pending;
  $('#history-count').textContent = 'При обновлении учтено действий · ' + historyCount;
  $('dialog').showModal();
};
$('#close').onclick = () => $('dialog').close();
$('#reset').onclick = () => {
  $('dialog').close();
  reload(true);
};
reload();
