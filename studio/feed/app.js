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
let allClips = [];
let funnel = null;
let hiddenFilms = new Map();
let filterFilm;
let changing = false;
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
    if (type !== 'dislike') toast('Действие не сохранилось. Проверьте подключение.');
    return false;
  });
  return pending;
}

function context(clip) {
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
    yes.title = clip.selected ? 'Снять отметку «Интересно»' : 'Чаще показывать похожие сцены';
    card.querySelector('.context').textContent = context(clip);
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

function renderCard(clip, index, count, compare) {
  const card = template.content.firstElementChild.cloneNode(true);
  const find = selector => card.querySelector(selector);
  const number = clip.id.match(/^c(\d+)$/)?.[1];
  const title = number ? 'Сцена ' + number : clip.title || 'Фрагмент';
  const movie = clip.jobTitle || 'Без названия';
  card.dataset.job = clip.jobId;
  card.dataset.id = clip.id;
  card.dataset.film = filmKey(clip);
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
  find('video').setAttribute('aria-label', movie + ' · ' + title);
  find('.counter').textContent = 'Место ' + (index + 1) + ' из ' + count;
  const prior = positions.get(key(clip));
  const change = find('.change');
  if (compare && prior && prior !== index + 1) {
    change.classList.add(prior > index + 1 ? 'up' : 'down');
    change.textContent = (prior > index + 1 ? '↑' : '↓') + ' с ' + prior + '-го';
    change.setAttribute('aria-label', 'Прежнее место ' + prior);
  } else if (compare && positions.size && !prior) change.textContent = 'Новое';
  find('.time').textContent = stamp(clip.start) + ' – ' + stamp(clip.end);
  find('.caption').textContent = clip.reason || clip.title || '';
  const score = Number.isFinite(clip.score) ? 'Оценка ленты ' + Math.round(100 * clip.score) + ' из 100. ' : '';
  const source = clip.movieId ? ' · MovieLens № ' + clip.movieId : '';
  const why = find('.why');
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
  const sceneRank = funnel && Number.isSafeInteger(clip.sceneRank) && clip.sceneRank > 0;
  reason(sceneRank ? 'Место среди сцен фильма · ' + clip.sceneRank : '',
    score + (clip.rankReason || 'Порядок меняется при обновлении ленты.') + source);
  if (!filterJob) {
    find('.open-funnel').hidden = false;
    find('.open-funnel').onclick = showFunnel;
  }
  if (clip.shared) find('.studio').hidden = true;
  else find('.studio').href = studioURL(clip.jobId);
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
  const shared = card.querySelector('.studio').hidden;
  $('.brand').href = shared ? '/' : studioURL(card.dataset.job);
  $('.brand').setAttribute('aria-label', shared ? 'CINATRA, на главную' : 'CINATRA, в студию');
  $('nav .studio').hidden = shared;
  $('nav .studio').href = $('.brand').href;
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
  $('.brand').setAttribute('aria-label', 'CINATRA, на главную');
  for (const size of document.querySelectorAll('.feed-size')) size.hidden = true;
}

function shownClips() {
  return allClips.filter(clip => !hiddenFilms.has(filmKey(clip)));
}

function updateSummary(clips) {
  const movies = new Set(clips.map(filmKey)).size;
  for (const size of document.querySelectorAll('.feed-size')) {
    size.hidden = false;
    size.textContent = total(movies, { one: 'фильм', few: 'фильма', many: 'фильмов' }) +
      ' · ' + total(clips.length, { one: 'клип', few: 'клипа', many: 'клипов' });
  }
  $('#history').classList.toggle('has-hidden', hiddenFilms.size > 0);
  $('#history').title = hiddenFilms.size ? 'Скрыто фильмов — ' + hiddenFilms.size : 'История клипов';
}

function showEmpty() {
  const single = filterJob && hiddenFilms.has(filterFilm);
  if (!single && (filterJob || !hiddenFilms.size)) {
    state('Сцен пока нет', 'Выберите другое видео или вернитесь после обработки фильма.');
    return;
  }
  state(single ? 'Фильм скрыт' : 'В ленте не осталось клипов', single ?
    'Все его клипы скрыты на 7 дней. Верните фильм или посмотрите другие видео.' :
    'Фильмы скрыты на 7 дней. Вы можете вернуть их в ленту в любой момент.');
  $('#retry').hidden = true;
  const button = $('#restore-empty');
  button.hidden = false;
  button.textContent = single ? 'Вернуть фильм' : 'Скрытые фильмы';
  button.onclick = single ? () => restoreFilm(filterFilm) : showHistory;
}

// Hiding or restoring a film preserves relative order. Remove just that film's
// media nodes or insert the missing cards, keeping all other decoders untouched.
function syncLocalCards(clips) {
  for (const node of [...feed.children]) {
    if (!hiddenFilms.has(node.dataset.film)) continue;
    nearby.unobserve(node);
    playing.unobserve(node.querySelector('video'));
    node.release?.();
    node.remove();
  }
  return clips.map((clip, i) => {
    const node = feed.children[i];
    if (node?.dataset.job === clip.jobId && node.dataset.id === clip.id) {
      node.querySelector('.counter').textContent = 'Место ' + (i + 1) + ' из ' + clips.length;
      const change = node.querySelector('.change');
      change.textContent = '';
      change.removeAttribute('aria-label');
      return node;
    }
    const created = renderCard(clip, i, clips.length, false);
    feed.insertBefore(created, node || null);
    return created;
  });
}

// Keep the last server order in memory while applying local hides. An undo or
// failed write can then put the exact clip back without another ranking request.
function mount(clips, target, compare = false) {
  let cards;
  if (compare || !clips.length) {
    cards = clips.map((clip, i) => renderCard(clip, i, clips.length, compare));
    clearFeed();
    feed.replaceChildren(...cards);
  } else {
    cards = syncLocalCards(clips);
  }
  updateSummary(clips);
  positions = new Map(clips.map((clip, i) => [key(clip), i + 1]));
  empty.hidden = Boolean(cards.length);
  if (!cards.length) {
    showEmpty();
    $('#empty-funnel').hidden = !funnel;
    return;
  }
  $('nav').hidden = false;
  $('.steps').hidden = cards.length < 2;
  const card = cards[positions.get(target) - 1] || cards[0];
  const top = feed.scrollTop + card.getBoundingClientRect().top - feed.getBoundingClientRect().top;
  feed.scrollTo({ top, behavior: 'instant' });
  for (const node of cards) {
    nearby.observe(node);
    playing.observe(node.querySelector('video'));
  }
  updateNav();
}

function focusCurrent() {
  if (visibleCard) feed.focus({ preventScroll: true });
  else if (!$('#restore-empty').hidden) $('#restore-empty').focus();
  else $('#retry').focus();
}

function setChanging(value) {
  changing = value;
  for (const button of document.querySelectorAll('#refresh,#history,#restore-empty,#undo,.reactions button')) {
    button.disabled = value;
  }
}

async function hideFilm(clip, keyboard) {
  if (busy || changing) return;
  const id = filmKey(clip);
  const original = key(clip);
  const clips = shownClips();
  const i = clips.indexOf(clip);
  // If both neighbours are equally close, continue forwards.
  let next;
  for (let delta = 1; delta < clips.length && !next; delta++) {
    next = [clips[i + delta], clips[i - delta]].find(other => other && filmKey(other) !== id);
  }
  hiddenFilms.set(id, clip.jobTitle || 'Без названия');
  mount(shownClips(), next && key(next));
  setChanging(true);
  if (visibleCard) focusCurrent();
  toast('Скрываем фильм…');
  const saved = await record(clip, 'dislike');
  setChanging(false);
  if (!saved) {
    hiddenFilms.delete(id);
    mount(shownClips(), original);
    visibleCard?.querySelector('.dislike').focus({ preventScroll: true });
    toast('Не удалось скрыть фильм. Его клипы снова в ленте.');
    return;
  }
  lastMarked = null;
  toast('Все клипы фильма скрыты на 7 дней', () => restoreFilm(id, original));
  if (keyboard) $('#undo').focus({ preventScroll: true });
}

async function restoreFilm(id, anchor) {
  if (busy || changing) return;
  $('#history-dialog').close();
  setChanging(true);
  toast('Возвращаем фильм…');
  try {
    await pending;
    await api('/api/feed/restore', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ filmKey: id }),
    });
  } catch {
    setChanging(false);
    toast('Не удалось вернуть фильм. Повторите попытку в истории.');
    $('#history').focus();
    return;
  }
  setChanging(false);
  hiddenFilms.delete(id);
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
  busy = feed.inert = $('#refresh').disabled = $('#history').disabled = $('#restore-empty').disabled = true;
  feed.setAttribute('aria-busy', 'true');
  toast('');
  pauseOthers();
  let cleared = false;
  try {
    await pending;
    if (reset) {
      await api('/api/events', { method: 'DELETE' });
      cleared = true;
      historyCount = 0;
      lastMarked = null;
      hiddenFilms.clear();
    }
    if (filterJob !== null && !/^[a-zA-Z0-9_-]+$/.test(filterJob)) throw new Error('404');
    const path = filterJob ? '/api/jobs/' + encodeURIComponent(filterJob) + '/clips?mode=feed' : '/api/feed';
    const data = await (await api(path)).json();
    const { clips, historyCount: count, opinionCount: ratings, hiddenFilms: hidden = [] } = data;
    if (!Array.isArray(clips) || !clips.every(c => c.jobId && typeof c.id === 'string' && (!filterJob || c.jobId === filterJob)) ||
        !Array.isArray(hidden) || !hidden.every(item => item && typeof item.filmKey === 'string')) {
      throw new Error('Invalid feed');
    }
    allClips = clips;
    funnel = !filterJob && data.funnel && typeof data.funnel === 'object' ? data.funnel : null;
    hiddenFilms = new Map(hidden.map(item => [item.filmKey, item.title || 'Без названия']));
    filterFilm = data.filmKey || (clips.length && filmKey(clips[0]));
    historyCount = count ?? 0;
    opinionCount = ratings ?? 0;
    $('#refresh').classList.remove('changed');
    const visible = shownClips();
    const previous = positions;
    const target = restored && visible.find(clip => filmKey(clip) === restored);
    mount(visible, target && key(target), true);
    if (visible.length && !restored && (previous.size || reset)) {
      const marked = !reset && visible.find(clip => key(clip) === lastMarked);
      if (marked && previous.has(lastMarked) && positions.get(lastMarked) !== previous.get(lastMarked)) {
        const movie = marked.jobTitle || 'Видео';
        toast('«' + movie + '» · ' + stamp(marked.start) + ' · Место ' + previous.get(lastMarked) + ' → ' + positions.get(lastMarked));
      } else {
        const changed = positions.size !== previous.size || visible.some(clip => !previous.has(key(clip)));
        const moved = visible.filter((clip, i) => previous.has(key(clip)) && previous.get(key(clip)) !== i + 1).length;
        const msg = changed ? 'Состав ленты изменился.' : moved ? 'Сменили место ' + moved + ' из ' + visible.length + ' сцен.' : 'Порядок сцен не изменился.';
        toast((reset ? 'История клипов сброшена. ' : 'Лента обновлена. ') + msg);
      }
    }
    lastMarked = null;
    return true;
  } catch (error) {
    if (reset && !cleared) toast('Не удалось сбросить историю. Повторите позже.');
    else if (!cleared && feed.childElementCount) {
      updateSummary(shownClips());
      toast((restored ? 'Фильм возвращён. ' : '') + 'Не удалось обновить ленту. Повторите попытку.');
    } else {
      clearFeed();
      state(filterJob && error.message === '404' ? 'Видео недоступно' : 'Не удалось открыть ленту',
        (restored ? 'Фильм возвращён. ' : cleared ? 'История клипов сброшена. ' : '') + 'Повторите попытку или выберите другое видео.');
    }
    return false;
  } finally {
    busy = feed.inert = $('#refresh').disabled = $('#history').disabled = $('#restore-empty').disabled = false;
    feed.setAttribute('aria-busy', 'false');
    updateNav();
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
    restore.textContent = 'Вернуть';
    restore.setAttribute('aria-label', 'Вернуть «' + title + '» в ленту');
    restore.onclick = () => restoreFilm(id);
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
