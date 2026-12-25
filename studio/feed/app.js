import {categories} from '../genres.js';
import {trackFeed} from './engagement.js';
import {createDelivery} from './delivery.js';
import {tastePicker} from './taste.js';
import {movieSuggestions} from './movie-suggestions.js';

const $ = selector => document.querySelector(selector);
const feed = $('#feed');
const template = $('#card-template');
const empty = $('#empty');
const query = new URLSearchParams(location.search);
const filterJob = query.get('job');
const wholeFilm = filterJob && query.get('film') === '1';
const modern = !filterJob && query.get('collection') === 'modern';
const favorites = !filterJob && query.get('taste') === 'genres';
function feedHref(recent, focus) {
  const params = new URLSearchParams();
  if (recent) params.set('collection', 'modern');
  if (focus) params.set('taste', 'genres');
  return '/feed/' + (params.size ? '?' + params : '');
}
let hasModern = false;
let supportedGroups = 0;
let favoredLabels = [];
const pagination = $('#pagination');
const loadButton = $('#loadMore');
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
let allClips = [];
let funnel = null;
const hiddenFilms = new Map();
const rejectedFilms = new Set();
let filterFilm;
let changing = false;
let cursor = null;
let pageTotal = null;
let suppressed = 0;
let pageRequest = null;
let pageError = '';
let manualOnly = false;
let queuedSteps = 0;
let targetClip = null;
const usedCursors = new Set();
const engagementPath = '/api/feed/engagement';
let profile;
const delivery = createDelivery(api, () => profile);
const engagement = trackFeed(feed, () => !busy && !changing && !targetClip, body =>
  api(engagementPath, {method: 'POST', keepalive: true, signal: AbortSignal.timeout(3000),
    headers: {'Content-Type': 'application/json'}, body: JSON.stringify(body)}), delivery.show);
const changes = typeof BroadcastChannel === 'function' ? new BroadcastChannel('cinatra:feed:change') : null;
let stale = false;
function syncTabs() {
  if (stale && !busy && !changing && !document.hidden && !$('dialog[open]')) {
    stale = false;
    reload();
  }
}
changes?.addEventListener('message', event => {
  if (profile && event.data === profile) { stale = true; picks.changed(); syncTabs(); }
});
document.addEventListener('visibilitychange', syncTabs);
document.addEventListener('close', syncTabs, true);
const suggestions = !filterJob && !modern && !favorites ? movieSuggestions({
  api, delivery, hide: hideSuggestion,
  blocked: () => busy || changing || targetClip || document.querySelector('dialog[open]'),
  hidden: id => hiddenFilms.has('movie:' + id)
}) : null;
const filmKey = clip => clip.filmKey || (clip.movieId ? 'movie:' + clip.movieId : 'file:' + clip.jobId);
const plural = new Intl.PluralRules('ru');
const total = (n, forms) => n + ' ' + forms[plural.select(n)];

function toast(message, undo = null) {
  clearTimeout(toastTimer);
  $('#toast').hidden = !message;
  $('#toast-message').textContent = message;
  const button = $('#undo');
  button.hidden = !undo;
  button.onclick = undo;
  if (!message) return;
  function expire() {
    if (undo && (button === document.activeElement || $('#toast').matches(':hover'))) {
      toastTimer = setTimeout(expire, 2000);
    } else $('#toast').hidden = true;
  }
  toastTimer = setTimeout(expire, undo ? 10000 : 4000);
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

async function api(path, options = {}, expected = profile) {
  const headers = {...options.headers, 'X-Feed-Profile': expected || 'current'};
  if (window.self !== window.top) headers['X-Feed-Embed'] = '1';
  const send = () => fetch(path, {cache: 'no-store', signal: AbortSignal.timeout(15000), ...options, headers});
  let response = await send();
  // A proxy may have omitted the frame navigation headers. Retry a bootstrap
  // read once after the server sets the partitioned cookie.
  if (response.status === 428 && !expected && !options.method) response = await send();
  if (!response.ok) throw new Error(String(response.status));
  profile ||= response.headers.get('x-feed-profile');
  return response;
}

async function readPage(after, signal) {
  if (filterJob !== null && !/^[a-zA-Z0-9_-]+$/.test(filterJob)) throw new Error('404');
  const path = filterJob ? '/api/jobs/' + encodeURIComponent(filterJob) + '/clips?mode=feed&limit=12' + (wholeFilm ? '&film=1' : '') : '/api/feed?limit=12' + (modern ? '&collection=modern' : '') + (favorites ? '&taste=genres' : '');
  const response = await api(path + (after ? '&cursor=' + encodeURIComponent(after) : ''), signal ?
    { signal: AbortSignal.any([signal, AbortSignal.timeout(15000)]) } : {});
  const data = await response.json();
  const { clips, hiddenFilms: hidden = [], page } = data;
  if (!Array.isArray(clips) || !clips.every(c => c && typeof c.jobId === 'string' && c.jobId &&
      typeof c.id === 'string' && c.id && (!filterJob || (wholeFilm ? c.filmKey && c.filmKey === data.filmKey : c.jobId === filterJob))) ||
      !Array.isArray(hidden) || !hidden.every(item => item && typeof item.filmKey === 'string') ||
      (page != null && (!countIsValid(page.total) ||
        !(page.nextCursor === null || typeof page.nextCursor === 'string' && page.nextCursor)))) {
    throw new Error('Invalid feed');
  }
  return data;
}

// Server order is authoritative within a page. Never replace a loaded clip
// (including its current reaction and video) when a later page overlaps.
function mergePage({ clips, page, hiddenFilms: hidden = [] }) {
  const keys = new Set(allClips.map(key));
  for (const clip of clips) {
    const id = key(clip);
    if (keys.has(id)) continue;
    allClips.push(clip);
    keys.add(id);
  }
  for (const item of hidden) {
    hiddenFilms.set(item.filmKey, item.title || 'Без названия');
    if (item.rejected) rejectedFilms.add(item.filmKey);
    else rejectedFilms.delete(item.filmKey);
  }
  cursor = page?.nextCursor ?? null;
  pageTotal = page?.total ?? null;
  pageError = usedCursors.has(cursor) ? 'expired' : '';
}

function cancelPage() {
  pageRequest?.abort();
  pageRequest = null;
  queuedSteps = 0;
  targetClip = null;
}

// Serialize clicks with the next refresh. A reaction supersedes the opposite
// reaction on the server, so switching takes a single write.
function record({ jobId, id: clipId, display }, type) {
  pending = pending.then(async () => {
    await api('/api/events', {
      method: 'POST', keepalive: true,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jobId, clipId, type, display: ['select', 'deselect'].includes(type) ? display : undefined }),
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
  if (clip.selected) return 'Вы отметили эту сцену. Будем чаще предлагать похожие.';
  if (clip.seen) return 'Вы уже открывали эту сцену. Просмотренные клипы получают меньший приоритет.';
  if (clip.genreMatch) return 'Повысили балл фильма за общий жанр трёх ваших последних лайков.';
  if (clip.visualPromotion) return 'Эта сцена поднялась среди близких по баллу благодаря сходству кадров с вашими любимыми жанрами.';
  if (clip.affinity > .01) return 'Ваши просмотры и предпочтения повысили оценку сцены.';
  if (clip.affinity < -.01) return 'Сцена получила меньше баллов с учётом ваших отметок.';
  return 'Учитываем содержание сцены, качество кадра и сведения о фильме.';
}

function reactions(card, clip) {
  const yes = card.querySelector('.interest');
  const no = card.querySelector('.dislike');
  function paint() {
    yes.setAttribute('aria-pressed', String(Boolean(clip.selected)));
    yes.title = clip.selected ? 'Снять отметку «Интересно»' : 'Чаще показывать похожие сцены';
    if (card.contains(yes)) card.querySelector('.context').textContent = context(clip);
  }
  async function choose(type) {
    yes.disabled = no.disabled = true;
    if (await record(clip, type)) {
      lastMarked = key(clip);
      clip.selected = type === 'select';
      paint();
      if (card.isConnected) toast((clip.selected ? 'Отметка сохранена.' : 'Отметка снята.') + ' Обновите ленту, чтобы увидеть изменения.');
    }
    yes.disabled = no.disabled = false;
  }
  yes.onclick = () => choose(clip.selected ? 'deselect' : 'select');
  no.onclick = event => hideFilm(clip, event.detail === 0);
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
    if (!card.isConnected || busy || document.hidden || $('dialog[open]') || video.paused) return video.pause();
    if (opened) return;
    opened = true;
    video.controls = true;
    overlay.hidden = true;
    record(clip, 'open').then(saved => { if (saved) { seen.hidden = false; clip.seen = true; } });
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
    if (!video || !img) continue;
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
window.addEventListener('pageshow', event => { if (event.persisted) reload(); });

// Keep a stable scroll target per delivered scene, but allocate a real player,
// controls and observers only for a small window around the viewport.
const mounted = new Set();
const slots = new WeakMap();
let ordered = [];
let counterTotal;

function slot(clip, index) {
  const card = template.content.firstElementChild.cloneNode(false);
  card.dataset.job = clip.jobId;
  card.dataset.id = clip.id;
  card.dataset.film = filmKey(clip);
  slots.set(card, clip);
  card.dataset.index = index;
  card.setAttribute('aria-label', (clip.jobTitle || 'Видео') + ' · Место ' + (index + 1));
  return card;
}

function renderCard(card, compare) {
  if (!card || mounted.has(card)) return;
  const clip = slots.get(card);
  if (!clip) return;
  const index = Number(card.dataset.index), count = ordered.length;
  const contents = template.content.firstElementChild.cloneNode(true);
  card.replaceChildren(...contents.childNodes);
  const find = selector => card.querySelector(selector);
  const number = clip.id.match(/^c(\d+)$/)?.[1];
  const title = number ? 'Сцена ' + number : clip.title || 'Фрагмент';
  const movie = clip.jobTitle || 'Без названия';
  if (clip.movieId) {
    const link = document.createElement('a');
    link.textContent = movie;
    link.href = '/movies/?movie=' + encodeURIComponent(clip.movieId);
    link.title = 'Открыть карточку фильма и все доступные сцены';
    const arrow = find('.scope svg').cloneNode(true);
    arrow.setAttribute('aria-hidden', 'true');
    link.append(arrow);
    find('h2').append(link);
  } else find('h2').textContent = movie;
  find('.source span').textContent = title + (clip.features?.hasAudio === false ? ' · Без звука' : '');
  if (clip.exploration === true) {
    const tag = document.createElement('span');
    tag.className = 'exploration';
    tag.textContent = 'Открытие';
    find('.source').append(tag);
  }
  find('video').setAttribute('aria-label', movie + ' · ' + title);
  setCounter(card, index, count);
  const prior = positions.get(key(clip));
  const change = find('.change');
  if (compare && prior && prior !== index + 1) {
    change.classList.add(prior > index + 1 ? 'up' : 'down');
    change.textContent = (prior > index + 1 ? '↑' : '↓') + ' с ' + prior + '-го';
    change.setAttribute('aria-label', 'Прежнее место ' + prior);
  } else if (compare && positions.size && !prior) change.textContent = 'Новое';
  const origin = clip.sourceStartSec || 0;
  find('.time').textContent = stamp(origin + clip.start) + ' – ' + stamp(origin + clip.end);
  if (modern || (hasModern && !filterJob)) {
    const toggle = document.createElement('a');
    toggle.href = feedHref(!modern, favorites);
    toggle.className = 'collection-toggle';
    toggle.textContent = modern ? 'XXI век ×' : 'XXI век';
    toggle.setAttribute('aria-label', modern ? 'Снять фильтр XXI века' : 'Смотреть кино XXI века');
    toggle.title = modern ? 'Вернуться в общую ленту' : 'Смотреть современные фильмы в Studio';
    find('.source').append(toggle);
  }
  if (!filterJob) {
    const control = document.createElement('button');
    control.className = 'taste-toggle';
    control.textContent = !favorites ? 'Мой вкус' : !supportedGroups ? 'Жанры · нет совпадений'
      : favoredLabels.length === 1 ? favoredLabels[0] + ' ✓' : 'Любимые жанры ✓';
    control.setAttribute('aria-haspopup', 'dialog');
    control.setAttribute('aria-label', 'Настроить любимые жанры');
    control.setAttribute('aria-pressed', String(favorites));
    control.onclick = showTaste;
    find('.source').append(control);
  }
  find('.caption').textContent = clip.synopsis || clip.reason || clip.title || '';
  const score = Number.isFinite(clip.score) ? 'Оценка ленты ' + Math.round(100 * clip.score) + ' из 100. ' : '';
  const source = clip.movieId ? ' · MovieLens № ' + clip.movieId : '';
  const why = find('.why');
  const notes = document.createElement('p');
  notes.className = 'short-screen-caption';
  notes.textContent = find('.caption').textContent;
  why.append(notes);
  function reason(rank, text) {
    const row = document.createElement('p');
    if (rank) {
      const strong = document.createElement('strong');
      strong.textContent = rank;
      row.append(strong);
    }
    row.append(text);
    why.append(row);
  }
  if (funnel && Number.isSafeInteger(clip.sourceRank) && clip.sourceRank > 0) {
    reason('Место фильма · ' + clip.sourceRank, clip.sourceReason || '');
  }
  if (clip.synopsis && clip.reason) reason('Признаки сцены', clip.reason);
  const sceneRank = funnel && Number.isSafeInteger(clip.sceneRank) && clip.sceneRank > 0;
  reason(sceneRank ? 'Место среди сцен фильма · ' + clip.sceneRank : '',
    score + (clip.rankReason || 'Порядок меняется при обновлении ленты.') + source);
  if (!filterJob) {
    find('.open-funnel').hidden = false;
    find('.open-funnel').onclick = showFunnel;
  }
  if (clip.shared) find('.studio').hidden = true;
  else find('.studio').href = studioURL(clip.jobId) + '&clip=' + encodeURIComponent(clip.id);
  find('.similar').href = '/find.html?' + new URLSearchParams({like:clip.jobId,clip:clip.id});
  find('.scope span').textContent = filterJob ? 'Все видео' : 'Сцены фильма';
  find('.scope').title = filterJob ? 'Вернуться в общую ленту' : 'Только сцены этого фильма';
  if (!filterJob) find('.scope').href = '/feed/?job=' + encodeURIComponent(clip.jobId) + (clip.multipart ? '&film=1' : '');
  attribution(find('.credit'), clip);
  reactions(card, clip);
  player(card, clip);
  engagement.bind(card, clip);
  nearby.observe(card);
  playing.observe(find('video'));
  mounted.add(card);
}

function releaseCard(card) {
  if (!mounted.delete(card)) return;
  nearby.unobserve(card);
  playing.unobserve(card.querySelector('video'));
  card.release?.();
  delete card.release;
  card.replaceChildren();
}

function windowAround(card, compare = false) {
  const count = ordered.length;
  const index = Number(card?.dataset.index || 0);
  const start = Math.max(0, index - 5), end = Math.min(count, index + 6);
  // Keep the first page and the last position as instant navigation anchors.
  const head = Math.min(count, count <= 36 ? count : 12);
  for (const node of mounted) {
    const i = Number(node.dataset.index);
    if (i >= head && i !== count - 1 && (i < start || i >= end) &&
        !node.contains(document.activeElement)) releaseCard(node);
  }
  for (let i = 0; i < head; i++) renderCard(ordered[i], compare);
  for (let i = Math.max(head, start); i < end; i++) renderCard(ordered[i], compare);
  renderCard(ordered[count - 1], compare);
}

function setCounter(card, index, count) {
  card.dataset.index = index;
  const label = card.querySelector('.counter');
  const size = cursor ? pageTotal : count;
  const text = 'Место ' + (index + 1) + (size >= count ? ' из ' + size : '');
  if (label.textContent !== text) label.textContent = text;
}

function canContinue() {
  return Boolean(cursor && !(filterJob && hiddenFilms.has(filterFilm)));
}

function showPageStatus(remaining) {
  const more = canContinue();
  const state = !more ? 'end' : pageError || (pageRequest ? 'loading' : 'idle');
  const status = $('#pageStatus');
  const show = !busy && (remaining === 0 && (more || feed.childElementCount > 0) ||
    more && (targetClip || pageError && remaining <= 3));
  if (!show && document.activeElement === loadButton) focusCurrent();
  pagination.hidden = !show;
  pagination.dataset.state = state;
  if (!show) return;
  const [message, label] = {
    idle: ['', 'Загрузить ещё'],
    loading: [targetClip ? 'Ищем сцену…' : 'Загружаем…', !visibleCard || remaining || queuedSteps ? '' : 'Дальше'],
    error: ['Сбой загрузки', 'Повторить'],
    expired: ['Лента устарела', 'Обновить'],
    end: ['Конец ленты', ''],
  }[state];
  if (status.textContent !== message) status.textContent = message;
  if (!label && document.activeElement === loadButton) focusCurrent();
  loadButton.hidden = !label;
  loadButton.disabled = changing;
  if (loadButton.textContent !== label) loadButton.textContent = label;
}

function updateNav() {
  if (busy) return;
  const box = feed.getBoundingClientRect();
  const card = document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2)?.closest('.card') ||
    (visibleCard?.isConnected ? visibleCard : feed.firstElementChild);
  if (card !== visibleCard) {
    visibleCard?.removeAttribute('aria-current');
    renderCard(card);
    engagement.activate(card);
    windowAround(card);
    visibleCard = card;
    if (card) {
      card.setAttribute('aria-current', 'true');
      const shared = card.querySelector('.studio').hidden;
      $('.brand').href = shared ? '/' : studioURL(card.dataset.job);
      $('.brand').setAttribute('aria-label', shared ? 'CINATRA, на главную' : 'CINATRA, в студию');
      $('nav .studio').hidden = shared;
      $('nav .studio').href = $('.brand').href;
    }
  }
  suggestions?.activate(card);
  const remaining = card ? feed.childElementCount - 1 - Number(card.dataset.index) : 0;
  // Scrolling back from the boundary supersedes any queued forward steps.
  if (remaining) queuedSteps = 0;
  $('#prev').disabled = !card?.previousElementSibling;
  $('#next').disabled = !remaining && (!canContinue() || Boolean(pageError));
  $('.steps').hidden = feed.childElementCount < 2 && !canContinue();
  showPageStatus(remaining);
  if (remaining <= 3 || targetClip) loadMore();
}

function jump(card) {
  renderCard(card);
  const top = feed.scrollTop + card.getBoundingClientRect().top - feed.getBoundingClientRect().top;
  // Smooth scrolling can coalesce successive key presses into a single step.
  feed.scrollTo({ top, behavior: 'instant' });
  updateNav();
}

function step(direction) {
  if (!visibleCard || busy) return;
  targetClip = null;
  if (direction < 0 && queuedSteps) {
    queuedSteps--;
    showPageStatus(0);
    return;
  }
  const next = direction > 0 ? visibleCard.nextElementSibling : visibleCard.previousElementSibling;
  if (!next) {
    if (direction > 0 && canContinue() && !pageError && !changing) {
      queuedSteps++;
      showPageStatus(0);
      loadMore(true);
    }
    return;
  }
  pauseOthers();
  if (feed.contains(document.activeElement)) feed.focus({ preventScroll: true });
  jump(next);
}

loadButton.onclick = () => {
  if (pageError === 'expired') reload();
  else if (pageRequest) step(1);
  else loadMore(true);
};
$('#prev').onclick = () => step(-1);
$('#next').onclick = () => step(1);
feed.addEventListener('scroll', updateNav, { passive: true });
feed.addEventListener('scrollend', updateNav);
// A viewer who starts interacting takes precedence over a deep link which
// is still looking for a scene on a later page.
for (const event of ['pointerdown', 'wheel', 'keydown']) {
  feed.addEventListener(event, () => { targetClip = null; }, { passive: true });
}
window.addEventListener('resize', updateNav);
window.addEventListener('keydown', event => {
  if ($('dialog[open]') || event.target.matches('video') || event.altKey || event.ctrlKey || event.metaKey) return;
  if (['ArrowDown', 'PageDown', 'ArrowUp', 'PageUp'].includes(event.key)) {
    event.preventDefault();
    step(event.key.endsWith('Down') ? 1 : -1);
  }
});

function state(title, message = '', loading = false) {
  empty.hidden = false;
  $('#empty-funnel').hidden = true;
  $('#retry').hidden = false;
  $('#restore-empty').hidden = true;
  empty.querySelector('h1').textContent = title;
  empty.querySelector('p').textContent = message;
  empty.querySelector('.spin').hidden = !loading;
  empty.querySelector('div').hidden = loading;
  $('#fallback').href = filterJob || modern ? '/feed/' : '/movies/';
  $('#fallback').textContent = filterJob || modern ? 'Все видео' : 'В каталог';
}

function clearFeed() {
  suggestions?.reset();
  engagement.activate(null);
  nearby.disconnect();
  playing.disconnect();
  for (const card of mounted) releaseCard(card);
  ordered = [];
  visibleCard = null;
  feed.replaceChildren();
  $('nav').hidden = true;
  $('.brand').href = '/';
  $('.brand').setAttribute('aria-label', 'CINATRA, на главную');
  for (const size of document.querySelectorAll('.feed-size')) size.hidden = true;
}

function shownClips() {
  return allClips.filter(clip => !hiddenFilms.has(filmKey(clip)));
}

function updateSummary(clips) {
  const movies = new Set(clips.map(filmKey)).size;
  // A 12-card first page is not the library. Use the complete visible slate
  // while it matches this page. On a local hide, wait for the next server total.
  const exact = canContinue() && Number.isSafeInteger(pageTotal) && pageTotal >= clips.length &&
    (filterJob || (pageTotal === funnel?.scenes && Number.isSafeInteger(funnel.films) &&
      funnel.films >= movies && funnel.films <= pageTotal));
  const filmCount = exact ? (filterJob ? 1 : funnel.films) : movies;
  for (const size of document.querySelectorAll('.feed-size')) {
    size.hidden = false;
    size.textContent = (!exact && canContinue() ? 'Загружено ' : '') +
      total(filmCount, { one: 'фильм', few: 'фильма', many: 'фильмов' }) +
      ' · ' + total(exact ? pageTotal : clips.length, { one: 'клип', few: 'клипа', many: 'клипов' });
    size.title = exact ? 'Локальные видео в этой ленте. Загружено клипов — ' + clips.length : '';
  }
  $('#loaded-clips').textContent = 'Из них в ленте уже ' +
    total(clips.length, { one: 'клип', few: 'клипа', many: 'клипов' }) + '.';
  $('#history').classList.toggle('has-hidden', hiddenFilms.size > 0);
  $('#history').title = hiddenFilms.size ? 'Скрыто фильмов — ' + hiddenFilms.size : 'История клипов';
}

function showEmpty() {
  const single = filterJob && hiddenFilms.has(filterFilm);
  if (canContinue()) {
    const loading = !pageError && !manualOnly;
    state(loading ? 'Подбираем следующие сцены…' : 'Загруженные сцены закончились',
      loading ? '' : 'Продолжите загрузку или обновите ленту.', loading);
    $('#retry').hidden = true;
    return;
  }
  if (!single && (filterJob || !hiddenFilms.size)) {
    if (suppressed) state('Все доступные сцены уже показаны',
      'Сцены возвращаются в ленту через сутки после показа. Чтобы увидеть их раньше, сбросьте историю.');
    else state('Сцен пока нет', 'Выберите другое видео или вернитесь после обработки фильма.');
    return;
  }
  state(single ? 'Фильм скрыт' : 'В ленте не осталось клипов', single ?
    'Все его клипы скрыты на 7 дней. Верните фильм или посмотрите другие видео.' :
    'Фильмы скрыты на 7 дней. Вы можете вернуть их в ленту в любой момент.');
  $('#retry').hidden = true;
  const button = $('#restore-empty');
  button.hidden = false;
  const rejected = single && rejectedFilms.has(filterFilm);
  button.textContent = single ? (rejected ? 'Снять «Не моё» и вернуть фильм' : 'Вернуть фильм') : 'Скрытые фильмы';
  button.onclick = single ? () => restoreFilm(filterFilm, null, rejected) : showHistory;
}

// Appending a page never rebuilds prior media or reattaches their observers.
// Reconcile by key on hides, undos and server-side changes to older pages.
function syncLocalCards(clips, append) {
  const count = clips.length, total = cursor ? pageTotal : count;
  if (append && ordered.length <= count && ordered.every((card, i) => slots.get(card) === clips[i])) {
    const batch = clips.slice(ordered.length).map((clip, i) => slot(clip, ordered.length + i));
    ordered.push(...batch);
    feed.append(...batch);
    if (total !== counterTotal) for (const node of mounted) setCounter(node, Number(node.dataset.index), count);
    return ordered;
  }
  const retained = new Map(ordered.map(node => [slots.get(node), node]));
  const cards = clips.map((clip, i) => {
    const node = retained.get(clip) || slot(clip, i);
    retained.delete(clip);
    if (Number(node.dataset.index) !== i) {
      node.dataset.index = i;
      node.setAttribute('aria-label', (clip.jobTitle || 'Видео') + ' · Место ' + (i + 1));
    }
    if (mounted.has(node)) {
      setCounter(node, i, count);
      if (!append) {
        const change = node.querySelector('.change');
        change.textContent = '';
        change.removeAttribute('aria-label');
      }
    }
    return node;
  });
  for (const node of retained.values()) {
    releaseCard(node);
    node.remove();
  }
  // Removing a film leaves relative order intact. Never detach a retained video.
  let next = feed.firstElementChild;
  for (const node of cards) {
    if (node === next) next = next.nextElementSibling;
    else feed.insertBefore(node, next);
  }
  return cards;
}

// Keep the last server order in memory while applying local hides. An undo or
// failed write can then put the exact clip back without another ranking request.
function mount(clips, target, mode = 'local') {
  let cards;
  if (mode === 'refresh' || !clips.length) {
    cards = clips.map((clip, i) => slot(clip, i));
    clearFeed();
    feed.replaceChildren(...cards);
  } else {
    cards = syncLocalCards(clips, mode === 'append');
  }
  ordered = cards;
  counterTotal = cursor ? pageTotal : clips.length;
  windowAround(visibleCard, mode === 'refresh');
  updateSummary(clips);
  positions = new Map(clips.map((clip, i) => [key(clip), i + 1]));
  empty.hidden = Boolean(cards.length);
  if (!cards.length) {
    showEmpty();
    $('#empty-funnel').hidden = !funnel;
    updateNav();
    return;
  }
  $('nav').hidden = false;
  if (mode === 'append' && !target && visibleCard?.isConnected) updateNav();
  else jump(cards[positions.get(target) - 1] || cards[0]);
}

// A deep link identifies a scene by both upload and clip. A clip id alone
// (e.g. c01) may identify many different films.
function findTarget(clips) {
  if (!targetClip) return;
  const match = clips.find(targetClip);
  if (match || !canContinue()) targetClip = null;
  return match && key(match);
}

async function loadMore(manual = false) {
  if (busy || changing || pageRequest || !canContinue() || pageError === 'expired' ||
      (!manual && (pageError || manualOnly))) return;
  const request = pageRequest = new AbortController();
  pageError = '';
  manualOnly = false;
  const before = feed.childElementCount;
  if (!before) showEmpty();
  showPageStatus(visibleCard ? before - 1 - Number(visibleCard.dataset.index) : 0);
  let data;
  try {
    data = await readPage(cursor, request.signal);
  } catch (error) {
    if (pageRequest !== request) return;
    pageRequest = null;
    pageError = error.message === '410' ? 'expired' : 'error';
    if (!before) showEmpty();
    updateNav();
    return;
  }
  if (pageRequest !== request) return;
  pageRequest = null;
  usedCursors.add(cursor);
  mergePage(data);
  const clips = shownClips();
  // Avoid automatically following a chain of empty or overlapping pages.
  manualOnly = clips.length <= before;
  let target = findTarget(clips);
  if (queuedSteps && clips.length > before) {
    const steps = Math.min(queuedSteps, clips.length - before);
    target = key(clips[before + steps - 1]);
    queuedSteps -= steps;
    pauseOthers();
    if (feed.contains(document.activeElement)) feed.focus({ preventScroll: true });
  }
  if (!canContinue()) queuedSteps = 0;
  mount(clips, target, 'append');
}

function focusCurrent() {
  if (visibleCard) feed.focus({ preventScroll: true });
  else if (!$('#restore-empty').hidden) $('#restore-empty').focus();
  else $('#retry').focus();
}

function setChanging(value) {
  changing = value;
  for (const button of document.querySelectorAll('#refresh,#history,#stats,#restore-empty,#undo,.reactions button,.hide-suggestion')) {
    button.disabled = value;
  }
  suggestions?.sync();
  if (!value) queueMicrotask(syncTabs);
}

async function hideFilm(clip, keyboard) {
  if (busy || changing) return;
  cancelPage();
  setChanging(true);
  const id = filmKey(clip);
  const original = key(clip);
  // Persist the intent and start sending it while handling this click.
  // Do not queue it behind a slow play/open or finish notification.
  const saving = delivery.hide(clip).catch(() => false);
  const clips = shownClips();
  const i = clips.indexOf(clip);
  // If both neighbours are equally close, continue forwards.
  let next;
  for (let delta = 1; delta < clips.length && !next; delta++) {
    next = [clips[i + delta], clips[i - delta]].find(other => other && filmKey(other) !== id);
  }
  // The unrequested tail may contain any number of scenes from this film.
  const previousTotal = pageTotal;
  pageTotal = null;
  hiddenFilms.set(id, clip.jobTitle || 'Без названия');
  mount(shownClips(), next && key(next));
  if (visibleCard) focusCurrent();
  toast('Скрываем фильм…');
  const saved = await saving;
  setChanging(false);
  if (!saved) {
    pageTotal = previousTotal;
    hiddenFilms.delete(id);
    mount(shownClips(), original);
    visibleCard?.querySelector('.dislike').focus({ preventScroll: true });
    toast('Не удалось скрыть фильм. Его клипы снова в ленте.');
    return;
  }
  $('#refresh').classList.add('changed');
  changes?.postMessage(profile);
  updateNav();
  lastMarked = null;
  toast('Все клипы фильма скрыты на 7 дней', () => restoreFilm(id, original));
  if (keyboard) $('#undo').focus({ preventScroll: true });
}

async function hideSuggestion(movie, keyboard) {
  if (changing || busy) return false;
  setChanging(true);
  const id = 'movie:' + movie.id;
  const saved = await delivery.hideMovie(movie.id).catch(() => false);
  if (saved) {
    hiddenFilms.set(id, movie.title);
    changes?.postMessage(profile);
    toast('«' + movie.title + '» скрыт на 7 дней', () => restoreFilm(id));
    if (keyboard) $('#undo').focus({preventScroll: true});
  } else toast('Не удалось скрыть фильм. Попробуйте ещё раз.');
  setChanging(false);
  return saved;
}

async function restoreFilm(id, anchor, clearRating = false) {
  if (busy || changing) return;
  $('#history-dialog').close();
  cancelPage();
  setChanging(true);
  updateNav();
  toast('Возвращаем фильм…');
  let hasLocal = true, replacement;
  const suggestion = id.startsWith('movie:') && suggestions?.display(id.slice(6));
  try {
    await Promise.all([pending, delivery.flush()]);
    const displays = allClips.filter(clip => filmKey(clip) === id).map(clip => clip.display || clip.delivery);
    const response = await api('/api/feed/restore', {
      method: 'POST', keepalive: true,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ filmKey: id, ...(clearRating ? {clearRating} : {}), displays: displays.length <= 256 ? displays : [],
        ...(suggestion ? {showCard: true, surface: 'feed', previousDisplay: suggestion} : {}) }),
    });
    const {replacements, local, display} = await response.json();
    replacement = display;
    hasLocal = local !== false;
    const fresh = new Map(replacements?.map(({previous,current}) => [previous,current]));
    // A stale or revoked card must be resolved by the server. Never resurrect
    // an old grant or silently count the same impression twice.
    allClips = allClips.filter(clip => {
      if (filmKey(clip) !== id) return true;
      const field = clip.display ? 'display' : 'delivery';
      const next = fresh.get(clip[field]);
      if (!next) return false;
      clip[field] = next;
      return true;
    });
  } catch {
    setChanging(false);
    updateNav();
    toast('Не удалось вернуть фильм. Повторите попытку в истории.');
    $('#history').focus();
    return;
  }
  setChanging(false);
  changes?.postMessage(profile);
  hiddenFilms.delete(id);
  rejectedFilms.delete(id);
  if (clearRating) opinionCount = Math.max(0, opinionCount - 1);
  if (!filterJob && !hasLocal && id.startsWith('movie:')) {
    suggestions?.restore(id.slice(6), replacement);
    toast('Фильм снова доступен в «Кино».');
    updateNav();
    return;
  }
  pageTotal = null;
  const cached = allClips.find(clip => filmKey(clip) === id);
  if (cached) {
    mount(shownClips(), anchor || key(cached));
    $('#refresh').classList.add('changed');
  } else if (!await reload(false, id)) return;
  toast('Фильм возвращён в ленту.');
  focusCurrent();
}

async function reload(reset = false, restored = null) {
  if (busy || changing) return false;
  // A refresh deliberately excludes a shown clip. Resolve explicit deep links only once.
  const requestedClip = filterJob && !reset && !visibleCard && query.get('clip');
  cancelPage();
  suggestions?.pause();
  pagination.hidden = true;
  busy = feed.inert = $('#refresh').disabled = $('#history').disabled = $('#stats').disabled = $('#restore-empty').disabled = true;
  feed.setAttribute('aria-busy', 'true');
  toast('');
  pauseOthers();
  let cleared = false;
  try {
    await Promise.all([pending, engagement.flush(), delivery.flush()]);
    if (reset) {
      await api('/api/events', { method: 'DELETE' });
      changes?.postMessage(profile);
      engagement.reset();
      cleared = true;
      historyCount = 0;
      lastMarked = null;
      hiddenFilms.clear();
    }
    const data = await readPage();
    const { clips, historyCount: count, opinionCount: ratings } = data;
    suppressed = data.suppressed || 0;
    usedCursors.clear();
    manualOnly = false;
    allClips = [];
    hiddenFilms.clear();
    rejectedFilms.clear();
    mergePage(data);
    hasModern = data.hasModern === true;
    supportedGroups = data.page?.supportedGroups ?? 0;
    favoredLabels = (data.page?.matchedLabels ?? []).map(label => Object.hasOwn(categories,label) ? categories[label] : label);
    $('#empty-taste').hidden = !favorites;
    $('#empty-taste').href = feedHref(modern, false);
    funnel = !filterJob && data.funnel && typeof data.funnel === 'object' ? data.funnel : null;
    filterFilm = data.filmKey || (clips.length ? filmKey(clips[0]) : null);
    historyCount = count ?? 0;
    opinionCount = ratings ?? 0;
    $('#refresh').classList.remove('changed');
    const visible = shownClips();
    const previous = positions;
    if (requestedClip) targetClip = clip => clip.jobId === filterJob && clip.id === requestedClip;
    else if (restored && !filterJob) targetClip = clip => filmKey(clip) === restored;
    mount(visible, findTarget(visible), 'refresh');
    if (visible.length && !restored && (previous.size || reset)) {
      const marked = !reset && visible.find(clip => key(clip) === lastMarked);
      if (marked && previous.has(lastMarked) && positions.get(lastMarked) !== previous.get(lastMarked)) {
        const movie = marked.jobTitle || 'Видео';
        toast('«' + movie + '» · ' + stamp(marked.start) + ' · Место ' + previous.get(lastMarked) + ' → ' + positions.get(lastMarked));
      } else {
        const changed = (!cursor && positions.size !== previous.size) || visible.some(clip => !previous.has(key(clip)));
        const moved = visible.filter((clip, i) => previous.has(key(clip)) && previous.get(key(clip)) !== i + 1).length;
        const msg = changed ? 'Состав ленты изменился.' : moved ? 'Сменили место ' + moved + ' из ' + visible.length + ' сцен.' :
          cursor ? 'Порядок первых сцен не изменился.' : 'Порядок сцен не изменился.';
        toast((reset ? 'История клипов сброшена. ' : 'Лента обновлена. ') + msg);
      }
    }
    lastMarked = null;
    return true;
  } catch (error) {
    if (error.message === '428') {
      clearFeed();
      state('Не удалось сохранить профиль', 'Разрешите cookie или откройте ленту в отдельном окне.');
    } else if (reset && !cleared) toast('Не удалось сбросить историю. Повторите позже.');
    else if (!cleared && feed.childElementCount) {
      updateSummary(shownClips());
      toast((restored ? 'Фильм возвращён. ' : '') + 'Не удалось обновить ленту. Повторите попытку.');
    } else {
      cursor = null;
      allClips = [];
      positions.clear();
      clearFeed();
      state(filterJob && error.message === '404' ? 'Видео недоступно' : 'Не удалось открыть ленту',
        (restored ? 'Фильм возвращён. ' : cleared ? 'История клипов сброшена. ' : '') + 'Повторите попытку или выберите другое видео.');
    }
    return false;
  } finally {
    busy = feed.inert = $('#refresh').disabled = $('#history').disabled = $('#stats').disabled = $('#restore-empty').disabled = false;
    feed.setAttribute('aria-busy', 'false');
    updateNav();
    queueMicrotask(syncTabs);
  }
}

const channelNames = new Map([
  ['ease', 'Сходство оценок (EASE)'], ['collaborative', 'Общая аудитория'],
  ['neighbors', 'Зрители с похожим вкусом'], ['returning', 'Выбор постоянных зрителей'],
  ['titles', 'Название и аудитория'],
  ['extension', 'Ещё по вкусу'],
  ['focus', 'Любимый жанр'],
  ['forecast', 'Прогноз высоких оценок'],
  ['recent', 'Новинки в MovieLens'],
  ['genre', 'Близкие жанры'], ['popular', 'Популярные фильмы'],
  ['discovery', 'Новые открытия'], ['playable', 'Фильмы с клипами'],
]);
const channelHints = {
  titles: 'Ищем похожие названия и проверяем, что оба фильма оценивали одни и те же зрители.',
  extension: 'Эти фильмы понравились зрителям с похожим вкусом и дополняют основные подборки без повторов. Учитываем размер аудитории, год выхода и оценки вернувшихся зрителей.',
  focus: 'Любимый жанр определяем, когда несколько ваших положительных отметок указывают на один и тот же жанр.',
  forecast: 'По прошлым оценкам модель предсказывает, какие фильмы вам понравятся. Балл модели — только прогноз.',
  neighbors: 'Чем больше у вас общих любимых фильмов со зрителем, тем сильнее его выбор влияет на подборку.',
  returning: 'Фильмы, которые зрители высоко оценили спустя время после начала пользования MovieLens.',
  recent: 'Фильмы с высокими оценками, вышедшие в год последней оценки в обучающей выборке MovieLens.'
};
const countIsValid = n => Number.isSafeInteger(n) && n >= 0;
const number = new Intl.NumberFormat('ru-RU', { useGrouping: 'always' });

function counts(node, rows) {
  node.replaceChildren();
  for (const [label, value, hint] of rows) {
    const row = document.createElement('li');
    if (hint) row.title = hint;
    const amount = document.createElement('b');
    amount.textContent = number.format(value);
    row.append(label, amount);
    node.append(row);
  }
}

const picks = tastePicker(async (path, options) => (await api(path, options)).json(), async count => {
  changes?.postMessage(profile);
  stale = false;
  const ok = await reload();
  toast(ok ? (count ? 'Сохранили ' + total(count,{one:'оценку',few:'оценки',many:'оценок'}) + '. Лента обновлена.' : 'Оценки уже в профиле. Лента обновлена.')
    : 'Оценки сохранены. Обновите ленту, когда появится связь.');
});
function showTaste() {
  if (busy || changing) return;
  pauseOthers();
  const dialog = $('#taste-dialog');
  $('#taste-status').textContent = favorites
    ? supportedGroups
      ? favoredLabels.join(' · ') + ' — ' + total(supportedGroups, {one:'фильм получил приоритет',few:'фильма получили приоритет',many:'фильмов получили приоритет'}) + ' в этой подборке. Уже показанные сцены остаются скрытыми.'
      : 'Пока нет совпадений в этой подборке. Сохранили обычный порядок.'
    : 'Сейчас лента учитывает ваши просмотры и оценки. Можно дать любимым жанрам больше веса.';
  $('#apply-taste').href = feedHref(modern, !favorites);
  $('#apply-taste').textContent = favorites ? 'Вернуть обычный порядок' : 'Больше любимых жанров';
  dialog.showModal();
  picks.open();
}
$('#close-taste').onclick = () => $('#taste-dialog').close();

// These counts are a snapshot of two related, but distinct, ranking passes.
// A locally hidden film changes the visible count without rerunning retrieval.
function showFunnel() {
  if (filterJob || busy || changing) return;
  pauseOthers();
  const panel = $('#funnel');
  const f = funnel || {};
  const catalog = f.catalogSize > 0 && [f.catalogSize, f.eligible, f.pool, f.ranked].every(countIsValid);
  const clips = [f.sources, f.films, f.scenes, f.shortlist, f.finalists, f.selected].every(countIsValid);
  const intro = $('#funnel-intro');
  $('.funnel-steps').hidden = !catalog && !clips;
  $('#catalog-stage').hidden = !catalog;
  $('#clip-stage').hidden = !clips;
  $('#funnel-stale').hidden = !(catalog || clips) || !$('#refresh').classList.contains('changed');
  if (!catalog && !clips) {
    intro.textContent = 'Данные об отборе пока недоступны. Попробуйте обновить ленту.';
  } else if (f.personalized === true) {
    intro.textContent = 'При подборе учитываем ваши оценки и действия с клипами.';
  } else {
    intro.textContent = 'Пока показываем общую подборку. Отметьте интересные сцены и обновите ленту.';
  }
  document.querySelectorAll('#channel-details .channel-note').forEach(note => note.remove());
  if (catalog) {
    counts($('#catalog-counts'), [
      ['Всего в каталоге', f.catalogSize],
      ['После фильтров', f.eligible],
      ['Фильмы без повторов', f.pool],
      ['В начале каталога', f.ranked],
    ]);
    const channels = Array.isArray(f.channels) ? f.channels.filter(c =>
      channelNames.has(c?.id) && countIsValid(c.count) && c.count > 0) : [];
    $('#channel-details').hidden = !channels.length;
    $('#channel-details').open = false;
    counts($('#channel-counts'), channels.map(c => [channelNames.get(c.id), c.count, channelHints[c.id]]));
    for (const id of ['focus', 'titles', 'extension']) {
      if (!channels.some(c => c.id === id)) continue;
      const note = document.createElement('p');
      note.className = 'channel-note';
      note.textContent = channelHints[id];
      $('#channel-details').append(note);
    }
  }
  if (clips) {
    $('#available-clips').textContent = [
      number.format(f.sources) + ' видео',
      total(f.films, { one: 'фильм', few: 'фильма', many: 'фильмов' }),
      total(f.scenes, { one: 'сцена', few: 'сцены', many: 'сцен' }),
    ].join(' · ');
    counts($('#clip-counts'), [
      ['Отобранные фильмы', f.shortlist],
      ['Сцены для сравнения', f.finalists],
      ['В начале ленты', f.selected],
    ]);
    $('#score-details').open = false;
    $('#score-details').hidden = !f.selected;
    $('#selection-note').textContent = f.selected ?
      'Сравниваем до трёх лучших сцен каждого фильма. В начало ленты берём по одной сцене из разных фильмов.' :
      'Сейчас для начала ленты нет подходящих сцен.';
  }
  panel.showModal();
  panel.scrollTop = 0;
}

$('#close-funnel').onclick = () => $('#funnel').close();
$('#empty-funnel').onclick = showFunnel;

async function showStats() {
  if (busy || changing) return;
  pauseOthers();
  const dialog = $('#stats-dialog');
  const status = $('#stats-status');
  $('#stats-scope').hidden = !filterJob;
  $('#stats-help').open = false;
  $('#stats-content').hidden = true;
  status.textContent = 'Собираем статистику…';
  dialog.showModal();
  dialog.scrollTop = 0;
  try {
    const [saved] = await Promise.all([engagement.flush(), pending]);
    const data = await (await api(engagementPath)).json();
    if (!dialog.open) return;
    if (!data.impressions) {
      status.textContent = filterJob ? 'Показов в общей ленте пока нет.' :
        saved ? 'Показов пока нет. Остановитесь на сцене на секунду, чтобы её учесть.' :
        'Пока нет сохранённых показов. Обновите ленту и проверьте подключение.';
      return;
    }
    status.textContent = saved ? '' : 'Часть показов не сохранилась. Обновите ленту, чтобы продолжить сбор.';
    const seconds = Math.floor(data.activeMs / 1000);
    $('#stats-active').textContent = seconds >= 60 ? number.format(Math.floor(seconds / 60)) + ' мин ' + seconds % 60 + ' с' :
      seconds === 0 && data.activeMs > 0 ? '< 1 с' : seconds + ' с';
    $('#stats-coverage').textContent = data.meanCoverage == null ? '—' : Math.round(100 * data.meanCoverage) + '%';
    const rows = $('#stats-rows');
    rows.replaceChildren();
    for (const [label, value] of [
      ['Показы', data.impressions], ['Запуски', data.starts], ['Просмотрено от половины', data.qualified],
      ['Досмотры', data.completed], ['Ранние пропуски', data.skipped], ['Показы с реакцией', data.interacted]
    ]) {
      const key = document.createElement('dt');
      const count = document.createElement('dd');
      key.textContent = label;
      count.textContent = number.format(value);
      rows.append(key, count);
    }
    let classified = 0;
    for (const row of document.querySelectorAll('#stats-segments tbody tr')) {
      const segment = data.segments[row.dataset.segment];
      classified += segment.impressions;
      row.cells[1].textContent = number.format(segment.impressions);
      row.cells[2].textContent = number.format(segment.starts);
      row.cells[3].textContent = segment.completionRate == null ? '—' : Math.round(100 * segment.completionRate) + '%';
    }
    $('#stats-unclassified').hidden = classified === data.impressions;
    $('#stats-content').hidden = false;
  } catch {
    status.textContent = 'Не удалось получить данные. Откройте статистику ещё раз.';
  }
}
$('#stats').onclick = showStats;
$('#close-stats').onclick = () => $('#stats-dialog').close();

function showHistory() {
  if (busy || changing) return;
  pauseOthers();
  $('#history-details').open = false;
  $('#history-count').textContent = 'Последнее обновление учитывает действия с клипами (' + historyCount +
    ') и оценки фильмов (' + opinionCount + ').';
  $('#hidden-title').textContent = hiddenFilms.size ? 'Скрытые фильмы · ' + hiddenFilms.size : 'Скрытые фильмы';
  const list = $('#hidden-list');
  list.replaceChildren();
  $('#nothing-hidden').hidden = Boolean(hiddenFilms.size);
  for (const [id, title] of hiddenFilms) {
    const row = document.createElement('li');
    row.dataset.film = id;
    const label = document.createElement('span');
    label.textContent = title;
    const restore = document.createElement('button');
    const rejected = rejectedFilms.has(id);
    restore.textContent = rejected ? 'Снять «Не моё»' : 'Вернуть';
    restore.setAttribute('aria-label', rejected ? 'Снять «Не моё» и вернуть «' + title + '»' : 'Вернуть «' + title + '» в ленту');
    restore.onclick = () => restoreFilm(id, null, rejected);
    row.append(label, restore);
    list.append(row);
  }
  $('#history-dialog').showModal();
  $('#history-dialog').scrollTop = 0;
}

$('#refresh').onclick = $('#retry').onclick = () => reload();
$('#history').onclick = showHistory;
$('#close').onclick = () => $('#history-dialog').close();
$('#reset').onclick = () => {
  $('#history-dialog').close();
  reload(true);
};
reload();
