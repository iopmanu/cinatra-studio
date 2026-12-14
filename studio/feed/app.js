const $ = selector => document.querySelector(selector);
const feed = $('#feed');
const template = $('#card-template');
const empty = $('#empty');
const filterJob = new URLSearchParams(location.search).get('job');
const key = clip => JSON.stringify([clip.jobId, clip.id]);
const studioURL = id => '/?job=' + encodeURIComponent(id);
let pending = Promise.resolve();
let historyCount = 0;
let opinionCount = 0;
let lastMarked;
let busy = false;
let positions = new Map();
let toastTimer;
let visibleCard;

function toast(message) {
  clearTimeout(toastTimer);
  $('#toast').textContent = message;
  toastTimer = setTimeout(() => { $('#toast').textContent = ''; }, 4000);
}

function stamp(seconds) {
  return [Math.floor(seconds / 60), Math.floor(seconds % 60)]
    .map(n => String(n).padStart(2, '0')).join(':');
}

function localMedia(value) {
  if (typeof value !== 'string' || !value.startsWith('/')) return null;
  try {
    const url = new URL(value, location.origin);
    return url.origin === location.origin ? url.href : null;
  } catch { return null; }
}

function attribution(node, clip) {
  const nasa = clip.jobId === 'demo';
  const name = clip.credit || (nasa && 'Earth Science and Remote Sensing Unit, NASA Johnson Space Center');
  if (!name) return;
  node.hidden = false;
  function citation(url, label) {
    const link = document.createElement('a');
    link.href = url;
    link.rel = 'noopener noreferrer';
    link.target = '_blank';
    link.textContent = label;
    return link;
  }
  // User-activated citations only. Never fetch thumbnails from the rights holder.
  const license = 'https://creativecommons.org/licenses/by/3.0/';
  const parts = name.split('CC BY 3.0 ' + license);
  if (parts.length === 2) node.append(parts[0], citation(license, 'CC BY 3.0'), parts[1]);
  else node.textContent = name;
  try {
    const url = new URL(clip.url || (nasa && 'https://eol.jsc.nasa.gov/'));
    if (url.protocol !== 'https:' || url.username || url.password) return;
    node.append(name.endsWith('.') ? ' ' : ' · ', citation(url.href, 'Источник'));
  } catch { /* The author credit can stand alone. */ }
}

async function api(path, options = {}) {
  const response = await fetch(path, { cache: 'no-store', signal: AbortSignal.timeout(15000), ...options });
  if (!response.ok) throw new Error(String(response.status));
  return response;
}

// Serialize clicks with the next refresh. A reaction supersedes the opposite
// reaction on the server, so switching takes a single write.
function record({ jobId, id: clipId }, type) {
  pending = pending.then(async () => {
    await api('/api/events', {
      method: 'POST', keepalive: true,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jobId, clipId, type }),
    });
    $('#refresh').classList.add('changed');
    return true;
  }).catch(() => {
    toast('Действие не сохранилось. Проверьте подключение.');
    return false;
  });
  return pending;
}

function context(clip) {
  if (clip.disliked) return 'Вы отметили «Меньше такого». Снизим приоритет похожих сцен.';
  if (clip.selected) return 'Вы отметили эту сцену. Будем чаще предлагать похожие.';
  if (clip.seen) return 'Вы уже открывали эту сцену. Просмотренные клипы получают меньший приоритет.';
  if (clip.affinity > .01) return 'Ваши просмотры и предпочтения повысили оценку сцены.';
  if (clip.affinity < -.01) return 'Сцена получила меньше баллов с учётом ваших отметок.';
  return 'Учитываем содержание сцены, качество кадра и сведения о фильме.';
}

function reactions(card, clip) {
  const yes = card.querySelector('.interest');
  const no = card.querySelector('.dislike');
  function paint() {
    yes.setAttribute('aria-pressed', String(Boolean(clip.selected)));
    no.setAttribute('aria-pressed', String(Boolean(clip.disliked)));
    yes.title = clip.selected ? 'Снять отметку «Интересно»' : 'Чаще показывать похожие сцены';
    no.title = clip.disliked ? 'Снять отметку «Меньше такого»' : 'Реже показывать похожие сцены';
    card.querySelector('.context').textContent = context(clip);
  }
  async function choose(type) {
    yes.disabled = no.disabled = true;
    if (await record(clip, type)) {
      lastMarked = key(clip);
      clip.selected = type === 'select';
      clip.disliked = type === 'dislike';
      paint();
      toast((clip.selected || clip.disliked ? 'Отметка сохранена.' : 'Отметка снята.') + ' Обновите ленту, чтобы увидеть изменения.');
    }
    yes.disabled = no.disabled = false;
  }
  yes.onclick = () => choose(clip.selected ? 'deselect' : 'select');
  no.onclick = () => choose(clip.disliked ? 'undislike' : 'dislike');
  paint();
}

function pauseOthers(except) {
  for (const video of feed.querySelectorAll('video[src]')) {
    if (video !== except && !video.paused) video.pause();
  }
}

function player(card, clip) {
  const video = card.querySelector('video');
  const overlay = card.querySelector('.play-overlay');
  const seen = card.querySelector('.seen');
  const source = localMedia(clip.src);
  const poster = localMedia(clip.poster);
  if (poster) card.dataset.poster = poster;
  seen.hidden = !clip.seen;
  let opened = false;
  let finished = false;
  function unavailable() {
    overlay.hidden = video.hidden = true;
    card.querySelector('.unavailable').hidden = false;
  }
  if (!source) return unavailable();
  video.onerror = () => { if (video.hasAttribute('src')) unavailable(); };
  overlay.onclick = async () => {
    // No src at all before a deliberate play, even on eager mobile browsers.
    if (!video.hasAttribute('src')) video.src = source;
    try {
      overlay.disabled = true;
      await video.play();
    } catch (error) {
      if (error.name !== 'AbortError') unavailable();
    } finally {
      overlay.disabled = false;
    }
  };
  video.onplay = () => pauseOthers(video);
  video.onplaying = () => {
    if (!card.isConnected || busy || document.hidden || $('dialog').open || video.paused) return video.pause();
    if (opened) return;
    opened = true;
    video.controls = true;
    overlay.hidden = true;
    record(clip, 'open').then(saved => { if (saved) seen.hidden = false; });
  };
  function checkProgress() {
    if (!opened || finished || !Number.isFinite(video.duration) || !video.duration) return;
    // Count distinct ranges actually played, not the seek position.
    const ranges = video.played;
    let watched = 0;
    for (let i = 0; i < ranges.length; i++) watched += ranges.end(i) - ranges.start(i);
    if (watched >= video.duration * .9) {
      finished = true;
      record(clip, 'finish');
    }
  }
  video.ontimeupdate = checkProgress;
  video.onended = () => { checkProgress(); release(); };
  function release() {
    if (!video.hasAttribute('src')) return;
    opened = finished = false;
    video.pause();
    video.controls = false;
    overlay.hidden = false;
    video.removeAttribute('src');
    video.load();
  }
  card.release = release;
}

// Keep the current poster and the immediate neighbours. Departing clips
// relinquish their decoder, pending ranges, full-resolution still and backdrop.
const nearby = new IntersectionObserver(entries => {
  for (const { target: card, isIntersecting } of entries) {
    const img = card.querySelector('.ambient-bg');
    const video = card.querySelector('video');
    if (isIntersecting && card.dataset.poster) {
      img.onerror = () => { img.hidden = true; };
      img.hidden = false;
      img.src = video.poster = card.dataset.poster;
    } else if (!isIntersecting) {
      card.release?.();
      img.hidden = true;
      img.removeAttribute('src');
      video.removeAttribute('poster');
    }
  }
}, { root: feed, rootMargin: '0px' });
const playing = new IntersectionObserver(entries => {
  for (const entry of entries) if (entry.intersectionRatio < .45) entry.target.pause();
}, { root: feed, threshold: .45 });
document.addEventListener('visibilitychange', () => { if (document.hidden) pauseOthers(); });

function renderCard(clip, index, count) {
  const card = template.content.firstElementChild.cloneNode(true);
  const find = selector => card.querySelector(selector);
  const number = clip.id.match(/^c(\d+)$/)?.[1];
  const title = number ? 'Сцена ' + number : clip.title || 'Фрагмент';
  const movie = clip.jobTitle || 'Без названия';
  card.dataset.job = clip.jobId;
  card.dataset.id = clip.id;
  find('h2').textContent = movie;
  find('.source span').textContent = title + (clip.features?.hasAudio === false ? ' · Без звука' : '');
  find('video').setAttribute('aria-label', movie + ' · ' + title);
  find('.counter').textContent = 'Место ' + (index + 1) + ' из ' + count;
  const prior = positions.get(key(clip));
  const change = find('.change');
  if (prior && prior !== index + 1) {
    change.classList.add(prior > index + 1 ? 'up' : 'down');
    change.textContent = (prior > index + 1 ? '↑' : '↓') + ' с ' + prior + '-го';
    change.setAttribute('aria-label', 'Прежнее место ' + prior);
  } else if (positions.size && !prior) change.textContent = 'Новое';
  find('.time').textContent = stamp(clip.start) + ' – ' + stamp(clip.end);
  find('.caption').textContent = clip.reason || clip.title || '';
  const score = Number.isFinite(clip.score) ? 'Оценка ленты ' + Math.round(100 * clip.score) + ' из 100. ' : '';
  const source = clip.movieId ? ' · MovieLens № ' + clip.movieId : '';
  find('.why').textContent = score + (clip.rankReason || 'Порядок меняется при обновлении ленты.') + source;
  find('.studio').href = studioURL(clip.jobId);
  find('.scope span').textContent = filterJob ? 'Все видео' : 'Только этот фильм';
  if (!filterJob) find('.scope').href = '/feed/?job=' + encodeURIComponent(clip.jobId);
  attribution(find('.credit'), clip);
  reactions(card, clip);
  player(card, clip);
  return card;
}

function updateNav() {
  const top = feed.getBoundingClientRect().top;
  const card = document.elementFromPoint(feed.clientWidth / 2, top + feed.clientHeight / 2)?.closest('.card');
  if (!card) return;
  visibleCard = card;
  $('#prev').disabled = !card.previousElementSibling;
  $('#next').disabled = !card.nextElementSibling;
  for (const link of document.querySelectorAll('header .studio, nav .studio')) {
    link.href = studioURL(card.dataset.job);
  }
}

function step(direction) {
  const next = direction > 0 ? visibleCard?.nextElementSibling : visibleCard?.previousElementSibling;
  if (!next || busy) return;
  pauseOthers();
  if (feed.contains(document.activeElement)) feed.focus({ preventScroll: true });
  next.scrollIntoView({ block: 'start' });
}

$('#prev').onclick = () => step(-1);
$('#next').onclick = () => step(1);
feed.addEventListener('scroll', updateNav, { passive: true });
window.addEventListener('resize', updateNav);
window.addEventListener('keydown', event => {
  if ($('dialog').open || event.target.matches('video') || event.altKey || event.ctrlKey || event.metaKey) return;
  if (['ArrowDown', 'PageDown', 'ArrowUp', 'PageUp'].includes(event.key)) {
    event.preventDefault();
    step(event.key.endsWith('Down') ? 1 : -1);
  }
});

function state(title, message = '', loading = false) {
  empty.hidden = false;
  empty.querySelector('h1').textContent = title;
  empty.querySelector('p').textContent = message;
  empty.querySelector('.spin').hidden = !loading;
  empty.querySelector('div').hidden = loading;
  $('#fallback').href = filterJob ? '/feed/' : '/movies/';
  $('#fallback').textContent = filterJob ? 'Все видео' : 'В каталог';
}

function clearFeed() {
  nearby.disconnect();
  playing.disconnect();
  for (const card of feed.children) card.release?.();
  visibleCard = null;
  feed.replaceChildren();
  $('nav').hidden = true;
  $('.brand').href = '/';
}

async function reload(reset = false) {
  if (busy) return;
  busy = feed.inert = $('#refresh').disabled = $('#history').disabled = true;
  feed.setAttribute('aria-busy', 'true');
  pauseOthers();
  let cleared = false;
  try {
    await pending;
    if (reset) {
      await api('/api/events', { method: 'DELETE' });
      cleared = true;
      historyCount = 0;
      lastMarked = null;
    }
    if (filterJob !== null && !/^[a-zA-Z0-9_-]+$/.test(filterJob)) throw new Error('404');
    const path = filterJob ? '/api/jobs/' + encodeURIComponent(filterJob) + '/clips?mode=feed' : '/api/feed';
    const { clips, historyCount: count, opinionCount: ratings } = await (await api(path)).json();
    if (!Array.isArray(clips) || !clips.every(c => c.jobId && typeof c.id === 'string' && (!filterJob || c.jobId === filterJob))) {
      throw new Error('Invalid feed');
    }
    const current = new Map(clips.map((clip, i) => [key(clip), i + 1]));
    const moved = clips.filter((clip, i) => positions.has(key(clip)) && positions.get(key(clip)) !== i + 1).length;
    const cards = clips.map((clip, i) => renderCard(clip, i, clips.length));
    clearFeed();
    historyCount = count ?? 0;
    opinionCount = ratings ?? 0;
    $('#refresh').classList.remove('changed');
    feed.replaceChildren(...cards);
    feed.scrollTo({ top: 0, behavior: 'instant' });
    for (const card of cards) {
      nearby.observe(card);
      playing.observe(card.querySelector('video'));
    }
    empty.hidden = Boolean(cards.length);
    $('nav').hidden = !cards.length;
    $('.steps').hidden = cards.length < 2;
    if (!cards.length) state('Сцен пока нет', 'Выберите другое видео или вернитесь после обработки фильма.');
    else if (positions.size || reset) {
      const marked = !reset && clips.find(clip => key(clip) === lastMarked);
      if (marked && current.get(lastMarked) !== positions.get(lastMarked)) {
        const movie = marked.jobTitle || 'Видео';
        toast('«' + movie + '» · ' + stamp(marked.start) + ' · Место ' + positions.get(lastMarked) + ' → ' + current.get(lastMarked));
      } else {
        const changed = current.size !== positions.size || clips.some(clip => !positions.has(key(clip)));
        const msg = changed ? 'Состав ленты изменился.' : moved ? 'Сменили место ' + moved + ' из ' + clips.length + ' сцен.' : 'Порядок сцен не изменился.';
        toast((reset ? 'История клипов сброшена. ' : 'Лента обновлена. ') + msg);
      }
    }
    positions = current;
    lastMarked = null;
  } catch (error) {
    if (reset && !cleared) toast('Не удалось сбросить историю. Повторите позже.');
    else if (!cleared && feed.childElementCount) toast('Не удалось обновить ленту. Показываем предыдущий порядок.');
    else {
      clearFeed();
      state(filterJob && error.message === '404' ? 'Видео недоступно' : 'Не удалось открыть ленту',
        (cleared ? 'История клипов сброшена. ' : '') + 'Повторите попытку или выберите другое видео.');
    }
  } finally {
    busy = feed.inert = $('#refresh').disabled = $('#history').disabled = false;
    feed.setAttribute('aria-busy', 'false');
    updateNav();
  }
}

$('#refresh').onclick = $('#retry').onclick = () => reload();
$('#history').onclick = () => {
  pauseOthers();
  $('#history-count').textContent = 'При последнем обновлении учтено действий с клипами — ' + historyCount + ', оценок фильмов — ' + opinionCount + '.';
  $('dialog').showModal();
};
$('#close').onclick = () => $('dialog').close();
$('#reset').onclick = () => {
  $('dialog').close();
  reload(true);
};
reload();
